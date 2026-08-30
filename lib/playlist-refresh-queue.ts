import { createHash, randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { incrementMetric, setMetricGauge } from './performance-metrics.js';
import { runtimeConfig } from './runtime-config.js';
import { observeWorkerAvailability, type HeartbeatRedis } from './worker-heartbeat.js';

type PlaylistRefreshJobData = {
  userId: string;
  playlistId: string;
  taskId: string;
};

type PlaylistRefreshTaskState = {
  status: 'pending' | 'complete' | 'failed';
  total: number;
  completed: number;
  failed: number;
};

let queue: Queue<PlaylistRefreshJobData> | null = null;
let queueReady = false;
let queueCircuitUntil = 0;
const TASK_TTL_SECONDS = 2 * 60 * 60;

function queueConnection(urlValue: string) {
  const url = new URL(urlValue);
  return {
    host: url.hostname,
    port: parseInt(url.port, 10) || 6379,
    password: url.password || undefined,
    username: url.username || undefined,
    db: url.pathname ? parseInt(url.pathname.slice(1), 10) || 0 : 0,
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
    connectTimeout: runtimeConfig.redis.connectTimeoutMs,
    retryStrategy(times: number) {
      return times <= 2 ? Math.min(times * 200, 500) : null;
    },
  };
}

function taskStateKey(taskId: string) {
  return `playlist-refresh-task:${taskId}`;
}

function jobId(taskId: string, userId: string, playlistId: string) {
  return `playlist-${createHash('sha256').update(`${taskId}\0${userId}\0${playlistId}`).digest('hex')}`;
}

function playlistRefreshTaskState(
  totalValue: number,
  completedValue: number,
  failedValue: number,
): PlaylistRefreshTaskState {
  const total = Math.max(0, Number(totalValue) || 0);
  const completed = Math.max(0, Number(completedValue) || 0);
  const failed = Math.max(0, Number(failedValue) || 0);
  const finished = total > 0 && completed + failed >= total;
  return {
    status: finished ? (failed > 0 ? 'failed' : 'complete') : 'pending',
    total,
    completed,
    failed,
  };
}

async function initPlaylistRefreshQueue() {
  const redisUrl = runtimeConfig.redis.queueUrl;
  if (!runtimeConfig.workers.playlistRefreshEnabled || !redisUrl) return false;
  let candidate: Queue<PlaylistRefreshJobData> | null = null;
  try {
    candidate = new Queue<PlaylistRefreshJobData>('playlist-refresh', {
      connection: queueConnection(redisUrl),
    });
    candidate.on('error', error => {
      queueCircuitUntil = Date.now() + 5_000;
      setMetricGauge('playlist_refresh_queue_ready', 0);
      console.warn('[playlist-refresh-queue] Redis error:', error.message);
    });
    await candidate.waitUntilReady();
    queue = candidate;
    queueReady = true;
    queueCircuitUntil = 0;
    setMetricGauge('playlist_refresh_queue_ready', 1);
    return true;
  } catch (error) {
    await candidate?.disconnect().catch(() => {});
    queue = null;
    queueReady = false;
    setMetricGauge('playlist_refresh_queue_ready', 0);
    console.warn('[playlist-refresh-queue] unavailable; refreshes will execute inline:', (error as Error).message);
    return false;
  }
}

function hasPlaylistRefreshQueue() {
  return queue !== null && queueReady && Date.now() >= queueCircuitUntil;
}

async function enqueuePlaylistRefreshJobs(userId: string, playlistIds: string[]) {
  if (!hasPlaylistRefreshQueue() || !queue) return null;
  const uniqueIds = [...new Set(playlistIds)].filter(Boolean);
  if (uniqueIds.length === 0) return { queued: 0, taskId: null };
  const client = await queue.client.catch(() => null) as Redis | null;
  if (!client) return null;
  const availability = await observeWorkerAvailability(
    client as unknown as HeartbeatRedis,
    'playlist-refresh',
  ).catch(() => null);
  if (!availability?.workers) return null;
  const taskId = randomUUID();
  const key = taskStateKey(taskId);
  try {
    await client.eval(
      `redis.call('hset', KEYS[1], 'owner', ARGV[1], 'total', ARGV[2], 'completed', '0', 'failed', '0')
       redis.call('expire', KEYS[1], ARGV[3])
       return 1`,
      1,
      key,
      userId,
      String(uniqueIds.length),
      String(TASK_TTL_SECONDS),
    );
    await queue.addBulk(uniqueIds.map(playlistId => ({
      name: 'refresh-playlist',
      data: { userId, playlistId, taskId },
      opts: {
        jobId: jobId(taskId, userId, playlistId),
        attempts: 2,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: { age: TASK_TTL_SECONDS },
        removeOnFail: { age: TASK_TTL_SECONDS },
      },
    })));
    incrementMetric('playlist_refresh_queue_jobs_total', { result: 'enqueued' }, uniqueIds.length);
    return { queued: uniqueIds.length, taskId };
  } catch (error) {
    await client.del(key).catch(() => 0);
    queueCircuitUntil = Date.now() + 5_000;
    incrementMetric('playlist_refresh_queue_jobs_total', { result: 'error' });
    console.warn('[playlist-refresh-queue] enqueue failed:', (error as Error).message);
    return null;
  }
}

async function recordPlaylistRefreshOutcome(
  client: Redis,
  data: PlaylistRefreshJobData,
  jobIdentifier: string,
  outcome: 'completed' | 'failed',
) {
  const result = await client.eval(
    `if redis.call('exists', KEYS[1]) == 0 then return {0, 0, 0} end
     if redis.call('hsetnx', KEYS[1], 'job:' .. ARGV[1], ARGV[2]) == 0 then
       return {tonumber(redis.call('hget', KEYS[1], 'completed') or '0'), tonumber(redis.call('hget', KEYS[1], 'failed') or '0'), tonumber(redis.call('hget', KEYS[1], 'total') or '0')}
     end
     redis.call('hincrby', KEYS[1], ARGV[2], 1)
     redis.call('expire', KEYS[1], ARGV[3])
     return {tonumber(redis.call('hget', KEYS[1], 'completed') or '0'), tonumber(redis.call('hget', KEYS[1], 'failed') or '0'), tonumber(redis.call('hget', KEYS[1], 'total') or '0')}`,
    1,
    taskStateKey(data.taskId),
    jobIdentifier,
    outcome,
    String(TASK_TTL_SECONDS),
  ) as number[];
  const [completed = 0, failed = 0, total = 0] = result.map(Number);
  const state = playlistRefreshTaskState(total, completed, failed);
  return {
    finished: state.status !== 'pending',
    state,
  };
}

async function getPlaylistRefreshTaskState(userId: string, taskId: string) {
  if (!queue) return null;
  const client = await queue.client.catch(() => null) as Redis | null;
  if (!client) return null;
  const fields = await client.hgetall(taskStateKey(taskId)).catch(() => null);
  if (!fields || fields.owner !== userId) return null;
  const total = Number(fields.total) || 0;
  const completed = Number(fields.completed) || 0;
  const failed = Number(fields.failed) || 0;
  return playlistRefreshTaskState(total, completed, failed);
}

async function closePlaylistRefreshQueue() {
  const active = queue;
  queue = null;
  queueReady = false;
  queueCircuitUntil = 0;
  setMetricGauge('playlist_refresh_queue_ready', 0);
  await active?.close().catch(() => {});
}

export {
  closePlaylistRefreshQueue,
  enqueuePlaylistRefreshJobs,
  getPlaylistRefreshTaskState,
  hasPlaylistRefreshQueue,
  initPlaylistRefreshQueue,
  playlistRefreshTaskState,
  recordPlaylistRefreshOutcome,
};
