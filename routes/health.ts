import type { Express, RequestHandler } from 'express';
import { collectRedisMetrics, getCacheRedisClient, getRedisClient, hasCacheRedis, hasRedis } from '../lib/cache.js';
import { applicationDatabase as db } from '../lib/database-repositories.js';
import { ensureDownloadStorageIdentity } from '../lib/download-files.js';
import { hasDownloadQueue } from '../lib/download-queue.js';
import { hasQueue } from '../lib/extraction-queue.js';
import { isMetricsRequestAuthorized } from '../lib/metrics-access.js';
import { collectPerformanceMetrics } from '../lib/performance-metrics.js';
import { hasPlaylistRefreshQueue } from '../lib/playlist-refresh-queue.js';
import { hasRssRefreshQueue } from '../lib/rss-refresh-queue.js';
import { runtimeConfig } from '../lib/runtime-config.js';
import type { SessionBackend } from '../lib/server/sessions.js';
import { readWorkerHeartbeat } from '../lib/worker-heartbeat.js';

const serveMetrics: RequestHandler = async (req, res) => {
  if (!isMetricsRequestAuthorized(req)) return res.status(404).end();
  res.set('Cache-Control', 'no-store');
  await collectRedisMetrics();
  res.type('text/plain; version=0.0.4; charset=utf-8').send(await collectPerformanceMetrics());
};

function mountHealthRoutes(app: Express, sessionBackend: SessionBackend) {
  // Health check endpoints
  app.get('/health', async (_req, res) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
    const checks: Record<string, any> = {};

    try {
      await db.getDuration('__healthcheck__');
      checks.database = { status: 'ok', backend: runtimeConfig.database.url ? 'postgresql' : 'sqlite' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
    } catch (err: any) {
      checks.database = { status: 'error', error: err.message };
    }

    // Redis
    if (hasRedis()) {
      try {
        await getRedisClient().ping();
        checks.redis = { status: 'ok' };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
      } catch (err: any) {
        checks.redis = { status: 'error', error: err.message };
      }
    } else if (runtimeConfig.redis.coordinationUrl) {
      checks.redis = {
        status: sessionBackend === 'redis' ? 'error' : 'degraded',
        requiredFor: sessionBackend === 'redis' ? ['sessions'] : [],
      };
    } else {
      checks.redis = { status: 'not_configured' };
    }

    if (hasCacheRedis()) {
      try {
        await getCacheRedisClient().ping();
        checks.cacheRedis = { status: 'ok', dedicated: getCacheRedisClient() !== getRedisClient() };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
      } catch (err: any) {
        checks.cacheRedis = { status: 'error', error: err.message };
      }
    } else if (runtimeConfig.redis.cacheUrl) {
      checks.cacheRedis = { status: 'degraded' };
    } else {
      checks.cacheRedis = { status: 'not_configured' };
    }

    // Extraction queue
    const queueConfigured = Boolean(runtimeConfig.redis.queueUrl);
    const [extractionWorkers, downloadWorkers, rssWorkers, playlistWorkers] = queueConfigured
      ? await Promise.all([
        readWorkerHeartbeat('extraction').catch(() => ({ reachable: false, workers: 0, identities: [] })),
        readWorkerHeartbeat('downloads').catch(() => ({ reachable: false, workers: 0, identities: [] })),
        runtimeConfig.workers.rssRefreshEnabled
          ? readWorkerHeartbeat('rss-refresh').catch(() => ({ reachable: false, workers: 0, identities: [] }))
          : Promise.resolve({ reachable: true, workers: 0, identities: [] }),
        runtimeConfig.workers.playlistRefreshEnabled
          ? readWorkerHeartbeat('playlist-refresh').catch(() => ({ reachable: false, workers: 0, identities: [] }))
          : Promise.resolve({ reachable: true, workers: 0, identities: [] }),
      ])
      : [null, null, null, null];
    const webStorageIdentity = await ensureDownloadStorageIdentity().catch(() => '');
    const downloadStorageMatches = Boolean(
      webStorageIdentity
      && downloadWorkers?.identities.includes(webStorageIdentity),
    );
    checks.extractionQueue = {
      status: !queueConfigured ? 'not_configured'
        : hasQueue() && extractionWorkers?.workers ? 'ok' : 'degraded',
      producersReady: hasQueue(),
      consumers: extractionWorkers?.workers || 0,
    };
    checks.rssRefreshQueue = {
      status: !queueConfigured || !runtimeConfig.workers.rssRefreshEnabled ? 'not_configured'
        : hasRssRefreshQueue() && rssWorkers?.workers ? 'ok' : 'degraded',
      producersReady: hasRssRefreshQueue(),
      consumers: rssWorkers?.workers || 0,
    };
    checks.playlistRefreshQueue = {
      status: !queueConfigured || !runtimeConfig.workers.playlistRefreshEnabled ? 'not_configured'
        : hasPlaylistRefreshQueue() && playlistWorkers?.workers ? 'ok' : 'degraded',
      producersReady: hasPlaylistRefreshQueue(),
      consumers: playlistWorkers?.workers || 0,
    };
    checks.downloadQueue = {
      status: !queueConfigured ? 'not_configured'
        : hasDownloadQueue() && downloadWorkers?.workers && downloadStorageMatches ? 'ok' : 'degraded',
      producersReady: hasDownloadQueue(),
      consumers: downloadWorkers?.workers || 0,
      sharedStorage: downloadStorageMatches,
    };
    checks.session = {
      status: sessionBackend !== 'redis' || hasRedis() ? 'ok' : 'error',
      backend: sessionBackend,
    };

    // Memory
    const mem = process.memoryUsage();
    checks.memory = {
      rss: Math.round(mem.rss / 1048576) + 'MB',
      heapUsed: Math.round(mem.heapUsed / 1048576) + 'MB',
      heapTotal: Math.round(mem.heapTotal / 1048576) + 'MB',
    };

    // Uptime
    checks.uptime = Math.round(process.uptime()) + 's';

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
    const allOk = Object.values(checks).every((c: any) => !c.status || c.status !== 'error');
    res.status(allOk ? 200 : 503).json(checks);
  });

  // Liveness probe (for Kubernetes/Docker) — just confirms process is alive
  app.get('/health/live', (_req, res) => res.status(200).end('ok'));

  // Readiness probe — confirms every dependency required by the selected
  // topology. Optional queue/cache failures remain visible as degraded in
  // /health without unnecessarily removing a useful single-process instance.
  app.get('/health/ready', async (_req, res) => {
    if (runtimeConfig.environment.releaseSha) {
      res.set('X-My-YouTube-Release', runtimeConfig.environment.releaseSha);
    }
    const readiness: Record<string, {
      status: string;
      backend?: string;
      consumers?: number;
      sharedStorage?: boolean;
    }> = {};
    try {
      await db.getDuration('__healthcheck__');
      readiness.database = {
        status: 'ok',
        backend: runtimeConfig.database.url ? 'postgresql' : 'sqlite',
      };
    } catch {
      readiness.database = { status: 'error' };
    }
    readiness.session = {
      status: sessionBackend !== 'redis' || hasRedis() ? 'ok' : 'error',
      backend: sessionBackend,
    };
    const requiredCapabilities = runtimeConfig.workers.requiredCapabilities;
    if (requiredCapabilities.length > 0) {
      const requiredWorkers = await Promise.all(requiredCapabilities.map(async capability => {
        const heartbeat = await readWorkerHeartbeat(capability).catch(() => ({
          reachable: false,
          workers: 0,
          identities: [] as string[],
        }));
        const producerReady = capability === 'extraction' ? hasQueue()
          : capability === 'downloads' ? hasDownloadQueue()
            : capability === 'rss-refresh' ? hasRssRefreshQueue()
              : hasPlaylistRefreshQueue();
        let sharedStorage = true;
        if (capability === 'downloads') {
          const identity = await ensureDownloadStorageIdentity().catch(() => '');
          sharedStorage = Boolean(identity && heartbeat.identities.includes(identity));
        }
        return {
          capability,
          status: producerReady && heartbeat.reachable && heartbeat.workers > 0 && sharedStorage
            ? 'ok'
            : 'error',
          consumers: heartbeat.workers,
          sharedStorage,
        };
      }));
      for (const worker of requiredWorkers) readiness[`worker:${worker.capability}`] = worker;
    }
    const ready = Object.values(readiness).every(check => check.status === 'ok');
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks: readiness });
  });
}

export { mountHealthRoutes, serveMetrics };
