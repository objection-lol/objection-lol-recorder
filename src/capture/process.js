// Child processes (FFmpeg, Chrome) owned by one recording, and how to end them.
import { spawn } from 'node:child_process';

const KILL_TIMEOUT_MS = 5_000;
const OUTPUT_LIMIT = 64 * 1024;

/**
 * Rejects when the promise doesn't settle within `timeout` ms.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeout
 * @param {string} description
 * @returns {Promise<T>}
 */
export const withTimeout = async (promise, timeout, description) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${description} timed out after ${timeout} ms`)), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** @param {import('node:child_process').ChildProcess} child */
export const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;

/**
 * Ends a process and its children (never other processes with the same name).
 * @param {import('node:child_process').ChildProcess} child
 */
export const killProcessTree = async (child) => {
  if (!child.pid || hasExited(child)) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    try {
      await withTimeout(
        new Promise((resolve, reject) => {
          killer.once('error', reject);
          killer.once('close', (code) => {
            if (code === 0 || hasExited(child)) resolve();
            else reject(new Error(`taskkill failed for PID ${child.pid} (code ${code})`));
          });
        }),
        KILL_TIMEOUT_MS,
        'Killing process tree'
      );
    } finally {
      if (!hasExited(killer)) killer.kill();
    }
  } else {
    // Puppeteer starts Chrome detached on POSIX, so it leads its own process group: kill the group
    // (renderers, GPU and zygote processes too). Other children aren't group leaders; the group kill
    // then fails with ESRCH and only the child itself is killed.
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
};

export class ManagedProcess {
  /**
   * @param {string} executable
   * @param {string[]} args
   * @param {string} name
   * @param {{ binaryStdout?: boolean }} [options] binaryStdout: keep stdout as raw bytes (stdoutBuffer())
   */
  constructor(executable, args, name, options = {}) {
    this.name = name;
    this.stdout = '';
    this.stderr = '';
    this.stdoutChunks = [];
    this.settled = false;
    this.stopping = undefined;
    this.child = spawn(executable, args, { windowsHide: true });
    this.child.stdout?.on('data', (data) => {
      if (options.binaryStdout) this.stdoutChunks.push(data);
      else this.stdout = (this.stdout + data.toString()).slice(-OUTPUT_LIMIT);
    });
    this.child.stderr?.on('data', (data) => {
      this.stderr = (this.stderr + data.toString()).slice(-OUTPUT_LIMIT);
    });
    // EPIPE / write-after-end must not crash the app if FFmpeg exits while frames are still being written.
    this.child.stdin?.on('error', () => {});
    /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
    this.completion = new Promise((resolve, reject) => {
      this.child.once('error', (error) => {
        this.settled = true;
        reject(error);
      });
      this.child.once('close', (code, signal) => {
        this.settled = true;
        resolve({ code, signal });
      });
    });
    // A process can fail before its caller starts awaiting completion.
    void this.completion.catch(() => {});
  }

  stdoutBuffer() {
    return Buffer.concat(this.stdoutChunks);
  }

  exitError(result) {
    return new Error(`${this.name} exited (code ${result.code}, signal ${result.signal}).\n${this.stderr}`);
  }

  async waitForSuccess(timeout) {
    const result = await withTimeout(this.completion, timeout, this.name);
    if (result.code !== 0) throw this.exitError(result);
  }

  // Cached: a second cleanup must not wait for an exit event that has already fired.
  stop() {
    return (this.stopping ??= this.stopOnce());
  }

  async stopOnce() {
    if (this.settled) return;
    await killProcessTree(this.child);
    await withTimeout(this.completion, KILL_TIMEOUT_MS, `${this.name} forced shutdown`);
  }
}
