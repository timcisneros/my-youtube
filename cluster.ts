import 'dotenv/config';

import cluster from 'node:cluster';
import os from 'node:os';
import { fork as forkProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runtimeConfig } from './lib/runtime-config.js';

type MetricsCollection = {
  requesters: Array<{ worker: import('node:cluster').Worker; requestId: string }>;
  expectedWorkerIds: Set<number>;
  bodies: string[];
  timer: NodeJS.Timeout;
};

const availableCpuCount = typeof os.availableParallelism === 'function'
  ? os.availableParallelism()
  : os.cpus().length;
const WORKER_COUNT = Math.max(1, Math.min(16,
  runtimeConfig.cluster.requestedWorkers > 0
    ? runtimeConfig.cluster.requestedWorkers
    : Math.min(availableCpuCount, 4),
));
const METRICS_COLLECTION_TIMEOUT_MS = runtimeConfig.cluster.metricsCollectionTimeoutMs;
const METRICS_SNAPSHOT_TTL_MS = runtimeConfig.cluster.metricsSnapshotTtlMs;

if (cluster.isPrimary) {
  const metricsCollections = new Map<string, MetricsCollection>();
  const workerSlots = new Map<number, number>();
  let activeMetricsCollectionId: string | null = null;
  let cachedMetricsBody: { body: string; expiresAt: number } | null = null;
  let shuttingDown = false;
  let migrationChild: ReturnType<typeof forkProcess> | null = null;
  console.log(`Primary ${process.pid} starting ${WORKER_COUNT} workers`);

  async function runMigrationsOnce() {
    if (runtimeConfig.database.skipMigrations) return;
    const migrationEntry = fileURLToPath(import.meta.url.endsWith('.ts')
      ? new URL('./migrate.ts', import.meta.url)
      : new URL('./migrate.js', import.meta.url));
    await new Promise<void>((resolve, reject) => {
      const child = migrationChild = forkProcess(migrationEntry, [], {
        env: { ...process.env, DATABASE_PROCESS_ROLE: 'migrator' },
        execArgv: process.execArgv,
        stdio: 'inherit',
      });
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        migrationChild = null;
        if (code === 0) resolve();
        else reject(new Error(`Database migration process failed (code=${code}, signal=${signal})`));
      });
    });
  }

  function finishMetricsCollection(requestId: string) {
    const collection = metricsCollections.get(requestId);
    if (!collection) return;
    metricsCollections.delete(requestId);
    if (activeMetricsCollectionId === requestId) activeMetricsCollectionId = null;
    clearTimeout(collection.timer);
    const body = collection.bodies.join('');
    cachedMetricsBody = { body, expiresAt: Date.now() + METRICS_SNAPSHOT_TTL_MS };
    for (const requester of collection.requesters) {
      if (!requester.worker.isConnected()) continue;
      requester.worker.send({
        type: 'performance-metrics-collection',
        requestId: requester.requestId,
        bodies: [body],
      });
    }
  }

  function attachWorker(worker: import('node:cluster').Worker) {
    worker.on('message', (rawMessage: unknown) => {
      const message = rawMessage as { type?: string; requestId?: string; body?: string };
      if (!message?.requestId) return;
      if (message.type === 'performance-metrics-collect') {
        if (cachedMetricsBody && cachedMetricsBody.expiresAt > Date.now()) {
          worker.send({
            type: 'performance-metrics-collection',
            requestId: message.requestId,
            bodies: [cachedMetricsBody.body],
          });
          return;
        }
        if (activeMetricsCollectionId) {
          const active = metricsCollections.get(activeMetricsCollectionId);
          if (active) {
            active.requesters.push({ worker, requestId: message.requestId });
            return;
          }
          activeMetricsCollectionId = null;
        }
        const workers = Object.values(cluster.workers || {}).filter((entry): entry is import('node:cluster').Worker => Boolean(entry?.isConnected()));
        const timer = setTimeout(() => finishMetricsCollection(message.requestId!), METRICS_COLLECTION_TIMEOUT_MS);
        timer.unref?.();
        activeMetricsCollectionId = message.requestId;
        metricsCollections.set(message.requestId, {
          requesters: [{ worker, requestId: message.requestId }],
          expectedWorkerIds: new Set(workers.map((entry) => entry.id)),
          bodies: [],
          timer,
        });
        for (const target of workers) {
          target.send({ type: 'performance-metrics-snapshot-request', requestId: message.requestId });
        }
        if (!workers.length) finishMetricsCollection(message.requestId);
        return;
      }
      if (message.type !== 'performance-metrics-snapshot') return;
      const collection = metricsCollections.get(message.requestId);
      if (!collection || !collection.expectedWorkerIds.delete(worker.id)) return;
      if (typeof message.body === 'string') collection.bodies.push(message.body);
      if (!collection.expectedWorkerIds.size) finishMetricsCollection(message.requestId);
    });
  }

  function forkWorker(slot: number) {
    if (shuttingDown) return null;
    const worker = cluster.fork({
      CLUSTER_WORKER_COUNT: String(WORKER_COUNT),
      CLUSTER_WORKER_SLOT: String(slot),
    });
    workerSlots.set(worker.id, slot);
    attachWorker(worker);
    return worker;
  }

  function finishPrimaryShutdown() {
    if (!shuttingDown || workerSlots.size > 0) return;
    console.log(`Primary ${process.pid} shutdown complete`);
    process.exit(0);
  }

  function shutdownPrimary(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Primary ${process.pid} draining workers`, { signal });
    migrationChild?.kill('SIGTERM');
    for (const collection of metricsCollections.values()) clearTimeout(collection.timer);
    metricsCollections.clear();
    activeMetricsCollectionId = null;
    cachedMetricsBody = null;
    const workers = Object.values(cluster.workers || {}).filter(
      (worker): worker is import('node:cluster').Worker => Boolean(worker),
    );
    for (const worker of workers) {
      if (worker.isConnected()) worker.send({ type: 'shutdown', signal });
      else worker.process.kill('SIGTERM');
    }
    if (!workers.length) finishPrimaryShutdown();
    const deadline = setTimeout(() => {
      console.error(`Primary ${process.pid} shutdown deadline exceeded`);
      for (const worker of Object.values(cluster.workers || {})) worker?.process.kill('SIGKILL');
      process.exit(1);
    }, runtimeConfig.lifecycle.shutdownGraceMs + 5_000);
    deadline.unref();
  }

  process.on('SIGTERM', () => shutdownPrimary('SIGTERM'));
  process.on('SIGINT', () => shutdownPrimary('SIGINT'));

  await runMigrationsOnce();
  // The schema is ready now; every current and replacement worker can skip
  // DDL and start serving without contending on migration locks.
  process.env.SKIP_DATABASE_MIGRATIONS = '1';
  for (let i = 0; i < WORKER_COUNT; i++) {
    forkWorker(i);
  }

  cluster.on('exit', (worker, code, signal) => {
    const slot = workerSlots.get(worker.id) ?? 0;
    workerSlots.delete(worker.id);
    for (const [requestId, collection] of metricsCollections) {
      collection.requesters = collection.requesters.filter(requester => requester.worker.id !== worker.id);
      collection.expectedWorkerIds.delete(worker.id);
      if (!collection.expectedWorkerIds.size) finishMetricsCollection(requestId);
    }
    if (shuttingDown) {
      console.log(`Worker ${worker.process.pid} drained (code=${code}, signal=${signal})`);
      finishPrimaryShutdown();
      return;
    }
    console.error(`Worker ${worker.process.pid} exited (code=${code}, signal=${signal}) — restarting`);
    forkWorker(slot);
  });
} else {
  await import('./server.js');
}
