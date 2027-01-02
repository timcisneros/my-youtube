import { runtimeConfig } from '../../lib/runtime-config.js';
import { acquireLock, hasCacheRedis, hasRedis, releaseLock, renewLock, type LockHandle } from '../../lib/cache.js';
import { formatCache, mpdCache } from './shared.js';
import { incrementMetric, observeMetric } from '../../lib/performance-metrics.js';

const MANIFEST_LOCK_LEASE_MS = 30_000;
const MANIFEST_LOCK_WAIT_MS = 15_000;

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

// The lease covers local lookup, extraction, validation and at most one renewal.
export async function withManifestLease<T>(videoId: string, preferLocal: boolean,
  sourceExclusions: Parameters<typeof getSharedManifest>[1], build: () => Promise<T>) {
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
    return await build();
  } finally {
    if (manifestLockRenewTimer) clearInterval(manifestLockRenewTimer);
    if (manifestLockToken) await releaseLock(manifestLockKey, manifestLockToken);
  }
}

export { isCurrentManifestShape, hasCachedPlayback };
