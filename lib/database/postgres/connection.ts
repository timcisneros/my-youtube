import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import pg, { type PoolClient } from 'pg';
import { incrementMetric, observeMetric, setMetricGauge } from '../../performance-metrics.js';
import { runtimeConfig } from '../../runtime-config.js';
import { initializePostgresSchema } from '../postgres-schema.js';

const { Pool } = pg;

const databaseWorkerCount = runtimeConfig.cluster.workerCount;
const defaultDatabasePoolMax = Math.max(2, Math.floor(20 / databaseWorkerCount));
const databasePoolMax = Math.max(2, runtimeConfig.database.poolMax || defaultDatabasePoolMax);
const pool = new Pool({
  connectionString: runtimeConfig.database.url,
  // Keep the default aggregate connection budget stable when the web process
  // is clustered. DATABASE_POOL_MAX remains an explicit per-worker override.
  max: databasePoolMax,
  connectionTimeoutMillis: runtimeConfig.database.connectTimeoutMs,
  idleTimeoutMillis: runtimeConfig.database.idleTimeoutMs,
  query_timeout: runtimeConfig.database.queryTimeoutMs,
  statement_timeout: runtimeConfig.database.queryTimeoutMs,
  // Heroku / cloud providers may need SSL
  ssl: runtimeConfig.database.ssl === 'disable'
    ? false
    : runtimeConfig.database.ssl === 'require'
      ? { rejectUnauthorized: false }
    : runtimeConfig.database.url && runtimeConfig.database.url.includes('sslmode=')
      ? undefined
      : runtimeConfig.database.url && (runtimeConfig.database.url.includes('amazonaws.com') || runtimeConfig.database.url.includes('neon.tech') || runtimeConfig.database.url.includes('supabase'))
        ? { rejectUnauthorized: false }
        : undefined,
});
const transactionClients = new AsyncLocalStorage<PoolClient>();

function updateDatabasePoolMetrics() {
  setMetricGauge('database_pool_connections', pool.totalCount, { state: 'total' });
  setMetricGauge('database_pool_connections', pool.idleCount, { state: 'idle' });
  setMetricGauge('database_pool_waiting_requests', pool.waitingCount);
  setMetricGauge('database_pool_connection_limit', databasePoolMax);
}

pool.on('error', (error) => {
  incrementMetric('database_pool_errors_total');
  updateDatabasePoolMetrics();
  console.error('[db-pg] idle client error:', error.message);
});
updateDatabasePoolMetrics();

export const ready = initializePostgresSchema(pool).catch(err => {
  console.error('[db-pg] init error:', err);
  process.exit(1);
});

function databaseQueryOperation(text: string) {
  const command = text.trimStart().match(/^(?:WITH\b[\s\S]*?\)\s*)?(SELECT|INSERT|UPDATE|DELETE)/i)?.[1]
    ?.toLowerCase() || 'other';
  const relation = text.match(/\b(?:FROM|INTO|UPDATE|JOIN)\s+([A-Za-z_][A-Za-z0-9_.]*)/i)?.[1]
    ?.toLowerCase().replace(/[^a-z0-9_.]/g, '_') || 'other';
  return `${command}_${relation}`.slice(0, 80);
}

/** Ensure schema is ready before any query */
export async function query(text: string, params?: (string | number | boolean | null | undefined | string[] | number[])[]) {
  await ready;
  const client = transactionClients.getStore();
  const startedAt = performance.now();
  const scope = client ? 'transaction' : 'pool';
  const operation = databaseQueryOperation(text);
  updateDatabasePoolMetrics();
  try {
    const result = await (client || pool).query(text, params);
    incrementMetric('database_queries_total', { backend: 'postgres', operation, result: 'success', scope });
    observeMetric('database_query_duration_ms', performance.now() - startedAt, { backend: 'postgres', operation, result: 'success', scope });
    return result;
  } catch (error) {
    incrementMetric('database_queries_total', { backend: 'postgres', operation, result: 'error', scope });
    observeMetric('database_query_duration_ms', performance.now() - startedAt, { backend: 'postgres', operation, result: 'error', scope });
    throw error;
  } finally {
    updateDatabasePoolMetrics();
  }
}

async function acquirePoolClient() {
  await ready;
  const startedAt = performance.now();
  updateDatabasePoolMetrics();
  try {
    const client = await pool.connect();
    incrementMetric('database_pool_acquisitions_total', { result: 'success' });
    observeMetric('database_pool_acquire_duration_ms', performance.now() - startedAt, { result: 'success' });
    return client;
  } catch (error) {
    incrementMetric('database_pool_acquisitions_total', { result: 'error' });
    observeMetric('database_pool_acquire_duration_ms', performance.now() - startedAt, { result: 'error' });
    throw error;
  } finally {
    updateDatabasePoolMetrics();
  }
}

/** Run a transaction for a caller that issues queries through the supplied client. */
export async function withTransactionClient<T>(operation: (client: PoolClient) => T | Promise<T>) {
  const client = await acquirePoolClient();
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    updateDatabasePoolMetrics();
  }
}

/** Bind shared queries to the transaction for the duration of the callback. */
export function runInSavepoint<T>(fn: () => T) {
  return withTransactionClient(client => transactionClients.run(client, fn));
}

export async function close() {
  await pool.end();
  updateDatabasePoolMetrics();
}
