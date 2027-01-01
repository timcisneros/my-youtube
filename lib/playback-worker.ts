import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { operationalEnvironment, runtimeConfig } from './runtime-config.js';
import { YTDLP_BIN, ytdlpArgs, ytdlpBaseArgs, withYtdlpCookieSnapshot } from '../ytdlp.js';
import { pauseForVerification } from './playback-availability.js';

type Worker = ChildProcessByStdio<Writable, Readable, null>;
const MAX_BYTES = 4 * 1024 * 1024;

// The existing extraction semaphore owns admission. There is intentionally no
// second queue here. If this helper is unavailable the CLI remains authoritative.
class PlaybackWorker {
  private child: Worker | null = null;
  private pending: ((data: Buffer | null) => void) | null = null;

  constructor(private command: string, private args: string[]) {}

  start() {
    if (this.child) return;
    const child = spawn(this.command, this.args, {
      detached: true,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME,
        MY_YOUTUBE_YTDLP_MANAGED_PGROUP: '1', MY_YOUTUBE_PLAYBACK_WORKER: '1',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.child = child;
    const failed = () => { if (this.child === child) this.stop(); };
    child.once('error', failed);
    child.once('exit', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    child.stdout.once('end', failed);
    let chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      size += chunk.length;
      const end = chunk.indexOf(10);
      if (!this.pending || size > MAX_BYTES || (end !== -1 && end !== chunk.length - 1)) return failed();
      chunks.push(chunk);
      if (end === -1) return;
      const data = Buffer.concat(chunks, size);
      if (data.equals(Buffer.from('"verification"\n'))) pauseForVerification('configured');
      chunks = [];
      size = 0;
      this.pending(data[0] === 123 ? data : null);
    });
  }

  // Optional deployment check. Exercise the real interpreter and discard
  // the manifest metadata before the new server starts accepting viewers.
  async prepare(videoId: string, args: string[]) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !args.includes('--cookies')) return false;
    return withYtdlpCookieSnapshot(args, async snapshot => Boolean(await this.extract(
      videoId, snapshot[snapshot.indexOf('--cookies') + 1], 25_000,
    )));
  }

  stop() {
    const child = this.child;
    this.child = null;
    // Abort the whole process group including any running JS subprocess.
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
    this.pending?.(null);
  }

  extract(id: string, cookies: string, timeoutMs: number, signal?: AbortSignal, renew = false): Promise<Buffer | null> {
    if (this.pending || signal?.aborted || timeoutMs <= 0) return Promise.resolve(null);
    this.start();
    return new Promise(resolve => {
      const abort = () => this.stop();
      const timer = setTimeout(abort, timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending = data => {
        this.pending = null;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(data);
      };
      this.child!.stdin.write(JSON.stringify(renew ? [id, cookies, 'renew'] : [id, cookies]) + '\n');
    });
  }
}

const playbackWorker = operationalEnvironment.YTDLP_PLAYBACK_WORKER === '1'
  && runtimeConfig.streaming.extractionConcurrency === 1
  && YTDLP_BIN === 'yt-dlp' && process.platform === 'linux'
  ? new PlaybackWorker(YTDLP_BIN, ytdlpBaseArgs()) : null;

async function startPlaybackWorker() {
  if (!playbackWorker) return;
  playbackWorker.start();
  const videoId = operationalEnvironment.YTDLP_WARMUP_VIDEO;
  if (!videoId) return;
  const ready = await playbackWorker.prepare(videoId, ytdlpArgs()).catch(() => false);
  if (ready) console.log('[playback] Startup format check passed');
  else console.warn('[playback] Startup format check unavailable, continuing with normal recovery');
}

export { PlaybackWorker, playbackWorker, startPlaybackWorker };
