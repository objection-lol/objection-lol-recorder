// Records a scene frame by frame in virtual time with headless Chrome (chrome-headless-shell).
//
// Two clocks move together, one video frame at a time:
//  - JS time (setTimeout, performance.now, rAF callbacks): Emulation.setVirtualTimePolicy budgets.
//  - Compositor time (CSS animations and transitions, animated GIFs): the frameTimeTicks passed to
//    HeadlessExperimental.beginFrame.
// Each frame's screenshot is piped into an FFmpeg encoder. Nothing depends on how fast the computer
// is: a slow frame only takes longer, it doesn't change the video or shift the sound.
// Kept in step with the server recorder (objection-lol-exporter, src/capture/session.ts).
import { once } from 'node:events';
import puppeteer from 'puppeteer-core';
import { commitKeepalive, installAudioHook, linuxTextWeight, loadCanceller } from './page-scripts.js';
import { ManagedProcess, withTimeout } from './process.js';

/**
 * @typedef {{
 *   fps: number,
 *   screenshot: { format: 'jpeg', quality: number } | { format: 'png', optimizeForSpeed: boolean },
 *   warmupFrames: number,      real-time frames before playback; refill the compositor's timing history
 *   frameTimeoutMs: number,    a beginFrame that doesn't return within this never will (deadlock)
 *   networkStallMs: number,    JS time waits while a download is in flight; after this long (real
 *                              time) the downloads in flight are cancelled (see advanceFrame())
 *   advanceTimeoutMs: number,  advancing JS time by one frame never takes longer once they are
 *   endHoldMs: number,         video kept after the player logs DONE
 *   loadSize: { width: number, height: number },  page size while loading, before it fits the scene
 * }} CaptureSettings
 */

/** @param {number} fps @param {number} endHoldMs @returns {CaptureSettings} */
export const captureSettings = (fps, endHoldMs) => ({
  fps,
  // JPEG 95 is ~38 dB PSNR against PNG, below the H.264 output's own noise, and much faster.
  screenshot: { format: 'jpeg', quality: 95 },
  warmupFrames: 70,
  frameTimeoutMs: 10_000,
  networkStallMs: 15_000,
  advanceTimeoutMs: 45_000,
  endHoldMs,
  loadSize: { width: 1920, height: 1080 },
});

/** FFmpeg arguments for the encoder that receives the screenshots on stdin. */
export const encoderArgs = (settings, outputFile) => [
  '-v',
  'error',
  '-f',
  'image2pipe',
  '-c:v',
  settings.screenshot.format === 'jpeg' ? 'mjpeg' : 'png',
  '-framerate',
  String(settings.fps),
  '-i',
  '-',
  '-c:v',
  'libx264',
  '-preset',
  'fast',
  '-crf',
  '18',
  '-pix_fmt',
  'yuv420p',
  '-y',
  outputFile,
];

const DETERMINISTIC_FLAGS = [
  '--deterministic-mode', // implies --run-all-compositor-stages-before-draw, which beginFrame needs
  '--enable-begin-frame-control',
  '--disable-new-content-rendering-timeout',
  '--run-all-compositor-stages-before-draw',
  '--disable-threaded-animation',
  '--disable-threaded-scrolling',
  '--disable-checker-imaging',
  '--disable-image-animation-resync',
  '--enable-surface-synchronization',
  '--disable-gpu',
  '--hide-scrollbars',
  '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
];
const isLinux = process.platform === 'linux';
// Chrome's Linux default (full hinting) snaps glyph advances to whole pixels: lines are ~1.6% wider
// (up to 11%) and wrap at different words than on Windows. Without hinting the widths match Windows.
const LINUX_TEXT_FLAGS = isLinux ? ['--font-render-hinting=none'] : [];

// Chrome's TimeTicks and Node's hrtime both read the OS monotonic clock, so this lines up with the
// renderer's own frame times.
const nowTicksMs = () => Number(process.hrtime.bigint()) / 1e6;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nextEvent = (cdp, name) => new Promise((resolve) => cdp.once(name, () => resolve()));
export class CancelledError extends Error {
  constructor() {
    super('Recording cancelled');
  }
}
const throwIfAborted = (signal) => {
  if (signal.aborted) throw new CancelledError();
};

/** True when an encoded screenshot is entirely black (every pixel of a 64×36 grey thumbnail ≤ 12). */
export async function isBlackFrame(ffmpegPath, image) {
  const ff = new ManagedProcess(
    ffmpegPath,
    ['-v', 'error', '-f', 'image2pipe', '-i', '-', '-vf', 'scale=64:36,format=gray', '-f', 'rawvideo', '-'],
    'FFmpeg black check',
    { binaryStdout: true }
  );
  try {
    ff.child.stdin?.end(image);
    await ff.waitForSuccess(5_000);
    const pixels = ff.stdoutBuffer();
    return pixels.length > 0 && pixels.every((v) => v <= 12);
  } catch {
    return false;
  } finally {
    await ff.stop().catch(() => {});
  }
}

const launchChrome = (executablePath, userDataDir, timeoutMs, settings, extraArgs) => {
  const { width, height } = settings.loadSize;
  return puppeteer.launch({
    executablePath,
    headless: 'shell',
    userDataDir,
    args: [...DETERMINISTIC_FLAGS, ...LINUX_TEXT_FLAGS, ...extraArgs, `--window-size=${width},${height}`],
    defaultViewport: null,
    timeout: timeoutMs,
    // A stalled beginFrame never recovers; fail fast rather than after Puppeteer's 3 minutes.
    protocolTimeout: Math.max(settings.frameTimeoutMs, timeoutMs) + 5_000,
  });
};

export class CaptureSession {
  /**
   * @param {{ executablePath: string, userDataDir: string, ffmpegPath: string, settings: CaptureSettings,
   *   timeoutMs: number }} o
   */
  static async create({ executablePath, userDataDir, ffmpegPath, settings, timeoutMs }) {
    let browser;
    try {
      browser = await launchChrome(executablePath, userDataDir, timeoutMs, settings, []);
    } catch (error) {
      // Ubuntu 23.10+ and other AppArmor distros block the user namespaces Chrome's sandbox needs
      // (the same reason Electron apps there need --no-sandbox). Run without it.
      if (!isLinux || !/sandbox/i.test(String(error?.message))) throw error;
      browser = await launchChrome(executablePath, userDataDir, timeoutMs, settings, ['--no-sandbox']);
    }
    try {
      const { width, height } = settings.loadSize;
      // BeginFrame control has to be enabled when the target is created.
      const browserCdp = await browser.target().createCDPSession();
      const { targetId } = await browserCdp.send('Target.createTarget', {
        url: 'about:blank',
        enableBeginFrameControl: true,
        width,
        height,
      });
      const target = await browser.waitForTarget((t) => t._targetId === targetId, { timeout: timeoutMs });
      const page = await target.page();
      if (!page) throw new Error('Chrome did not open a recording page');
      const cdp = await page.createCDPSession();
      await cdp.send('HeadlessExperimental.enable').catch(() => {});
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await page.evaluateOnNewDocument(commitKeepalive);
      if (isLinux) await page.evaluateOnNewDocument(linuxTextWeight);
      await page.evaluateOnNewDocument(installAudioHook);
      await page.evaluateOnNewDocument(loadCanceller);
      return new CaptureSession(browser, page, cdp, settings, ffmpegPath);
    } catch (error) {
      await withTimeout(browser.close(), 5_000, 'Closing Chrome').catch(() => browser.process()?.kill('SIGKILL'));
      throw error;
    }
  }

  constructor(browser, page, cdp, settings, ffmpegPath) {
    /** @type {import('puppeteer-core').Browser} */
    this.browser = browser;
    /** @type {import('puppeteer-core').Page} */
    this.page = page;
    this.cdp = cdp;
    this.settings = settings;
    this.ffmpegPath = ffmpegPath;
    this.frameMs = 1000 / settings.fps;
    this.loaded = false;
    this.doneAtMs = null;
    this.virtualMs = 0;
    this.opensWithBubble = undefined;
    this.ticks = nowTicksMs();
    // Requests in flight (redirects count as finished; the next hop is a new request).
    /** @type {Set<import('puppeteer-core').HTTPRequest>} */
    this.inFlight = new Set();
    page.on('request', (request) => this.inFlight.add(request));
    page.on('requestfinished', (request) => this.inFlight.delete(request));
    page.on('requestfailed', (request) => this.inFlight.delete(request));
    page.on('console', (message) => {
      const text = message.text();
      if (text === 'LOADED') this.loaded = true;
      if (text === 'DONE' && this.doneAtMs === null) this.doneAtMs = this.virtualMs;
    });
    // The record page loads its own scene data; read whether the scene opens with a speech bubble.
    page.on('response', (response) => {
      if (this.opensWithBubble || !/\/api\/scene\/\d+\/?(\?|$)/.test(new URL(response.url()).pathname + '?')) return;
      this.sceneStatus = response.status();
      this.opensWithBubble = response
        .json()
        .then((body) => Number(body?.data?.groups?.[0]?.frames?.[0]?.speechBubble) > 0)
        .catch(() => false);
    });
  }

  // Real-time frames, used while loading and warming up. They must update the display: with
  // noDisplayUpdates, img.decode() never resolves, and the player relies on it.
  async pump() {
    this.ticks = Math.max(this.ticks + this.frameMs, nowTicksMs());
    await withTimeout(
      this.cdp.send('HeadlessExperimental.beginFrame', { frameTimeTicks: this.ticks, interval: this.frameMs }),
      this.settings.frameTimeoutMs,
      'HeadlessExperimental.beginFrame'
    );
  }

  /** Loads the page in real time until it logs LOADED and #recording_target exists. */
  async load(url, signal) {
    let navError;
    let navDone = false;
    void this.page.goto(url, { waitUntil: 'load', timeout: 0 }).then(
      () => (navDone = true),
      (error) => {
        navError = error;
        navDone = true;
      }
    );
    for (;;) {
      throwIfAborted(signal);
      if (navError) throw navError;
      // The page never logs LOADED for a scene that doesn't exist (or is private).
      if (this.sceneStatus === 404) throw new Error("This objection doesn't exist, or it isn't public.");
      if (this.sceneStatus >= 400)
        throw new Error(`objection.lol couldn't load this scene (HTTP ${this.sceneStatus}).`);
      if (navDone && this.loaded && (await this.page.$('#recording_target'))) return;
      await this.pump();
      await sleep(20);
    }
  }

  /** Resizes the page to #recording_target and runs the warm-up frames. */
  async prepare(signal) {
    const box = await this.page.evaluate(() => {
      const r = document.querySelector('#recording_target')?.getBoundingClientRect();
      return r ? { width: r.width, height: r.height } : null;
    });
    if (!box) throw new Error('Could not find the scene on the record page');
    const width = Math.max(100, 2 * Math.round(box.width / 2) || 100);
    const height = Math.max(100, 2 * Math.round(box.height / 2) || 100);
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    // Real-time warm-up: lets layout settle at the new size, and refills the compositor's timing
    // history with fast main frames. Slow page-load frames left in it can deadlock the compositor
    // (see commitKeepalive). More frames than its 60-sample window.
    for (let k = 0; k < this.settings.warmupFrames; k++) {
      throwIfAborted(signal);
      await this.pump();
      await sleep(20);
    }
    return { width, height };
  }

  /**
   * Starts playback and writes every frame to the encoder's stdin, which it then closes. Stops at
   * DONE + the end hold.
   * @param {{ encoder: ManagedProcess, signal: AbortSignal, onFrame?: (videoMs: number) => void }} o
   */
  async record({ encoder, signal, onFrame }) {
    const { cdp, page, frameMs, settings } = this;
    const stdin = encoder.child.stdin;
    if (!stdin) throw new Error('Encoder has no input');

    // Freeze JS time, then press play. From here on both clocks only move when we say so.
    await cdp.send('Emulation.setVirtualTimePolicy', { policy: 'pause' });
    let virtualStartMs = await page.evaluate(() => performance.now());
    // Synthetic events: real input dispatch waits for frames that aren't being sent.
    await page.evaluate(() => {
      const target = document.querySelector('#recording_target');
      if (!target) throw new Error('Recording target disappeared');
      const r = target.getBoundingClientRect();
      const x = r.left + r.width / 2,
        y = r.top + r.height / 2;
      const el = document.elementFromPoint(x, y) ?? target;
      const init = {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        button: 0,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
      };
      el.dispatchEvent(new PointerEvent('pointerdown', init));
      el.dispatchEvent(new MouseEvent('mousedown', init));
      el.dispatchEvent(new PointerEvent('pointerup', init));
      el.dispatchEvent(new MouseEvent('mouseup', init));
      el.dispatchEvent(new MouseEvent('click', init));
    });

    // Black frames at recording start: when the scene opens with a speech bubble, the player shows
    // a 1 px placeholder until the bubble image loads (about 2 frames), so the video and its
    // thumbnail (Discord and similar apps use the first frame) would open on black. Those frames
    // are dropped, and the sound is cut at the same point. Only while the frame is entirely black
    // AND the bubble hasn't loaded; scenes that don't open with a bubble keep every frame, so an
    // intentional black opening is untouched, and nothing after the first kept frame is trimmed.
    const trimStart = await withTimeout(
      this.opensWithBubble ?? Promise.resolve(false),
      5_000,
      'Reading scene data'
    ).catch(() => false);
    const bubbleLoaded = () =>
      page.evaluate(() => {
        const b = document.querySelector('#recording_target img[data-speech-bubble-id]');
        return !!b && Number(b.dataset.speechBubbleId) > 0 && b.complete && b.naturalWidth > 1;
      });

    const tickBase = Math.max(this.ticks + frameMs, nowTicksMs());
    const stats = { frames: 0, damaged: 0, reused: 0, advanceMs: 0, beginFrameMs: 0, writeMs: 0 };
    const captureStart = performance.now();
    let started = !trimStart;
    let trimmedFrames = 0;
    let last = null;
    let lastReport = 0;
    let networkStalls = 0;
    const stalledUrls = new Set();
    for (let i = 0; ; i++) {
      throwIfAborted(signal);
      this.virtualMs = i * frameMs;
      if (this.doneAtMs !== null && this.virtualMs > this.doneAtMs + settings.endHoldMs) break;

      if (i > 0) {
        const t = performance.now();
        const stalled = await this.advanceFrame(i);
        if (stalled) {
          networkStalls++;
          for (const url of stalled) if (stalledUrls.size < 10) stalledUrls.add(url.slice(0, 300));
        }
        stats.advanceMs += performance.now() - t;
      }

      const t = performance.now();
      const frame = await withTimeout(
        cdp.send('HeadlessExperimental.beginFrame', {
          frameTimeTicks: tickBase + i * frameMs,
          interval: frameMs,
          screenshot: settings.screenshot,
        }),
        settings.frameTimeoutMs,
        `HeadlessExperimental.beginFrame (frame ${i})`
      );
      stats.beginFrameMs += performance.now() - t;
      // No damage: nothing changed on screen and Chrome skips the screenshot. Repeat the last one.
      if (frame.screenshotData) {
        last = Buffer.from(frame.screenshotData, 'base64');
        stats.damaged++;
      } else stats.reused++;
      if (!last) throw new Error('The first frame produced no screenshot');

      if (!started) {
        if (i * frameMs < 5_000 && (await isBlackFrame(this.ffmpegPath, last)) && !(await bubbleLoaded())) continue;
        started = true;
        trimmedFrames = i;
        virtualStartMs += i * frameMs;
      }

      const w = performance.now();
      if (!stdin.write(last)) await Promise.race([once(stdin, 'drain'), encoder.completion]);
      stats.writeMs += performance.now() - w;
      stats.frames++;
      if (onFrame && performance.now() - lastReport > 200) {
        lastReport = performance.now();
        onFrame(stats.frames * frameMs);
      }
    }
    stdin.end();
    return {
      trimmedFrames,
      virtualStartMs,
      videoMs: stats.frames * frameMs,
      captureMs: performance.now() - captureStart,
      ...stats,
      networkStalls,
      stalledUrls: [...stalledUrls],
    };
  }

  /**
   * Advances the page clock by one frame. The clock waits while a download is in flight (that is
   * what keeps image and sound loading in step with the video); if it hasn't moved after
   * networkStallMs, the downloads in flight are cancelled in the page (loadCanceller) and the scene
   * goes on without those files, as a browser would with a host that's down.
   * @returns {Promise<string[] | null>} their URLs, or null when nothing stalled
   */
  async advanceFrame(frame) {
    const { cdp, page, frameMs, settings } = this;
    const expired = nextEvent(cdp, 'Emulation.virtualTimeBudgetExpired');
    const advanced = (ms) =>
      withTimeout(expired, ms, '').then(
        () => true,
        () => false
      );
    await cdp.send('Emulation.setVirtualTimePolicy', { policy: 'pauseIfNetworkFetchesPending', budget: frameMs });
    if (await advanced(settings.networkStallMs)) return null;
    const stalled = [...this.inFlight].map((request) => request.url());
    await page.evaluate((urls) => window.__cancelLoads?.(urls), stalled);
    if (await advanced(settings.networkStallMs)) return stalled;
    // Not one the page could cancel: stop every load, like pressing Esc. (That doesn't cancel CSS
    // images or fonts either; the player doesn't load its files that way.)
    await page.evaluate(() => window.stop());
    await withTimeout(expired, settings.advanceTimeoutMs, `Advancing page time (frame ${frame})`);
    return stalled;
  }

  /** @returns {Promise<import('./audio-mix.js').AudioLog>} */
  async audioLog() {
    return await this.page.evaluate(() => window.__audioLog ?? { events: [], samples: [] });
  }
}
