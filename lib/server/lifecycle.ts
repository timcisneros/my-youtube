import type { Server } from 'node:http';
import { closeRedis } from '../cache.js';
import { startDatabaseMaintenance, stopDatabaseMaintenance } from '../database-maintenance.js';
import { applicationDatabase as db } from '../database-repositories.js';
import { currentServingSchemaVersion } from '../database-schema-plan.js';
import { closeDownloadQueue, initDownloadQueue } from '../download-queue.js';
import {
  scheduleStaleDownloadPartCleanup,
  scheduleDownloadStorageReconciliation,
  stopDownloadStorageMaintenance,
} from '../download-storage.js';
import { playbackWorker, startPlaybackWorker } from '../playback-worker.js';
import { warmupRecovery } from '../playback-warmup.js';
import { closeQueue, initQueue } from '../extraction-queue.js';
import { closeLiveChatBrokers } from '../live-chat-broker.js';
import logger from '../logger.js';
import { closePlaylistRefreshQueue, initPlaylistRefreshQueue } from '../playlist-refresh-queue.js';
import { closeRssRefreshQueue, initRssRefreshQueue } from '../rss-refresh-queue.js';
import { runtimeConfig } from '../runtime-config.js';
import { closeTaskEvents } from '../task-events.js';
import { closeVideoDetailsUpdates } from '../video-details-events.js';
import { closeVideoStatusUpdates } from '../video-status-events.js';
import { closeWorkerHeartbeatClient } from '../worker-heartbeat.js';
import { closeAll as closeAllWebSockets } from '../ws-status.js';

async function prepareServerDatabase(fixtureMode: boolean) {
  if (db._ready !== undefined) await db._ready;
  if (runtimeConfig.environment.production
    && runtimeConfig.database.skipMigrations
    && !await db.hasSchemaMigration(currentServingSchemaVersion)) {
    throw new Error(`Database schema is not ready for this release: ${currentServingSchemaVersion}`);
  }
  startDatabaseMaintenance(db);
  if (!fixtureMode && (runtimeConfig.cluster.workerCount === 1 || runtimeConfig.cluster.workerSlot === 0)) {
    scheduleStaleDownloadPartCleanup();
    scheduleDownloadStorageReconciliation();
  }
}

async function startServerQueues() {
  await Promise.all([
    startPlaybackWorker(),
    initQueue(),
    initRssRefreshQueue(),
    initDownloadQueue(),
    initPlaylistRefreshQueue(),
  ]);
}

function registerServerShutdown(server: Server, closeSessionStore: () => Promise<void>) {
  // Graceful shutdown — stop admission, finish in-flight requests, flush durable
  // user state, and close every infrastructure owner exactly once.
  let shutdownPromise: Promise<void> | null = null;
  function gracefulShutdown(signal: string) {
    if (shutdownPromise !== null) return shutdownPromise;
    logger.info('Shutting down gracefully', { signal });
    shutdownPromise = (async () => {
      warmupRecovery.stop();
      stopDatabaseMaintenance();
      stopDownloadStorageMaintenance();
      closeAllWebSockets();
      closeVideoDetailsUpdates();
      closeVideoStatusUpdates();
      closeTaskEvents();
      const serverClosed = new Promise<void>((resolve, reject) => {
        // Calling close synchronously stops new admission before any dependency
        // teardown can yield and race with a newly accepted request.
        server.close(error => error ? reject(error) : resolve());
      });
      server.closeIdleConnections?.();
      await Promise.all([
        closeLiveChatBrokers(),
        closeWorkerHeartbeatClient(),
        serverClosed,
      ]);
      playbackWorker?.stop();
      const { closeStreamInfrastructure } = await import('../../routes/stream/shared.js');
      await Promise.allSettled([
        closeQueue(),
        closeRssRefreshQueue(),
        closeDownloadQueue(),
        closePlaylistRefreshQueue(),
        closeStreamInfrastructure(),
      ]);
      await Promise.allSettled([
        db.close?.(),
        closeRedis(),
      ]);
      await closeSessionStore();
      logger.info('All connections closed, exiting');
    })();
    const timeout = setTimeout(() => {
      logger.error('Graceful shutdown deadline exceeded', { signal });
      server.closeAllConnections?.();
      process.exitCode = 1;
      process.exit();
    }, runtimeConfig.lifecycle.shutdownGraceMs);
    timeout.unref();
    void shutdownPromise.then(() => {
      clearTimeout(timeout);
      process.exitCode = 0;
      process.exit();
    }, error => {
      clearTimeout(timeout);
      logger.error('Graceful shutdown failed', {
        signal,
        error: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
      process.exit();
    });
    return shutdownPromise;
  }
  process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
  process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
  process.on('message', message => {
    if ((message as { type?: string })?.type === 'shutdown') void gracefulShutdown('cluster-shutdown');
  });
}

export { prepareServerDatabase, registerServerShutdown, startServerQueues };
