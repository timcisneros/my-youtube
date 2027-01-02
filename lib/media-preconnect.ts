import type { Socket } from 'node:net';
import { buildConnector } from 'undici';
import { incrementMetric } from './performance-metrics.js';

type Dial = (hostname: string, signal: AbortSignal) => Promise<Socket>;
type Spare = {
  controller: AbortController;
  ready: Promise<Socket | null>;
  socket?: Socket;
  claimed?: boolean;
  expire: NodeJS.Timeout;
  expiresAt: number;
  hardLimit: number;
};

export function mediaOrigin(value: string) {
  const url = URL.parse(value);
  if (url?.protocol === 'https:' && !url.port && !url.username && !url.password
    && /^([a-z0-9-]+\.)+googlevideo\.com$/.test(url.hostname)) return url.origin;
}

// Only open a TLS connection. No paths, signed parameters or cookies are
// sent before a normal media request claims this exact origin.
const dialTLS = buildConnector({ timeout: 2500 });
export function connectMediaTLS(hostname: string, signal: AbortSignal, tunnel?: Socket) {
  return new Promise<Socket>((resolve, reject) => {
    const socket = dialTLS({
      host: hostname, hostname, servername: hostname, protocol: 'https:', port: '443', httpSocket: tunnel,
    }, (error, connected) => {
      signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(connected);
    }) as unknown as Socket;
    const abort = () => socket.destroy(new Error('preconnect-cancelled'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

class MediaConnections {
  private readonly pending = new Map<string, Spare>();

  prepare(origin: string, dial: Dial, signal?: AbortSignal, neededInMs = 0) {
    if (signal?.aborted || mediaOrigin(origin) !== origin) return;
    const now = performance.now();
    const existing = this.pending.get(origin);
    if (existing) {
      // A second, timed hint can arrive just before the first socket would
      // expire. Keep that socket through eligibility and a scheduling margin.
      const until = Math.min(existing.hardLimit, now + neededInMs + 1000);
      if (!existing.claimed && neededInMs > 0 && until > existing.expiresAt) {
        clearTimeout(existing.expire);
        existing.expiresAt = until;
        existing.expire = setTimeout(() => existing.controller.abort(), until - now).unref();
        incrementMetric('playback_preconnect_total', { result: 'extended' });
      }
      return;
    }
    if (this.pending.size >= 2) return;
    const controller = new AbortController();
    const entry: Spare = {
      controller, ready: Promise.resolve(null), expiresAt: now + 4000, hardLimit: now + 6000,
      expire: setTimeout(() => controller.abort(), 4000).unref(),
    };
    const cancel = () => controller.abort();
    const release = () => {
      clearTimeout(entry.expire);
      if (this.pending.get(origin) === entry) this.pending.delete(origin);
      signal?.removeEventListener('abort', cancel);
    };
    this.pending.set(origin, entry);
    signal?.addEventListener('abort', cancel, { once: true });
    controller.signal.addEventListener('abort', () => {
      release();
      entry.socket?.destroy();
    }, { once: true });
    entry.ready = dial(new URL(origin).hostname, controller.signal).then(socket => {
      if (controller.signal.aborted || socket.destroyed) {
        socket.destroy();
        release();
        return null;
      }
      entry.socket = socket;
      socket.once('close', release);
      incrementMetric('playback_preconnect_total', { result: 'ready' });
      return socket;
    }).catch(() => {
      release();
      incrementMetric('playback_preconnect_total', { result: controller.signal.aborted ? 'cancelled' : 'failed' });
      return null;
    });
    return entry.ready.then(Boolean);
  }

  connector(connect: buildConnector.connector): buildConnector.connector {
    return (params, done) => {
      const origin = 'https://' + params.hostname;
      const entry = params.protocol === 'https:' && (!params.port || params.port === '443')
        && (!params.servername || params.servername === params.hostname) && this.pending.get(origin);
      if (!entry || entry.claimed) return connect(params, done);
      entry.claimed = true;
      // A failed or slow speculative connection must leave enough of the
      // real probe's deadline for a normal connection through the same route.
      let timer: NodeJS.Timeout;
      const limit = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 150); });
      void Promise.race([entry.ready, limit]).then(socket => {
        clearTimeout(timer);
        if (!socket || socket.destroyed || !socket.writable || !socket.readable) {
          entry.controller.abort();
          return connect(params, done);
        }
        entry.socket = undefined;
        entry.controller.abort();
        incrementMetric('playback_preconnect_total', { result: 'used' });
        done(null, socket);
      });
    };
  }

  close() {
    for (const entry of this.pending.values()) entry.controller.abort();
  }
}

export const mediaConnections = new MediaConnections();
