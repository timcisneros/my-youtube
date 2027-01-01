import { cacheVideoDetailsFromInfo } from '../../youtube/index.js';
import logger from '../../lib/logger.js';
import { EXTRACTION_DEADLINE_MS, extractWithStrategy } from '../../lib/extraction-strategy.js';
import { hasAdaptiveMedia, hasCaptionTracks, mediaExtractionRichness, RICH_EXTRACTION } from '../../lib/extraction-richness.js';
import { acquireLock, renewLock, releaseLock, hasRedis, hasCacheRedis, type LockHandle } from '../../lib/cache.js';
import {
  withYtdlpSlot,
  formatCache,
  captionInfoCache,
  mpdCache,
  hlsCache,
  dedup,
  extractionInflight,
  CACHE_TTL,
} from './shared.js';
import { notifyExtractionStep } from './status.js';
import { hasQueue as hasExtractionQueue, enqueueExtraction } from '../../lib/extraction-queue.js';
import { compactExtractionResult, EXTRACTION_RETRY_DELAY_MS, mergeCaptionMetadata } from '../../lib/extraction-result.js';
import { incrementMetric, observeMetric } from '../../lib/performance-metrics.js';
import { SingleFlightCapacityError } from '../../lib/bounded-singleflight.js';
import type { ExtractionInfo } from '../../lib/ytdlp-extract.js';
import type { TrackListener } from '../../lib/playback-worker.js';
import { runtimeConfig } from '../../lib/runtime-config.js';
import { currentPlaybackAttemptId } from '../../lib/playback-trace.js';
import { verificationDeadline } from '../../lib/playback-availability.js';

const EXTRACTION_LOCK_LEASE_MS = 30_000;
const EXTRACTION_WAIT_MS = EXTRACTION_DEADLINE_MS + 10_000;
const extractionEnrichmentInflight = new Map<string, Promise<unknown>>();
const pendingDetails = new Map<string, Promise<unknown>>();

// A metadata request made immediately after a fast start joins the original
// lookup. It never starts another extraction or caches a provisional absence.
export async function waitForPlaybackDetails(videoId: string) {
  await pendingDetails.get(videoId)?.catch(() => {});
}

// Stale-while-revalidate: return expired data immediately, refresh in background
function getCached(videoId, { staleOk = false } = {}) {
  const entry = formatCache.get(videoId);
  if (!entry) return null;
  if (Date.now() < entry.expires) return entry.data;
  // Entry is expired — serve stale if allowed, trigger background refresh
  if (staleOk) {
    if (!extractionInflight.has(videoId)) {
      // Keep stale entry — extractFormats overwrites on success via setCache.
      // If refresh fails, stale data is still available for the next caller.
      extractFormats(videoId, { priority: 'background' }).catch(err => console.warn(`[stale-refresh ${videoId}]`, err.message));
    }
    return entry.data;
  }
  formatCache.deleteLocal(videoId);
  return null;
}

// Degraded extractions (single progressive rendition, no captions — what
// restricted sessions receive) must not pin poor playback for the full TTL.
// They are cached briefly so the next page load retries and converges on a
// rich result, while rich results earn the full cache lifetime.
const BASIC_EXTRACTION_TTL_MS = Math.min(CACHE_TTL, runtimeConfig.streaming.basicExtractionTtlMs);

// Reuse complete VOD ladders until shortly before the first direct URL
// expires. Never extend a live, incomplete, or undated generation.
export function playbackCacheTtl(info, now = Date.now()) {
  const rich = mediaExtractionRichness(info) >= RICH_EXTRACTION;
  const normal = rich ? CACHE_TTL : BASIC_EXTRACTION_TTL_MS;
  if (info.is_live || !['not_live', 'was_live'].includes(info.live_status)) return normal;
  let earliest = Infinity;
  let allDated = true;
  for (const format of info.formats || []) {
    if (!format.url || (format.protocol && !/^https?$/.test(format.protocol))) continue;
    const expiry = Number(/[?&]expire=(\d+)(?:&|$)/.exec(format.url)?.[1]) * 1000;
    if (Number.isSafeInteger(expiry)) earliest = Math.min(earliest, expiry);
    else allDated = false;
  }
  if (!Number.isFinite(earliest)) return normal;
  const limit = rich && allDated ? 6 * 60 * 60_000 : normal;
  return Math.max(0, Math.min(limit, earliest - now - 5 * 60_000));
}

async function setCache(videoId, data, options: { captionOnly?: boolean; ttlMs?: number } = {}) {
  if (options.captionOnly) {
    if (hasCaptionTracks(data)) {
      await captionInfoCache.setAsync(videoId, {
        data,
        expires: Date.now() + CACHE_TTL,
      });
    }
    const current = await formatCache.getAsync(videoId);
    if (!current?.data) return;
    await formatCache.setAsync(videoId, {
      data: mergeCaptionMetadata(current.data, data),
      // Refreshing captions must not extend the lifetime of signed playback
      // URLs or replace the media generation referenced by an existing MPD.
      expires: current.expires,
    });
    return;
  }
  const ttlMs = options.ttlMs ?? playbackCacheTtl(data);
  const expires = typeof data._retryAt === 'number' ? data._retryAt : Date.now() + ttlMs;
  if (expires <= Date.now()) return;
  await formatCache.setAsync(videoId, { data, expires });
  if (hasCaptionTracks(data)) {
    // The caption cache outlives some media generations. Avoid serializing
    // and retaining the complete signed format ladder a second time.
    const { id, is_live, live_status, subtitles, automatic_captions } = data;
    await captionInfoCache.setAsync(videoId, {
      data: { id, is_live, live_status, subtitles, automatic_captions },
      expires: Date.now() + CACHE_TTL,
    });
  }
}

function getCachedCaptions(videoId: string) {
  const captionEntry = captionInfoCache.get(videoId);
  if (captionEntry?.data && Date.now() < captionEntry.expires && hasCaptionTracks(captionEntry.data)) {
    return captionEntry.data;
  }
  const playback = getCached(videoId, { staleOk: true });
  return hasCaptionTracks(playback) ? playback : null;
}

function extractionSatisfies(info, options: { preferRich?: boolean; preferCaptions?: boolean }) {
  if (!info) return false;
  if (info._verificationRequired) return true;
  if (options.preferCaptions) return hasCaptionTracks(info);
  if (options.preferRich) return hasAdaptiveMedia(info) || info._permanent === true;
  return true;
}

// Do not serialize a usable VOD behind channel lookups, topic derivation
// or database writes. Preserve synchronous publication for live status.
async function publishDetails(videoId: string, info, priority: string) {
  if (priority === 'background' || info.is_live || info.live_status === 'is_live') {
    await cacheVideoDetailsFromInfo(videoId, info);
  } else {
    setImmediate(() => {
      void cacheVideoDetailsFromInfo(videoId, info).catch(() => {
        incrementMetric('playback_metadata_errors_total');
      });
    });
  }
  scheduleBasicExtractionEnrichment(videoId, info, priority);
}

function scheduleBasicExtractionEnrichment(videoId: string, info, priority: string) {
  if (
    priority !== 'playback'
    || verificationDeadline()
    || hasAdaptiveMedia(info)
    || extractionEnrichmentInflight.has(videoId)
  ) return;

  // Startup publication and quality discovery are separate lifecycles. A
  // basic answer starts playback immediately; this low-priority generation
  // keeps looking for the adaptive ladder without holding the viewer behind
  // the extraction deadline that produced it.
  setImmediate(() => {
    if (verificationDeadline()) return;
    void dedup(extractionEnrichmentInflight, videoId, async () => {
      const enrichedInfo: ExtractionInfo | null = await extractFormats(videoId, {
        priority: 'background',
        forceRefresh: true,
        preferRich: true,
      });
      if (!hasAdaptiveMedia(enrichedInfo)) {
        incrementMetric('extraction_enrichment_total', { result: 'basic' });
        return;
      }
      await setCache(videoId, enrichedInfo);
      await Promise.all([
        mpdCache.deleteAsync(videoId),
        hlsCache.deleteAsync(videoId),
        cacheVideoDetailsFromInfo(videoId, enrichedInfo),
      ]);
      incrementMetric('extraction_enrichment_total', { result: 'rich' });
      logger.sampledInfo('extraction-enrichment', 'extraction enrichment published', {
        videoId,
        via: enrichedInfo._extractedVia || 'unknown',
        formats: enrichedInfo.formats?.length || 0,
      });
    }, { name: 'stream_extraction_enrichment', maxEntries: 128 }).catch(error => {
      incrementMetric('extraction_enrichment_total', { result: 'error' });
      logger.warn('extraction enrichment failed', {
        videoId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
}

async function extractFormats(videoId, options: {
  onTracks?: TrackListener;
  signal?: AbortSignal;
  priority?: 'playback' | 'background' | 'prefetch';
  forceRefresh?: boolean;
  renewVod?: boolean;
  preferRich?: boolean;
  preferCaptions?: boolean;
} = {}) {
  const priority = options.priority || 'playback';
  const refreshKind = options.preferCaptions ? 'captions' : options.preferRich ? 'rich' : 'any';
  const capabilityKey = refreshKind === 'any' ? videoId : `${refreshKind}:${videoId}`;
  const flightKey = options.forceRefresh ? `refresh:${capabilityKey}` : capabilityKey;
  const lockPrefix = options.forceRefresh ? 'extract-refresh' : 'extract';
  const extractionLockKey = `${lockPrefix}${runtimeConfig.streaming.youtubeProxyCacheSuffix}:${capabilityKey}`;
  // A manual refresh or an alternate rendition must respect the same pause
  // as the original watch request, including in another web worker.
  if (options.forceRefresh || options.preferRich || options.preferCaptions) {
    const paused = (await formatCache.getAsync(videoId))?.data;
    if (paused?._verificationRequired) return paused;
  }
  const cached = options.forceRefresh
    ? null
    : options.preferCaptions ? getCachedCaptions(videoId) : getCached(videoId);
  if (extractionSatisfies(cached, options)) return cached;
  // A refresh has already invalidated the old URLs. New readers can share
  // its result, but a forced refresh must never join the older generation.
  const localRequest = extractionInflight.get(flightKey)
    || (!options.forceRefresh && extractionInflight.get(`refresh:${capabilityKey}`));
  if (localRequest) {
    logger.debug('playback attempt joined local extraction', {
      videoId,
      playbackAttemptId: currentPlaybackAttemptId() || undefined,
    });
    return localRequest;
  }

  // Capability generations may reuse a broader in-flight extraction only
  // after its result proves it satisfies their contract. Conversely, ordinary
  // playback can join either richer generation immediately. This avoids both
  // false deduplication and duplicate yt-dlp processes on a cold watch page.
  if (!options.forceRefresh) {
    if (refreshKind === 'any') {
      const richerRequest = extractionInflight.get(`refresh:rich:${videoId}`)
        || extractionInflight.get(`rich:${videoId}`)
        || extractionInflight.get(`captions:${videoId}`);
      if (richerRequest) return richerRequest;
    } else {
      const broaderRequest = extractionInflight.get(videoId);
      if (broaderRequest) {
        const broaderResult = await broaderRequest;
        if (extractionSatisfies(broaderResult, options)) return broaderResult;
      }
    }
  }

  // Cross-worker dedup: check if another worker already has the result in Redis
  let extractionLockToken: LockHandle | null = null;
  let lockRenewTimer: NodeJS.Timeout | null = null;
  if (hasCacheRedis() && !options.forceRefresh) {
    const cache = options.preferCaptions ? captionInfoCache : formatCache;
    const redisEntry = await cache.getAsync(videoId);
    if (
      redisEntry && redisEntry.data && Date.now() < redisEntry.expires
      && extractionSatisfies(redisEntry.data, options)
    ) return redisEntry.data;
  }

  // A distributed lock is only useful when its owner can publish the result
  // to a shared cache for waiters. BullMQ still deduplicates extraction jobs if
  // the volatile cache Redis is temporarily unavailable.
  if (hasRedis() && hasCacheRedis()) {
    // Try to acquire extraction lock — if another worker is extracting, wait for result
    extractionLockToken = await acquireLock(extractionLockKey, EXTRACTION_LOCK_LEASE_MS, 'best-effort');
    if (!extractionLockToken) {
      // A request in this process may have populated the in-flight map while
      // the Redis checks above were pending. Join it instead of polling Redis.
      const newlyLocalRequest = extractionInflight.get(flightKey);
      if (newlyLocalRequest) return newlyLocalRequest;
      // Another worker is extracting — poll Redis for result
      const waitDeadline = Date.now() + EXTRACTION_WAIT_MS;
      while (Date.now() < waitDeadline) {
        await new Promise(r => setTimeout(r, 1000 + Math.random() * 500));
        const cache = options.preferCaptions ? captionInfoCache : formatCache;
        const entry = await cache.getAsync(videoId);
        if (
          entry && entry.data && Date.now() < entry.expires
          && extractionSatisfies(entry.data, options)
        ) return entry.data;
      }
      // Do not start a duplicate after waiting. The current owner may still be
      // publishing its result, and a retry will join the same queue job.
      return { formats: [], duration: 0, _pending: true, _unavailable: 'Extraction is still in progress. Try again in a moment.' };
    }
    if (extractionLockToken.scope === 'distributed') {
      lockRenewTimer = setInterval(() => {
          void renewLock(extractionLockKey, extractionLockToken, EXTRACTION_LOCK_LEASE_MS).then((renewed) => {
          if (!renewed) console.warn(`[stream ${videoId}] extraction ownership lease was lost`);
        });
      }, Math.floor(EXTRACTION_LOCK_LEASE_MS / 3));
      if (typeof lockRenewTimer.unref === 'function') lockRenewTimer.unref();
    }
  }

  try {
    let publishMedia: (info: ExtractionInfo) => void;
    const media = options.onTracks && new Promise<ExtractionInfo>(resolve => { publishMedia = resolve; });
    const full = dedup(extractionInflight, flightKey, async () => {
      if (options.forceRefresh && !options.preferCaptions) pendingDetails.delete(videoId);
      const startedAt = Date.now();
      let queueWaitMs = 0;
      let metricResult = 'error';
      let metricMode = 'local';
      try {
      // Redis deployments have one authoritative extraction path: the BullMQ
      // worker. A wait timeout never starts the same expensive job in the web
      // process while the worker is still alive.
      if (hasExtractionQueue()) {
        metricMode = 'worker';
        notifyExtractionStep(videoId, 'queue');
        const queued = await enqueueExtraction(videoId, {
          timeoutMs: EXTRACTION_WAIT_MS,
          priority,
          forceRefresh: options.forceRefresh === true,
          preferRich: options.preferRich === true,
          preferCaptions: options.preferCaptions === true,
          playbackAttemptId: currentPlaybackAttemptId(),
        });
        queueWaitMs = queued?.waitMs || 0;
        if (queued?.status === 'completed' && queued.result) {
          const result = compactExtractionResult(queued.result);
          const fmts = result.formats || [];
          if (fmts.length > 0) {
            const hlsCount = fmts.filter(f => f.protocol && f.protocol.startsWith('m3u8') && f.vcodec && f.vcodec !== 'none').length;
            const directCount = fmts.filter(f => f.url && (!f.protocol || f.protocol === 'https' || f.protocol === 'http')).length;
            console.log(`[stream ${videoId}] ${fmts.length} formats (${hlsCount} HLS, ${directCount} direct) via extraction-worker (${result._extractedVia || 'unknown'})`);
            await setCache(videoId, result, { captionOnly: options.preferCaptions === true });
            if (!options.preferCaptions) {
              await publishDetails(videoId, result, priority);
            }
          } else {
            await setCache(videoId, result, {
              captionOnly: options.preferCaptions === true,
              ttlMs: EXTRACTION_RETRY_DELAY_MS,
            });
            if (!options.preferCaptions && result.live_status && result.live_status !== 'not_live') {
              await cacheVideoDetailsFromInfo(videoId, result);
            }
          }
          metricResult = fmts.length > 0 ? 'success' : 'unavailable';
          logger.sampledInfo('extraction-perf', 'extraction-perf', {
            videoId,
            playbackAttemptId: currentPlaybackAttemptId() || undefined,
            priority,
            via: result._extractedVia || 'worker',
            queueWaitMs,
            totalMs: Date.now() - startedAt,
            workerTimings: result._extractionTimings || null,
          });
          return result;
        }
        if (queued?.status === 'pending') {
          metricResult = 'pending';
          logger.sampledInfo('extraction-perf', 'extraction-perf', {
            videoId,
            priority,
            status: 'pending',
            queueWaitMs,
            totalMs: Date.now() - startedAt,
          });
          return { formats: [], duration: 0, _pending: true, _unavailable: 'Extraction is queued and still running. Try again in a moment.' };
        }
        if (queued?.status === 'overloaded') {
          metricResult = 'overloaded';
          return {
            formats: [],
            duration: 0,
            _overloaded: true,
            _unavailable: priority === 'playback'
              ? 'Playback capacity is temporarily full. Try again in a moment.'
              : 'Background extraction capacity is full.',
          };
        }
        metricResult = 'unavailable';
        return {
          formats: [],
          duration: 0,
          _unavailable: 'The extraction worker could not complete this video. Try again shortly.',
          _retryAt: queued?.retryAt || Date.now() + EXTRACTION_RETRY_DELAY_MS,
        };
      }

      let extractedInfo = await extractWithStrategy(videoId, withYtdlpSlot, {
        onTracks: options.onTracks,
        signal: options.signal,
        priority,
        renewVod: options.renewVod === true,
        forceRefresh: options.forceRefresh === true,
        preferRich: options.preferRich === true,
        preferCaptions: options.preferCaptions === true,
        onStep: (step) => notifyExtractionStep(videoId, step),
        logTag: 'yt-dlp',
      });
      // A superseded feed prediction is not evidence of playback failure.
      options.signal?.throwIfAborted();
      if (extractedInfo?._completion !== undefined) {
        const { _completion, ...selection } = extractedInfo;
        const publishedAt = performance.now();
        pendingDetails.set(videoId, full);
        publishMedia(selection);
        incrementMetric('playback_early_media_total', { mode: String(selection._playbackMode) });
        extractedInfo = await _completion;
        options.signal?.throwIfAborted();
        observeMetric('playback_details_after_media_ms', performance.now() - publishedAt);
        // A refresh can replace this generation while metadata is in flight.
        // Never install a stale result or turn a late failure into a cached
        // unavailability for the already-playing video.
        if (pendingDetails.get(videoId) !== full || !extractedInfo?.formats?.length
          || extractedInfo.id !== videoId) {
          incrementMetric('playback_details_skipped_total');
          return selection;
        }
      }
      // parseExtractionJsonBuffer has already bounded worker output.
      const info = extractedInfo?._playbackMode ? extractedInfo : compactExtractionResult(extractedInfo);

      if (!info) {
        metricResult = 'unavailable';
        const msg = 'Extraction failed within the bounded backend deadline. YouTube may be rate-limiting or requiring fresh cookies.';
        console.error(`[stream ${videoId}] ${msg}`);
        const empty = {
          formats: [],
          duration: 0,
          _unavailable: msg,
          _retryAt: Date.now() + EXTRACTION_RETRY_DELAY_MS,
        };
        if (!options.signal) await setCache(videoId, empty, { captionOnly: options.preferCaptions === true });
        return empty;
      }

      if (info._verificationRequired) {
        metricResult = 'unavailable';
        if (priority === 'playback') await setCache(videoId, info, { captionOnly: options.preferCaptions === true });
        return info;
      }
      if (info._permanent) {
        metricResult = 'permanent';
        const { _permanent, ...result } = info;
        await setCache(videoId, result, { captionOnly: options.preferCaptions === true });
        if (!options.preferCaptions && result.live_status && result.live_status !== 'not_live') {
          await cacheVideoDetailsFromInfo(videoId, result);
        }
        return result;
      }

      const fmts = info.formats || [];
      const hlsCount = fmts.filter(f => f.protocol && f.protocol.startsWith('m3u8') && f.vcodec && f.vcodec !== 'none').length;
      const directCount = fmts.filter(f => f.url && (!f.protocol || f.protocol === 'https' || f.protocol === 'http')).length;
      console.log(`[stream ${videoId}] ${fmts.length} formats (${hlsCount} HLS, ${directCount} direct), duration=${info.duration}s via ${info._extractedVia || 'yt-dlp'}`);
      await setCache(videoId, info, { captionOnly: options.preferCaptions === true });
      if (!options.preferCaptions) {
        await publishDetails(videoId, info, priority);
      }
      metricResult = 'success';
      logger.sampledInfo('extraction-perf', 'extraction-perf', {
        videoId,
        playbackAttemptId: currentPlaybackAttemptId() || undefined,
        priority,
        via: info._extractedVia || 'yt-dlp',
        queueWaitMs,
        totalMs: Date.now() - startedAt,
        backendTimings: info._extractionTimings || null,
      });
      return info;
      } finally {
        if (pendingDetails.get(videoId) === full) pendingDetails.delete(videoId);
        incrementMetric('extraction_requests_total', {
          priority,
          mode: metricMode,
          result: metricResult,
        });
        observeMetric('extraction_request_duration_seconds', (Date.now() - startedAt) / 1000, {
          priority,
          mode: metricMode,
          result: metricResult,
        });
        if (queueWaitMs > 0) {
          observeMetric('extraction_queue_wait_seconds', queueWaitMs / 1000, { priority });
        }
        if (lockRenewTimer) clearInterval(lockRenewTimer);
        if (extractionLockToken) await releaseLock(extractionLockKey, extractionLockToken);
      }
    }, { name: 'stream_extraction', maxEntries: 256 });
    // Only the manifest owner can take the fast response. Single-flight
    // joiners, cache writers and metadata consumers still get the full result.
    return await (media !== undefined ? Promise.race([media, full]) : full);
  } catch (error) {
    // Capacity can be reached after a distributed lease was acquired but before
    // the single-flight owner starts. Release that unused lease immediately.
    if (error instanceof SingleFlightCapacityError) {
      if (lockRenewTimer) clearInterval(lockRenewTimer);
      if (extractionLockToken) await releaseLock(extractionLockKey, extractionLockToken);
    }
    throw error;
  }
}

export {
  getCached,
  getCachedCaptions,
  extractFormats,
  EXTRACTION_WAIT_MS,
};
