import { randomUUID } from 'node:crypto';
import { getCacheRedisClient } from '../lib/cache.js';
import { incrementMetric } from '../lib/performance-metrics.js';
import { cache, LRUMap } from './shared.js';

const VERSION_TTL_SECONDS = 24 * 60 * 60;
const localVersions = new LRUMap<string, string>(1_000);

function exploreVersionKey(userId: string) {
  return `explore-cache-version:${userId}`;
}

async function getExploreCacheVersion(userId: string) {
  const redis = getCacheRedisClient();
  if (redis) {
    const key = exploreVersionKey(userId);
    try {
      const version = await redis.get(key);
      if (version) return version;

      // Use a new identity after a Redis eviction so an old local snapshot
      // cannot become current again. Concurrent readers converge via SET NX.
      const initialVersion = randomUUID();
      if (await redis.set(key, initialVersion, 'EX', VERSION_TTL_SECONDS, 'NX')) return initialVersion;
      return await redis.get(key) || initialVersion;
    } catch {
      incrementMetric('redis_errors_total', { client: 'cache' });
    }
  }

  const version = localVersions.get(userId) || randomUUID();
  localVersions.set(userId, version);
  return version;
}

async function invalidateExploreCache(userId: string) {
  const version = randomUUID();
  localVersions.set(userId, version);
  await Promise.all([cache.exploreVideos.deleteAsync(userId), cache.exploreSessionVideos.deleteAsync(userId)]);

  const redis = getCacheRedisClient();
  if (redis) {
    try {
      await redis.set(exploreVersionKey(userId), version, 'EX', VERSION_TTL_SECONDS);
    } catch {
      incrementMetric('redis_errors_total', { client: 'cache' });
    }
  }
}

export { getExploreCacheVersion, invalidateExploreCache };
