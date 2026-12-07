import type { SyncDatabaseAPI } from '../../../types.js';
import type { SqliteConnection } from './connection.js';
import { assertSchemaMigrationName } from '../../database-schema-plan.js';

export function createMaintenanceQueries({ db, stmts }: SqliteConnection) {
  return {
    claimMaintenanceLease(name, leaseSeconds) {
      const boundedLease = Math.min(7 * 24 * 60 * 60, Math.max(60, Number(leaseSeconds) || 3600));
      return stmts.claimMaintenanceLease.run(name, boundedLease).changes > 0;
    },

    releaseMaintenanceLease(name) {
      db.prepare('DELETE FROM maintenance_leases WHERE name = ?').run(name);
    },

    hasSchemaMigration(name) {
      assertSchemaMigrationName(name);
      return Boolean(db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(name));
    },

    recordSchemaMigration(name) {
      assertSchemaMigrationName(name);
      db.prepare("INSERT OR IGNORE INTO schema_migrations(name, applied_at) VALUES (?, datetime('now'))").run(name);
    },
  } satisfies Partial<SyncDatabaseAPI>;
}
