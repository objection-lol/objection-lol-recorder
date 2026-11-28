// Records a scene through the running app, as the Record button does after the save dialog:
//   node .github/scripts/drive-app.mjs <objection id> <output.mp4>
// The app must be running with --remote-debugging-port=9333. Prints each recording phase and exits
// non-zero if the recording fails or doesn't finish within 10 minutes.
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const [id, output] = process.argv.slice(2);

const connect = async () => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await puppeteer.connect({ browserURL: 'http://127.0.0.1:9333', defaultViewport: null });
    } catch (error) {
      if (attempt >= 60) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
};
const browser = await connect();
let page;
for (let attempt = 0; !page; attempt++) {
  page = (await browser.pages()).find((p) => p.url().includes('index.html') || p.url().includes('main_window'));
  if (!page) {
    if (attempt >= 60) throw new Error(`No app window; pages: ${(await browser.pages()).map((p) => p.url())}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
await page.waitForFunction(() => window.electronAPI, { timeout: 60_000 });

await page.evaluate(
  (id, output) => {
    window.__events = [];
    window.electronAPI.onRecordingStatus((s) => window.__events.push(['status', s.phase]));
    window.electronAPI.onRecordingFinished((p) => window.__events.push(['finished', p]));
    window.electronAPI.onRecordingFailed((m) => window.__events.push(['failed', m]));
    window.electronAPI.onRecordingCancelled(() => window.__events.push(['cancelled']));
    window.electronAPI.loadObjectionRecord({ id: Number(id), fps: 30, appendSeconds: 0, outputPath: output });
  },
  id,
  path.resolve(output)
);

const started = Date.now();
let lastPhase;
for (;;) {
  const events = await page.evaluate(() => window.__events);
  const phase = events.filter(([kind]) => kind === 'status').at(-1)?.[1];
  if (phase && phase !== lastPhase) console.log(`${((Date.now() - started) / 1000).toFixed(1)} s: ${phase}`);
  lastPhase = phase;
  const end = events.find(([kind]) => kind !== 'status');
  if (end) {
    console.log(`${((Date.now() - started) / 1000).toFixed(1)} s: ${end.join(' ')}`);
    browser.disconnect();
    process.exit(end[0] === 'finished' ? 0 : 1);
  }
  if (Date.now() - started > 10 * 60_000) {
    console.log('Recording did not finish within 10 minutes');
    process.exit(1);
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}
