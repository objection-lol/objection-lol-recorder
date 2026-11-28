// Records a scene without the app, with the same code the app uses (for testing):
//   node scripts/record.mjs <objection id> <output.mp4> [fps] [append seconds]
// Chrome is kept in .chrome/ in the repository; FFmpeg comes from ffmpeg-static.
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { recordScene } from '../src/capture/record.js';

const [id, output, fps = '30', appendSeconds = '0'] = process.argv.slice(2);
if (!id || !output) {
  console.error('Usage: node scripts/record.mjs <objection id> <output.mp4> [fps] [append seconds]');
  process.exit(2);
}

await mkdir(path.dirname(path.resolve(output)), { recursive: true });

const abort = new AbortController();
process.once('SIGINT', () => abort.abort());
let lastPhase;
const started = performance.now();
const result = await recordScene({
  objectionId: Number(id),
  outputPath: path.resolve(output),
  fps: Number(fps),
  appendSeconds: Number(appendSeconds),
  volumes: process.env.VOLUMES,
  ffmpegPath: createRequire(import.meta.url)('ffmpeg-static'),
  chromeCacheDir: path.resolve('.chrome'),
  websiteUrl: process.env.WEBSITE_URL,
  signal: abort.signal,
  onStatus: (s) => {
    if (s.phase !== lastPhase) console.log(`${((performance.now() - started) / 1000).toFixed(1)} s: ${s.phase}`);
    lastPhase = s.phase;
  },
  log: (message, details) => console.log(message, JSON.stringify(details)),
});
console.log(
  `Saved ${output}: ${(result.videoMs / 1000).toFixed(1)} s of video in ${((performance.now() - started) / 1000).toFixed(1)} s`
);
