import { operationalEnvironment } from './runtime-config.js';
import { systemPlaylistDatabase as db } from './database-repositories.js';
import { getPlaylistDetails } from '../youtube/playlists.js';
import { acquireLock, getRedisClient, releaseLock, renewLock } from './cache.js';
import { acquireRedisSemaphore } from './distributed-semaphore.js';
import { incrementMetric, observeMetric } from './performance-metrics.js';
import { publishTaskEvent } from './task-events.js';
import { enqueuePlaylistRefreshJobs } from './playlist-refresh-queue.js';
import { runtimeConfig } from './runtime-config.js';

type PlaylistRefreshResult = 'refreshed' | 'deduplicated' | 'queued';

const INLINE_CONCURRENCY = runtimeConfig.workers.playlistRefreshConcurrency;
const GLOBAL_CONCURRENCY = Math.min(64, Math.max(1,
  Number(operationalEnvironment.PLAYLIST_REFRESH_GLOBAL_CONCURRENCY) || 4,
));
const LEASE_MS = Math.max(15_000, Number(operationalEnvironment.PLAYLIST_REFRESH_LEASE_MS) || 60_000);
const WAIT_MS = Math.max(1_000, Number(operationalEnvironment.PLAYLIST_REFRESH_WAIT_MS) || 60_000);

function playlistRefreshTopic(userId: string, taskId: string) {
  return `playlist-refresh:${userId}:${taskId}`;
}

/** Durable queue workers and inline fallback share this exact operation. */
async function executePlaylistRefresh(userId: string, playlistId: string): Promise<Exclude<PlaylistRefreshResult, 'queued'>> {
  const startedAt = Date.now();
  const lockKey = `playlist-refresh:${userId}:${playlistId}`;
  const lockToken = await acquireLock(lockKey, LEASE_MS, 'required');
  if (!lockToken) {
    incrementMetric('playlist_refresh_jobs_total', { result: 'deduplicated' });
    return 'deduplicated';
  }
  const renewTimer = setInterval(() => {
    void renewLock(lockKey, lockToken, LEASE_MS);
  }, Math.max(5_000, Math.floor(LEASE_MS / 3)));
  renewTimer.unref?.();

  let globalLease: Awaited<ReturnType<typeof acquireRedisSemaphore>> | null = null;
  try {
    const redis = getRedisClient();
    if (redis) {
      globalLease = await acquireRedisSemaphore(redis, {
        key: 'semaphore:playlist-refresh',
        limit: GLOBAL_CONCURRENCY,
        leaseMs: LEASE_MS,
        waitTimeoutMs: WAIT_MS,
        owner: `playlist:${process.pid}`,
        onRenewError: () => incrementMetric('playlist_refresh_coordination_errors_total', { operation: 'renew' }),
      });
      observeMetric('playlist_refresh_slot_wait_ms', globalLease.waitMs);
    }

    const playlist = await getPlaylistDetails(playlistId, { priority: 'background' });
    await db.savePlaylist(
      userId,
      playlist.playlistId,
      playlist.title,
      playlist.channelTitle,
      playlist.channelId,
      playlist.thumbnailVideoId,
      playlist.itemCountText,
      'youtube',
    );
    incrementMetric('playlist_refresh_jobs_total', { result: 'refreshed' });
    observeMetric('playlist_refresh_duration_ms', Date.now() - startedAt, { result: 'refreshed' });
    return 'refreshed';
  } catch (error) {
    incrementMetric('playlist_refresh_jobs_total', { result: 'failed' });
    observeMetric('playlist_refresh_duration_ms', Date.now() - startedAt, { result: 'failed' });
    throw error;
  } finally {
    if (globalLease) {
      await globalLease.release().catch(() => {
        incrementMetric('playlist_refresh_coordination_errors_total', { operation: 'release_slot' });
      });
    }
    clearInterval(renewTimer);
    await releaseLock(lockKey, lockToken);
  }
}

async function executeInlineBatch(userId: string, playlistIds: string[]) {
  const remaining = [...playlistIds];
  const results: PromiseSettledResult<Exclude<PlaylistRefreshResult, 'queued'>>[] = [];
  const runners = Array.from({ length: Math.min(INLINE_CONCURRENCY, remaining.length) }, async () => {
    while (remaining.length > 0) {
      const playlistId = remaining.shift();
      if (!playlistId) return;
      try {
        results.push({ status: 'fulfilled', value: await executePlaylistRefresh(userId, playlistId) });
      } catch (reason) {
        results.push({ status: 'rejected', reason });
      }
    }
  });
  await Promise.all(runners);
  return results;
}

async function enqueuePlaylistRefresh(userId: string, playlistId: string): Promise<PlaylistRefreshResult> {
  const durable = await enqueuePlaylistRefreshJobs(userId, [playlistId]);
  if (durable?.taskId) {
    await publishTaskEvent(playlistRefreshTopic(userId, durable.taskId), 'pending', { queued: 1 });
    return 'queued';
  }
  // Without a durable consumer, finish before acknowledging the operation.
  return executePlaylistRefresh(userId, playlistId);
}

async function enqueuePlaylistRefreshBatch(userId: string, playlistIds: string[]) {
  const uniqueIds = [...new Set(playlistIds)].filter(Boolean);
  if (uniqueIds.length === 0) return { queued: 0, taskId: null };
  const durable = await enqueuePlaylistRefreshJobs(userId, uniqueIds);
  if (durable?.taskId) {
    await publishTaskEvent(playlistRefreshTopic(userId, durable.taskId), 'pending', {
      queued: durable.queued,
    });
    return durable;
  }

  const results = await executeInlineBatch(userId, uniqueIds);
  const failed = results.filter(result => result.status === 'rejected').length;
  if (failed > 0) {
    console.warn('[playlists] inline metadata refresh completed with failures', {
      failed,
      total: results.length,
    });
  }
  return { queued: uniqueIds.length - failed, taskId: null };
}

export {
  enqueuePlaylistRefresh,
  enqueuePlaylistRefreshBatch,
  executePlaylistRefresh,
  playlistRefreshTopic,
};
export type { PlaylistRefreshResult };
