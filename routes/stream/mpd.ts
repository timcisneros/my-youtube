import { operationalEnvironment, runtimeConfig } from '../../lib/runtime-config.js';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { recordPlaybackSource, rejectPlaybackSource } from '../../lib/extraction-strategy.js';
import fs from 'fs';
import { mediaMetadataDatabase as db } from '../../lib/database-repositories.js';
import logger from '../../lib/logger.js';
import {
  acquireLock,
  hasCacheRedis,
  hasRedis,
  releaseLock,
  renewLock,
  type LockHandle,
} from '../../lib/cache.js';
import { hasQueue, promoteExtraction } from '../../lib/extraction-queue.js';
import {
  sanitizeHeaders,
  formatCache,
  mpdCache,
  urlLookup,
  mp4ProbeCache,
  liveSequenceWindowCache,
  hlsCache,
  dedup,
  fetchWithConnTimeout,
  getOutboundMediaState,
  CACHE_TTL,
  selectBestHlsFormat,
  playbackIdle,
} from './shared.js';
import { listDownloadedFormats, recordDownloadedFormatRanges } from '../../lib/download-files.js';
import { extractFormats, playbackCacheTtl } from './extraction.js';
import { notifyExtractionStep, notifyExtractionDone } from './status.js';
import { incrementMetric, observeMetric, setMetricGauge } from '../../lib/performance-metrics.js';
import { trackPrediction, type PredictionSource } from '../../lib/playback-prediction.js';
import { captureStartupBytes, startupSegmentEnd, PREFIX_BYTES, MAX_INDEX_BYTES } from './startup-bytes.js';
import { isExpiredResourceStatus } from '../../lib/expiring-resource.js';
import { recordMediaRejection, verificationDeadline } from '../../lib/playback-availability.js';
import { prepareMediaConnection, readBodyBounded } from '../../lib/bounded-fetch.js';
import { mediaOrigin } from '../../lib/media-preconnect.js';
import { parseExtractionJsonBuffer } from '../../lib/upstream-parser.js';
import type { TrackListener } from '../../lib/playback-worker.js';
import { preparationCapacity } from '../../lib/playback-capacity.js';
import { warmupRecovery } from '../../lib/playback-warmup.js';
import { StartupTiming, timeManifest } from '../../lib/startup-timing.js';

function recordManifestBuild(
  priority: string,
  playback: string,
  startedAt: number,
  options: { result?: string; probeMs?: number; probedFormats?: number } = {},
) {
  const result = options.result || 'success';
  incrementMetric('manifest_builds_total', { priority, playback, result });
  observeMetric('manifest_build_duration_seconds', (Date.now() - startedAt) / 1000, {
    priority,
    playback,
    result,
  });
  if ((options.probeMs || 0) > 0) {
    observeMetric('manifest_probe_duration_seconds', options.probeMs! / 1000, { playback });
  }
  if (options.probedFormats !== undefined) {
    setMetricGauge('manifest_last_probed_formats', options.probedFormats, { playback });
  }
}

function progressiveFormatScore(format) {
  const container = String(format.ext || format.container || '').toLowerCase();
  const videoCodec = String(format.vcodec || '').toLowerCase();
  const audioCodec = String(format.acodec || '').toLowerCase();
  let score = 0;
  if (container === 'mp4' || container.startsWith('mp4')) score += 100;
  if (/^(?:avc|h264)/.test(videoCodec)) score += 40;
  if (/^(?:mp4a|aac)/.test(audioCodec)) score += 20;
  return score;
}

// Progressive playback still has a rendition ladder. Preserve one best
// muxed format per resolution instead of collapsing the provider to a single
// URL before the player can present or switch quality.
function selectProgressiveFormats(formats) {
  const candidates = (formats || [])
    .filter(format => format?.url
      && (!format.protocol || format.protocol === 'https' || format.protocol === 'http')
      && format.vcodec && format.vcodec !== 'none'
      && format.acodec && format.acodec !== 'none')
    .sort((a, b) => progressiveFormatScore(b) - progressiveFormatScore(a)
      || (Number(b.height) || 0) - (Number(a.height) || 0)
      || (Number(b.tbr) || 0) - (Number(a.tbr) || 0));
  const byHeight = new Map();
  for (const format of candidates) {
    const height = Number(format.height) || 0;
    const key = height > 0 ? height : String(format.format_id || 'unknown');
    if (!byHeight.has(key)) byHeight.set(key, format);
  }
  return [...byHeight.values()]
    .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0)
      || progressiveFormatScore(b) - progressiveFormatScore(a)
      || (Number(b.tbr) || 0) - (Number(a.tbr) || 0))
    .slice(0, 20);
}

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

// Probe MP4 byte ranges from a local file (no network)
async function probeLocalMP4Ranges(filePath) {
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const headerBuf = Buffer.alloc(8192);
    const { bytesRead } = await fd.read(headerBuf, 0, 8192, 0);
    if (bytesRead < 8) return null;
    const buf = headerBuf.subarray(0, bytesRead);
    let offset = 0, initEnd = 0, sidxStart = -1, sidxEnd = -1;
    while (offset + 8 <= buf.length) {
      let size = buf.readUInt32BE(offset);
      const type = buf.toString('ascii', offset + 4, offset + 8);
      if (size === 1 && offset + 16 <= buf.length) {
        const bigSize = buf.readBigUInt64BE(offset + 8);
        if (bigSize > BigInt(Number.MAX_SAFE_INTEGER)) break;
        size = Number(bigSize);
      }
      if (size === 0 || size < 8) break;
      if (type === 'moov') initEnd = offset + size - 1;
      else if (type === 'sidx') { sidxStart = offset; sidxEnd = offset + size - 1; }
      if (sidxStart >= 0 && initEnd > 0) break;
      offset += size;
    }
    return (initEnd > 0 && sidxStart >= 0) ? { initRange: '0-' + initEnd, indexRange: sidxStart + '-' + sidxEnd } : null;
  } finally {
    await fd.close();
  }
}

function formatDuration(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = (sec % 60).toFixed(3);
  return 'PT' + (h ? h + 'H' : '') + (m ? m + 'M' : '') + s + 'S';
}

function escapeXML(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function generateMPD(videoId, duration, formats, rangeMap, pending = '') {
  const dur = formatDuration(duration);
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="${dur}" minBufferTime="PT2S">\n<Period duration="${dur}">\n`;

  if (pending) xml += `<SupplementalProperty schemeIdUri="urn:my-youtube:pending-qualities" value="${pending}"/>\n`;

  // Video AdaptationSet
  const videos = formats.filter(f => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none'));
  if (videos.length) {
    xml += `<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">\n`;
    for (const f of videos) {
      const r = rangeMap[f.format_id];
      if (!r) continue;
      xml += `<Representation id="${escapeXML(f.format_id)}" bandwidth="${f.tbr ? Math.round(f.tbr * 1000) : 0}" width="${f.width || 0}" height="${f.height || 0}" codecs="${escapeXML(f.vcodec)}">\n`;
      if (r.startupEnd) xml += `<SupplementalProperty schemeIdUri="urn:my-youtube:startup-end" value="${r.startupEnd}"/>\n`;
      xml += `<BaseURL>/api/stream/${videoId}/fmt/${f.format_id}</BaseURL>\n`;
      xml += `<SegmentBase indexRange="${r.indexRange}"><Initialization range="${r.initRange}"/></SegmentBase>\n`;
      xml += `</Representation>\n`;
    }
    xml += `</AdaptationSet>\n`;
  }

  // Audio AdaptationSet
  const audios = formats.filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
  if (audios.length) {
    xml += `<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1">\n`;
    for (const f of audios) {
      const r = rangeMap[f.format_id];
      if (!r) continue;
      xml += `<Representation id="${escapeXML(f.format_id)}" bandwidth="${f.tbr ? Math.round(f.tbr * 1000) : 0}" codecs="${escapeXML(f.acodec)}" audioSamplingRate="${f.asr || 44100}">\n`;
      if (r.startupEnd) xml += `<SupplementalProperty schemeIdUri="urn:my-youtube:startup-end" value="${r.startupEnd}"/>\n`;
      xml += `<BaseURL>/api/stream/${videoId}/fmt/${f.format_id}</BaseURL>\n`;
      xml += `<SegmentBase indexRange="${r.indexRange}"><Initialization range="${r.initRange}"/></SegmentBase>\n`;
      xml += `</Representation>\n`;
    }
    xml += `</AdaptationSet>\n`;
  }

  xml += `</Period>\n</MPD>`;
  return xml;
}

const configuredLiveDashWindow = Number(operationalEnvironment.LIVE_DASH_WINDOW_SECONDS);
const LIVE_SEQUENCE_WINDOW_CACHE_MS = Math.max(
  60_000,
  Number(operationalEnvironment.LIVE_SEQUENCE_WINDOW_CACHE_MS) || 30 * 60 * 1000,
);

function isSequenceAddressedLiveFormat(format) {
  if (!format?.url || !['http', 'https'].includes(format.protocol || 'https')) return false;
  try {
    const url = new URL(format.url);
    return url.searchParams.get('live') === '1'
      || url.searchParams.get('source') === 'yt_live_broadcast';
  } catch {
    return false;
  }
}

async function probeLiveSequenceAvailability(format, sequence) {
  try {
    const url = new URL(format.url);
    url.searchParams.set('sq', String(sequence));
    const response = await fetchWithConnTimeout(url.href, {
      method: 'GET',
      headers: sanitizeHeaders(format.http_headers),
      outboundPriority: 'interactive',
    }, 5_000);
    const status = response.status;
    await response.body?.cancel().catch(() => {});
    if (response.ok || status === 206) return true;
    if (status === 404 || status === 410 || status === 416) return false;
    return null;
  } catch {
    return null;
  }
}

async function findEarliestAvailableSequence(headSequence, checkAvailability, hint = null) {
  if (!Number.isInteger(headSequence) || headSequence < 0) return null;

  const checked = new Map();
  const check = async sequence => {
    const bounded = Math.max(0, Math.min(headSequence, Math.floor(sequence)));
    if (checked.has(bounded)) return checked.get(bounded);
    const available = await checkAvailability(bounded);
    const normalized = available === true ? true : available === false ? false : null;
    checked.set(bounded, normalized);
    return normalized;
  };

  // A stream whose first fragment still exists has an authoritative beginning
  // and needs only one request. This is the common case for ordinary lives.
  const zero = await check(0);
  if (zero === true) return 0;
  if (zero === null) return null;

  let low = 1;
  let high = headSequence;
  const retained = Number(hint?.retentionSegments);
  if (Number.isInteger(retained) && retained > 0) {
    const predicted = Math.max(1, headSequence - retained + 1);
    const predictedAvailable = await check(predicted);
    if (predictedAvailable === null) return null;
    if (predictedAvailable) {
      const previous = await check(predicted - 1);
      if (previous === null) return null;
      if (!previous) return predicted;
      high = predicted - 1;
    } else {
      low = predicted + 1;
    }
  }

  // Confirm the upper bound instead of assuming x-head-seqnum is already a
  // completed fragment. Some CDN generations report the fragment being
  // published rather than the last fully readable one.
  let highAvailable = await check(high);
  while (highAvailable === false && high > low && headSequence - high < 4) {
    high--;
    highAvailable = await check(high);
  }
  if (highAvailable !== true || low > high) return null;

  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const available = await check(middle);
    if (available === null) return null;
    if (available) high = middle;
    else low = middle + 1;
  }
  return low;
}

async function probeLiveFormat(videoId, format) {
  try {
    const response = await fetchWithConnTimeout(format.url, {
      method: 'HEAD',
      headers: sanitizeHeaders(format.http_headers),
      outboundPriority: 'interactive',
    }, 8_000);
    await response.body?.cancel().catch(() => {});
    if (!response.ok) return null;
    const headSequence = Number(response.headers.get('x-head-seqnum'));
    const headTime = Number(response.headers.get('x-head-time-millis')) / 1000
      || Number(response.headers.get('x-head-time-sec'));
    if (!Number.isInteger(headSequence) || headSequence < 1 || !Number.isFinite(headTime) || headTime <= 0) {
      return null;
    }
    const cacheKey = `${videoId}:${String(format.format_id)}`;
    const cached = await liveSequenceWindowCache.getAsync(cacheKey);
    const hint = cached && Date.now() < Number(cached.expires)
      ? cached
      : null;
    const firstSequence = await findEarliestAvailableSequence(
      headSequence,
      sequence => probeLiveSequenceAvailability(format, sequence),
      hint,
    );
    if (!Number.isInteger(firstSequence) || firstSequence < 0 || firstSequence > headSequence) return null;
    const retentionSegments = headSequence - firstSequence + 1;
    await liveSequenceWindowCache.setAsync(cacheKey, {
      firstSequence,
      headSequence,
      retentionSegments,
      expires: Date.now() + LIVE_SEQUENCE_WINDOW_CACHE_MS,
    });
    return { headSequence, headTime, firstSequence };
  } catch {
    return null;
  }
}

function isoSeconds(value) {
  return `PT${Math.max(0, Number(value) || 0).toFixed(3)}S`;
}

function liveRepresentationXml(videoId, format, kind, segmentDuration, startNumber) {
  const id = escapeXML(format.format_id);
  const codec = escapeXML(kind === 'audio' ? format.acodec : format.vcodec);
  const attributes = kind === 'audio'
    ? ` audioSamplingRate="${Number(format.asr) || 44100}"`
    : ` width="${Number(format.width) || 0}" height="${Number(format.height) || 0}"`;
  const timescale = 1_000_000;
  const duration = Math.max(1, Math.round(segmentDuration * timescale));
  const base = `/api/stream/${videoId}/fmt/${encodeURIComponent(format.format_id)}`;
  return `<Representation id="${id}" bandwidth="${format.tbr ? Math.round(format.tbr * 1000) : 0}"${attributes} codecs="${codec}">\n`
    + `<SegmentTemplate timescale="${timescale}" duration="${duration}" startNumber="${startNumber}" initialization="${base}?livePart=init&amp;sq=${startNumber}" media="${base}?livePart=media&amp;sq=$Number$"/>\n`
    + `</Representation>\n`;
}

function generateSequenceLiveMPD(videoId, formats, probes, generatedAt = Date.now()) {
  const available = formats.filter(format => probes.get(String(format.format_id)));
  const videos = available.filter(format => format.vcodec && format.vcodec !== 'none' && (!format.acodec || format.acodec === 'none'));
  const audios = available.filter(format => format.acodec && format.acodec !== 'none' && (!format.vcodec || format.vcodec === 'none'));
  if (!videos.length || !audios.length) return null;

  const ratios = available.map(format => {
    const probe = probes.get(String(format.format_id));
    return probe.headTime / probe.headSequence;
  }).filter(value => Number.isFinite(value) && value > 0.1 && value <= 10).sort((a, b) => a - b);
  if (!ratios.length) return null;
  const segmentDuration = ratios[Math.floor(ratios.length / 2)];
  const headTime = Math.min(...available.map(format => probes.get(String(format.format_id)).headTime));
  const headSequence = Math.min(...available.map(format => probes.get(String(format.format_id)).headSequence));
  const providerFirstSequence = Math.max(...available.map(format => {
    const first = Number(probes.get(String(format.format_id)).firstSequence);
    return Number.isInteger(first) && first >= 0 ? first : 0;
  }));
  const configuredWindow = Number.isFinite(configuredLiveDashWindow) && configuredLiveDashWindow > 0
    ? Math.max(12, configuredLiveDashWindow)
    : null;
  const configuredFirstSequence = configuredWindow
    ? Math.max(0, headSequence - Math.floor(configuredWindow / segmentDuration))
    : 0;
  const firstSequence = Math.max(providerFirstSequence, configuredFirstSequence);
  const availableHistorySeconds = Math.max(12, headTime - firstSequence * segmentDuration);
  // When sequence zero remains readable, omit timeShiftBufferDepth: the
  // provider has proven that presentation time zero still belongs in the DVR.
  // Once eviction begins, the measured retained duration becomes the rolling
  // window capacity and advances locally with the live clock.
  const timeShiftBufferDepth = firstSequence > 0 || configuredWindow
    ? availableHistorySeconds
    : null;
  // Shift presentation zero to the earliest retained segment. This keeps the
  // native dynamic-template index aligned with the nonzero CDN sequence.
  const availabilityStartTime = new Date(generatedAt - availableHistorySeconds * 1000).toISOString();
  // The native player materializes a finite SegmentTemplate window whenever
  // it parses this dynamic MPD. Refresh well before playback can consume the
  // known live tail; the old fixed 30-second interval routinely exhausted a
  // six-second live cushion even on an otherwise idle connection.
  const updatePeriod = Math.max(1, Math.min(5, segmentDuration / 2));
  const presentationDelay = Math.max(6, segmentDuration * 3);
  const timeShiftBufferAttribute = timeShiftBufferDepth
    ? ` timeShiftBufferDepth="${isoSeconds(timeShiftBufferDepth)}"`
    : '';

  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-live:2011" type="dynamic" availabilityStartTime="${availabilityStartTime}" minimumUpdatePeriod="${isoSeconds(updatePeriod)}" suggestedPresentationDelay="${isoSeconds(presentationDelay)}"${timeShiftBufferAttribute} minBufferTime="PT1S">\n`
    + `<Period id="live" start="PT0S">\n`
    + `<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">\n`;
  for (const format of videos) xml += liveRepresentationXml(videoId, format, 'video', segmentDuration, firstSequence);
  xml += `</AdaptationSet>\n<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1">\n`;
  for (const format of audios) xml += liveRepresentationXml(videoId, format, 'audio', segmentDuration, firstSequence);
  xml += `</AdaptationSet>\n</Period>\n</MPD>`;
  return xml;
}

function representativeFormats(formats, maxCount) {
  const byHeight = new Map();
  for (const format of formats) {
    const height = Number(format.height) || 0;
    const previous = byHeight.get(height);
    if (!previous || (Number(format.tbr) || 0) > (Number(previous.tbr) || 0)) byHeight.set(height, format);
  }
  const unique = [...byHeight.values()].sort((a, b) => (a.height || 0) - (b.height || 0));
  if (unique.length <= maxCount) return unique;
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < maxCount; i++) {
    const index = Math.round(i * (unique.length - 1) / (maxCount - 1));
    const format = unique[index];
    if (!seen.has(format.format_id)) {
      seen.add(format.format_id);
      picked.push(format);
    }
  }
  return picked;
}

function startupVideoFormat(videos) {
  // Mirror chooseVideoRep's initial 35% of 500 kbps on browsers without
  // Network Information (including iPhones). Keep the entire validated ladder.
  const avc = videos.filter(f => /^avc1/i.test(f.vcodec || ''));
  const candidates = (avc.length ? avc : videos).slice().sort((a, b) => a.height - b.height);
  return candidates.filter(f => (Number(f.tbr) || 0) <= 175).at(-1) || candidates[0];
}

function selectStartupProbeFormats(videoFormats, audioFormats, language) {
  const avc = videoFormats.filter(f => /^avc1/i.test(f.vcodec || ''));
  const preferredVideoFamily = avc.length ? avc : videoFormats;
  // Three video probes and one audio probe fit in a single wave.
  const videos = representativeFormats(preferredVideoFamily, 3);

  const preferredAudio = audioFormats.filter(f => /^mp4a/i.test(f.acodec || ''));
  const audioPool = preferredAudio.length ? preferredAudio : audioFormats;
  const languageRoot = String(language || '').split('-')[0];
  const audios = [...audioPool]
    .sort((a, b) => {
      const aOriginal = /original/i.test(a.format_note || '') || (languageRoot && String(a.language || '').split('-')[0] === languageRoot) ? 1 : 0;
      const bOriginal = /original/i.test(b.format_note || '') || (languageRoot && String(b.language || '').split('-')[0] === languageRoot) ? 1 : 0;
      return bOriginal - aOriginal || (Number(b.tbr) || 0) - (Number(a.tbr) || 0);
    })
    .slice(0, 1);
  return {
    videos: videos.map(f => earliestCopy(f, preferredVideoFamily)),
    audios: audios.map(f => earliestCopy(f, audioPool)),
  };
}

function mediaAvailableAt(format) {
  const time = Math.ceil(Number(format.available_at) * 1000);
  return Number.isSafeInteger(time) && time > 0 ? time : 0;
}

// Exercise the deployed parser, media transport and DASH builder without
// populating viewer caches, history, source preferences or playback timings.
export async function warmPlayback(videoId: string, payload: Buffer, cancelled?: AbortSignal) {
  const finish = (result: string) => {
    incrementMetric('playback_warmup_total', { result });
    return result === 'ready';
  };
  const info = await parseExtractionJsonBuffer(payload, 'yt-dlp');
  if (verificationDeadline() || info.id !== videoId || !['not_live', 'was_live'].includes(info.live_status)
    || !(info.duration > 0) || !Array.isArray(info.formats)) return finish('unsupported');
  const direct = info.formats.filter(f => typeof f.url === 'string' && mediaOrigin(f.url)
    && !f.has_drm && f.protocol === 'https' && sourceMP4Ranges(f));
  const { videos, audios } = selectStartupProbeFormats(
    direct.filter(f => f.ext === 'mp4' && f.acodec === 'none' && /^avc1/i.test(f.vcodec)),
    direct.filter(f => f.ext === 'm4a' && f.vcodec === 'none' && /^mp4a/i.test(f.acodec)), info.language);
  if (!videos.length || !audios.length) return finish('unsupported');
  const pair = [startupVideoFormat(videos), audios[0]];
  const timeout = AbortSignal.timeout(3500);
  const signal = cancelled ? AbortSignal.any([cancelled, timeout]) : timeout;
  signal.throwIfAborted();
  const availableAt = Math.max(...pair.map(mediaAvailableAt));
  if (availableAt > Date.now()) {
    for (const f of pair) void prepareMediaConnection(mediaOrigin(f.url), signal);
    const wait = Math.ceil(availableAt - Date.now());
    if (wait > 1500) return finish('deferred');
    await delay(wait, undefined, { signal });
    if (availableAt > Date.now() || verificationDeadline()) return finish('deferred');
  }
  const status = await Promise.all(pair.map(f =>
    validateDirectMP4Source(f, MAX_INDEX_BYTES, 3000, signal, 'background', true)));
  if (!status.every(s => s === 'ready')) return finish('unavailable');
  generateMPD(videoId, info.duration, pair, Object.fromEntries(pair.map(f => [f.format_id, sourceMP4Ranges(f)])));
  return finish('ready');
}

// A reserve used before the original finishes must be interchangeable.
// Never switch to a dub, descriptive audio, DRC or a smaller video.
function equivalentTrack(primary, candidate, eligibleBy = Date.now()) {
  if (!candidate.url?.startsWith('https://') || candidate.url === primary.url
    || primary.has_drm || candidate.has_drm || mediaAvailableAt(candidate) > eligibleBy
    || candidate.ext !== primary.ext || candidate.vcodec !== primary.vcodec || candidate.acodec !== primary.acodec
    || !(Number(candidate.tbr) >= Number(primary.tbr) && Number(primary.tbr) > 0)
    || /damaged|missing pot/i.test(candidate.format_note || '')) return false;
  if (primary.ext === 'mp4' && (!/^avc1/i.test(primary.vcodec) || !(primary.height > 0)
    || primary.height !== candidate.height || primary.width !== candidate.width
    || primary.fps !== candidate.fps || primary.dynamic_range !== candidate.dynamic_range)) return false;
  if (primary.acodec === 'none') return primary.ext === 'mp4';
  // A combined MP4 must match both tracks. Total bandwidth alone could hide
  // a lower-quality audio track or a different language.
  if (primary.ext === 'mp4' && !(primary.abr > 0 && candidate.abr >= primary.abr
    && primary.vbr > 0 && candidate.vbr >= primary.vbr)) return false;
  return /^mp4a/i.test(primary.acodec) && candidate.language === primary.language
    && candidate.language_preference === primary.language_preference
    && candidate.audio_channels === primary.audio_channels && candidate.asr === primary.asr
    && candidate.format_note === primary.format_note;
}

// Consider the full set before duplicate resolutions are collapsed. If
// every copy is deferred, wait for the earliest equivalent's own timestamp.
function earliestCopy(primary, pool) {
  const now = Date.now();
  let best = primary;
  let at = mediaAvailableAt(primary);
  if (at <= now) return primary;
  for (const candidate of pool) {
    if (!equivalentTrack(primary, candidate, at - 1)) continue;
    best = candidate;
    at = mediaAvailableAt(candidate);
    if (at <= now) break;
  }
  return best;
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
    const first = startupVideoFormat(videos);
    let lead: Promise<unknown>;
    for (const f of [first, ...audios, ...videos]) {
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
    if (!media || !videos.length || !audios.length || hasRedis() || hasCacheRedis() || runtimeConfig.cluster.workerCount !== 1
      || !tracks.every(sourceMP4Ranges)) return;
    const accepted = (formats: typeof tracks) => Promise.any(formats.map(async f => {
      if ((await get(f))?.status !== 'ready') throw new Error('track-unavailable');
    }));
    return Promise.all([accepted(audios), accepted(videos)]).then(() => !signal?.aborted, () => false);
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

// A VOD startup manifest may be returned while the last optional video
// probes are running. Only the owning process publishes this upgrade.
// Bind the follow-up to the exact L1 generation, including after a refresh.
const qualityUpdates = new Map<string, Promise<void>>();

export async function completedQualities(videoId: string, generation: string) {
  const entry = mpdCache.get(videoId);
  if (!generation || entry?.meta?.generation !== generation || entry.expires <= Date.now()) return null;
  await qualityUpdates.get(generation);
  const current = mpdCache.get(videoId);
  return current?.meta?.generation === generation && current.expires > Date.now() ? current.data : null;
}

// In-flight MPD build promises to deduplicate concurrent buildMPD calls
const mpdInflight = new Map();
const MANIFEST_LOCK_LEASE_MS = 30_000;
const MANIFEST_LOCK_WAIT_MS = 15_000;
type Preparation = {
  videoId: string; controller: AbortController; session?: string;
  source: PredictionSource; completion?: Promise<void>;
};
let feedPreparation: Preparation | null = null;
let lastPreparation = -Infinity;
let checkingPreparation = false;

export function preparationIdle() {
  return runtimeConfig.cluster.workerCount === 1 && !hasQueue() && !hasRedis()
    && !verificationDeadline() && playbackIdle()
    && !mpdInflight.size && !feedPreparation;
}

// Speculative work is local and preemptible. A shared queue cannot cancel a
// running job when a viewer picks a different video, so skip it there.
async function prepareFeedVideo(videoId: string, admit: () => Promise<boolean>,
  source: PredictionSource = 'feed', capacity = preparationCapacity, session?: string) {
  function decision(state: string, retrySeconds = 0, completion?: Promise<void>) {
    incrementMetric('playback_preparation_total', { source, state });
    return { state, retrySeconds, completion };
  }
  if (mpdCache.get(videoId)?.expires > Date.now()) return decision('cached');
  if (hasQueue() || hasRedis() || runtimeConfig.cluster.workerCount !== 1) return decision('disabled');
  const touch = source === 'touch';
  if (touch && feedPreparation?.videoId === videoId && !feedPreparation.controller.signal.aborted) {
    return decision('joined');
  }
  // A press can supersede this session's own guess, never another viewer,
  // an explicit queue selection, or a job already claimed by playback.
  const previous = touch && session && feedPreparation?.session === session
    && (feedPreparation.source === 'feed' || feedPreparation.source === 'ranked') ? feedPreparation : null;
  if (checkingPreparation || (!previous && !preparationIdle())) return decision('busy', 3);
  checkingPreparation = true;
  try {
    const interval = await capacity();
    if (!interval) return decision('pressure', 10);
    const remaining = lastPreparation + interval - Date.now();
    if (remaining > 0 && (!touch || interval > 12_000)) return decision('cooldown', Math.ceil(remaining / 1000));
    if (!previous && !preparationIdle()) return decision('busy', 3);
    if (!await admit()) return decision('limited', 30);
    if (previous && feedPreparation === previous) {
      previous.controller.abort();
      await previous.completion;
    }
    if (!preparationIdle()) return decision('busy', 3);
  } finally {
    checkingPreparation = false;
  }
  const task: Preparation = { videoId, controller: new AbortController(), session, source };
  feedPreparation = task;
  lastPreparation = Date.now();
  const outcome = session ? trackPrediction(session, videoId, source) : null;
  // Only idle predictions have a short deadline. Matching playback takes
  // ownership of this build and retains its normal recovery budget.
  const deadline = setTimeout(() => {
    if (feedPreparation === task) task.controller.abort();
  }, 15_000);
  deadline.unref();
  incrementMetric('feed_preparations_total', { result: 'started' });
  task.completion = buildMPD(videoId, { priority: 'prefetch', signal: task.controller.signal }).then(() => {
    const result = mpdCache.get(videoId)?.expires > Date.now() ? 'ready' : 'miss';
    outcome?.(result);
    incrementMetric('playback_preparation_outcomes_total', { source, result });
  }).catch(() => {
    const result = task.controller.signal.aborted ? 'cancelled' : 'failed';
    outcome?.(result);
    incrementMetric('playback_preparation_outcomes_total', { source, result });
  }).finally(() => {
    clearTimeout(deadline);
    if (feedPreparation === task) feedPreparation = null;
  });
  return decision('started', 0, task.completion);
}

function isCurrentManifestShape(data) {
  if (!data || typeof data !== 'object') return true;
  const source = data.source;
  if (source?.type === 'progressive') {
    return typeof source.url === 'string'
      && source.url.length > 0
      && Array.isArray(source.variants)
      && source.variants.length > 0;
  }
  if (!data.progressive) return true;
  return Array.isArray(data.progressiveFormats) && data.progressiveFormats.length > 0;
}

async function getSharedManifest(videoId: string, exclusions: {
  avoidHls?: boolean;
  avoidDash?: boolean;
  avoidProgressive?: boolean;
} = {}) {
  const entry = await mpdCache.getAsync(videoId);
  if (!entry?.data || Date.now() >= entry.expires || !isCurrentManifestShape(entry.data)) return null;
  if (exclusions.avoidHls && typeof entry.data === 'object'
    && (entry.data.hls || entry.data.source?.type === 'hls')) return null;
  if (exclusions.avoidProgressive && typeof entry.data === 'object'
    && (entry.data.progressive || entry.data.source?.type === 'progressive')) return null;
  if (exclusions.avoidDash && typeof entry.data === 'string') return null;
  return entry.data;
}

// Route admission must consult both cache tiers. A worker-local miss does not
// mean extraction is needed when another worker already published the result.
async function hasCachedPlayback(videoId) {
  const manifest = await mpdCache.getAsync(videoId);
  if (manifest && Date.now() < manifest.expires && isCurrentManifestShape(manifest.data)) return true;
  const formats = await formatCache.getAsync(videoId);
  return Boolean(formats?.data && Date.now() < formats.expires);
}

// Build (or return cached) MPD for a videoId
async function buildMPD(videoId, options: {
  onPrepared?: () => void;
  signal?: AbortSignal;
  priority?: 'playback' | 'background' | 'prefetch';
  preferLocal?: boolean;
  forceRefresh?: boolean;
  avoidHls?: boolean;
  avoidDash?: boolean;
  avoidProgressive?: boolean;
} = {}) {
  const priority = options.priority || 'playback';
  const signal = options.signal;
  if (priority === 'playback') warmupRecovery.interrupt();
  if (feedPreparation && (priority === 'playback' || (priority === 'prefetch' && !signal))) {
    const task = feedPreparation;
    feedPreparation = null;
    // Claim the existing single-flight when the prediction was right.
    // Never cancel it after a viewer has joined.
    const matches = task.videoId === videoId && !options.forceRefresh && !options.preferLocal;
    if (!matches) task.controller.abort();
    incrementMetric('feed_preparations_total', { result: matches ? 'joined' : 'cancelled' });
  }
  const preferLocal = options.preferLocal === true;
  const forceRefresh = options.forceRefresh === true;
  const avoidHls = options.avoidHls === true;
  const avoidDash = options.avoidDash === true;
  const avoidProgressive = options.avoidProgressive === true;
  const sourceExclusions = { avoidHls, avoidDash, avoidProgressive };
  let rejectedQuick = false;
  const buildStartedAt = Date.now();
  const timing = new StartupTiming();
  if (!preferLocal && !forceRefresh && !avoidHls && !avoidDash && !avoidProgressive) {
    const cached = mpdCache.get(videoId);
    if (cached && Date.now() < cached.expires && isCurrentManifestShape(cached.data)) {
      options.onPrepared?.();
      incrementMetric('manifest_requests_total', { result: 'l1_hit' });
      return timeManifest(Promise.resolve(cached.data), timing, !!options.onPrepared, true);
    }
  }

  // Check Redis for cross-worker cache hit before rebuilding
  if (!preferLocal && !forceRefresh && !avoidHls && !avoidDash && !avoidProgressive && hasCacheRedis()) {
    const redisEntry = await mpdCache.getAsync(videoId);
    if (redisEntry && redisEntry.data && Date.now() < redisEntry.expires && isCurrentManifestShape(redisEntry.data)) {
      options.onPrepared?.();
      incrementMetric('manifest_requests_total', { result: 'l2_hit' });
      return timeManifest(Promise.resolve(redisEntry.data), timing, !!options.onPrepared, true);
    }
  }
  incrementMetric('manifest_requests_total', { result: 'miss' });

  if (priority === 'playback') void promoteExtraction(videoId);

  const build = dedup(mpdInflight,
    `${videoId}:${preferLocal ? 'local' : forceRefresh ? 'refresh' : 'default'}:`
      + `${avoidHls ? 'no-hls' : 'hls'}:${avoidDash ? 'no-dash' : 'dash'}:`
      + `${avoidProgressive ? 'no-progressive' : 'progressive'}`,
  async () => {
    const manifestLockKey = `manifest${runtimeConfig.streaming.youtubeProxyCacheSuffix}:${videoId}`;
    let manifestLockToken: LockHandle | null = null;
    let manifestLockRenewTimer: NodeJS.Timeout | null = null;

    // Extraction has its own cluster-wide single-flight, but MP4 probing and
    // manifest publication happen afterwards. Coordinate that second stage as
    // well so page preloads landing on different workers do not repeat every
    // CDN range probe.
    if (!preferLocal && hasRedis() && hasCacheRedis()) {
      manifestLockToken = await acquireLock(manifestLockKey, MANIFEST_LOCK_LEASE_MS, 'best-effort');
      if (!manifestLockToken) {
        const waitStartedAt = Date.now();
        incrementMetric('manifest_lock_contention_total');
        const waitDeadline = waitStartedAt + MANIFEST_LOCK_WAIT_MS;
        while (Date.now() < waitDeadline) {
          await new Promise(resolve => setTimeout(resolve, 500 + Math.random() * 250));
          const sharedManifest = await getSharedManifest(videoId, sourceExclusions);
          if (sharedManifest) {
            observeMetric('manifest_lock_wait_seconds', (Date.now() - waitStartedAt) / 1000, { result: 'cache_hit' });
            incrementMetric('manifest_requests_total', { result: 'lock_wait_hit' });
            return sharedManifest;
          }
        }
        observeMetric('manifest_lock_wait_seconds', (Date.now() - waitStartedAt) / 1000, { result: 'timeout' });
        incrementMetric('manifest_requests_total', { result: 'lock_wait_timeout' });
        return {
          unavailable: 'The stream manifest is still being prepared. Try again in a moment.',
          retryAfterSeconds: 2,
        };
      }

      // The first cache check and lock acquisition are separate operations.
      // Re-check after becoming owner in case the preceding worker published
      // immediately before releasing its lease.
      const sharedManifest = await getSharedManifest(videoId, sourceExclusions);
      if (sharedManifest) {
        await releaseLock(manifestLockKey, manifestLockToken);
        incrementMetric('manifest_requests_total', { result: 'lock_double_check_hit' });
        return sharedManifest;
      }
      if (manifestLockToken.scope === 'distributed') {
        manifestLockRenewTimer = setInterval(() => {
          void renewLock(manifestLockKey, manifestLockToken!, MANIFEST_LOCK_LEASE_MS).then((renewed) => {
            if (!renewed) console.warn(`[stream ${videoId}] manifest ownership lease was lost`);
          });
        }, Math.floor(MANIFEST_LOCK_LEASE_MS / 3));
        manifestLockRenewTimer.unref?.();
      }
    }

    try {
    // Fast path: if local downloads exist, build MPD from disk (no extraction needed)
    const localFormats = (await listDownloadedFormats(videoId))
      .map(entry => ({
        itag: entry.formatId,
        filePath: entry.filePath,
        size: entry.size,
        ranges: entry.ranges,
      }));
    if (!avoidDash && localFormats.length >= 2) { // need at least video + audio
      const rangeMap = {};
      const fakeFormats = [];
      // Known itag metadata for MPD generation
      const itagMeta: Record<string, { height?: number; width?: number; vcodec?: string; acodec?: string; tbr?: number; asr?: number; ext?: string }> = {
        '160': { height: 144, width: 256, vcodec: 'avc1.4d400c', ext: 'mp4' },
        '133': { height: 240, width: 426, vcodec: 'avc1.4d4015', ext: 'mp4' },
        '134': { height: 360, width: 640, vcodec: 'avc1.4d401e', ext: 'mp4' },
        '135': { height: 480, width: 854, vcodec: 'avc1.4d401f', ext: 'mp4' },
        '136': { height: 720, width: 1280, vcodec: 'avc1.4d401f', ext: 'mp4' },
        '137': { height: 1080, width: 1920, vcodec: 'avc1.640028', ext: 'mp4' },
        '298': { height: 720, width: 1280, vcodec: 'avc1.4d4020', ext: 'mp4' },
        '299': { height: 1080, width: 1920, vcodec: 'avc1.64002a', ext: 'mp4' },
        '264': { height: 1440, width: 2560, vcodec: 'avc1.640032', ext: 'mp4' },
        '304': { height: 720, width: 1280, vcodec: 'avc1.4d4020', ext: 'mp4' },
        '303': { height: 1080, width: 1920, vcodec: 'avc1.640028', ext: 'mp4' },
        '308': { height: 1440, width: 2560, vcodec: 'avc1.640032', ext: 'mp4' },
        '315': { height: 2160, width: 3840, vcodec: 'avc1.640033', ext: 'mp4' },
        '394': { height: 144, width: 256, vcodec: 'av01.0.00M.08', ext: 'mp4' },
        '395': { height: 240, width: 426, vcodec: 'av01.0.00M.08', ext: 'mp4' },
        '396': { height: 360, width: 640, vcodec: 'av01.0.01M.08', ext: 'mp4' },
        '397': { height: 480, width: 854, vcodec: 'av01.0.04M.08', ext: 'mp4' },
        '398': { height: 720, width: 1280, vcodec: 'av01.0.05M.08', ext: 'mp4' },
        '399': { height: 1080, width: 1920, vcodec: 'av01.0.08M.08', ext: 'mp4' },
        '400': { height: 1440, width: 2560, vcodec: 'av01.0.12M.08', ext: 'mp4' },
        '401': { height: 2160, width: 3840, vcodec: 'av01.0.12M.08', ext: 'mp4' },
        '140': { acodec: 'mp4a.40.2', tbr: 128, asr: 44100, ext: 'm4a' },
        '141': { acodec: 'mp4a.40.2', tbr: 256, asr: 44100, ext: 'm4a' },
        '249': { acodec: 'opus', tbr: 50, asr: 48000, ext: 'm4a' },
        '250': { acodec: 'opus', tbr: 70, asr: 48000, ext: 'm4a' },
        '251': { acodec: 'opus', tbr: 160, asr: 48000, ext: 'm4a' },
      };
      const newlyProbedRanges = {};
      const localProbeResults = new Array(localFormats.length);
      await mapWithConcurrency(localFormats, 4, async (lf, index) => {
        const meta = itagMeta[lf.itag];
        if (!meta) return;
        try {
          const ranges = lf.ranges || await timing.measure('validation', probeLocalMP4Ranges(lf.filePath));
          if (!ranges) return;
          if (!lf.ranges) newlyProbedRanges[lf.itag] = ranges;
          localProbeResults[index] = {
            ranges,
            format: {
              format_id: lf.itag,
              height: meta.height || 0,
              width: meta.width || 0,
              vcodec: meta.vcodec || 'none',
              acodec: meta.acodec || 'none',
              tbr: meta.tbr || (lf.size * 8 / 1000 / 300), // estimate ~5min
              asr: meta.asr || 0,
              ext: meta.ext || 'mp4',
            },
          };
        } catch {}
      });
      const allProbed = localProbeResults.every(Boolean);
      for (const result of localProbeResults) {
        if (!result) continue;
        rangeMap[result.format.format_id] = result.ranges;
        fakeFormats.push(result.format);
      }
      if (allProbed && Object.keys(rangeMap).length >= 2) {
        const [duration] = await Promise.all([
          db.getDuration(videoId),
          Object.keys(newlyProbedRanges).length
            ? recordDownloadedFormatRanges(videoId, newlyProbedRanges).catch(error => {
                console.warn(`[stream ${videoId}] could not persist local MP4 ranges:`, error.message);
              })
            : Promise.resolve(),
        ]);
        const mpd = generateMPD(videoId, duration || 0, fakeFormats, rangeMap);
        console.log(`[stream ${videoId}] using local downloads (${localFormats.length} files)`);
        await mpdCache.setAsync(videoId, { data: mpd, meta: { playback: 'dash', via: 'local' }, expires: Date.now() + CACHE_TTL });
        notifyExtractionDone(videoId);
        recordManifestBuild(priority, 'dash', buildStartedAt, { result: 'local' });
        return mpd;
      }
    }

    try {
      return await buildRemoteManifest();
    } finally {
      notifyExtractionDone(videoId);
    }
    } finally {
      if (manifestLockRenewTimer) clearInterval(manifestLockRenewTimer);
      if (manifestLockToken) await releaseLock(manifestLockKey, manifestLockToken);
    }
  }, { name: 'stream_manifests', maxEntries: 256 });
  return timeManifest(build, timing, !!options.onPrepared);

  // Keep the original single-flight and distributed lock across one renewal.
  async function buildRemoteManifest(renew = false) {
    signal?.throwIfAborted();
    const early = !avoidDash && priority !== 'background' ? earlyMediaProbes(timing, signal) : null;
    const info = await timing.measure('extraction', extractFormats(videoId, {
      onTracks: early?.start,
      signal,
      priority,
      forceRefresh: forceRefresh || renew,
      renewVod: renew,
      preferRich: !avoidDash && (avoidHls || renew),
    })).catch(error => {
      early?.retain();
      throw error;
    });
    signal?.throwIfAborted();
    if (!info._playbackMode || info._unavailable) early?.retain();
    if (info._unavailable) {
      recordManifestBuild(priority, 'none', buildStartedAt, {
        result: info._overloaded ? 'overloaded' : info._pending ? 'pending' : 'unavailable',
      });
      return {
        unavailable: info._unavailable,
        verificationRequired: info._verificationRequired === true,
        retryAfterSeconds: typeof info._retryAt === 'number'
          ? Math.max(1, Math.ceil((info._retryAt - Date.now()) / 1000))
          : info._overloaded || info._pending ? 2 : undefined,
        scheduledStart: info._scheduledStart,
      };
    }
    notifyExtractionStep(videoId, 'building');

    // Degraded extractions produce degraded manifests. Publishing those
    // payloads with the short basic-extraction TTL lets the next playback
    // attempt rebuild from a fresher extraction instead of pinning single-
    // quality, caption-less playback for the full cache lifetime.
    const publishTtlMs = playbackCacheTtl(info);

    const isDirect = f => f.url && (!f.protocol || f.protocol === 'https' || f.protocol === 'http');
    const allFmts = (info.formats || []).filter(f => isDirect(f));

    // Try DASH first — separate video-only + audio-only MP4 streams
    const videoFmts = allFmts.filter(f => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none'));
    const audioFmts = allFmts.filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
    const mp4Video = videoFmts.filter(f => f.ext === 'mp4');
    const mp4Audio = audioFmts.filter(f => f.ext === 'm4a');
    if (!mp4Video.length || !mp4Audio.length) early?.retain();
    let dashProbeMs = 0;
    let probedFormatsCount = 0;

    const publishHls = async (hlsFmt, ttlMs = CACHE_TTL) => {
      const via = info._extractedVia || 'yt-dlp';
      console.log(`[stream ${videoId}] using HLS (${hlsFmt.height || '?'}p), duration=${info.duration}s via ${via}`);
      const expires = Date.now() + ttlMs;
      const hlsUrl = `/api/stream/${videoId}/hls.m3u8`;
      const hlsResult = {
        source: {
          type: 'hls',
          url: hlsUrl,
          mimeType: 'application/x-mpegurl',
          via,
        },
        // Rolling-deploy compatibility for older player bundles.
        hls: hlsUrl,
        via,
      };
      await Promise.all([
        hlsCache.setAsync(videoId, { url: hlsFmt.manifest_url || hlsFmt.url, headers: sanitizeHeaders(hlsFmt.http_headers), expires }),
        mpdCache.setAsync(videoId, { data: hlsResult, meta: { playback: 'hls', via }, expires }),
      ]);
      logger.sampledInfo('manifest-perf', 'manifest-perf', {
        videoId,
        priority,
        playback: 'hls',
        via,
        probeMs: dashProbeMs,
        probedFormats: probedFormatsCount,
        sourceFormats: mp4Video.length + mp4Audio.length,
        totalMs: Date.now() - buildStartedAt,
      });
      recordManifestBuild(priority, 'hls', buildStartedAt, {
        probeMs: dashProbeMs,
        probedFormats: probedFormatsCount,
      });
      return hlsResult;
    };

    const isLive = info.live_status === 'is_live' || info.is_live === true;
    const availability = mediaAvailability(signal);
    function pendingMedia() {
      recordManifestBuild(priority, 'none', buildStartedAt, { result: 'pending' });
      return { unavailable: 'The stream is not available yet.', retryAfterSeconds: availability.retry() };
    }

    // YouTube's ordinary HLS media playlists expose only a few seconds around
    // the edge. Independent live formats expose the authoritative fragment
    // sequence and clock through response headers, which lets us build a real
    // bounded DVR window while retaining separate audio and video tracks.
    if (isLive && !avoidDash) {
      const liveVideos = videoFmts.filter(isSequenceAddressedLiveFormat);
      const liveAudios = audioFmts.filter(isSequenceAddressedLiveFormat);
      const selectedLive = selectStartupProbeFormats(liveVideos, liveAudios, info.language);
      const liveFormats = [...selectedLive.videos, ...selectedLive.audios];
      const liveProbes = new Map();
      await mapWithConcurrency(liveFormats, 4, async format => {
        const probe = await timing.measure('validation', probeLiveFormat(videoId, format));
        if (probe) liveProbes.set(String(format.format_id), probe);
      });
      const liveMpd = generateSequenceLiveMPD(videoId, liveFormats, liveProbes);
      if (liveMpd) {
        const via = info._extractedVia || 'yt-dlp';
        const publishedFormats = liveFormats.filter(format => liveProbes.has(String(format.format_id)));
        const expires = Date.now() + CACHE_TTL;
        await Promise.all([
          ...publishedFormats.map(format => urlLookup.setAsync(`${videoId}:${format.format_id}`, {
            url: format.url,
            headers: sanitizeHeaders(format.http_headers),
            expires,
          })),
          mpdCache.setAsync(videoId, { data: liveMpd, meta: { playback: 'dash-live', via }, expires }),
        ]);
        logger.sampledInfo('manifest-perf', 'manifest-perf', {
          videoId,
          priority,
          playback: 'dash-live',
          via,
          probedFormats: publishedFormats.length,
          totalMs: Date.now() - buildStartedAt,
        });
        recordManifestBuild(priority, 'dash-live', buildStartedAt, {
          probedFormats: publishedFormats.length,
        });
        return liveMpd;
      }
    }

    // HLS remains the reliable fallback when an upstream client does not
    // expose sequence-addressed independent tracks.
    const liveHls = !avoidHls && isLive ? selectBestHlsFormat(info.formats || [], info.language) : null;
    if (liveHls) return publishHls(liveHls);

    if (!avoidDash && mp4Video.length && mp4Audio.length) {
      // Probe a representative, broadly-compatible startup ladder. Probing
      // every duplicate codec/height caused dozens of simultaneous CDN range
      // requests and made the slowest optional rendition gate first playback.
      const selected = selectStartupProbeFormats(mp4Video, mp4Audio, info.language);
      const canExtend = !isLive && priority !== 'background' && !hasCacheRedis()
        && runtimeConfig.cluster.workerCount === 1 && qualityUpdates.size < 64;
      // An omitted intermediate AVC rendition can already be playable when
      // all three usual representatives are deferred. Keep the full original
      // selection for later upgrades and never reduce the startup quality.
      const normal = startupVideoFormat(selected.videos);
      const now = Date.now();
      if (canExtend && normal && selected.videos.every(f => mediaAvailableAt(f) > now)) {
        const ready = mp4Video.filter(f => f.url?.startsWith('https://') && !f.has_drm
          && /^avc1/i.test(f.vcodec) && /^avc1/i.test(normal.vcodec)
          && f.height > normal.height && f.width >= normal.width && f.fps === normal.fps
          && f.dynamic_range === normal.dynamic_range && f.tbr >= normal.tbr
          && !/damaged|missing pot/i.test(f.format_note || '') && mediaAvailableAt(f) <= now
          && !selected.videos.some(other => other.format_id === f.format_id))
          .sort((a, b) => a.height - b.height || a.tbr - b.tbr)[0];
        if (ready) {
          selected.videos.push(ready);
          incrementMetric('playback_available_renditions_total');
        }
      }
      const manifestFormats = [...selected.videos, ...selected.audios];
      early?.retain(manifestFormats);
      const rangeMap = {};
      const probeStartedAt = Date.now();
      const readyVideos = selected.videos.filter(f => mediaAvailableAt(f) <= now);
      const primaryVideo = startupVideoFormat(readyVideos.length ? readyVideos : selected.videos);
      const warmTracks = new Set([primaryVideo, selected.audios[0]]);
      const expired = new Set();
      const initial = new Set(manifestFormats.map(f => f.format_id));
      const valid = f => Boolean(rangeMap[f.format_id]);
      let wakePair: () => void;
      const pairReady = new Promise<void>(resolve => { wakePair = resolve; });
      let wakeVideo: () => void;
      const videoReady = new Promise<void>(resolve => { wakeVideo = resolve; });
      const probe = async f => {
        signal?.throwIfAborted();
        if (!isLive && mediaAvailableAt(f) > Date.now()
          && !await timing.measure('availability', availability.wait(f, warmTracks.has(f)))) return;
        const probeKey = videoId + ':' + f.format_id;
        const sourceRanges = sourceMP4Ranges(f) || mp4ProbeCache.get(probeKey);
        probedFormatsCount++;
        const warm = !isLive && priority !== 'background' ? warmTracks.has(f) : undefined;
        const { status, ranges } = await (early?.get(f)
          ?? timing.measure('validation', checkTrack(f, sourceRanges, warm, signal)));
        if (status === 'expired') expired.add(f);
        if (!ranges) return;
        rangeMap[f.format_id] = ranges;
        mp4ProbeCache.set(probeKey, ranges);
        if (f.ext === 'mp4') wakeVideo();
        if (canExtend && manifestFormats.some(f => valid(f) && /^avc1/i.test(f.vcodec))
          && manifestFormats.some(f => valid(f) && /^mp4a/i.test(f.acodec))) wakePair();
      };
      // One failed track may have a valid replacement. Only skip reserves
      // when every primary audio and video response explicitly expired.
      const probeFormats = formats => mapWithConcurrency(formats, 4, probe);
      const initialAudio = probeFormats(selected.audios);
      const firstVideo = probe(primaryVideo);
      const optional = selected.videos.filter(f => f !== primaryVideo);
      const rest = canExtend && optional.length
        ? pairHeadStart([initialAudio, firstVideo], Math.min(...manifestFormats.map(mediaAvailableAt)))
          .then(() => probeFormats(optional))
        : probeFormats(optional);
      const initialVideos = Promise.all([firstVideo, rest]);
      // One extra request at most per stalled VOD selection. The original
      // continues, so it can still win or join the completed quality list.
      let backup: { audio: boolean; format: typeof manifestFormats[number]; done: Promise<void> };
      const finished = new Set<boolean>();
      const timer = canExtend && setTimeout(() => {
        const { active, waiting, limit } = getOutboundMediaState();
        if (signal?.aborted || verificationDeadline() || expired.size || waiting || active >= limit) return;
        for (const audio of [true, false]) {
          const first = audio ? selected.audios : selected.videos;
          if (finished.has(audio) || first.some(valid)) continue;
          const format = (audio ? mp4Audio : mp4Video).find(f => !initial.has(f.format_id)
            && !manifestFormats.some(other => other.url === f.url)
            && first.some(primary => equivalentTrack(primary, f)));
          if (!format) continue;
          initial.add(format.format_id);
          manifestFormats.push(format);
          warmTracks.add(format);
          incrementMetric('playback_backup_checks_total', { kind: audio ? 'audio' : 'video' });
          backup = { audio, format, done: probe(format) };
          break;
        }
      }, 400);
      const allExpired = () => selected.videos.every(f => expired.has(f))
        && selected.audios.every(f => expired.has(f)) && (!backup || expired.has(backup.format));
      const earlyRenew = () => !renew && !forceRefresh && !isLive && priority !== 'background'
        && !verificationDeadline() && allExpired()
        && (info._playbackMode === 'quick' || (!info._playbackMode && !selectProgressiveFormats(allFmts).length))
        && !selectBestHlsFormat(info.formats || [], info.language);
      const probeTrack = async (first, pool, audio: boolean) => {
        await (audio ? initialAudio : initialVideos);
        finished.add(audio);
        if (backup?.audio === audio) {
          await backup.done;
          if (valid(backup.format)) return;
        }
        if (first.some(valid)) return;
        if (first.every(f => expired.has(f))) {
          // A single good video is enough to start audio recovery, even
          // when an optional high resolution request is still pending.
          await (audio ? Promise.race([initialVideos, videoReady]) : initialAudio);
          if (earlyRenew()) return;
        }
        const remaining = pool.filter(f => !initial.has(f.format_id));
        const avc = remaining.filter(f => /^avc1/i.test(f.vcodec || ''));
        const reserve = audio ? remaining.slice(0, 1)
          : avc.length >= 2 ? representativeFormats(avc, 2)
            : [...new Set([...avc, ...remaining])].slice(0, 2);
        if (!reserve.length) return;
        warmTracks.add(audio ? reserve[0] : startupVideoFormat(reserve));
        manifestFormats.push(...reserve);
        await probeFormats(reserve);
      };
      let complete = false;
      const allProbes = Promise.all([
        probeTrack(selected.audios, mp4Audio, true),
        probeTrack(selected.videos, mp4Video, false),
      ]).finally(() => { if (timer) clearTimeout(timer); }).then(() => { complete = true; });
      if (canExtend) {
        // Coalesce responses already in the same event-loop turn.
        await Promise.race([allProbes, pairReady.then(() => new Promise<void>(resolve => setImmediate(resolve)))]);
      } else await allProbes;
      signal?.throwIfAborted();
      if (earlyRenew()) {
        rejectedQuick = info._playbackMode === 'quick';
        rejectPlaybackSource(videoId, info);
        incrementMetric('playback_early_renewals_total');
        await formatCache.deleteAsync(videoId);
        return buildRemoteManifest(true);
      }
      const publishedFormats = manifestFormats.filter(valid);
      if (allExpired() && !publishedFormats.length) rejectPlaybackSource(videoId, info);
      const videoCount = publishedFormats.filter(f => f.ext === 'mp4').length;
      const audioCount = publishedFormats.filter(f => f.ext === 'm4a').length;
      if (!isLive && priority !== 'background' && videoCount && audioCount) {
        for (const f of warmTracks) {
          const layout = rangeMap[f.format_id];
          if (!layout) continue;
          const startupEnd = startupSegmentEnd(f.url, layout.indexRange);
          if (startupEnd) rangeMap[f.format_id] = { ...layout, startupEnd };
        }
      }
      dashProbeMs = Date.now() - probeStartedAt;

      const hasRanges = videoCount > 0 && audioCount > 0;
      if (hasRanges) {
        const generation = complete ? '' : randomBytes(12).toString('hex');
        const mpd = generateMPD(videoId, info.duration || 0, publishedFormats, rangeMap, generation);
        if (!isLive) recordPlaybackSource(videoId, info, rejectedQuick);
        const via = info._extractedVia || 'yt-dlp';
        console.log(`[stream ${videoId}] using DASH (${videoCount} video + ${audioCount} audio), duration=${info.duration}s via ${via}`);
        const expires = Date.now() + publishTtlMs;
        const meta = { playback: 'dash', via, generation };
        const entry = { data: mpd, meta, expires };
        await Promise.all([
          ...publishedFormats.map(f => urlLookup.setAsync(`${videoId}:${f.format_id}`, {
            url: f.url,
            headers: sanitizeHeaders(f.http_headers),
            expires,
          })),
          mpdCache.setAsync(videoId, entry),
        ]);
        if (generation) {
          const update = allProbes.then(() => {
            if (signal?.aborted || mpdCache.get(videoId) !== entry || expires <= Date.now()) return;
            const finalFormats = manifestFormats.filter(valid);
            for (const f of finalFormats) {
              if (publishedFormats.includes(f)) continue;
              urlLookup.set(videoId + ':' + f.format_id, {
                url: f.url, headers: sanitizeHeaders(f.http_headers), expires,
              });
            }
            const data = generateMPD(videoId, info.duration || 0, finalFormats, rangeMap);
            mpdCache.set(videoId, { data, meta, expires });
          }).catch(() => {
            incrementMetric('playback_quality_update_errors_total');
          }).finally(() => qualityUpdates.delete(generation));
          qualityUpdates.set(generation, update);
        }
        logger.sampledInfo('manifest-perf', 'manifest-perf', {
          videoId,
          priority,
          playback: 'dash',
          via,
          probeMs: dashProbeMs,
          probedFormats: probedFormatsCount,
          sourceFormats: mp4Video.length + mp4Audio.length,
          totalMs: Date.now() - buildStartedAt,
        });
        recordManifestBuild(priority, 'dash', buildStartedAt, {
          probeMs: dashProbeMs,
          probedFormats: probedFormatsCount,
        });
        return mpd;
      }
    }

    // HLS fallback
    const hlsFmt = avoidHls ? null : selectBestHlsFormat(info.formats || [], info.language);

    if (hlsFmt) return publishHls(hlsFmt, publishTtlMs);

    // Progressive fallback
    const progressiveFormats = selectProgressiveFormats(allFmts).map(f => isLive ? f : earliestCopy(f, allFmts));
    const defaultProgressive = [...progressiveFormats].sort((a, b) =>
      progressiveFormatScore(b) - progressiveFormatScore(a)
      || (Number(b.height) || 0) - (Number(a.height) || 0)
      || (Number(b.tbr) || 0) - (Number(a.tbr) || 0))[0];
    if (defaultProgressive && !avoidProgressive) {
      if (!isLive && mediaAvailableAt(defaultProgressive) > Date.now()
        && !await timing.measure('availability', availability.wait(defaultProgressive, true))) return pendingMedia();
      // WebKit probes bytes 0-1 before requesting MP4 metadata. Warm those
      // ranges and catch a rejected URL before sending it to the native player.
      // A timeout is inconclusive, so keep the normal range proxy available.
      if (!isLive && priority !== 'background') {
        const status = await timing.measure('validation', validateDirectMP4Source(defaultProgressive, PREFIX_BYTES, 1500, signal));
        signal?.throwIfAborted();
        if (status === 'expired') {
          rejectPlaybackSource(videoId, info);
          rejectedQuick = info._playbackMode === 'quick';
          await formatCache.deleteAsync(videoId);
          if (!forceRefresh && !renew) return buildRemoteManifest(true);
          recordManifestBuild(priority, 'none', buildStartedAt, { result: 'expired' });
          return null;
        }
      }
      const via = info._extractedVia || 'yt-dlp';
      const expires = Date.now() + publishTtlMs;
      const publishedProgressiveFormats = progressiveFormats.map(format => ({
        id: String(format.format_id),
        url: `/api/stream/${videoId}/fmt/${encodeURIComponent(String(format.format_id))}`,
        width: Number(format.width) || 0,
        height: Number(format.height) || 0,
        bandwidth: Math.max(0, Math.round((Number(format.tbr) || 0) * 1000)),
        codecs: [format.vcodec, format.acodec].filter(Boolean).join(','),
        mimeType: String(format.ext || '').toLowerCase() === 'webm' ? 'video/webm' : 'video/mp4',
        selected: String(format.format_id) === String(defaultProgressive.format_id),
      }));
      const defaultPublishedFormat = publishedProgressiveFormats.find(format => format.selected)!;
      const result = {
        source: {
          type: 'progressive',
          url: defaultPublishedFormat.url,
          mimeType: defaultPublishedFormat.mimeType,
          variants: publishedProgressiveFormats,
          selectedVariantId: defaultPublishedFormat.id,
          via,
        },
        // Rolling-deploy compatibility for older player bundles.
        progressive: defaultPublishedFormat.url,
        progressiveFormats: publishedProgressiveFormats,
        via,
      };
      await Promise.all([
        ...progressiveFormats.map(format => urlLookup.setAsync(`${videoId}:${format.format_id}`, {
          url: format.url,
          headers: sanitizeHeaders(format.http_headers),
          expires,
        })),
        mpdCache.setAsync(videoId, { data: result, meta: { playback: 'progressive', via }, expires }),
      ]);
      console.log(`[stream ${videoId}] using progressive (${progressiveFormats.length} qualities, default ${defaultProgressive.height || '?'}p), duration=${info.duration}s via ${via}`);
      logger.sampledInfo('manifest-perf', 'manifest-perf', {
        videoId,
        priority,
        playback: 'progressive',
        via,
        probeMs: dashProbeMs,
        probedFormats: probedFormatsCount,
        sourceFormats: mp4Video.length + mp4Audio.length,
        totalMs: Date.now() - buildStartedAt,
      });
      recordManifestBuild(priority, 'progressive', buildStartedAt, {
        probeMs: dashProbeMs,
        probedFormats: probedFormatsCount,
      });
      return result;
    }

    if (availability.retry()) return pendingMedia();
    recordManifestBuild(priority, 'none', buildStartedAt, { result: 'no_formats' });
    return null;
  }
}

export {
  buildMPD,
  prepareFeedVideo,
  generateSequenceLiveMPD,
  findEarliestAvailableSequence,
  hasCachedPlayback,
  isCurrentManifestShape,
  isSequenceAddressedLiveFormat,
  selectProgressiveFormats,
  sourceMP4Ranges,
};
