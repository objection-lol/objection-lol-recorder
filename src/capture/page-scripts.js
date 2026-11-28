// Functions injected into the recording page before its own scripts (Page.evaluateOnNewDocument).
// Each is serialised with Function.toString(), so it must not reference anything outside itself.
// Kept in step with the server recorder (objection-lol-exporter, src/capture/page-scripts.ts).

// Works around a deadlock in Chrome's compositor scheduler that hangs
// HeadlessExperimental.beginFrame forever (cc/scheduler/scheduler_state_machine.cc):
//  1. An animated GIF/WebP advances, so the compositor creates and activates its own tree
//     ("impl-side invalidation") instead of merging it with the page's next main frame. It skips
//     that wait when the previous main frame committed with no updates, or when the main thread
//     looks slow (cc/scheduler/scheduler.cc: 90th percentile of the last 60 main frames, in
//     wall-clock time, longer than one frame interval).
//  2. A main-thread commit with real changes lands in the same frame: a second pending tree.
//  3. It can't activate before the first tree is drawn, and in headless "run all stages" mode the
//     draw deadline is blocked while a pending tree exists. Nothing moves.
// This keeps every main frame non-empty: a 1×1 px element behind the page content changes colour
// on every animation frame. The slow-main-thread trigger is handled by the warm-up frames before
// playback (CaptureSession.prepare), because the slow samples come from page load.
export function commitKeepalive() {
  const start = () => {
    const el = document.createElement('div');
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText =
      'position:fixed;left:0;top:0;width:1px;height:1px;z-index:-2147483647;pointer-events:none;background:#000';
    document.documentElement.append(el);
    let n = 0;
    const tick = () => {
      el.style.background = n++ & 1 ? '#000' : '#010101';
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  if (document.documentElement) start();
  else document.addEventListener('readystatechange', start, { once: true });
}

// Linux only: Windows draws text with extra contrast/gamma, FreeType's text has ~30% less ink, and
// Chrome has no switch for that on Linux. A 0.3 px outline matches Windows' weight (+2%) without
// changing any glyph advances. Set on body so it is inherited; elements with their own stroke (the
// TGAA nameplate) keep theirs. Text layout itself is matched by --font-render-hinting=none.
export function linuxTextWeight() {
  const add = () => {
    const style = document.createElement('style');
    style.textContent = 'body { -webkit-text-stroke: 0.3px currentColor; }';
    document.documentElement.append(style);
  };
  if (document.documentElement) add();
  else document.addEventListener('readystatechange', add, { once: true });
}

// Lets the recorder cancel a download that holds the page clock. In virtual time the clock doesn't
// move while a download is in flight, so one that never finishes (a file host that stops answering)
// would freeze the scene. Chrome has no protocol command to cancel a request, and going offline
// doesn't fail requests already in flight, but the page can: clearing a media element's or image's
// source, or aborting the XHR or fetch, ends its request at once. This remembers, by URL, every
// element and request the page loads something with; window.__cancelLoads(urls) cancels the ones
// loading those URLs, and the page sees an ordinary load error, as it would from a host that's down.
export function loadCanceller() {
  const byUrl = new Map();
  const track = (url, owner) => {
    try {
      const key = new URL(String(url), document.baseURI).href;
      let owners = byUrl.get(key);
      if (!owners) byUrl.set(key, (owners = new Set()));
      // Blips and sound effects set the same URL again on every play.
      if (owners.size > 50) for (const ref of owners) if (!ref.deref()) owners.delete(ref);
      owners.add(new WeakRef(owner));
    } catch {
      /* not a URL */
    }
  };
  for (const proto of [HTMLImageElement.prototype, HTMLMediaElement.prototype, HTMLSourceElement.prototype]) {
    const src = Object.getOwnPropertyDescriptor(proto, 'src');
    if (!src?.set) continue;
    Object.defineProperty(proto, 'src', {
      ...src,
      set(value) {
        track(value, this);
        src.set.call(this, value);
      },
    });
  }
  // new Audio(url) sets its source without the setter.
  const NativeAudio = window.Audio;
  const Audio = function (src) {
    const audio = new NativeAudio();
    if (src !== undefined) audio.src = src;
    return audio;
  };
  Audio.prototype = NativeAudio.prototype;
  window.Audio = Audio;
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (String(name).toLowerCase() === 'src') track(value, this);
    return setAttribute.call(this, name, value);
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (...args) {
    track(args[1], this);
    return open.apply(this, args);
  };
  const fetch = window.fetch;
  window.fetch = function (input, init) {
    const controller = new AbortController();
    track(input instanceof Request ? input.url : input, controller);
    const signals = [controller.signal, init?.signal ?? (input instanceof Request ? input.signal : null)].filter(
      Boolean
    );
    return fetch.call(this, input, { ...init, signal: AbortSignal.any(signals) });
  };

  window.__cancelLoads = (urls) => {
    let cancelled = 0;
    const cancel = (owner) => {
      if (owner instanceof XMLHttpRequest || owner instanceof AbortController) owner.abort();
      else if (owner instanceof HTMLMediaElement) {
        owner.removeAttribute('src');
        owner.load();
      } else if (owner instanceof HTMLSourceElement) {
        owner.removeAttribute('src');
        owner.parentElement?.load?.();
      } else if (owner instanceof HTMLImageElement) owner.removeAttribute('src');
      else return;
      cancelled++;
    };
    for (const url of urls) {
      for (const ref of byUrl.get(url) ?? []) {
        const owner = ref.deref();
        if (owner && (owner.currentSrc === url || owner.src === url || !('src' in owner))) cancel(owner);
      }
      byUrl.delete(url);
      // Elements from the page's own HTML, set by the parser rather than by script.
      for (const el of document.querySelectorAll('img, audio, video')) {
        if (el.currentSrc === url || el.src === url) cancel(el);
      }
    }
    return cancelled;
  };
}

// Records what Howler is asked to play, on the page's virtual clock, so the soundtrack can be
// mixed offline (audio-mix.js). Howler's real output can't be recorded: Web Audio and <audio> run
// on the real clock while the page runs on the virtual one.
//
// window.__audioLog = {
//   events:  [{ t, op: "create", howl, src, html5 }
//             { t, op: "play", howl, id, resume, start, stop, loop, vol }
//             { t, op: "pause" | "stop", howl, ids }
//             { t, op: "end", howl, ids }],  // stop/unload after the sound reached its end by itself
//   samples: [[t, howl, id, effectiveVolume], ...]  // every 16 virtual ms, while a sound is live
// }
// Times are performance.now() ms, which is virtual while the recorder drives the clock.
// Volumes include Howler's master volume, so the app's volume settings carry into the mix.
export function installAudioHook() {
  const win = window;
  const log = { events: [], samples: [] };
  win.__audioLog = log;
  const now = () => performance.now();
  const howls = new Set();
  let nextHowl = 0;

  const ids = (howl, id) => (id == null ? howl._sounds.map((s) => s._id) : [id]);
  const effective = (howl, s) => {
    const H = win.Howler;
    const muted = s._muted || howl._muted || (H && H._muted);
    return muted ? 0 : s._volume * (H ? H._volume : 1);
  };

  const patch = (Howl) => {
    if (!Howl || Howl.__audioHook) return;
    Howl.__audioHook = true;
    const P = Howl.prototype;

    const init = P.init;
    P.init = function (o) {
      this.__howl = ++nextHowl;
      howls.add(this);
      const src = [].concat(o && o.src)[0];
      log.events.push({ t: now(), op: 'create', howl: this.__howl, src: String(src), html5: !!(o && o.html5) });
      return init.apply(this, arguments);
    };

    const play = P.play;
    P.play = function (sprite) {
      const before = new Map(this._sounds.map((s) => [s._id, { paused: s._paused, ended: s._ended }]));
      const id = play.apply(this, arguments);
      if (id == null) return id;
      const s = this._soundById(id);
      if (!s) return id;
      const prev = before.get(id);
      this.__endedIds?.delete(id); // a fresh play of this id is live again
      const name = s._sprite || (typeof sprite === 'string' ? sprite : '__default');
      const def = this._sprite && this._sprite[name];
      log.events.push({
        t: now(),
        op: 'play',
        howl: this.__howl,
        id,
        resume: !!(prev && prev.paused && !prev.ended),
        start: def ? def[0] / 1000 : 0,
        stop: def && def[1] ? (def[0] + def[1]) / 1000 : null, // null = until the end of the file
        loop: !!(s._loop || this._loop || (def && def[2])),
        vol: effective(this, s),
      });
      return id;
    };

    // A sound reaching its end. For HTML5-mode sounds (custom URLs) Howler fires this from the
    // media element's `ended` event, which runs on the real clock, so it lands at the wrong virtual
    // time; the player then stops/unloads the sound. Those stops are logged as op "end", which the
    // mixer ignores: it plays the file to its real end (or loops) by itself.
    const ended = P._ended;
    P._ended = function (sound) {
      (this.__endedIds ??= new Set()).add(sound._id);
      return ended.apply(this, arguments);
    };
    const logStop = (howl, op, list) => {
      const done = howl.__endedIds ?? new Set();
      const natural = list.filter((i) => done.has(i));
      const explicit = list.filter((i) => !done.has(i));
      if (explicit.length) log.events.push({ t: now(), op, howl: howl.__howl, ids: explicit });
      if (natural.length) log.events.push({ t: now(), op: 'end', howl: howl.__howl, ids: natural });
    };

    for (const op of ['pause', 'stop']) {
      const orig = P[op];
      P[op] = function (id) {
        logStop(this, op, ids(this, id));
        return orig.apply(this, arguments);
      };
    }
    const unload = P.unload;
    P.unload = function () {
      logStop(this, 'stop', ids(this));
      howls.delete(this);
      return unload.apply(this, arguments);
    };
  };

  // Howler assigns window.Howl when its module runs. Patch at that moment.
  let current;
  Object.defineProperty(win, 'Howl', {
    configurable: true,
    get: () => current,
    set: (value) => {
      patch(value);
      current = value;
    },
  });

  // Volume envelope (fades, volume changes): Web Audio fades only change sound._volume, so wrapping
  // methods can't catch them. A timer (virtual clock), not rAF: a rAF loop that changes nothing makes
  // the compositor deadlock above much more likely.
  setInterval(() => {
    const t = now();
    for (const h of howls) {
      for (const s of h._sounds) if (!s._ended) log.samples.push([t, h.__howl, s._id, effective(h, s)]);
    }
  }, 16);
}
