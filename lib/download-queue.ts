import { Queue, QueueEvents } from 'bullmq';
import { incrementMetric, setMetricGauge } from './performance-metrics.js';
import { watchQueueMetricEvents } from './queue-metrics-events.js';
import { runtimeConfig } from './runtime-config.js';
import {
  releaseQueueJob,
  reserveQueueJob,
  type QueueAdmissionClient,
} from './queue-admission.js';
import { observeWorkerAvailability, type HeartbeatRedis } from './worker-heartbeat.js';

type DownloadJobFormat = {
  formatId: string;
  url: string;
  headers: Record<string, string>;
  expectedBytes?: number;
};

type DownloadJobData = {
  videoId: string;
  formats: DownloadJobFormat[];
  existingBytes?: number;
  ownerId?: string;
};

function downloadProgressTopic(videoId: string) {
  return `download-progress:${videoId}`;
}

const DOWNLOAD_CANCELLATION_CHANNEL = 'my-youtube:download-cancellation:v1';

let queue: Queue<DownloadJobData> | null = null;
let queueEvents: QueueEvents | null = null;
let queueReady = false;
let queueCircuitUntil = 0;
const OPERATION_TIMEOUT_MS = runtimeConfig.redis.commandTimeoutMs;
const DOWNLOAD_QUEUE_MAX_JOBS = runtimeConfig.queues.downloads.maximumJobs;
const DOWNLOAD_QUEUE_MAX_JOBS_PER_OWNER = runtimeConfig.queues.downloads.maximumJobsPerOwner;
const DOWNLOAD_QUEUE_ADMISSION_LEASE_MS = runtimeConfig.queues.downloads.admissionLeaseMs;
const DOWNLOAD_QUEUE_JOB_MAX_AGE_MS = runtimeConfig.workers.downloadJobMaxAgeMs;
const QUEUE_METRICS_DEBOUNCE_MS = runtimeConfig.queues.metricsDebounceMs;
const ownsQueueMetrics = runtimeConfig.cluster.workerCount === 1 || runtimeConfig.cluster.workerSlot === 0;
let stalePrunePromise: Promise<number> | null = null;

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
    timer.unref?.();
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

function queueConnection(urlString: string) {
  const url = new URL(urlString);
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

async function updateQueueMetrics() {
  if (!queue || !queueReady) return;
  try {
    const counts = await queue.getJobCounts('active', 'waiting', 'prioritized', 'delayed');
    setMetricGauge('download_queue_jobs', counts.active || 0, { state: 'active' });
    setMetricGauge('download_queue_jobs', counts.waiting || 0, { state: 'waiting' });
    setMetricGauge('download_queue_jobs', counts.prioritized || 0, { state: 'prioritized' });
    setMetricGauge('download_queue_jobs', counts.delayed || 0, { state: 'delayed' });
  } catch {
    // Queue readiness handling reports Redis outages.
  }
}

async function pruneStaleJobs(client: QueueAdmissionClient) {
  if (!queue) return 0;
  if (stalePrunePromise !== null) return stalePrunePromise;
  stalePrunePromise = (async () => {
    const jobs = await queue!.getJobs(
      ['waiting', 'prioritized', 'delayed'],
      0,
      DOWNLOAD_QUEUE_MAX_JOBS * 2,
    );
    const cutoff = Date.now() - DOWNLOAD_QUEUE_JOB_MAX_AGE_MS;
    let removed = 0;
    for (const staleJob of jobs) {
      if (staleJob.timestamp >= cutoff) continue;
      try {
        await staleJob.remove();
        await releaseQueueJob(
          client,
          'downloads',
          String(staleJob.id),
          staleJob.data.ownerId,
        );
        removed++;
      } catch {
        // A worker may have claimed it between listing and removal.
      }
    }
    if (removed > 0) incrementMetric('download_queue_stale_jobs_total', {}, removed);
    return removed;
  })().finally(() => { stalePrunePromise = null; });
  return stalePrunePromise;
}

async function initDownloadQueue() {
  const redisUrl = runtimeConfig.redis.queueUrl;
  if (!redisUrl) return false;
  let candidate: Queue<DownloadJobData> | null = null;
  let candidateEvents: QueueEvents | null = null;
  try {
    const connection = queueConnection(redisUrl);
    candidate = new Queue<DownloadJobData>('downloads', { connection });
    if (ownsQueueMetrics) candidateEvents = new QueueEvents('downloads', { connection });
    candidate.on('error', (error: Error) => {
      queueCircuitUntil = Date.now() + 5_000;
      setMetricGauge('download_queue_ready', 0);
      console.warn('[download-queue] Redis error:', error.message);
    });
    candidateEvents?.on('error', (error: Error) => {
      console.warn('[download-queue] Metrics event stream error:', error.message);
    });
    await withDeadline(
      candidate.waitUntilReady(),
      runtimeConfig.redis.connectTimeoutMs,
      'Download queue connection',
    );
    if (candidateEvents) {
      const eventsReady = await withDeadline(
        candidateEvents.waitUntilReady().then(() => true),
        runtimeConfig.redis.connectTimeoutMs,
        'Download queue metrics events',
      ).catch(async error => {
        console.warn('[download-queue] Event-driven queue metrics unavailable:', (error as Error).message);
        await candidateEvents?.disconnect().catch(() => {});
        return false;
      });
      if (!eventsReady) candidateEvents = null;
    }
    queue = candidate;
    queueEvents = candidateEvents;
    if (queueEvents) watchQueueMetricEvents(queueEvents, updateQueueMetrics, QUEUE_METRICS_DEBOUNCE_MS);
    queueReady = true;
    setMetricGauge('download_queue_ready', 1);
    return true;
  } catch (error) {
    await Promise.allSettled([candidate?.disconnect(), candidateEvents?.disconnect()]);
    queue = null;
    queueEvents = null;
    queueReady = false;
    setMetricGauge('download_queue_ready', 0);
    console.warn('[download-queue] Queue unavailable; single-process downloads will use the local fallback:', (error as Error).message);
    return false;
  }
}

function hasDownloadQueue() {
  const healthy = queue !== null && queueReady && Date.now() >= queueCircuitUntil;
  if (healthy) setMetricGauge('download_queue_ready', 1);
  return healthy;
}

function cancelKey(videoId: string) {
  return `download:cancel:${videoId}`;
}

async function publishDownloadCancellation(client: QueueAdmissionClient, videoId: string) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error('Invalid download cancellation ID');
  return client.eval(
    `redis.call('set', KEYS[1], '1', 'EX', ARGV[1])
     return redis.call('publish', ARGV[2], ARGV[3])`,
    1,
    cancelKey(videoId),
    '7200',
    DOWNLOAD_CANCELLATION_CHANNEL,
    videoId,
  );
}

async function enqueueDownload(data: DownloadJobData) {
  if (!hasDownloadQueue() || !queue) return false;
  const coordination = await queue.client.catch(() => null);
  await coordination?.del(cancelKey(data.videoId)).catch(() => {});
  const jobId = `download:${data.videoId}`;
  try {
    if (!coordination) throw new Error('Download queue admission client unavailable');
    const client = coordination as unknown as QueueAdmissionClient;
    const availability = await withDeadline(
      observeWorkerAvailability(coordination as unknown as HeartbeatRedis, 'downloads'),
      OPERATION_TIMEOUT_MS,
      'Download worker availability',
    );
    if (availability.workers === 0) {
      incrementMetric('download_queue_operations_total', { result: 'no_consumer' });
      return false;
    }
    const existing = await withDeadline(queue.getJob(jobId), OPERATION_TIMEOUT_MS, 'Download queue lookup');
    if (existing) {
      const state = await withDeadline(existing.getState(), OPERATION_TIMEOUT_MS, 'Download queue state');
      if (state === 'active' || state === 'waiting' || state === 'delayed' || state === 'prioritized') return true;
      await withDeadline(existing.remove(), OPERATION_TIMEOUT_MS, 'Download queue cleanup').catch(() => {});
      if (coordination) {
        await releaseQueueJob(
          coordination as unknown as QueueAdmissionClient,
          'downloads',
          jobId,
          existing.data.ownerId,
        ).catch(() => {});
      }
    }
    const admissionOptions = {
      namespace: 'downloads',
      jobId,
      owner: data.ownerId,
      maxJobs: DOWNLOAD_QUEUE_MAX_JOBS,
      maxOwnerJobs: DOWNLOAD_QUEUE_MAX_JOBS_PER_OWNER,
      leaseMs: DOWNLOAD_QUEUE_ADMISSION_LEASE_MS,
    };
    let admission = await withDeadline(
      reserveQueueJob(client, admissionOptions),
      OPERATION_TIMEOUT_MS,
      'Download queue admission',
    );
    if (admission.status !== 'reserved' && admission.status !== 'joined') {
      const removed = await withDeadline(
        pruneStaleJobs(client),
        OPERATION_TIMEOUT_MS * 2,
        'Download queue stale prune',
      ).catch(() => 0);
      if (removed > 0) {
        admission = await withDeadline(
          reserveQueueJob(client, admissionOptions),
          OPERATION_TIMEOUT_MS,
          'Download queue admission retry',
        );
      }
    }
    setMetricGauge('download_queue_admitted_jobs', admission.total);
    incrementMetric('download_queue_admission_total', { result: admission.status });
    if (admission.status !== 'reserved' && admission.status !== 'joined') {
      return false;
    }
    try {
      await withDeadline(queue.add('download', data, {
        jobId,
        attempts: 1,
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 3600 },
      }), OPERATION_TIMEOUT_MS, 'Download queue add');
    } catch (error) {
      const raced = await queue.getJob(jobId).catch(() => null);
      if (!raced && admission.status === 'reserved') {
        await releaseQueueJob(
          coordination as unknown as QueueAdmissionClient,
          'downloads',
          jobId,
          data.ownerId,
        ).catch(() => {});
      }
      if (!raced) throw error;
    }
    incrementMetric('download_queue_operations_total', { result: 'enqueued' });
    return true;
  } catch (error) {
    incrementMetric('download_queue_operations_total', { result: 'error' });
    console.warn('[download-queue] enqueue failed:', (error as Error).message);
    return false;
  }
}

async function cancelQueuedDownload(videoId: string) {
  const coordination = queue ? await queue.client.catch(() => null) : null;
  if (queue && !coordination) throw new Error('Download cancellation coordination unavailable');
  if (coordination) {
    await publishDownloadCancellation(
      coordination as unknown as QueueAdmissionClient,
      videoId,
    );
  }
  if (!queue) return;
  const job = await queue.getJob(`download:${videoId}`).catch(() => null);
  if (!job) return;
  const state = await job.getState().catch(() => 'unknown');
  if (state !== 'active') {
    await job.remove().catch(() => {});
    if (coordination) {
      await releaseQueueJob(
        coordination as unknown as QueueAdmissionClient,
        'downloads',
        String(job.id || `download:${videoId}`),
        job.data.ownerId,
      ).catch(() => {});
    }
  }
}

async function closeDownloadQueue() {
  const activeQueue = queue;
  const activeEvents = queueEvents;
  queue = null;
  queueEvents = null;
  queueReady = false;
  queueCircuitUntil = 0;
  setMetricGauge('download_queue_ready', 0);
  await Promise.allSettled([activeQueue?.close(), activeEvents?.close()]);
}

export {
  DOWNLOAD_CANCELLATION_CHANNEL,
  cancelKey,
  cancelQueuedDownload,
  closeDownloadQueue,
  downloadProgressTopic,
  enqueueDownload,
  hasDownloadQueue,
  initDownloadQueue,
  publishDownloadCancellation,
};
export type { DownloadJobData, DownloadJobFormat };
