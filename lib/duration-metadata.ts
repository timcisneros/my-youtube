import { operationalEnvironment } from './runtime-config.js';
import { mediaMetadataDatabase as db } from './database-repositories.js';
import { fetchVideoMeta } from '../yt-meta.js';
import { acquireLock, renewLock, releaseLock, SharedLRUMap } from './cache.js';
import { incrementMetric, setMetricGauge } from './performance-metrics.js';
import { publishVideoStatus } from './video-status-topic.js';
import type { VideoTopic } from './video-topics.js';

interface VideoMetadata {
  id: string;
  duration: number;
  liveStatus: string;
  viewCount: number | null;
  viewCountKind?: 'concurrent' | 'lifetime';
  viewCountKnown?: boolean;
  publishedAt: string;
  title: string;
  channelTitle: string;
  channelId: string;
  categoryId: string;
  categoryTitle: string;
  topics: VideoTopic[];
}

interface ActiveMetadataRequest {
  controller: AbortController;
  consumers: number;
  promise: Promise<VideoMetadata | null>;
}

interface ResolveMetadataOptions {
  signal?: AbortSignal;
  mode?: 'full' | 'lightweight';
  skipStoredLookup?: boolean;
}

const metadataInflight = new Map<string, ActiveMetadataRequest>();
const MAX_METADATA_INFLIGHT = Math.max(16, Number(operationalEnvironment.MAX_METADATA_INFLIGHT) || 256);
const metadataNegativeCache = new SharedLRUMap(2000, 'duration-negative-v1', { maxL1Bytes: 2 * 1024 * 1024, maxL1ValueBytes: 16 * 1024 });
const METADATA_LEASE_MS = 30_000;
const METADATA_NEGATIVE_TTL_MS = Math.max(60_000, Number(operationalEnvironment.DURATION_NEGATIVE_TTL_MS) || 10 * 60_000);

function abortError(signal?: AbortSignal) {
  return signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal);
}

function abortableDelay(ms: number, signal?: AbortSignal) {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function isNegativeCached(videoId: string) {
  const entry = await metadataNegativeCache.getAsync(videoId);
  return Boolean(entry && Date.now() < entry.expires);
}

async function readStoredMetadata(videoId: string): Promise<VideoMetadata | null> {
  const stored = await db.getThumbnailMetadata([videoId]);
  const duration = stored.durations[videoId];
  const liveStatus = stored.liveStatuses[videoId];
  if (duration === undefined && liveStatus === undefined) return null;
  return {
    id: videoId,
    duration: duration || 0,
    liveStatus: liveStatus || 'not_live',
    viewCount: stored.viewCounts[videoId] ?? null,
    publishedAt: stored.publishedAt[videoId] || '',
    title: stored.titles[videoId] || '',
    channelTitle: stored.channelTitles[videoId] || '',
    channelId: stored.channelIds[videoId] || '',
    categoryId: stored.categoryIds[videoId] || '',
    categoryTitle: stored.categoryTitles[videoId] || '',
    topics: (await db.getVideoTopics([videoId]))[videoId] || [],
  };
}

async function resolveOwned(
  videoId: string,
  signal: AbortSignal | undefined,
  options: ResolveMetadataOptions,
): Promise<VideoMetadata | null> {
  throwIfAborted(signal);
  if (!options.skipStoredLookup) {
    const stored = await readStoredMetadata(videoId);
    if (stored) return stored;
  }
  if (!options.skipStoredLookup && await isNegativeCached(videoId)) return null;

  const lockKey = `duration-meta:${videoId}`;
  let token = await acquireLock(lockKey, METADATA_LEASE_MS, 'best-effort');
  if (!token) {
    // Another worker owns the lookup. Poll the shared database instead of
    // launching the same API/scrape/yt-dlp fallback chain again.
    for (let attempt = 0; attempt < 40; attempt++) {
      await abortableDelay(250, signal);
      if (!options.skipStoredLookup) {
        const value = await readStoredMetadata(videoId);
        if (value) return value;
        if (await isNegativeCached(videoId)) return null;
      }
      if ((options.mode || 'full') === 'full') {
        token = await acquireLock(lockKey, METADATA_LEASE_MS, 'best-effort');
        if (token) break;
      } else if (options.skipStoredLookup) {
        // The lock owner will publish its fresh result. Do not mistake the
        // pre-existing database row for completion of this forced refresh.
        return null;
      }
    }
    // A lightweight badge lookup may have released the lease without finding
    // metadata. Give a full caller one chance to take ownership and continue
    // through its heavier compatibility fallbacks.
    if (!token && (options.mode || 'full') === 'full') {
      token = await acquireLock(lockKey, METADATA_LEASE_MS, 'best-effort');
    }
    if (!token) return null;
  }

  const renewTimer = setInterval(() => {
    void renewLock(lockKey, token, METADATA_LEASE_MS);
  }, 10_000);
  if (typeof renewTimer.unref === 'function') renewTimer.unref();
  try {
    const mode = options.mode || 'full';
    const value = await fetchVideoMeta(videoId, { timeoutMs: 6000, signal, mode });
    throwIfAborted(signal);
    if (!value) {
      // API-only cosmetic lookups must not suppress a later full resolver.
      if (mode === 'full') {
        await metadataNegativeCache.setAsync(videoId, { expires: Date.now() + METADATA_NEGATIVE_TTL_MS });
      }
      return null;
    }
    metadataNegativeCache.delete(videoId);
    await db.setVideoMetadata(
      videoId,
      value.duration,
      value.liveStatus,
      value.viewCount,
      value.publishedAt,
      {
        title: value.title,
        channelTitle: value.channelTitle,
        channelId: value.channelId,
        categoryId: value.categoryId,
        categoryTitle: value.categoryTitle,
      },
    );
    const topicsBySource = new Map<string, VideoTopic[]>();
    for (const topic of value.topics || []) {
      const key = `${topic.source}\u0000${topic.modelVersion}`;
      const group = topicsBySource.get(key) || [];
      group.push(topic);
      topicsBySource.set(key, group);
    }
    await Promise.all([...topicsBySource].map(([key, topics]) => {
      const [source, modelVersion] = key.split('\u0000');
      return db.setVideoTopics(videoId, topics, source, modelVersion);
    }));
    await publishVideoStatus(value);
    return value;
  } finally {
    clearInterval(renewTimer);
    await releaseLock(lockKey, token);
  }
}

function subscribe(active: ActiveMetadataRequest, signal?: AbortSignal): Promise<VideoMetadata | null> {
  active.consumers++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      active.consumers--;
      if (active.consumers === 0) active.controller.abort(new Error('duration metadata has no consumers'));
    };
    const onAbort = () => {
      release();
      reject(abortError(signal));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    active.promise.then(
      value => { release(); resolve(value); },
      error => { release(); reject(error); },
    );
  });
}

function resolveOne(videoId: string, options: ResolveMetadataOptions): Promise<VideoMetadata | null> {
  const mode = options.mode || 'full';
  const inflightKey = `${mode}:${options.skipStoredLookup ? 'fresh' : 'cached'}:${videoId}`;
  const existing = metadataInflight.get(inflightKey);
  if (existing !== undefined) return subscribe(existing, options.signal);
  if (metadataInflight.size >= MAX_METADATA_INFLIGHT) {
    incrementMetric('singleflight_rejections_total', { registry: 'duration_metadata' });
    return Promise.resolve(null);
  }
  const controller = new AbortController();
  const active: ActiveMetadataRequest = {
    controller,
    consumers: 0,
    promise: resolveOwned(videoId, controller.signal, options),
  };
  metadataInflight.set(inflightKey, active);
  setMetricGauge('singleflight_active', metadataInflight.size, { registry: 'duration_metadata' });
  const cleanup = () => {
    if (metadataInflight.get(inflightKey) === active) metadataInflight.delete(inflightKey);
    setMetricGauge('singleflight_active', metadataInflight.size, { registry: 'duration_metadata' });
  };
  void active.promise.then(cleanup, cleanup);
  return subscribe(active, options.signal);
}

async function resolveVideoMetadata(videoIds: string[], concurrency = 3, options: ResolveMetadataOptions = {}): Promise<Map<string, VideoMetadata>> {
  const unique = [...new Set(videoIds)];
  const results = new Map<string, VideoMetadata>();
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
    while (next < unique.length && !options.signal?.aborted) {
      const videoId = unique[next++];
      try {
        const value = await resolveOne(videoId, options);
        if (value) results.set(videoId, value);
      } catch (error) {
        if (options.signal?.aborted) return;
        throw error;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

async function refreshVideoMetadata(
  videoId: string,
  options: Omit<ResolveMetadataOptions, 'skipStoredLookup'> = {},
) {
  return resolveOne(videoId, { ...options, skipStoredLookup: true });
}

export { refreshVideoMetadata, resolveVideoMetadata };
export type { VideoMetadata };
