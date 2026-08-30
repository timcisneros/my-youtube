import { operationalEnvironment } from './runtime-config.js';
/**
 * WebSocket transport for extraction events. Both WebSocket and SSE consume
 * the same cross-worker task-event topic.
 *
 * Attach to HTTP server: import('./lib/ws-status.js').then(m => m.attach(server))
 */
import { rawRequestClientIp } from './client-ip.js';
import { acquireStatusConnection } from './status-connection-limiter.js';
import { getLatestTaskEvent, subscribeTaskEvents } from './task-events.js';
import {
  accessAssertionFromHeaders,
  getConfiguredCloudflareAccessVerifier,
  isCloudflareTunnelProfile,
} from './cloudflare-access.js';

let wss = null;
const connectionCleanups = new Set<() => void>();
const STATUS_CONNECTION_MAX_AGE_MS = Math.max(10_000, Number(operationalEnvironment.STATUS_CONNECTION_MAX_AGE_MS) || 45_000);
const STATUS_WS_MAX_BUFFERED_BYTES = Math.max(16 * 1024, Number(operationalEnvironment.STATUS_WS_MAX_BUFFERED_BYTES) || 256 * 1024);

function sendStatus(ws, data): boolean {
  try {
    if (ws.bufferedAmount > STATUS_WS_MAX_BUFFERED_BYTES) {
      ws.close(1013, 'Status client is too slow');
      return false;
    }
    if (ws.readyState !== 1) return false; // 1 = OPEN
    ws.send(typeof data === 'string' ? data : JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

async function attach(server) {
  try {
    const { WebSocketServer } = await import('ws');
    const accessVerifier = isCloudflareTunnelProfile()
      ? getConfiguredCloudflareAccessVerifier()
      : null;
    wss = new WebSocketServer({
      server,
      path: '/ws/status',
      ...(accessVerifier ? {
        verifyClient(info, done) {
          const assertion = accessAssertionFromHeaders(info.req.headers);
          if (!assertion) {
            done(false, 403, 'Cloudflare Access authorization required');
            return;
          }
          void accessVerifier(assertion).then(
            () => done(true),
            () => done(false, 403, 'Invalid Cloudflare Access authorization'),
          );
        },
      } : {}),
    });

    wss.on('connection', (ws, req) => {
      const url = new URL(req.url, 'http://localhost');
      const videoId = url.searchParams.get('v');
      if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
        ws.close(1008, 'Invalid video ID');
        return;
      }
      const releaseConnection = acquireStatusConnection(rawRequestClientIp(req), 'websocket');
      if (!releaseConnection) {
        ws.close(1013, 'Status connection capacity reached');
        return;
      }

      let unsubscribeTaskEvents = () => {};
      const maxAgeTimer = setTimeout(() => {
        try { ws.terminate(); } catch { ws.close(1001, 'Status connection expired'); }
      }, STATUS_CONNECTION_MAX_AGE_MS);
      maxAgeTimer.unref?.();
      let cleanedUp = false;
      const cleanupConnection = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        connectionCleanups.delete(cleanupConnection);
        clearTimeout(maxAgeTimer);
        unsubscribeTaskEvents();
        releaseConnection();
      };
      connectionCleanups.add(cleanupConnection);
      ws.on('close', cleanupConnection);
      ws.on('error', cleanupConnection);
      void subscribeTaskEvents(`extraction-progress:${videoId}`, event => {
        if (event.status === 'progress') {
          sendStatus(ws, event.data || {});
        } else if (event.status === 'complete') {
          sendStatus(ws, { done: true });
        }
      }).then(async unsubscribe => {
        if (cleanedUp) {
          unsubscribe();
          return;
        }
        unsubscribeTaskEvents = unsubscribe;
        const latest = await getLatestTaskEvent(`extraction-progress:${videoId}`);
        if (!latest || Date.now() - latest.occurredAt > STATUS_CONNECTION_MAX_AGE_MS) return;
        if (latest.status === 'progress') {
          sendStatus(ws, latest.data || {});
        }
      }).catch(() => {});
    });

    console.log('[ws-status] WebSocket server attached at /ws/status');
    return true;
  } catch (err) {
    console.warn('[ws-status] WebSocket unavailable (install ws package):', err.message);
    return false;
  }
}

function isAvailable() { return wss !== null; }

function closeAll() {
  if (!wss) return;
  for (const cleanup of [...connectionCleanups]) cleanup();
  for (const client of wss.clients) {
    try { client.close(1001, 'Server shutting down'); } catch {}
  }
  wss.close();
  wss = null;
  connectionCleanups.clear();
}

export { attach, isAvailable, closeAll };
