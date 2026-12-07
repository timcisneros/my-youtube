/** Explore feed caching and build coordination. */
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireLock, releaseLock, renewLock } from '../lib/cache.js';
import { runBoundedSingleFlight, SingleFlightCapacityError } from '../lib/bounded-singleflight.js';
import { observeMetric } from '../lib/performance-metrics.js';
import { getExploreCacheVersion } from './explore-cache.js';
import { buildExploreVideos } from './explore/build.js';
import {
  DEFAULT_EXPLORE_CONFIG, SESSION_DURATION_FATIGUE_START, SESSION_DURATION_MIN_SECONDS, type ExploreConfig,
} from './explore/config.js';
import type { ExploreDatabase, ExploreResult } from './explore/types.js';
import { cache, EXPLORE_TTL } from './shared.js';

const exploreInflight = new Map<string, Promise<ExploreResult>>();
const exploreSingleFlight = { name: 'explore_build', maxEntries: 100 } as const;
const EXPLORE_LOCK_LEASE_MS = 30_000;
const EXPLORE_STALE_GRACE_MS = 15 * 60 * 1000;
const SESSION_FEED_TTL_MS = 30_000;
const EARLIEST_SESSION_FATIGUE_MS = SESSION_DURATION_MIN_SECONDS * SESSION_DURATION_FATIGUE_START * 1000;

interface ExploreCacheEntry {
  data: ExploreResult;
  freshUntil?: number;
  expires: number;
  feedVersion: string;
  sessionStartMs?: number;
}

async function buildExploreVideosForBenchmark(
  userId: string,
  database: ExploreDatabase,
  config: ExploreConfig = DEFAULT_EXPLORE_CONFIG,
): Promise<ExploreResult> {
  return buildExploreVideos(userId, undefined, config, {
    database,
    instrument: false,
  });
}

function isFresh(entry: ExploreCacheEntry) {
  return Date.now() < (entry.freshUntil ?? entry.expires);
}

async function getCachedExplore(userId: string, feedVersion: string, sessionStartMs?: number): Promise<ExploreCacheEntry | undefined> {
  const feedCache = sessionStartMs === undefined ? cache.exploreVideos : cache.exploreSessionVideos;
  const local = feedCache.get(userId) as ExploreCacheEntry | undefined;
  const matches = (entry: ExploreCacheEntry | undefined) => entry?.feedVersion === feedVersion && entry.sessionStartMs === sessionStartMs;
  if (local && local.feedVersion !== feedVersion) feedCache.deleteLocal(userId);
  // A retained snapshot must not hide a fresh feed published by another worker.
  const cached = await feedCache.getAsync(userId, { skipLocal: !!local && (!matches(local) || !isFresh(local)) }) as ExploreCacheEntry | undefined;
  if (cached && matches(cached) && Date.now() < cached.expires) return cached;
  if (local && matches(local) && Date.now() < local.expires) return local;
}

async function getExploreVideos(userId: string, sessionStartMs?: number, config: ExploreConfig = DEFAULT_EXPLORE_CONFIG): Promise<ExploreResult> {
  // Fresh sessions share the regular feed until age can affect ranking. Keep only
  // the latest duration-adjusted snapshot per user and verify its session start.
  const rankedSessionStart = sessionStartMs && Date.now() - sessionStartMs >= EARLIEST_SESSION_FATIGUE_MS
    ? sessionStartMs
    : undefined;
  const feedCache = rankedSessionStart === undefined ? cache.exploreVideos : cache.exploreSessionVideos;
  const feedVersion = await getExploreCacheVersion(userId);
  const cached = await getCachedExplore(userId, feedVersion, rankedSessionStart);
  if (cached && isFresh(cached)) return cached.data;
  let stale = cached;
  const lockKey = rankedSessionStart === undefined ? `explore-build:${userId}:${feedVersion}`
    : `explore-session-build:${userId}:${feedVersion}:${rankedSessionStart}`;
  try {
    return await runBoundedSingleFlight(exploreInflight, lockKey, async () => {
      let token = await acquireLock(lockKey, EXPLORE_LOCK_LEASE_MS, 'best-effort');
      if (!token) {
        if (stale && Date.now() < stale.expires) return stale.data;
        const waitStartedAt = performance.now();
        const deadline = waitStartedAt + EXPLORE_LOCK_LEASE_MS;
        let retryMs = 25;
        try {
          // Feed versions may outlive several builds. Check the current cache
          // and lease directly so a previous completion cannot end this wait.
          while (!token) {
            const shared = await getCachedExplore(userId, feedVersion, rankedSessionStart);
            if (shared && Date.now() < shared.expires) return shared.data;
            const remainingMs = deadline - performance.now();
            if (remainingMs <= 0) break;
            await delay(Math.min(remainingMs, retryMs * (1 + Math.random())));
            retryMs = Math.min(250, retryMs * 2);
            token = await acquireLock(lockKey, EXPLORE_LOCK_LEASE_MS, 'best-effort');
          }
        } finally {
          observeMetric('explore_lock_wait_seconds', (performance.now() - waitStartedAt) / 1000);
        }
        if (!token) throw new Error('explore-build-lock-timeout');
      }
      const renewTimer = setInterval(() => {
        void renewLock(lockKey, token, EXPLORE_LOCK_LEASE_MS);
      }, EXPLORE_LOCK_LEASE_MS / 3);
      renewTimer.unref?.();
      try {
        const shared = await getCachedExplore(userId, feedVersion, rankedSessionStart);
        if (shared && isFresh(shared)) return shared.data;
        stale = shared ?? stale;
        const result = await buildExploreVideos(userId, rankedSessionStart, config);
        if (await getExploreCacheVersion(userId) === feedVersion) {
          const freshUntil = Date.now() + (rankedSessionStart === undefined ? EXPLORE_TTL : SESSION_FEED_TTL_MS);
          await feedCache.setAsync(userId, {
            data: result,
            freshUntil,
            expires: freshUntil + EXPLORE_STALE_GRACE_MS,
            feedVersion,
            sessionStartMs: rankedSessionStart,
          });
        }
        return result;
      } finally {
        clearInterval(renewTimer);
        await releaseLock(lockKey, token);
      }
    }, exploreSingleFlight);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (stale && Date.now() < stale.expires && (
      error instanceof SingleFlightCapacityError
      || message.startsWith('sqlite-explore-rss-snapshot-read-')
    ) && await getExploreCacheVersion(userId) === feedVersion) return stale.data;
    throw error;
  }
}

export { getExploreVideos, buildExploreVideosForBenchmark, DEFAULT_EXPLORE_CONFIG };
export type { ExploreConfig };
