/**
 * Fetch with separate response-header and renewable response-body idle
 * deadlines. Native fetch resolves as soon as headers arrive, which otherwise
 * lets a stalled JSON/image body pin a request indefinitely.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Socket } from 'node:net';
import { Client, Pool, fetch as undiciFetch, ProxyAgent, type buildConnector, type Dispatcher, type RequestInit as UndiciRequestInit } from 'undici';
import { incrementMetric, observeMetric } from './performance-metrics.js';
import { runtimeConfig } from './runtime-config.js';
import { parseJsonBuffer } from './upstream-parser.js';
import { isYouTubeUpstream } from './youtube-upstream.js';
import { connectMediaTLS, mediaConnections } from './media-preconnect.js';

interface BoundedFetchOptions {
  headerTimeoutMs?: number;
  bodyIdleMs?: number;
}

interface TransientRetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
}

// Each CONNECT is independent, even when four formats use the same origin.
// Only the private relay sees DNS/TCP. The web process negotiates TLS and
// may send many requests over the resulting connection.
const dialing = new AsyncLocalStorage<{ host: string; established?: number }>();
let relay: Dispatcher;
function relayTime(host: string, stage: string, elapsed: number) {
  observeMetric('upstream_relay_stage_ms', elapsed, { host, stage });
}

const youtubeProxy = runtimeConfig.streaming.youtubeProxyUrl
  ? new ProxyAgent({
      uri: runtimeConfig.streaming.youtubeProxyUrl,
      connections: runtimeConfig.streaming.originConnections,
      // Keep tunnels through the gap between preparation and playback,
      // retiring idle connections before the relay's 60 second limit.
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 50_000,
      clientFactory(origin, options) {
        relay = new Pool(origin, options).compose(dispatch => (params, handler) => {
          const attempt = dialing.getStore();
          const upgrade = handler.onRequestUpgrade;
          if (attempt && upgrade) handler.onRequestUpgrade = function (controller, status, headers, socket) {
            if (status === 200) {
              attempt.established = performance.now();
              const timing = headers?.['server-timing'];
              const match = typeof timing === 'string' && /^dns;dur=(\d+\.\d+), tcp;dur=(\d+\.\d+)$/.exec(timing);
              if (match) {
                relayTime(attempt.host, 'dns', Number(match[1]));
                relayTime(attempt.host, 'tcp', Number(match[2]));
              }
            }
            upgrade.call(this, controller, status, headers, socket);
          };
          return dispatch(params, handler);
        });
        return relay;
      },
      factory(origin, options) {
        const opts = options as Pool.Options;
        const connect = opts.connect as buildConnector.connector;
        const host = upstreamHostLabel(new URL(origin).hostname);
        const timed: buildConnector.connector = (params, done) => {
          const attempt = { host, established: 0 };
          dialing.run(attempt, () => connect(params, (...args) => {
            if (!args[0] && attempt.established) relayTime(host, 'tls', performance.now() - attempt.established);
            done(...args);
          }));
        };
        const connector = mediaConnections.connector(timed);
        return opts.connections === 1 ? new Client(origin, { ...opts, connect: connector })
          : new Pool(origin, { ...opts, connect: connector });
      },
    }).compose(dispatch => (options, handler) => {
      // Check each origin, including redirects, before opening a tunnel.
      if (!options.origin || !isYouTubeUpstream(new URL(options.origin))) {
        throw new Error('Redirect outside YouTube upstream origins');
      }
      const host = upstreamHostLabel(new URL(options.origin).hostname);
      const start = handler.onRequestStart, headers = handler.onResponseStart;
      let sent = 0;
      handler.onRequestStart = function (...args) {
        sent = performance.now();
        start?.apply(this, args);
      };
      handler.onResponseStart = function (...args) {
        if (sent && args[1] >= 200) relayTime(host, 'response', performance.now() - sent);
        headers?.apply(this, args);
      };
      return dispatch(options, handler);
    })
  : null;

async function openMediaConnection(hostname: string, signal: AbortSignal) {
  if (!youtubeProxy) return connectMediaTLS(hostname, signal);
  const attempt = { host: 'youtube_media', established: 0 };
  const { socket, statusCode } = await dialing.run(attempt, () => relay.connect({
    origin: runtimeConfig.streaming.youtubeProxyUrl, path: hostname + ':443', signal,
    headers: { host: hostname, 'proxy-connection': 'keep-alive' },
  }));
  try {
    if (statusCode !== 200) throw new Error('media-tunnel-unavailable');
    const connected = await connectMediaTLS(hostname, signal, socket as Socket);
    if (attempt.established) relayTime(attempt.host, 'tls', performance.now() - attempt.established);
    return connected;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export function prepareMediaConnection(origin: string, signal?: AbortSignal, neededInMs = 0) {
  return mediaConnections.prepare(origin, openMediaConnection, signal, neededInMs);
}

async function fetchUpstream(url: string | URL, init?: RequestInit): Promise<Response> {
  if (!youtubeProxy || !isYouTubeUpstream(new URL(url))) return fetch(url, init);
  // Use the matching npm Undici fetch and dispatcher. Node's bundled fetch
  // may expect an earlier dispatcher API than this version of Undici.
  const response = await undiciFetch(url, { ...(init as UndiciRequestInit), dispatcher: youtubeProxy });
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
  });
}

async function closeYouTubeUpstream() {
  mediaConnections.close();
  await youtubeProxy?.close();
}

async function readBodyBounded(response: Response, maxBytes: number, label = 'upstream-body-too-large') {
  const limit = Math.max(1024, maxBytes);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel(label).catch(() => {});
    throw new Error(label);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel(label).catch(() => {});
      throw new Error(label);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, bytes);
}

async function readTextBounded(response: Response, maxBytes: number, label?: string) {
  return (await readBodyBounded(response, maxBytes, label)).toString('utf8');
}

async function readJsonBounded(response: Response, maxBytes: number, label?: string) {
  return parseJsonBuffer(await readBodyBounded(response, maxBytes, label));
}

function upstreamHostLabel(hostname: string) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'googlevideo.com' || host.endsWith('.googlevideo.com')) return 'youtube_media';
  if (host === 'ytimg.com' || host.endsWith('.ytimg.com')) return 'youtube_image';
  if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be') return 'youtube';
  if (host === 'googleapis.com' || host.endsWith('.googleapis.com')) return 'youtube_api';
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'local';
  // Third-party extractor instances and future upstreams intentionally share
  // one bounded label. Raw hostnames (especially Googlevideo POP names) can
  // otherwise consume the entire metric-series budget.
  return 'other';
}

function upstreamErrorText(error: unknown) {
  if (!(error instanceof Error)) return String(error || '');
  const code = 'code' in error ? String(error.code || '') : '';
  const cause = error.cause instanceof Error
    ? `${error.cause.message} ${'code' in error.cause ? String(error.cause.code || '') : ''}`
    : '';
  return `${error.message} ${code} ${cause}`;
}

function isTransientUpstreamError(error: unknown) {
  const message = upstreamErrorText(error);
  return /upstream-(?:header|body-idle)-timeout/i.test(message)
    || /\b(?:ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|UND_ERR_(?:CONNECT|HEADERS|SOCKET|BODY)_TIMEOUT|fetch failed)\b/i.test(message)
    || /returned (?:408|425|429|5\d\d)\b/i.test(message);
}

function retryDelay(ms: number, signal?: AbortSignal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('upstream-request-aborted'));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new Error('upstream-request-aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Retry a transient upstream failure a small, fixed number of times in the
 * active request. This is deliberately bounded and never schedules recurring
 * or background work.
 */
async function retryTransientUpstream<T>(
  operation: () => Promise<T>,
  options: TransientRetryOptions = {},
): Promise<T> {
  const attempts = Math.min(3, Math.max(1, Math.floor(options.attempts ?? 2)));
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 200);
  for (let attempt = 1; ; attempt++) {
    if (options.signal?.aborted) throw options.signal.reason || new Error('upstream-request-aborted');
    try {
      return await operation();
    } catch (error) {
      const transient = isTransientUpstreamError(error);
      if (!transient || attempt >= attempts) {
        if (transient) incrementMetric('upstream_retries_total', { result: 'exhausted' });
        throw error;
      }
      incrementMetric('upstream_retries_total', { result: 'retry' });
      const jitteredDelay = baseDelayMs * attempt * (0.8 + Math.random() * 0.4);
      await retryDelay(jitteredDelay, options.signal);
    }
  }
}

async function fetchWithBodyTimeout(
  url: string | URL,
  init: RequestInit = {},
  options: BoundedFetchOptions = {},
): Promise<Response> {
  const headerTimeoutMs = options.headerTimeoutMs || 10_000;
  const bodyIdleMs = options.bodyIdleMs || 10_000;
  const externalSignal = init.signal;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = (timeoutMs: number, reason: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error(reason)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  };
  const abortFromExternal = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) abortFromExternal();
    else externalSignal.addEventListener('abort', abortFromExternal, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abortFromExternal);
  };

  arm(headerTimeoutMs, 'upstream-header-timeout');
  const startedAt = performance.now();
  const host = upstreamHostLabel(new URL(url).hostname);
  try {
    const response = await fetchUpstream(url, { ...init, signal: controller.signal });
    incrementMetric('upstream_fetch_total', { host, status: `${Math.floor(response.status / 100)}xx` });
    if (!response.body) {
      cleanup();
      return response;
    }
    const reader = response.body.getReader();
    arm(bodyIdleMs, 'upstream-body-idle-timeout');
    const body = new ReadableStream<Uint8Array>({
      async pull(streamController) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanup();
            streamController.close();
            return;
          }
          arm(bodyIdleMs, 'upstream-body-idle-timeout');
          streamController.enqueue(value);
        } catch (err) {
          cleanup();
          streamController.error(err);
        }
      },
      async cancel(reason) {
        cleanup();
        controller.abort(reason);
        await reader.cancel(reason).catch(() => {});
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (err) {
    cleanup();
    incrementMetric('upstream_fetch_total', { host, status: 'error' });
    throw err;
  } finally {
    observeMetric('upstream_fetch_headers_duration_seconds', (performance.now() - startedAt) / 1000, { host });
  }
}

export {
  closeYouTubeUpstream,
  fetchUpstream,
  fetchWithBodyTimeout,
  isTransientUpstreamError,
  readBodyBounded,
  readJsonBounded,
  readTextBounded,
  retryTransientUpstream,
  upstreamHostLabel,
};
