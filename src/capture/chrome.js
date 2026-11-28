// The headless Chrome that renders scenes (chrome-headless-shell, Chrome for Testing). Electron's
// own Chromium can't be driven frame by frame, so this build is downloaded once, on first use,
// into the app's data folder. Same build as the server recorder: its frame-by-frame behaviour
// (and the compositor workarounds in page-scripts.js) were verified on it.
import { Browser, computeExecutablePath, detectBrowserPlatform, install } from '@puppeteer/browsers';
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const CHROME_BUILD = '128.0.6613.119';

const installedMarker = (cacheDir) => path.join(cacheDir, `chrome-headless-shell-${CHROME_BUILD}.installed`);

/**
 * Returns the path of chrome-headless-shell, downloading it first if needed.
 * @param {{ cacheDir: string, onProgress?: (fraction: number) => void }} o
 */
export async function ensureChrome({ cacheDir, onProgress }) {
  const platform = detectBrowserPlatform();
  if (!platform) throw new Error(`Recording isn't supported on ${process.platform} (${process.arch})`);
  const options = { browser: Browser.CHROMEHEADLESSSHELL, buildId: CHROME_BUILD, cacheDir, platform };
  const executablePath = computeExecutablePath(options);
  if (existsSync(installedMarker(cacheDir)) && existsSync(executablePath)) return executablePath;

  // A download or unzip that was interrupted leaves a partial folder: start over.
  await rm(path.join(cacheDir, Browser.CHROMEHEADLESSSHELL), { recursive: true, force: true, maxRetries: 5 });
  await rm(installedMarker(cacheDir), { force: true });
  const installed = await install({
    ...options,
    downloadProgressCallback: (done, total) => total && onProgress?.(done / total),
  });
  if (!existsSync(installed.executablePath)) throw new Error('The Chrome download is incomplete');
  await writeFile(installedMarker(cacheDir), new Date().toISOString());
  return installed.executablePath;
}
