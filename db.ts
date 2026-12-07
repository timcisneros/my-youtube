import { isMainThread, workerData } from 'node:worker_threads';
import { createSqliteDatabaseClient } from './lib/sqlite-database-client.js';
import { runtimeConfig } from './lib/runtime-config.js';

const ownsSqliteDatabase = !isMainThread && workerData?.sqliteDatabaseOwner === true;
const useDatabaseWorker = !ownsSqliteDatabase
  && runtimeConfig.database.sqliteWorkerEnabled
  && !runtimeConfig.database.migrationProcess;

const api = useDatabaseWorker
  ? createSqliteDatabaseClient()
  : await (await import('./lib/database/sqlite/local-database.js')).createLocalSqliteDatabase(ownsSqliteDatabase);

export default api;
