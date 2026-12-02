// Offline mix of the sound cues recorded by installAudioHook (page-scripts.js) into one stereo
// track (f32le, 48 kHz), aligned so that t=0 is video frame 0. Every sound is decoded once with
// FFmpeg and placed sample-exactly; volume follows the hook's sampled envelope.
//
// Memory: decoded audio takes 384 kB per second (a 30-minute track is 690 MB), so each sound is
// decoded only as far as the video can reach into it, one sound at a time, and is mixed in and
// dropped before the next. Decoding every sound in full at once ran 4 GB recorders out of memory.
// Kept in step with the server recorder (objection-lol-exporter, src/capture/audio-mix.ts).
import { spawn } from 'node:child_process';

export const SAMPLE_RATE = 48_000;

/**
 * @typedef {{
 *   events: Array<{ t: number, op: string, howl: number, src?: string, html5?: boolean, id?: number,
 *     ids?: number[], resume?: boolean, start?: number, stop?: number | null, loop?: boolean, vol?: number }>,
 *   samples: Array<[number, number, number, number]>,
 * }} AudioLog
 * @typedef {(url: string, signal: AbortSignal, maxSeconds: number) => Promise<Float32Array>} Decoder
 *   interleaved stereo f32: the first maxSeconds of the sound, or all of it if shorter
 */

/**
 * Downloads a sound and decodes it with FFmpeg. Use one decoder per mix: downloads run in
 * parallel, but it decodes one sound at a time.
 * @param {string} ffmpegPath
 * @param {number} timeoutMs
 * @returns {Decoder}
 */
export const decodeWithFfmpeg = (ffmpegPath, timeoutMs) => {
  let queue = Promise.resolve();
  return async (url, signal, maxSeconds) => {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const decoded = queue.then(() => decodeBytes(ffmpegPath, bytes, maxSeconds, timeoutMs, signal));
    queue = decoded.catch(() => {});
    return decoded;
  };
};

/**
 * @param {string} ffmpegPath
 * @param {Buffer} bytes
 * @param {number} maxSeconds
 * @param {number} timeoutMs
 * @param {AbortSignal} signal
 * @returns {Promise<Float32Array>}
 */
const decodeBytes = (ffmpegPath, bytes, maxSeconds, timeoutMs, signal) => {
  if (signal.aborted) return Promise.reject(new Error('Decoding cancelled or timed out'));
  return new Promise((resolve, reject) => {
    const ff = spawn(
      ffmpegPath,
      [
        '-v',
        'error',
        '-i',
        '-',
        '-t',
        maxSeconds.toFixed(3),
        '-f',
        'f32le',
        '-ac',
        '2',
        '-ar',
        String(SAMPLE_RATE),
        '-',
      ],
      { windowsHide: true }
    );
    const chunks = [];
    let err = '';
    const stop = () => {
      ff.kill('SIGKILL');
      reject(new Error('Decoding cancelled or timed out'));
    };
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener('abort', stop, { once: true });
    ff.stdout.on('data', (c) => chunks.push(c));
    ff.stderr.on('data', (c) => {
      err = (err + c).slice(-4096);
    });
    ff.stdin.on('error', () => {});
    ff.once('error', reject);
    ff.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (code !== 0) return reject(new Error(`FFmpeg decode failed (${code}): ${err.trim()}`));
      const buf = Buffer.concat(chunks);
      resolve(new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4));
    });
    ff.stdin.end(bytes);
  });
};

/**
 * @param {{ audioLog: AudioLog, virtualStartMs: number, durationMs: number, pageUrl: string,
 *   decode: Decoder, signal: AbortSignal }} o
 *   virtualStartMs: page clock (performance.now) at video frame 0; durationMs: video length;
 *   pageUrl: base for relative sound URLs
 */
export async function mixAudio(o) {
  const SR = SAMPLE_RATE;
  const total = Math.max(0, Math.ceil((o.durationMs / 1000) * SR));
  const pcm = new Float32Array(total * 2);
  const report = { plays: 0, ignoredPlays: 0, sources: {}, failed: {}, peak: 0 };
  const events = o.audioLog.events;

  // Sources per Howl, decoded once per URL.
  const srcOf = new Map();
  for (const e of events) if (e.op === 'create' && e.src) srcOf.set(e.howl, new URL(e.src, o.pageUrl).href);
  // How far into each source the video can reach. A sound plays no faster than the page clock, so
  // even across pauses and resumes it is at most (its latest start offset + the time from its
  // first play to the video's end) in. The extra second keeps render() clear of a cut-off decode's
  // end, which it would otherwise take for the file's end and stop or wrap the sound early.
  /** @type {Map<string, { firstPlay: number, maxStart: number }>} */
  const reach = new Map();
  for (const e of events) {
    const url = e.op === 'play' ? srcOf.get(e.howl) : undefined;
    if (!url) continue;
    const r = reach.get(url);
    reach.set(url, {
      firstPlay: Math.min(r?.firstPlay ?? e.t, e.t),
      maxStart: Math.max(r?.maxStart ?? 0, e.start ?? 0),
    });
  }
  const endMs = o.virtualStartMs + o.durationMs;
  const maxSeconds = (url) => {
    const r = reach.get(url);
    return r.maxStart + Math.max(0, endMs - r.firstPlay) / 1000 + 1;
  };

  // Volume envelope per sound: sampled every 16 virtual ms, interpolated linearly.
  const env = new Map();
  for (const [t, howl, id, v] of o.audioLog.samples) {
    const k = `${howl}:${id}`;
    if (!env.has(k)) env.set(k, []);
    env.get(k).push([t, v]);
  }
  const gainAt = (points, t) => {
    if (!points.length) return 1;
    if (t <= points[0][0]) return points[0][1];
    let lo = 0,
      hi = points.length - 1;
    if (t >= points[hi][0]) return points[hi][1];
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (points[m][0] <= t) lo = m;
      else hi = m;
    }
    const [t0, v0] = points[lo],
      [t1, v1] = points[hi];
    return v0 + ((v1 - v0) * (t - t0)) / (t1 - t0);
  };

  // Render one playing segment of `url` into the mix; returns the source position (s) where it stopped.
  // All indexing is in whole samples: deriving the source index from floating-point seconds made
  // floor() land one sample early at irregular points, repeating/skipping samples (audible grit).
  const render = (url, buf, seg, untilMs) => {
    if (!buf) return seg.pos0;
    const frames = buf.length / 2;
    const a = Math.round(seg.start * SR); // loop/sprite start
    const b = Math.min(frames, seg.stop == null ? frames : Math.round(seg.stop * SR)); // exclusive end
    if (b <= a) return seg.pos0;
    report.sources[url] = (report.sources[url] ?? 0) + 1;
    const offset = Math.round(((seg.t0 - o.virtualStartMs) / 1000) * SR); // output sample of segment start
    const src0 = Math.round(seg.pos0 * SR);
    const stopN = Math.min(
      total,
      untilMs === Infinity ? total : Math.round(((untilMs - o.virtualStartMs) / 1000) * SR)
    );
    let k = src0;
    for (let n = Math.max(0, offset); n < stopN; n++) {
      k = src0 + (n - offset);
      if (k >= b) {
        if (!seg.loop) return b / SR;
        k = a + ((k - a) % (b - a));
      }
      const g = gainAt(seg.points, o.virtualStartMs + (n / SR) * 1000);
      pcm[2 * n] += buf[2 * k] * g;
      pcm[2 * n + 1] += buf[2 * k + 1] * g;
    }
    return (k + 1) / SR;
  };

  // Mixes every play of one source (all Howls with that URL); its audio can be dropped afterwards.
  const mixSource = (url, buf) => {
    const active = new Map(); // key → segment currently playing
    const pausedAt = new Map(); // key → source position to resume from
    const close = (key, t, paused) => {
      const seg = active.get(key);
      if (!seg) return;
      const pos = render(url, buf, seg, t);
      active.delete(key);
      if (paused) pausedAt.set(key, pos);
      else pausedAt.delete(key);
    };

    for (const e of events) {
      if (srcOf.get(e.howl) !== url) continue;
      if (e.op === 'play') {
        const key = `${e.howl}:${e.id}`;
        // Howler re-issues play(id) for sounds queued while loading; one segment per actual start.
        if (active.has(key)) {
          report.ignoredPlays++;
          continue;
        }
        report.plays++;
        const pos0 = e.resume && pausedAt.has(key) ? pausedAt.get(key) : (e.start ?? 0);
        const points = [[e.t, e.vol ?? 1], ...(env.get(key) ?? []).filter(([t]) => t > e.t)];
        active.set(key, { t0: e.t, pos0, start: e.start ?? 0, stop: e.stop ?? null, loop: !!e.loop, points });
      } else if (e.op === 'pause' || e.op === 'stop') {
        // op "end" (natural end) is ignored: for HTML5 sounds it fires on the real clock, and
        // render() already stops at the file/sprite end or keeps looping.
        for (const id of e.ids ?? []) close(`${e.howl}:${id}`, e.t, e.op === 'pause');
      }
    }
    for (const key of [...active.keys()]) close(key, Infinity, false);
  };

  // Downloads run in parallel. Each source is mixed in as soon as it's decoded, and the decoder
  // decodes one at a time, so only about one source's audio is held at once.
  await Promise.all(
    [...reach.keys()].map(async (url) => {
      let buf;
      try {
        buf = await o.decode(url, o.signal, maxSeconds(url));
        report.sources[url] = 0;
      } catch (error) {
        if (o.signal.aborted) throw error;
        report.failed[url] = error instanceof Error ? error.message : String(error);
      }
      mixSource(url, buf);
    })
  );

  for (let i = 0; i < pcm.length; i++) {
    const v = Math.abs(pcm[i]);
    if (v > report.peak) report.peak = v;
    if (pcm[i] > 1) pcm[i] = 1;
    else if (pcm[i] < -1) pcm[i] = -1;
  }
  return { pcm, report };
}
