import { createHash } from 'node:crypto';
import LRUMap from './lru-map.js';
import { getRedisClient, hasRedis } from './cache.js';
import { incrementMetric } from './performance-metrics.js';
import { runtimeConfig } from './runtime-config.js';

type LocalBucket = { tokens: number; last: number };
type LocalExtractionWindow = { videos: Set<string>; expiresAt: number };

const TOKEN_BUCKET_SCRIPT = `
local current = redis.call('HMGET', KEYS[1], 'tokens', 'last')
local tokens = tonumber(current[1]) or tonumber(ARGV[2])
local last = tonumber(current[2]) or tonumber(ARGV[1])
local now = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local rate = tonumber(ARGV[3])
tokens = math.min(capacity, tokens + math.max(0, now - last) * rate / 1000)
local allowed = 0
if tokens >= 1 then tokens = tokens - 1 allowed = 1 end
redis.call('HSET', KEYS[1], 'tokens', tokens, 'last', now)
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[4]))
return allowed
`;

const EXTRACTION_WINDOW_SCRIPT = `
if redis.call('HEXISTS', KEYS[1], ARGV[3]) == 1 then return 1 end
local count = tonumber(redis.call('HGET', KEYS[1], 'count')) or 0
if count >= tonumber(ARGV[1]) then return 0 end
redis.call('HSET', KEYS[1], ARGV[3], 1, 'count', count + 1)
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
return 1
`;

function identityDigest(identity: string) {
  return createHash('sha256').update(identity || 'unknown').digest('base64url').slice(0, 22);
}

class RequestAdmission {
  private localBuckets = new LRUMap<string, LocalBucket>(60_000);
  private localExtractionWindows = new LRUMap<string, LocalExtractionWindow>(20_000);

  private localPolicy(capacity: number, refillPerSecond: number) {
    const workers = runtimeConfig.cluster.workerCount;
    return {
      capacity: Math.max(1, Math.ceil(capacity / workers)),
      refillPerSecond: Math.max(0.25, refillPerSecond / workers),
    };
  }

  private consumeLocal(policy: string, identity: string, capacity: number, refillPerSecond: number) {
    const local = this.localPolicy(capacity, refillPerSecond);
    const key = `${policy}:${identity}`;
    const now = Date.now();
    const bucket = this.localBuckets.get(key) || { tokens: local.capacity, last: now };
    bucket.tokens = Math.min(
      local.capacity,
      bucket.tokens + ((now - bucket.last) / 1000) * local.refillPerSecond,
    );
    bucket.last = now;
    this.localBuckets.set(key, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens--;
    return true;
  }

  async consume(policy: string, identity: string, capacity: number, refillPerSecond: number) {
    const redis = getRedisClient();
    if (hasRedis() && redis) {
      const ttlMs = Math.max(60_000, Math.ceil((capacity / refillPerSecond) * 2_000));
      try {
        const allowed = await redis.eval(
          TOKEN_BUCKET_SCRIPT,
          1,
          `admission:token:${policy}:${identityDigest(identity)}`,
          String(Date.now()),
          String(capacity),
          String(refillPerSecond),
          String(ttlMs),
        );
        return Number(allowed) === 1;
      } catch {
        incrementMetric('admission_fallbacks_total', { policy });
      }
    }
    return this.consumeLocal(policy, identity, capacity, refillPerSecond);
  }

  private consumeExtractionLocal(identity: string, videoId: string, limit: number) {
    const now = Date.now();
    const maximum = Math.ceil(limit / runtimeConfig.cluster.workerCount);
    let window = this.localExtractionWindows.get(identity);
    if (!window || window.expiresAt <= now) {
      window = { videos: new Set(), expiresAt: now + runtimeConfig.admission.extractionWindowMs };
    }
    if (window.videos.has(videoId)) return true;
    if (window.videos.size >= maximum) return false;
    window.videos.add(videoId);
    this.localExtractionWindows.set(identity, window);
    return true;
  }

  async consumeExtraction(identity: string, videoId: string, speculative = false) {
    // Predictions share the ordinary window. They cannot spend the last
    // half of it, and watching an already counted video remains free.
    const burst = runtimeConfig.admission.extractionBurst;
    const limit = speculative ? Math.floor(burst / 2) : burst;
    const redis = getRedisClient();
    if (hasRedis() && redis) {
      try {
        const allowed = await redis.eval(
          EXTRACTION_WINDOW_SCRIPT,
          1,
          `admission:extract:${identityDigest(identity)}`,
          String(limit),
          String(runtimeConfig.admission.extractionWindowMs),
          `video:${videoId || 'unknown'}`,
        );
        return Number(allowed) === 1;
      } catch {
        incrementMetric('admission_fallbacks_total', { policy: 'extraction' });
      }
    }
    return this.consumeExtractionLocal(identity, videoId || 'unknown', limit);
  }
}

const requestAdmission = new RequestAdmission();

export { requestAdmission };
