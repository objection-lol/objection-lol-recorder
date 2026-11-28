// Checks a recorded MP4 and reports it as GitHub annotations and in the job summary:
//   node .github/scripts/check-video.mjs <video.mp4> <label>
// Fails when there is no H.264 video or AAC sound, the video is shorter than 2 s, or the sound is
// silent. Also saves a frame from the middle as <video>.png.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');
const [file, label = file] = process.argv.slice(2);

const fail = (message) => {
  console.log(`::error title=${label}::${message}`);
  process.exit(1);
};
if (!existsSync(file)) fail(`no video at ${file}`);

console.log('test');

const info = spawnSync(ffmpeg, ['-hide_banner', '-i', file], { encoding: 'utf8' }).stderr;
const duration = (() => {
  const [, h, m, s] = info.match(/Duration: (\d+):(\d+):([\d.]+)/) ?? [];
  return h === undefined ? 0 : +h * 3600 + +m * 60 + +s;
})();
const video = info.match(/Video: (h264[^\n]*)/)?.[1];
const audio = info.match(/Audio: (aac[^\n]*)/)?.[1];
const volume = spawnSync(
  ffmpeg,
  ['-hide_banner', '-i', file, '-map', '0:a', '-af', 'volumedetect', '-f', 'null', '-'],
  {
    encoding: 'utf8',
  }
).stderr;
const meanDb = Number(volume.match(/mean_volume: (-?[\d.]+) dB/)?.[1] ?? -Infinity);
execFileSync(ffmpeg, ['-v', 'error', '-ss', String(duration / 2), '-i', file, '-frames:v', '1', '-y', `${file}.png`]);

const summary = [
  `### ${label}`,
  `- ${duration.toFixed(1)} s, ${(statSync(file).size / 1e6).toFixed(1)} MB`,
  `- video: ${video ?? 'missing'}`,
  `- sound: ${audio ?? 'missing'}, mean volume ${meanDb} dB`,
  '',
].join('\n');
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');

if (!video) fail('no H.264 video stream');
if (!audio) fail('no AAC sound stream');
if (duration < 2) fail(`video is only ${duration} s long`);
if (!(meanDb > -60)) fail(`sound is silent (mean volume ${meanDb} dB)`);
const size = video.match(/\b(\d{2,5}x\d{2,5})\b/)?.[1];
const fps = video.match(/([\d.]+) fps/)?.[1];
console.log(
  `::notice title=${label}::${duration.toFixed(1)} s, H.264 ${size} at ${fps} fps, AAC sound at ${meanDb} dB mean`
);
