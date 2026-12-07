import fs from 'node:fs';
import path from 'node:path';
import { projectPath } from '../../project-paths.js';
import { runtimeConfig } from '../../runtime-config.js';
import { createSqliteReadWorker } from '../../sqlite-explore-reader.js';
import { initializeSqliteSchema, migrateLegacySqliteSubscriptions } from '../sqlite-schema.js';
import { prepareSqliteStatements } from '../sqlite-statements.js';

export async function openSqliteConnection(ownsSqliteDatabase: boolean) {
  const { default: Database } = await import('better-sqlite3');

  const dataDir = projectPath('data');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

  const databasePath = path.join(dataDir, 'tags.db');
  const db = new Database(databasePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  let sqliteOptimizeInitialized = false;

  initializeSqliteSchema(db);
  const stmts = prepareSqliteStatements(db);

  const sqliteReadWorker = createSqliteReadWorker(databasePath);
  const allowSynchronousHeavyReads = sqliteReadWorker === null
    && (!runtimeConfig.environment.production || ownsSqliteDatabase);
  migrateLegacySqliteSubscriptions(db, dataDir, stmts.upsertSub);

  return {
    db,
    stmts,
    sqliteReadWorker,
    allowSynchronousHeavyReads,
    optimizeDatabase() {
      // 0x10000 asks the first maintenance run to consider every table even when
      // this connection has not queried it yet; later runs use SQLite's bounded
      // incremental recommendation. Unlike VACUUM, this does not rewrite the DB.
      db.pragma(sqliteOptimizeInitialized ? 'optimize' : 'optimize = 0x10002');
      sqliteOptimizeInitialized = true;
      return true;
    },

    async runInSavepoint<T>(fn: () => T) {
      db.exec('SAVEPOINT eval_holdout');
      try {
        const result = await fn();
        db.exec('RELEASE eval_holdout');
        return result;
      } catch (e) {
        db.exec('ROLLBACK TO eval_holdout');
        db.exec('RELEASE eval_holdout');
        throw e;
      }
    },

    async close() {
      await sqliteReadWorker?.close();
      if (db.open) db.close();
    },
  };
}

export type SqliteConnection = Awaited<ReturnType<typeof openSqliteConnection>>;
