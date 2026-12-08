/**
 * Extraction Queue — enqueues extraction jobs for the worker process.
 * When REDIS_URL is set, uses BullMQ. Falls back to in-process extraction.
 */
import { Queue, QueueEvents, type Job } from 'bullmq';
import { incrementMetric, setMetricGauge } from './performance-metrics.js';
import { watchQueueMetricEvents } from './queue-metrics-events.js';
import { runtimeConfig } from './runtime-config.js';
import { queueProducerConnection, requireReadyQueueConnection } from './queue-redis.js';
import { findVideoQueueJob, videoQueueJobId } from './queue-job-id.js';
import logger from './logger.js';
import { sanitizePlaybackAttemptId } from './playback-trace.js';
import { acquireLock, releaseLock } from './cache.js';
import { EXTRACTION_RETRY_DELAY_MS } from './extraction-result.js';
import {
  queueAdmissionKeys,
  releaseQueueJob,
  reserveQueueJob,
  type QueueAdmissionClient,
} from './queue-admission.js';
import {
  observeWorkerAvailability,
  waitForWorkerLoss,
  type HeartbeatRedis,
} from './worker-heartbeat.js';

let queue = null;
let queueEvents = null;
let queueReady = false;
let queueCircuitUntil = 0;

const QUEUE_CONNECT_TIMEOUT_MS = runtimeConfig.redis.connectTimeoutMs;
const QUEUE_OPERATION_TIMEOUT_MS = runtimeConfig.redis.commandTimeoutMs;
const EXTRACTION_QUEUE_MAX_JOBS = runtimeConfig.queues.extraction.maximumJobs;
const EXTRACTION_QUEUE_PLAYBACK_RESERVE = runtimeConfig.queues.extraction.playbackReserve;
const EXTRACTION_QUEUE_MAX_BACKGROUND = EXTRACTION_QUEUE_MAX_JOBS - EXTRACTION_QUEUE_PLAYBACK_RESERVE;
const EXTRACTION_QUEUE_ADMISSION_LEASE_MS = runtimeConfig.queues.extraction.admissionLeaseMs;
const EXTRACTION_QUEUE_JOB_MAX_AGE_MS = runtimeConfig.workers.extractionJobMaxAgeMs;
const QUEUE_METRICS_DEBOUNCE_MS = runtimeConfig.queues.metricsDebounceMs;
const ownsQueueMetrics = runtimeConfig.cluster.workerCount === 1 || runtimeConfig.cluster.workerSlot === 0;
let stalePrunePromise: Promise<number> | null = null;

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      err => { clearTimeout(timer); reject(err); },
    );
  });
}

function tripQueueCircuit(err: unknown) {
  queueCircuitUntil = Date.now() + 5000;
  console.warn('[extraction-queue] Producer unavailable, using in-process fallback:', (err as Error).message);
}

async function updateQueueMetrics() {
  if (!queue || !queueReady) return;
  try {
    const counts = await queue.getJobCounts('active', 'waiting', 'prioritized', 'delayed');
    setMetricGauge('extraction_queue_jobs', counts.active || 0, { state: 'active' });
    setMetricGauge('extraction_queue_jobs', counts.waiting || 0, { state: 'waiting' });
    setMetricGauge('extraction_queue_jobs', counts.prioritized || 0, { state: 'prioritized' });
    setMetricGauge('extraction_queue_jobs', counts.delayed || 0, { state: 'delayed' });
  } catch {
    // Readiness/circuit handling owns Redis outage logging.
  }
}

async function admissionClient() {
  if (!queue) return null;
  return await queue.client as unknown as QueueAdmissionClient;
}

async function releaseAdmission(jobId: string) {
  const client = await admissionClient();
  if (client) await releaseQueueJob(client, 'extraction', jobId);
}

async function pruneStaleJobs(client: QueueAdmissionClient) {
  if (!queue) return 0;
  if (stalePrunePromise !== null) return stalePrunePromise;
  stalePrunePromise = (async () => {
    const jobs = await queue!.getJobs(
      ['waiting', 'prioritized', 'delayed'],
      0,
      EXTRACTION_QUEUE_MAX_JOBS * 2,
    );
    const cutoff = Date.now() - EXTRACTION_QUEUE_JOB_MAX_AGE_MS;
    let removed = 0;
    for (const staleJob of jobs) {
      if (staleJob.timestamp >= cutoff) continue;
      try {
        await staleJob.remove();
        await releaseQueueJob(client, 'extraction', String(staleJob.id));
        removed++;
      } catch {
        // A worker may have claimed it between listing and removal.
      }
    }
    if (removed > 0) incrementMetric('extraction_queue_stale_jobs_total', {}, removed);
    return removed;
  })().finally(() => { stalePrunePromise = null; });
  return stalePrunePromise;
}

async function initQueue() {
  const queueRedisUrl = runtimeConfig.redis.queueUrl;
  if (!queueRedisUrl) return false;
  let candidateQueue: Queue | null = null;
  let candidateEvents: QueueEvents | null = null;
  try {
    const connection = queueProducerConnection(queueRedisUrl);
    candidateQueue = new Queue('extraction', { connection });
    candidateEvents = new QueueEvents('extraction', { connection });
    const handleConnectionError = (err: Error) => {
      queueCircuitUntil = Date.now() + 5000;
      // Readiness failure is reported once by the catch below. After startup,
      // keep both BullMQ emitters observed so a Redis outage cannot become an
      // unhandled EventEmitter error in the web process.
      if (queueReady) console.warn('[extraction-queue] Redis connection error:', err.message);
    };
    candidateQueue.on('error', handleConnectionError);
    candidateEvents.on('error', handleConnectionError);
    await withDeadline(
      Promise.all([
        candidateQueue.waitUntilReady().then(requireReadyQueueConnection),
        candidateEvents.waitUntilReady().then(requireReadyQueueConnection),
      ]),
      QUEUE_CONNECT_TIMEOUT_MS,
      'BullMQ connection',
    );
    queue = candidateQueue;
    queueEvents = candidateEvents;
    if (ownsQueueMetrics) {
      watchQueueMetricEvents(queueEvents, updateQueueMetrics, QUEUE_METRICS_DEBOUNCE_MS);
    }
    queueReady = true;
    setMetricGauge('extraction_queue_ready', 1);
    console.log('[extraction-queue] Queue initialized');
    return true;
  } catch (err) {
    console.warn('[extraction-queue] Queue unavailable:', err.message);
    // A readiness timeout does not cancel BullMQ's connection attempts. Tear
    // down the unpublished clients so an unavailable Redis cannot leave retry
    // sockets and timers behind in every web worker.
    await Promise.allSettled([
      candidateQueue?.disconnect(),
      candidateEvents?.disconnect(),
    ]);
    queue = null;
    queueEvents = null;
    queueReady = false;
    setMetricGauge('extraction_queue_ready', 0);
    return false;
  }
}

async function enqueueExtraction(videoId, timeoutMs) {
  if (!hasQueue()) return null; // No healthy queue -> caller should extract in-process

  const options = typeof timeoutMs === 'object' && timeoutMs !== null
    ? timeoutMs
    : { timeoutMs };
  const priorityName = options.priority === 'prefetch' || options.priority === 'background'
    ? 'background'
    : 'playback';
  const priority = priorityName === 'playback' ? 1 : 10;
  let jobId = videoQueueJobId('extract', videoId);
  const playbackAttemptId = sanitizePlaybackAttemptId(options.playbackAttemptId);

  function mergedTrace(data) {
    const previous = data && data.trace && typeof data.trace === 'object' ? data.trace : {};
    const linked = Array.isArray(previous.linkedAttemptIds)
      ? previous.linkedAttemptIds.filter(value => sanitizePlaybackAttemptId(value))
      : [];
    if (playbackAttemptId && linked.indexOf(playbackAttemptId) === -1) linked.push(playbackAttemptId);
    return {
      originAttemptId: sanitizePlaybackAttemptId(previous.originAttemptId) || playbackAttemptId,
      linkedAttemptIds: linked.slice(-8),
    };
  }

  let job;
  let admissionRedisClient: QueueAdmissionClient | null = null;
  let admissionStatus: 'reserved' | 'joined' | null = null;
  try {
    const client = await withDeadline(admissionClient(), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ admission client');
    if (!client) throw new Error('BullMQ admission client unavailable');
    admissionRedisClient = client;
    const availability = await withDeadline(
      observeWorkerAvailability(client as unknown as HeartbeatRedis, 'extraction'),
      QUEUE_OPERATION_TIMEOUT_MS,
      'Extraction worker availability',
    );
    if (availability.workers === 0) {
      incrementMetric('extraction_queue_admission_total', {
        priority: priorityName,
        result: 'no_consumer',
      });
      return null;
    }
    job = await withDeadline(findVideoQueueJob(queue, 'extract', videoId), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ getJob');
    const retryAt = job?.failedReason && job.finishedOn
      ? job.finishedOn + EXTRACTION_RETRY_DELAY_MS
      : job?.returnvalue?._retryAt;
    if (job?.finishedOn && (options.forceRefresh || (typeof retryAt === 'number' && retryAt <= Date.now()))) {
      // Keep completed results for waiters, but replace an expired temporary
      // failure even if BullMQ has yet to prune its retained job.
      const lockKey = 'extraction-result-refresh:' + job.id;
      const lock = await acquireLock(lockKey, QUEUE_OPERATION_TIMEOUT_MS * 3);
      if (!lock) return { status: 'pending', waitMs: 0 };
      try {
        const current = await withDeadline<Job | undefined>(
          queue.getJob(job.id), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ refresh lookup',
        );
        if (current?.finishedOn === job.finishedOn && current.timestamp === job.timestamp) {
          await withDeadline(current.remove(), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ remove retained result');
          job = undefined;
        } else {
          job = current;
        }
      } finally {
        await releaseLock(lockKey, lock);
      }
    }
    jobId = job?.id || jobId;
    const admissionOptions = {
      namespace: 'extraction',
      jobId,
      maxJobs: EXTRACTION_QUEUE_MAX_JOBS,
      leaseMs: EXTRACTION_QUEUE_ADMISSION_LEASE_MS,
      background: priorityName === 'background',
      maxBackgroundJobs: EXTRACTION_QUEUE_MAX_BACKGROUND,
    };
    let admission = await withDeadline(
      reserveQueueJob(client, admissionOptions),
      QUEUE_OPERATION_TIMEOUT_MS,
      'BullMQ admission',
    );
    if (admission.status !== 'reserved' && admission.status !== 'joined') {
      const removed = await withDeadline(
        pruneStaleJobs(client),
        QUEUE_OPERATION_TIMEOUT_MS * 2,
        'BullMQ stale prune',
      ).catch(() => 0);
      if (removed > 0) {
        admission = await withDeadline(
          reserveQueueJob(client, admissionOptions),
          QUEUE_OPERATION_TIMEOUT_MS,
          'BullMQ admission retry',
        );
      }
    }
    setMetricGauge('extraction_queue_admitted_jobs', admission.total);
    setMetricGauge('extraction_queue_admitted_background_jobs', admission.background);
    incrementMetric('extraction_queue_admission_total', {
      priority: priorityName,
      result: admission.status,
    });
    if (admission.status !== 'reserved' && admission.status !== 'joined') {
      return {
        status: 'overloaded',
        reason: admission.status,
        waitMs: 0,
      };
    }
    admissionStatus = admission.status;

    if (!job) {
      try {
        job = await withDeadline(queue.add('extract', {
          videoId,
          priority: priorityName,
          forceRefresh: options.forceRefresh === true,
          preferRich: options.preferRich === true,
          preferCaptions: options.preferCaptions === true,
          trace: mergedTrace(null),
        }, {
          jobId, // dedup by videoId
          priority,
          removeOnComplete: { age: 300 }, // keep results 5 min
          removeOnFail: { age: 60 },
          attempts: 1,
        }), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ add');
      } catch (error) {
        // Another producer can win the add after both reserve the same job ID.
        // Join that job; otherwise release our unused reservation immediately.
        job = await withDeadline(queue.getJob(jobId), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ add race lookup')
          .catch(() => undefined);
        if (!job && admissionStatus === 'reserved') {
          const keys = queueAdmissionKeys('extraction');
          await Promise.all([
            client.zrem(keys.global, jobId),
            client.zrem(keys.background, jobId),
          ]).catch(() => {});
        }
        if (!job) throw error;
      }
    } else if (priorityName === 'playback') {
      // Promote an existing speculative job when the user actually clicks it.
      // changePriority is harmlessly rejected once a job is already active.
      const promotedData = {
        ...job.data,
        priority: 'playback',
        forceRefresh: job.data.forceRefresh === true || options.forceRefresh === true,
        preferRich: job.data.preferRich === true || options.preferRich === true,
        preferCaptions: job.data.preferCaptions === true || options.preferCaptions === true,
      };
      job.data = promotedData;
      await withDeadline(Promise.all([
        job.changePriority({ priority }).catch(() => {}),
        job.updateData(promotedData).catch(() => {}),
      ]), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ promote');
      const keys = queueAdmissionKeys('extraction');
      await client.zrem(keys.background, jobId).catch(() => {});
    }
    if (playbackAttemptId) {
      await withDeadline(job.updateData({
        ...job.data,
        trace: mergedTrace(job.data),
      }), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ playback trace link').catch(() => {});
      logger.debug('playback attempt linked to extraction job', {
        videoId,
        jobId,
        playbackAttemptId,
        admissionStatus,
      });
    }
  } catch (err) {
    tripQueueCircuit(err);
    return null;
  }

  // Wait for result with timeout
  const startedAt = Date.now();
  const waitTimeoutMs = options.timeoutMs || 90000;
  try {
    const monitor = new AbortController();
    const completion = withDeadline(
      job.waitUntilFinished(queueEvents, waitTimeoutMs),
      waitTimeoutMs + QUEUE_OPERATION_TIMEOUT_MS,
      'BullMQ wait',
    ).then(
      result => ({ kind: 'completed' as const, result }),
      error => ({ kind: 'failed' as const, error }),
    );
    const consumerLoss = admissionRedisClient
      ? waitForWorkerLoss(
        admissionRedisClient as unknown as HeartbeatRedis,
        'extraction',
        { signal: monitor.signal },
      ).then((lost): { kind: 'consumer-lost' } | { kind: 'monitor-stopped' } => (
        lost ? { kind: 'consumer-lost' } : { kind: 'monitor-stopped' }
      ))
      : new Promise<{ kind: 'monitor-stopped' }>(() => {});
    const outcome = await Promise.race([completion, consumerLoss]);
    monitor.abort();
    if (outcome.kind === 'consumer-lost') {
      const state = String(await withDeadline(
        job.getState(),
        QUEUE_OPERATION_TIMEOUT_MS,
        'BullMQ lost-consumer state',
      ).catch(() => 'unknown'));
      if (state === 'waiting' || state === 'prioritized' || state === 'delayed' || state === 'waiting-children') {
        await withDeadline(job.remove(), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ remove orphaned job').catch(() => {});
      }
      await releaseAdmission(jobId).catch(() => {});
      incrementMetric('extraction_queue_consumer_lost_total', { state });
      console.warn(`[extraction-queue] Consumer lease disappeared while ${videoId} was ${state}; using local fallback`);
      return null;
    }
    if (outcome.kind === 'monitor-stopped') throw new Error('Extraction worker monitor stopped');
    if (outcome.kind === 'failed') throw outcome.error;
    const result = outcome.result;
    await releaseAdmission(jobId).catch(() => {});
    return { status: 'completed', result, waitMs: Date.now() - startedAt };
  } catch (err) {
    const state = await withDeadline(job.getState(), QUEUE_OPERATION_TIMEOUT_MS, 'BullMQ getState')
      .catch(() => 'unknown');
    if (state === 'completed') {
      const refreshed = await withDeadline<{ returnvalue?: unknown } | null>(
        queue.getJob(jobId),
        QUEUE_OPERATION_TIMEOUT_MS,
        'BullMQ refresh',
      ).catch(() => null);
      await releaseAdmission(jobId).catch(() => {});
      return { status: 'completed', result: refreshed?.returnvalue, waitMs: Date.now() - startedAt };
    }
    if (state === 'failed') {
      await releaseAdmission(jobId).catch(() => {});
      console.warn(`[extraction-queue] Job ${videoId} failed:`, err.message);
      return {
        status: 'failed',
        error: err.message,
        retryAt: (job.finishedOn || Date.now()) + EXTRACTION_RETRY_DELAY_MS,
        waitMs: Date.now() - startedAt,
      };
    }
    console.warn(`[extraction-queue] Job ${videoId} still ${state} after wait deadline`);
    return { status: 'pending', waitMs: Date.now() - startedAt };
  }
}

async function promoteExtraction(videoId) {
  if (!hasQueue()) return false;
  try {
    const job = await withDeadline<Job | undefined>(
      findVideoQueueJob(queue, 'extract', videoId),
      QUEUE_OPERATION_TIMEOUT_MS,
      'BullMQ promote getJob',
    );
    if (!job) return false;
    await withDeadline(
      Promise.all([
        job.changePriority({ priority: 1 }).catch(() => {}),
        job.updateData({ ...job.data, priority: 'playback' }).catch(() => {}),
      ]),
      QUEUE_OPERATION_TIMEOUT_MS,
      'BullMQ promote',
    );
    const client = await admissionClient();
    const keys = queueAdmissionKeys('extraction');
    await client?.zrem(keys.background, job.id || videoQueueJobId('extract', videoId)).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

function hasQueue() { return queue !== null && queueEvents !== null && queueReady && Date.now() >= queueCircuitUntil; }

async function closeQueue() {
  const activeQueue = queue;
  const activeEvents = queueEvents;
  queue = null;
  queueEvents = null;
  queueReady = false;
  queueCircuitUntil = 0;
  setMetricGauge('extraction_queue_ready', 0);
  await Promise.allSettled([activeQueue?.close(), activeEvents?.close()]);
}

export { initQueue, enqueueExtraction, promoteExtraction, hasQueue, closeQueue };
