import { app } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';

const binary = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';

/**
 * FFmpeg (ffmpeg-static), shipped in the app's resources folder in packaged builds. Falls back to an
 * FFmpeg on PATH if the bundled one is missing.
 */
const resolveFfmpeg = () => {
  if (!app.isPackaged) return require('ffmpeg-static');
  const bundled = path.join(process.resourcesPath, binary);
  return existsSync(bundled) ? bundled : binary;
};

export const ffmpegPath = resolveFfmpeg();
