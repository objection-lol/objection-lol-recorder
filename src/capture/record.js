// One recording, start to finish: headless Chrome renders the scene frame by frame on a virtual
// clock (session.js), the sounds it played are mixed offline (audio-mix.js), and FFmpeg muxes the
// two into the MP4 the user chose. Plain Node (no Electron), so it also runs from scripts/tests.
import { copyFile, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decodeWithFfmpeg, mixAudio, SAMPLE_RATE } from './audio-mix.js';
import { ensureChrome } from './chrome.js';
import { hasExited, killProcessTree, ManagedProcess, withTimeout } from './process.js';
import { CancelledError, captureSettings, CaptureSession, encoderArgs } from './session.js';

export { CancelledError };

const WEBSITE_URL = 'https://objection.lol';
const LAUNCH_TIMEOUT_MS = 30_000;
const LOAD_TIMEOUT_MS = 60_000;
const OPERATION_TIMEOUT_MS = 30_000;
const DECODE_TIMEOUT_MS = 60_000;

// Each recording works in its own folder in the temp directory: Chrome's profile, the captured
// video, the sound mix and the muxed file. It is removed when the recording ends, however it ends.
const WORK_PREFIX = 'objection-lol-recorder-';
const WORK_DIRECTORY = /^objection-lol-recorder-[A-Za-z0-9]{6}$/;

const removeWorkDirectory = async (directory) => {
  if (path.dirname(directory) !== path.resolve(tmpdir()) || !WORK_DIRECTORY.test(path.basename(directory))) {
    throw new Error(`Refusing to remove ${directory}: not a recording folder`);
  }
  // Chrome can hold a file for a moment after it exits (Windows), hence the retries.
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
};

/** Recording folders left behind by an app that crashed or was killed (older than two days). */
export async function removeStaleWorkDirectories() {
  for (const name of await readdir(tmpdir()).catch(() => [])) {
    if (!WORK_DIRECTORY.test(name)) continue;
    const directory = path.join(tmpdir(), name);
    try {
      if (Date.now() - (await stat(directory)).mtimeMs > 2 * 24 * 3600_000) await removeWorkDirectory(directory);
    } catch (error) {
      console.error('Could not remove an old recording folder', directory, error);
    }
  }
}

// AAC with the encoder's noise substitution and intensity stereo off: they replace music's high
// frequencies with shaped noise. -movflags +faststart lets players start before the whole file loads.
const muxArgs = (video, audio, output) => [
  '-nostdin',
  '-v',
  'error',
  '-i',
  video,
  '-f',
  'f32le',
  '-ar',
  String(SAMPLE_RATE),
  '-ac',
  '2',
  '-i',
  audio,
  '-map',
  '0:v',
  '-map',
  '1:a',
  '-c:v',
  'copy',
  '-c:a',
  'aac',
  '-b:a',
  '256k',
  '-aac_pns',
  '0',
  '-aac_is',
  '0',
  '-shortest',
  '-movflags',
  '+faststart',
  '-y',
  output,
];

/**
 * @param {{
 *   objectionId: number,
 *   outputPath: string,
 *   fps: number,
 *   appendSeconds: number,        extra video after the scene ends
 *   volumes?: string,             "master,music,sound,blip" (0–100), passed to the record page
 *   ffmpegPath: string,
 *   chromeCacheDir: string,       where chrome-headless-shell is kept
 *   websiteUrl?: string,
 *   signal: AbortSignal,
 *   onStatus?: (status: { phase: 'downloading' | 'starting' | 'loading' | 'recording' | 'mixing' | 'saving',
 *     progress?: number, videoMs?: number }) => void,
 *   log?: (message: string, details?: object) => void,
 * }} o
 */
export async function recordScene(o) {
  const { signal, ffmpegPath } = o;
  const status = (s) => o.onStatus?.(s);
  const log = o.log ?? (() => {});
  const fail = () => {
    if (signal.aborted) throw new CancelledError();
  };
  // Waits for a step, but gives up as soon as the user cancels (cleanup below ends what's running).
  const step = (promise, timeoutMs, description) =>
    withTimeout(
      Promise.race([
        promise,
        new Promise((_resolve, reject) => {
          if (signal.aborted) reject(new CancelledError());
          signal.addEventListener('abort', () => reject(new CancelledError()), { once: true });
        }),
      ]),
      timeoutMs,
      description
    );

  const settings = captureSettings(o.fps, o.appendSeconds * 1000 + 100);
  const url = new URL(`${(o.websiteUrl ?? WEBSITE_URL).replace(/\/$/, '')}/record/${o.objectionId}`);
  if (o.volumes) url.searchParams.set('v', o.volumes);
  url.searchParams.set('width', '1');

  status({ phase: 'downloading', progress: 0 });
  let downloading = false;
  const executablePath = await ensureChrome({
    cacheDir: o.chromeCacheDir,
    onProgress: (progress) => {
      downloading = true;
      status({ phase: 'downloading', progress });
    },
  });
  if (downloading) log('Downloaded the renderer', { executablePath });
  fail();

  status({ phase: 'starting' });
  const workDirectory = await mkdtemp(path.join(tmpdir(), WORK_PREFIX));
  const processes = new Set();
  const child = (args, name) => {
    const managed = new ManagedProcess(ffmpegPath, args, name);
    processes.add(managed);
    return managed;
  };
  let session;
  const closeBrowser = async () => {
    const browser = session?.browser;
    if (!browser) return;
    session = undefined;
    try {
      await withTimeout(browser.close(), 10_000, 'Closing Chrome');
    } catch {
      const chrome = browser.process();
      if (chrome && !hasExited(chrome)) await killProcessTree(chrome);
      browser.disconnect();
    }
  };

  try {
    const videoFile = path.join(workDirectory, 'video.mp4');
    const audioFile = path.join(workDirectory, 'audio.f32');
    const muxedFile = path.join(workDirectory, 'recording.mp4');

    const launching = CaptureSession.create({
      executablePath,
      userDataDir: path.join(workDirectory, 'chrome-profile'),
      ffmpegPath,
      settings,
      timeoutMs: LAUNCH_TIMEOUT_MS,
    });
    // A launch that finishes after a cancel must still be closed.
    launching.then(
      (launched) => {
        if (signal.aborted) launched.browser.close().catch(() => {});
      },
      () => {}
    );
    session = await step(launching, LAUNCH_TIMEOUT_MS + 5_000, 'Starting Chrome');
    const browserGone = new Promise((_resolve, reject) => {
      session.browser.once('disconnected', () => reject(new Error('Chrome closed unexpectedly')));
    });
    browserGone.catch(() => {});

    status({ phase: 'loading' });
    await step(
      Promise.race([session.load(url.toString(), signal), browserGone]),
      LOAD_TIMEOUT_MS,
      'Loading the scene (check the objection ID and your connection)'
    );
    const size = await step(
      Promise.race([session.prepare(signal), browserGone]),
      OPERATION_TIMEOUT_MS,
      'Preparing the recording'
    );
    log('Scene loaded', { url: url.toString(), ...size });

    status({ phase: 'recording', videoMs: 0 });
    const encoder = child(encoderArgs(settings, videoFile), 'FFmpeg encoder');
    const encoderFailed = encoder.completion.then((result) => {
      if (result.code !== 0) throw encoder.exitError(result);
      return new Promise(() => {}); // a clean exit before the input closes isn't a failure by itself
    });
    encoderFailed.catch(() => {});
    const capture = await step(
      Promise.race([
        session.record({ encoder, signal, onFrame: (videoMs) => status({ phase: 'recording', videoMs }) }),
        encoderFailed,
        browserGone,
      ]),
      // No limit on the scene's length; this only catches a capture that stopped moving, and each
      // frame already has its own deadline.
      2 ** 31 - 1,
      'Recording'
    );
    await encoder.waitForSuccess(OPERATION_TIMEOUT_MS);
    const audioLog = await session.audioLog();
    log('Capture finished', { ...size, ...capture });
    await closeBrowser();
    fail();

    status({ phase: 'mixing' });
    const { pcm, report } = await step(
      mixAudio({
        audioLog,
        virtualStartMs: capture.virtualStartMs,
        durationMs: capture.videoMs,
        pageUrl: url.toString(),
        decode: decodeWithFfmpeg(ffmpegPath, DECODE_TIMEOUT_MS),
        signal,
      }),
      10 * 60_000,
      'Mixing the sound'
    );
    log('Audio mixed', {
      plays: report.plays,
      sources: Object.keys(report.sources).length,
      peak: report.peak,
      failed: report.failed,
    });
    await writeFile(audioFile, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    fail();

    status({ phase: 'saving' });
    const mux = child(muxArgs(videoFile, audioFile, muxedFile), 'FFmpeg mux');
    await step(mux.waitForSuccess(10 * 60_000), 10 * 60_000 + 1_000, 'Saving the video');
    await copyFile(muxedFile, o.outputPath);
    return { ...capture, ...size, failedSounds: Object.keys(report.failed) };
  } finally {
    await Promise.allSettled([...Array.from(processes, (p) => p.stop()), closeBrowser()]);
    await removeWorkDirectory(workDirectory).catch((error) => console.error('Could not remove', workDirectory, error));
  }
}
