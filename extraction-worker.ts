/**
 * Extraction Worker — runs yt-dlp and extraction backends in a separate process.
 * Communicates with web workers via Redis (BullMQ).
 *
 * Start: node extraction-worker.js
 * Requires: QUEUE_REDIS_URL or REDIS_URL environment variable
 */
import 'dotenv/config';

import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { extractVideo } from './lib/extract.js';
import { EXTRACTION_RETRY_DELAY_MS } from './lib/extraction-result.js';
import logger from './lib/logger.js';
import { releaseQueueJob } from './lib/queue-admission.js';
import { videoQueueJobId } from './lib/queue-job-id.js';
import { runtimeConfig } from './lib/runtime-config.js';
import { startWorkerHeartbeat } from './lib/worker-heartbeat.js';

const queueRedisUrl = runtimeConfig.redis.queueUrl;
if (!queueRedisUrl) {
  logger.error('extraction worker configuration missing', { required: 'QUEUE_REDIS_URL or REDIS_URL' });
  process.exit(1);
}

const connection = {
  url: queueRedisUrl,
  maxRetriesPerRequest: null,
};

const concurrency = runtimeConfig.workers.extractionConcurrency;
const admissionRedis = new Redis(queueRedisUrl, {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  connectTimeout: Math.max(500, runtimeConfig.redis.connectTimeoutMs),
});
const stopExtractionHeartbeat = startWorkerHeartbeat(admissionRedis, 'extraction');
const extractionJobMaxAgeMs = runtimeConfig.workers.extractionJobMaxAgeMs;

const worker = new Worker('extraction', async (job) => {
  const {
    videoId,
    priority = 'playback',
    forceRefresh = false,
    preferRich = false,
    preferCaptions = false,
    trace = {},
  } = job.data;
  const jobId = job.id || videoQueueJobId('extract', videoId);
  try {
    const queueAgeMs = Date.now() - job.timestamp;
    if (queueAgeMs > extractionJobMaxAgeMs) {
      logger.warn('discarding stale extraction job', {
        videoId, priority, jobId, queueAgeMs,
        playbackAttemptId: trace.originAttemptId || undefined,
        linkedPlaybackAttemptIds: trace.linkedAttemptIds || [],
      });
      return {
        formats: [],
        duration: 0,
        _unavailable: 'The extraction request expired in the queue. Try again.',
        _retryAt: Date.now() + EXTRACTION_RETRY_DELAY_MS,
      };
    }
    logger.debug('extraction worker started', {
      videoId, priority, jobId,
      playbackAttemptId: trace.originAttemptId || undefined,
      linkedPlaybackAttemptIds: trace.linkedAttemptIds || [],
    });

    const info = await extractVideo(videoId, { priority, forceRefresh, preferRich, preferCaptions });

    if (!info) {
      logger.warn('extraction worker backends failed', { videoId, priority });
      return {
        formats: [],
        duration: 0,
        _unavailable: 'All extraction backends failed. Try again shortly.',
        _retryAt: Date.now() + EXTRACTION_RETRY_DELAY_MS,
      };
    }

    const fmts = info.formats || [];
    const hlsCount = fmts.filter(f => f.protocol && f.protocol.startsWith('m3u8') && f.vcodec && f.vcodec !== 'none').length;
    const directCount = fmts.filter(f => f.url && (!f.protocol || f.protocol === 'https' || f.protocol === 'http')).length;
    logger.sampledInfo('extraction-worker-result', 'extraction worker result', {
      videoId,
      priority,
      playbackAttemptId: trace.originAttemptId || undefined,
      linkedPlaybackAttemptIds: trace.linkedAttemptIds || [],
      formats: fmts.length,
      hlsFormats: hlsCount,
      directFormats: directCount,
      via: info._extractedVia || 'yt-dlp',
    });

    return info;
  } finally {
    await releaseQueueJob(admissionRedis, 'extraction', jobId).catch(error => {
      logger.warn('extraction queue admission release failed', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}, {
  connection,
  concurrency,
});

worker.on('completed', (job) => {
  logger.debug('extraction worker job completed', { jobId: job.id });
});

worker.on('failed', (job, err) => {
  logger.error('extraction worker job failed', { jobId: job?.id || '?', error: err.message });
});

worker.on('error', (err) => {
  logger.error('extraction worker error', { error: err.message });
});

logger.info('extraction worker listening', { queue: 'extraction', concurrency });

let rssWorker: Worker | null = null;
let stopRssHeartbeat: (() => Promise<void>) | null = null;
const rssQueueEnabled = runtimeConfig.workers.rssRefreshEnabled;
if (rssQueueEnabled) {
  try {
    const [{ initRedis }, { applicationDatabase: db }, { refreshChannelRSSNow }] = await Promise.all([
      import('./lib/cache.js'),
      import('./lib/database-repositories.js'),
      import('./youtube/rss.js'),
    ]);
    if (db._ready !== undefined) await db._ready;
    await initRedis();
    const rssConcurrency = runtimeConfig.workers.rssRefreshConcurrency;
    rssWorker = new Worker('rss-refresh', async (job) => {
      const startedAt = Date.now();
      const result = await refreshChannelRSSNow(String(job.data.channelId || ''));
      if (!result.refreshed) throw new Error('RSS source did not publish a fresh feed');
      logger.sampledInfo('rss-worker-result', 'RSS refresh completed', {
        channelId: job.data.channelId,
        itemCount: result.itemCount,
        durationMs: Date.now() - startedAt,
      });
      return result;
    }, {
      connection,
      concurrency: rssConcurrency,
    });
    stopRssHeartbeat = startWorkerHeartbeat(admissionRedis, 'rss-refresh');
    rssWorker.on('failed', (job, error) => {
      logger.warn('RSS refresh job failed', { jobId: job?.id || '?', error: error.message });
    });
    rssWorker.on('error', (error) => {
      logger.error('RSS refresh worker error', { error: error.message });
    });
    logger.info('RSS refresh worker listening', { queue: 'rss-refresh', concurrency: rssConcurrency });
  } catch (error) {
    logger.error('RSS refresh worker initialization failed', { error: (error as Error).message });
  }
}

let playlistWorker: Worker | null = null;
let stopPlaylistHeartbeat: (() => Promise<void>) | null = null;
if (runtimeConfig.workers.playlistRefreshEnabled) {
  try {
    const [
      { initRedis },
      { executePlaylistRefresh, playlistRefreshTopic },
      { recordPlaylistRefreshOutcome },
      { publishTaskEvent },
    ] = await Promise.all([
      import('./lib/cache.js'),
      import('./lib/playlist-refresh-scheduler.js'),
      import('./lib/playlist-refresh-queue.js'),
      import('./lib/task-events.js'),
    ]);
    await initRedis();
    playlistWorker = new Worker('playlist-refresh', async job => {
      const data = job.data as { userId: string; playlistId: string; taskId: string };
      try {
        const result = await executePlaylistRefresh(data.userId, data.playlistId);
        const outcome = await recordPlaylistRefreshOutcome(
          admissionRedis,
          data,
          String(job.id),
          'completed',
        );
        if (outcome.finished) {
          await publishTaskEvent(
            playlistRefreshTopic(data.userId, data.taskId),
            outcome.state.status,
            outcome.state,
          );
        }
        return result;
      } catch (error) {
        const attempts = Math.max(1, Number(job.opts.attempts) || 1);
        if (job.attemptsMade + 1 >= attempts) {
          const outcome = await recordPlaylistRefreshOutcome(
            admissionRedis,
            data,
            String(job.id),
            'failed',
          );
          if (outcome.finished) {
            await publishTaskEvent(
              playlistRefreshTopic(data.userId, data.taskId),
              outcome.state.status,
              outcome.state,
            );
          }
        }
        throw error;
      }
    }, {
      connection,
      concurrency: runtimeConfig.workers.playlistRefreshConcurrency,
    });
    stopPlaylistHeartbeat = startWorkerHeartbeat(admissionRedis, 'playlist-refresh');
    playlistWorker.on('failed', (job, error) => {
      logger.warn('playlist refresh job failed', { jobId: job?.id || '?', error: error.message });
    });
    playlistWorker.on('error', error => {
      logger.error('playlist refresh worker error', { error: error.message });
    });
    logger.info('playlist refresh worker listening', {
      queue: 'playlist-refresh',
      concurrency: runtimeConfig.workers.playlistRefreshConcurrency,
    });
  } catch (error) {
    logger.error('playlist refresh worker initialization failed', { error: (error as Error).message });
  }
}

// Graceful shutdown
async function shutdown() {
  logger.info('extraction worker shutting down');
  await Promise.allSettled([
    worker.close(),
    rssWorker?.close(),
    playlistWorker?.close(),
    stopExtractionHeartbeat(),
    stopRssHeartbeat?.(),
    stopPlaylistHeartbeat?.(),
  ]);
  await admissionRedis.quit().catch(() => admissionRedis.disconnect(false));
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
