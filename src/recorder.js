// Runs one recording at a time for the main window and reports its progress over IPC.
import { app, shell } from 'electron';
import path from 'node:path';
import { CancelledError, recordScene, removeStaleWorkDirectories } from './capture/record.js';
import { ffmpegPath } from './ffmpeg.js';
import { loadSettings } from './settings-store.js';

/** @type {{ abort: AbortController, done: Promise<void> } | undefined} */
let current;

const volumesParam = (settings) => {
  const v = settings?.volumes;
  return v ? [v.master, v.music, v.sound, v.blip].join(',') : undefined;
};

/**
 * @param {import('electron').BrowserWindow} mainWindow
 * @param {{ id: number, fps: number, appendSeconds: number, outputPath: string }} params
 */
export function startRecording(mainWindow, { id, fps, appendSeconds, outputPath }) {
  const send = (channel, ...args) => {
    if (!mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args);
  };
  if (current) {
    send('recording-failed', 'A recording is already running.');
    return;
  }
  const abort = new AbortController();
  const run = async () => {
    try {
      const settings = await loadSettings();
      await recordScene({
        objectionId: id,
        outputPath,
        fps: Math.min(60, Math.max(1, Math.round(fps) || 30)),
        appendSeconds: Math.max(0, Number(appendSeconds) || 0),
        volumes: volumesParam(settings),
        ffmpegPath,
        chromeCacheDir: path.join(app.getPath('userData'), 'renderer'),
        signal: abort.signal,
        onStatus: (status) => send('recording-status', status),
        log: (message, details) => console.log(message, details ?? ''),
      });
      send('recording-finished', outputPath);
    } catch (error) {
      if (error instanceof CancelledError || abort.signal.aborted) {
        send('recording-cancelled');
      } else {
        console.error('Recording failed:', error);
        send('recording-failed', error?.message || String(error));
      }
    }
  };
  current = { abort, done: run().finally(() => (current = undefined)) };
}

/** Cancels the running recording; nothing is saved. */
export const stopRecording = () => current?.abort.abort();

export const showInFolder = (filePath) => shell.showItemInFolder(filePath);

/** Lets a running recording end Chrome and FFmpeg and remove its files before the app quits. */
export function setupRecorderLifecycle() {
  void removeStaleWorkDirectories();
  let quitting = false;
  app.on('before-quit', (event) => {
    if (!current || quitting) return;
    event.preventDefault();
    quitting = true;
    current.abort.abort();
    current.done.finally(() => app.quit());
  });
}
