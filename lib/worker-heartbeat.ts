import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { runtimeConfig } from './runtime-config.js';

type WorkerRole = 'extraction' | 'downloads' | 'rss-refresh' | 'playlist-refresh';
type HeartbeatRedis = Pick<Redis, 'zadd' | 'zrem' | 'zremrangebyscore' | 'zcount' | 'zrangebyscore'>;
type WorkerHeartbeat = {
  reachable: boolean;
  workers: number;
  identities: string[];
};
type WorkerLossOptions = {
  signal?: AbortSignal;
  pollMs?: number;
};

const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_STALE_MS = 20_000;
let healthRedis: Redis | null = null;
let healthRedisConnectPromise: Promise<void> | null = null;
const observationCache = new WeakMap<object, Map<WorkerRole, {
  expiresAt: number;
  value: WorkerHeartbeat;
}>>();

function heartbeatKey(role: WorkerRole) {
  return `worker-heartbeats:${role}`;
}

function heartbeatIdentity(member: string) {
  const separator = member.indexOf('|');
  return separator === -1 ? '' : member.slice(0, separator);
}

function startWorkerHeartbeat(
  redis: HeartbeatRedis,
  role: WorkerRole,
  options: { identity?: string } = {},
) {
  const member = `${options.identity || ''}|${process.pid}:${randomUUID()}`;
  let stopped = false;
  const beat = async () => {
    if (stopped) return;
    const now = Date.now();
    await Promise.all([
      redis.zadd(heartbeatKey(role), now, member),
      redis.zremrangebyscore(heartbeatKey(role), '-inf', now - HEARTBEAT_STALE_MS),
    ]);
  };
  void beat().catch(() => {});
  const timer = setInterval(() => void beat().catch(() => {}), HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  return async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    await redis.zrem(heartbeatKey(role), member).catch(() => 0);
  };
}

async function observeWorkerAvailability(
  redis: HeartbeatRedis,
  role: WorkerRole,
  cacheMs = 2_000,
): Promise<WorkerHeartbeat> {
  const cache = observationCache.get(redis as object) || new Map();
  if (!observationCache.has(redis as object)) observationCache.set(redis as object, cache);
  const cached = cache.get(role);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const now = Date.now();
  await redis.zremrangebyscore(heartbeatKey(role), '-inf', now - HEARTBEAT_STALE_MS);
  const members = await redis.zrangebyscore(heartbeatKey(role), now - HEARTBEAT_STALE_MS, '+inf');
  const value = {
    reachable: true,
    workers: members.length,
    identities: [...new Set(members.map(heartbeatIdentity).filter(Boolean))],
  };
  cache.set(role, { expiresAt: now + Math.max(0, cacheMs), value });
  return value;
}

async function workerHeartbeatClient() {
  if (healthRedis?.status === 'ready') return healthRedis;
  if (!runtimeConfig.redis.queueUrl) return null;
  if (!healthRedis) {
    healthRedis = new Redis(runtimeConfig.redis.queueUrl, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: true,
      connectTimeout: runtimeConfig.redis.connectTimeoutMs,
      commandTimeout: runtimeConfig.redis.commandTimeoutMs,
    });
    healthRedis.on('error', () => {});
  }
  if (healthRedis.status !== 'ready') {
    const pending = healthRedisConnectPromise !== null
      ? healthRedisConnectPromise
      : healthRedis.connect().then(() => undefined);
    healthRedisConnectPromise = pending;
    try {
      await pending;
    } catch {
      return null;
    } finally {
      if (healthRedisConnectPromise === pending) healthRedisConnectPromise = null;
    }
  }
  return healthRedis.status === 'ready' ? healthRedis : null;
}

async function readWorkerHeartbeat(role: WorkerRole) {
  const redis = await workerHeartbeatClient();
  if (!redis) return { reachable: false, workers: 0, identities: [] };
  return observeWorkerAvailability(redis, role, 0);
}

function abortableDelay(delayMs: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);
    // This delay resolves an actively awaited request monitor. Keeping it
    // referenced guarantees the observer can report a disappeared worker even
    // after that worker's heartbeat handle has been removed. Abort still owns
    // prompt timer cleanup when the request completes first.
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Observe queue ownership for the full lifetime of a request waiting on work. */
async function waitForWorkerLoss(
  redis: HeartbeatRedis,
  role: WorkerRole,
  options: WorkerLossOptions = {},
) {
  const pollMs = Math.max(5, options.pollMs ?? HEARTBEAT_INTERVAL_MS);
  while (await abortableDelay(pollMs, options.signal)) {
    try {
      const availability = await observeWorkerAvailability(redis, role, 0);
      if (availability.workers === 0) return true;
    } catch {
      // QueueEvents owns transient Redis failures. Consumer loss is only
      // established when Redis is reachable and its worker lease is absent.
    }
  }
  return false;
}

async function closeWorkerHeartbeatClient() {
  const redis = healthRedis;
  healthRedis = null;
  healthRedisConnectPromise = null;
  if (redis) await redis.quit().catch(() => redis.disconnect(false));
}

export {
  closeWorkerHeartbeatClient,
  observeWorkerAvailability,
  readWorkerHeartbeat,
  startWorkerHeartbeat,
  waitForWorkerLoss,
};
export type { HeartbeatRedis, WorkerHeartbeat, WorkerLossOptions, WorkerRole };
