import { setTimeout as delay } from 'node:timers/promises';
import { hasRedis, hasCacheRedis } from '../../lib/cache.js';
import { runtimeConfig } from '../../lib/runtime-config.js';
import { type StartupTiming } from '../../lib/startup-timing.js';
import { selectStartupProbeFormats, startupVideoFormat, mediaAvailableAt } from './stream-selection.js';
import { captureStartupBytes, PREFIX_BYTES, MAX_INDEX_BYTES } from './startup-bytes.js';
import { fetchWithConnTimeout, sanitizeHeaders } from './shared.js';
import { incrementMetric, observeMetric } from '../../lib/performance-metrics.js';
import { isExpiredResourceStatus } from '../../lib/expiring-resource.js';
import { recordMediaRejection, verificationDeadline } from '../../lib/playback-availability.js';
import { prepareMediaConnection, readBodyBounded } from '../../lib/bounded-fetch.js';
import { mediaOrigin } from '../../lib/media-preconnect.js';
import type { TrackListener } from '../../lib/playback-worker.js';

// Probe MP4 byte ranges (init + index) by walking box headers
type ProbePriority = 'interactive' | 'background';

async function probeMP4Ranges(url, headers, signal?: AbortSignal, onExpired?: () => void,
  outboundPriority: ProbePriority = 'interactive') {
  let offset = 0, initEnd = 0, sidxStart = -1, sidxEnd = -1;
  const probeDeadline = Date.now() + 12_000;

  // Fetch a chunk starting at offset, return a Buffer
  async function fetchChunk(start, size) {
    const remaining = probeDeadline - Date.now();
    if (remaining <= 0) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(8000, remaining));
    try {
      const resp = await fetchWithConnTimeout(url, {
        headers: { ...headers, Range: `bytes=${start}-${start + size - 1}` },
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        bodyIdleMs: Math.min(8000, remaining),
        outboundPriority,
      }, Math.min(8000, remaining));
      if (!resp.ok) {
        if (isExpiredResourceStatus(resp.status)) {
          recordMediaRejection(resp.status);
          onExpired?.();
        }
        await resp.body?.cancel().catch(() => {});
        return null;
      }
      const data = await readBodyBounded(resp, Math.max(64 * 1024, size), 'mp4-probe-response-too-large');
      if (!start && resp.status === 206 && data.length <= size) {
        captureStartupBytes(url, new Response(new Uint8Array(data), { status: 206, headers: resp.headers }), size);
      }
      return data;
    } finally {
      clearTimeout(timeout);
    }
  }

  // First fetch — most YouTube MP4s have ftyp+moov+sidx within the first few KB
  let buf = await fetchChunk(0, 8192);
  if (!buf) return null;

  while (true) {
    // Need at least 8 bytes for a box header
    if (offset + 8 > buf.length) {
      // Fetch more from where we left off
      const more = await fetchChunk(offset, 4096);
      if (!more || more.length < 8) break;
      buf = Buffer.concat([buf, more]);
    }

    let size = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (size === 1) {
      if (offset + 16 > buf.length) {
        const more = await fetchChunk(buf.length, 4096);
        if (!more) break;
        buf = Buffer.concat([buf, more]);
        if (offset + 16 > buf.length) break;
      }
      const bigSize = buf.readBigUInt64BE(offset + 8);
      if (bigSize > BigInt(Number.MAX_SAFE_INTEGER)) break;
      size = Number(bigSize);
    }
    if (size === 0 || size < 8) break;

    if (type === 'moov') initEnd = offset + size - 1;
    else if (type === 'sidx') { sidxStart = offset; sidxEnd = offset + size - 1; }

    if (sidxStart >= 0 && initEnd > 0) break;

    // Skip to next box — don't need to download the box body
    offset += size;
  }

  return (initEnd > 0 && sidxStart >= 0) ? { initRange: '0-' + initEnd, indexRange: sidxStart + '-' + sidxEnd } : null;
}

function sourceMP4Ranges(format) {
  const validRange = value => {
    const match = /^(\d+)-(\d+)$/.exec(String(value || ''));
    if (!match) return '';
    const start = Number(match[1]);
    const end = Number(match[2]);
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start
      ? `${start}-${end}`
      : '';
  };
  const initRange = validRange(format?.init_range);
  const indexRange = validRange(format?.index_range);
  return initRange && indexRange ? { initRange, indexRange } : null;
}

function validationPrefix(format, warm: boolean) {
  if (warm) return PREFIX_BYTES;
  // A browser with a bandwidth estimate can start above the default
  // rendition. Include just its init and index in the existing range check.
  const ranges = format.ext === 'mp4' && sourceMP4Ranges(format);
  if (!ranges) return 0;
  const [start, end] = ranges.indexRange.split('-').map(Number);
  return ranges.initRange === '0-' + (start - 1) && end - start + 1 >= 44 && end < MAX_INDEX_BYTES
    ? end + 1 : 0;
}

async function validateDirectMP4Source(format, prefixBytes = 0, timeoutMs = 5000, signal?: AbortSignal,
  outboundPriority: ProbePriority = 'interactive', discard = false) {
  try {
    const response = await fetchWithConnTimeout(format.url, {
      signal,
      headers: {
        ...sanitizeHeaders(format.http_headers),
        // A metadata-provided box range proves only the MP4 layout. Validate
        // the signed media generation before publishing it into a manifest.
        ...(prefixBytes ? { Range: `bytes=0-${prefixBytes - 1}` } : { Range: 'bytes=0-0' }),
      },
      bodyIdleMs: timeoutMs,
      outboundPriority,
      outboundQueueTimeoutMs: timeoutMs,
    }, timeoutMs);
    // A successful HTML error page or an empty response is not media.
    // Do not train source preferences or announce tracks from those.
    const type = response.headers.get('content-type') || '';
    const available = (response.status === 200 || response.status === 206) && response.body !== null
      && (!type || /^(?:(?:video|audio)\/mp4|application\/octet-stream)\b/i.test(type));
    if (discard) {
      // Consume a bounded index on the configured startup fixture only.
      // Drain the response so its tunnel can return to the connection pool.
      const range = /^bytes 0-(\d+)\/(?:\d+|\*)$/i.exec(response.headers.get('content-range') || '');
      if (!available || response.status !== 206 || !range || Number(range[1]) >= prefixBytes) {
        await response.body?.cancel().catch(() => {});
        return 'unknown';
      }
      const data = await readBodyBounded(response, prefixBytes);
      return data.length === Number(range[1]) + 1 ? 'ready' : 'unknown';
    }
    if (prefixBytes && available) captureStartupBytes(format.url, response, prefixBytes);
    else {
      // Cancelling a one-byte probe aborts the underlying connection. Drain
      // small, bounded replies in the background so the pool can reuse it.
      const length = response.headers.get('content-length');
      if (length !== null && /^\d+$/.test(length) && Number(length) <= 4096) {
        void readBodyBounded(response, 4096).catch(() => {});
      } else {
        await response.body?.cancel().catch(() => {});
      }
    }
    if (isExpiredResourceStatus(response.status)) {
      recordMediaRejection(response.status);
      return 'expired';
    }
    return available ? 'ready' : 'unknown';
  } catch {
    return 'unknown';
  }
}


// The extractor can return a valid URL before it is usable. Wait outside
// the extractor and media queues. An early 403 would discard the whole
// generation and start a second lookup with a new availability time.
function mediaAvailability(signal?: AbortSignal) {
  const deadline = Date.now() + 15_000;
  let retryAt = Infinity;
  async function wait(format, primary: boolean) {
    const at = mediaAvailableAt(format);
    if (at > deadline) {
      retryAt = Math.min(retryAt, at);
      return false;
    }
    const start = Date.now();
    if (primary) {
      if (at - start > 350) await delay(at - start - 350, undefined, { signal });
      const origin = mediaOrigin(format.url);
      if (origin && !verificationDeadline()) void prepareMediaConnection(origin, signal, Math.max(1, at - Date.now()));
    }
    while (at > Date.now()) await delay(at - Date.now(), undefined, { signal });
    observeMetric('playback_availability_wait_ms', Date.now() - start, {
      kind: format.acodec === 'none' ? 'video' : format.vcodec === 'none' ? 'audio' : 'progressive',
    });
    return true;
  }
  return {
    wait,
    retry: () => Number.isFinite(retryAt) ? Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) : 0,
  };
}

async function checkTrack(f, layout, warm: boolean | undefined, signal?: AbortSignal) {
  const started = performance.now();
  const kind = f.ext === 'mp4' ? 'video' : 'audio';
  const priority = warm === false ? 'background' : 'interactive';
  try {
    if (layout) {
      const status = await validateDirectMP4Source(f, warm === undefined ? 0 : validationPrefix(f, warm), 5000, signal, priority);
      return { status, ranges: status === 'ready' ? layout : null };
    }
    let expired = false;
    const ranges = await probeMP4Ranges(f.url, sanitizeHeaders(f.http_headers), signal, () => { expired = true; }, priority);
    return { status: ranges ? 'ready' : expired ? 'expired' : 'unknown', ranges };
  } catch (error) {
    if (!signal?.aborted && error?.name !== 'AbortError') incrementMetric('playback_track_errors_total', { kind });
    return { status: 'unknown', ranges: null };
  } finally {
    observeMetric('playback_track_check_ms', performance.now() - started, { kind, mode: layout ? 'direct' : 'index' });
  }
}

// Let the pair claim the first connections. Release the rest on the first
// response (including failures) or after a short head start, whichever
// happens first. A slow primary can never block the other qualities.
function pairHeadStart(pair: Promise<unknown>[], availableAt = 0) {
  let timer: NodeJS.Timeout;
  const lead = 100 + Math.min(15_000, Math.max(0, availableAt - Date.now()));
  const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, lead); });
  return Promise.race([...pair, timeout]).finally(() => clearTimeout(timer));
}

// A provisional hint can only warm matching URLs. After the worker finishes
// enumerating an unambiguous VOD selection it can also supply its duration
// and live status. Only a validated pair from that list may start playback.
function earlyMediaProbes(timing: StartupTiming, signal?: AbortSignal) {
  const pending = new Map<string, {
    controller: AbortController;
    layout: ReturnType<typeof sourceMP4Ranges>;
    result: ReturnType<typeof checkTrack>;
  }>();
  let startedAt = 0;
  const start: TrackListener = (tracks, media) => {
    if (signal?.aborted || verificationDeadline()) return;
    const { videos, audios } = selectStartupProbeFormats(
      tracks.filter(f => f.ext === 'mp4'), tracks.filter(f => f.ext === 'm4a'), null,
    );
    if (!videos.length && !audios.length) return;
    startedAt ||= performance.now();
    // Future optional qualities belong in the final selection, never in
    // this speculative request wave. validateDash owns their timers.
    const readyVideos = videos.filter(f => mediaAvailableAt(f) <= Date.now());
    const first = startupVideoFormat(readyVideos);
    let lead: Promise<unknown>;
    for (const f of [first, ...audios, ...readyVideos]) {
      if (!f || pending.has(f.url)) continue;
      const controller = new AbortController();
      const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const layout = sourceMP4Ranges(f);
      const primary = f === first || f === audios[0];
      if (!primary && lead === undefined) lead = pairHeadStart([...pending.values()].map(probe => probe.result));
      const validate = () => timing.measure('validation', checkTrack(f, layout, primary, requestSignal));
      const result = primary ? validate() : lead.then(validate);
      pending.set(f.url, { controller, result, layout });
      if (tracks.length === 1) incrementMetric('playback_partial_probes_total', { kind: f.ext === 'mp4' ? 'video' : 'audio' });
    }
    if (!media || !readyVideos.length || !audios.length || hasRedis() || hasCacheRedis() || runtimeConfig.cluster.workerCount !== 1
      || !tracks.every(sourceMP4Ranges)) return;
    const accepted = (formats: typeof tracks) => Promise.any(formats.map(async f => {
      if ((await get(f))?.status !== 'ready') throw new Error('track-unavailable');
    }));
    return Promise.all([accepted(audios), accepted(readyVideos)]).then(() => !signal?.aborted, () => false);
  };
  function get(f) {
    const entry = pending.get(f.url);
    const layout = sourceMP4Ranges(f);
    if (entry && entry.layout?.initRange === layout?.initRange && entry.layout?.indexRange === layout?.indexRange) {
      return entry.result;
    }
  }
  function retain(formats = []) {
    if (!pending.size) return;
    for (const [url, probe] of pending) {
      if (formats.some(f => f.url === url && get(f) !== undefined)) continue;
      probe.controller.abort();
      pending.delete(url);
      incrementMetric('playback_discarded_probes_total');
    }
    if (pending.size) observeMetric('playback_media_head_start_ms', performance.now() - startedAt);
  }
  return { start, retain, get };
}

async function mapWithConcurrency(items, concurrency, fn) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await fn(items[index], index);
    }
  });
  await Promise.all(workers);
}

export { sourceMP4Ranges, validateDirectMP4Source, mediaAvailability, checkTrack, pairHeadStart, earlyMediaProbes, mapWithConcurrency };
