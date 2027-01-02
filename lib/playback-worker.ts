import { recordLookupStage } from './startup-timing.js';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { operationalEnvironment, runtimeConfig } from './runtime-config.js';
import { YTDLP_BIN, ytdlpArgs, ytdlpBaseArgs, withYtdlpCookieSnapshot } from '../ytdlp.js';
import { pauseForVerification, verificationDeadline } from './playback-availability.js';
import { prepareMediaConnection } from './bounded-fetch.js';
import { incrementMetric } from './performance-metrics.js';
import { mediaOrigin } from './media-preconnect.js';
import { preparationCapacity } from './playback-capacity.js';
import { warmupRecovery } from './playback-warmup.js';

type Worker = ChildProcessByStdio<Writable, Readable, null>;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_HINT_BYTES = 96 * 1024;
type Track = { url: string; ext: string; format_id: string; protocol?: string };
type Media = { duration: number; live_status: 'not_live' | 'was_live' };
export type TrackListener = (tracks: Track[], media?: Media) => void | Promise<boolean>;

function validMedia(media, tracks) {
  return media && (media.live_status === 'not_live' || media.live_status === 'was_live')
    && Number.isSafeInteger(media.duration) && media.duration > 0
    && new Set(tracks.map(t => t.format_id)).size === tracks.length
    && tracks.every(t => /^\d+(?:-[a-zA-Z0-9_-]+)?$/.test(t.format_id)
      && !t.has_drm && t.protocol === 'https' && Number.isFinite(t.tbr) && t.tbr > 0
      && (t.ext === 'mp4' ? Number.isSafeInteger(t.height) && t.height > 0 : true)
      && [t.width, t.asr].every(value => value == null || Number.isSafeInteger(value)));
}

function validHint(track, allowDeferred: boolean, now: number) {
  if (typeof track?.url !== 'string' || typeof track.format_id !== 'string') return false;
  if (!mediaOrigin(track.url) || track.has_drm) return false;
  if (track.available_at != null && (!Number.isFinite(track.available_at)
    || (track.available_at > now && (!allowDeferred || track.ext !== 'mp4' || track.available_at > now + 15)))) return false;
  return (track.ext === 'mp4' && track.acodec === 'none' && /^avc1/.test(track.vcodec))
    || (track.ext === 'm4a' && track.vcodec === 'none' && /^mp4a/.test(track.acodec));
}

// The existing extraction semaphore owns admission. There is intentionally no
// second queue here. If this helper is unavailable the CLI remains authoritative.
class PlaybackWorker {
  private child: Worker | null = null;
  private browsingUntil = 0;
  private nextWarmStart = 0;
  private pending: ((data: Buffer | null) => void) | null = null;
  private hint: ((data: Buffer) => void) | null = null;

  constructor(private command: string, private args: string[]) {}

  // A cancelled prediction or a crashed helper can leave the next tap paying
  // for Python imports and compilation. Start only the existing worker, with
  // no video ID or cookie snapshot, during a short period of actual browsing.
  async warmForBrowsing(active: boolean, capacity = preparationCapacity) {
    const now = performance.now();
    if (active) this.browsingUntil = now + 45_000;
    if (this.child || now >= this.browsingUntil || now < this.nextWarmStart || verificationDeadline()) return;
    this.nextWarmStart = now + 5000;
    if (await capacity() !== 12_000 || this.child || verificationDeadline()
      || existsSync('/tmp/my-youtube-standby')) return;
    this.nextWarmStart = now + 30_000;
    this.start();
    incrementMetric('playback_browse_warm_starts_total');
  }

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
      // One origin list, one partial per kind and one selection can precede
      // the authoritative object. A pipe read can split or combine frames.
      while (chunk.length) {
        const end = chunk.indexOf(10);
        const part = end < 0 ? chunk : chunk.subarray(0, end + 1);
        size += part.length;
        if (!this.pending || size > MAX_BYTES) return failed();
        chunks.push(part);
        if (end < 0) return;
        const data = chunks.length === 1 ? part : Buffer.concat(chunks, size);
        chunks = [];
        size = 0;
        chunk = chunk.subarray(end + 1);
        if (data[0] === 91) {
          if (!this.hint || data.length > MAX_HINT_BYTES) return failed();
          try { this.hint(data); } catch { return failed(); }
          continue;
        }
        if (chunk.length) return failed();
        if (data.equals(Buffer.from('"verification"\n'))) pauseForVerification('configured');
        this.pending(data[0] === 123 ? data : null);
      }
    });
  }

  // Never reuse the cookie snapshot for validation or subsequent requests.
  async prepare(videoId: string, args: string[], validate?: (id: string, data: Buffer) => Promise<boolean>,
    signal?: AbortSignal) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !args.includes('--cookies')) return false;
    const data = await withYtdlpCookieSnapshot(args, snapshot => this.extract(
      videoId, snapshot[snapshot.indexOf('--cookies') + 1], 25_000, signal,
    ));
    if (!data || signal?.aborted || verificationDeadline()) return false;
    return validate ? validate(videoId, data) : true;
  }

  retireIfIdle() {
    if (this.pending || !this.child) return false;
    this.stop();
    return true;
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

  extract(id: string, cookies: string, timeoutMs: number, signal?: AbortSignal, renew = false,
    onTracks?: TrackListener): Promise<Buffer | null> {
    if (this.pending || signal?.aborted || timeoutMs <= 0) return Promise.resolve(null);
    const cold = !this.child;
    const before = performance.now();
    this.start();
    return new Promise<Buffer | null>(resolve => {
      const abort = () => this.stop();
      const timer = setTimeout(abort, timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending = data => {
        this.pending = null;
        this.hint = null;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(data);
      };
      const request = renew ? [id, cookies, 'renew'] : [id, cookies];
      if (onTracks) {
        request.push('tracks');
        const partials = new Set<string>();
        let originsReceived = false;
        this.hint = data => {
          const [kind, video, tracks, media] = JSON.parse(data.toString('utf8'));
          if (kind === 'origins') {
            if (originsReceived) throw new Error('Unexpected duplicate origins');
            originsReceived = true;
            if (video === id && Array.isArray(tracks) && tracks.length <= 2 && !verificationDeadline()) {
              for (const origin of tracks) {
                if (typeof origin === 'string' && mediaOrigin(origin) === origin) {
                  void prepareMediaConnection(origin, signal);
                }
              }
            }
            return;
          }
          const partial = kind === 'partial';
          if (!partial) this.hint = null;
          if (partial && (partials.size >= 2 || !Array.isArray(tracks) || tracks.length !== 1
            || partials.has(tracks[0]?.ext))) {
            throw new Error('Unexpected partial track');
          }
          if (partial) partials.add(tracks[0]?.ext);
          const now = Date.now() / 1000;
          const bounded = Array.isArray(tracks) && tracks.length <= 32;
          const publishable = !partial && bounded && tracks.every(Boolean) && validMedia(media, tracks);
          const allowDeferred = publishable
            && tracks.some(t => t.ext === 'mp4' && (t.available_at || 0) <= now)
            && tracks.some(t => t.ext === 'm4a' && (t.available_at || 0) <= now);
          if ((partial || kind === 'tracks') && video === id && bounded
              && tracks.every(track => validHint(track, allowDeferred, now))) {
            // Three-element messages are speculative, including all messages
            // from older workers. Only the complete VOD list carries duration.
            if (!partial) incrementMetric('playback_selection_total', { result: publishable ? 'complete' : 'provisional' });
            void Promise.resolve(onTracks(tracks, publishable
              ? { duration: media.duration, live_status: media.live_status } : undefined)).catch(() => {});
          } else incrementMetric('playback_selection_total', { result: 'invalid' });
        };
      }
      this.child!.stdin.write(JSON.stringify(request) + '\n');
    }).finally(() => recordLookupStage(cold ? 'coldPipe' : 'warmPipe', performance.now() - before));
  }
}

const playbackWorker = operationalEnvironment.YTDLP_PLAYBACK_WORKER === '1'
  && runtimeConfig.streaming.extractionConcurrency === 1
  && YTDLP_BIN === 'yt-dlp' && process.platform === 'linux'
  ? new PlaybackWorker(YTDLP_BIN, ytdlpBaseArgs()) : null;

async function startPlaybackWorker() {
  if (!playbackWorker) return;
  const deployed = runtimeConfig.environment.production && runtimeConfig.environment.releaseSha;
  const standby = () => deployed && existsSync('/tmp/my-youtube-standby');
  if (deployed) {
    // The marker is local to this container. Check again after busy work
    // finishes. A late request can still start the helper immediately.
    setInterval(() => {
      if (standby()) {
        warmupRecovery.stop();
        playbackWorker.retireIfIdle();
      } else void playbackWorker.warmForBrowsing(false).catch(() => {});
    }, 15_000).unref();
    if (standby()) return;
  }
  playbackWorker.start();
  const videoId = operationalEnvironment.YTDLP_WARMUP_VIDEO;
  if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return;
  const { warmPlayback, preparationIdle } = await import('../routes/stream/mpd.js');
  const { withYtdlpSlot } = await import('../routes/stream/shared.js');
  const prepare = (signal?: AbortSignal) => playbackWorker.prepare(videoId, ytdlpArgs(),
    (id, data) => warmPlayback(id, data, signal), signal);
  const ready = await prepare().catch(() => false);
  if (ready) {
    console.log('[playback] Startup playback check passed');
    return;
  }
  console.warn('[playback] Startup playback check unavailable, continuing with normal recovery');
  incrementMetric('playback_startup_warmup_failures_total');
  if (!ytdlpArgs().includes('--cookies') || verificationDeadline()) return;
  warmupRecovery.schedule(async () => Boolean(await preparationCapacity()) && !standby() && preparationIdle(),
    signal => withYtdlpSlot(() => prepare(signal), { signal, priority: 'background', queueTimeoutMs: 25 }));
}

export { PlaybackWorker, playbackWorker, startPlaybackWorker };
