import type { DatabaseAPI } from '../../../types.js';
import { assertSchemaMigrationName } from '../../database-schema-plan.js';
import { query } from './connection.js';

export const maintenanceQueries = {
  async claimMaintenanceLease(name, leaseSeconds) {
    const boundedLease = Math.min(7 * 24 * 60 * 60, Math.max(60, Number(leaseSeconds) || 3600));
    const { rowCount } = await query(
      `INSERT INTO maintenance_leases (name, expires_at)
       VALUES ($1, NOW() + INTERVAL '1 second' * $2)
       ON CONFLICT (name) DO UPDATE SET expires_at = EXCLUDED.expires_at
       WHERE maintenance_leases.expires_at <= NOW()
       RETURNING name`,
      [name, boundedLease],
    );
    return (rowCount || 0) > 0;
  },

  async releaseMaintenanceLease(name) {
    await query('DELETE FROM maintenance_leases WHERE name = $1', [name]);
  },

  async hasSchemaMigration(name) {
    assertSchemaMigrationName(name);
    const { rowCount } = await query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
    return Boolean(rowCount);
  },

  async recordSchemaMigration(name) {
    assertSchemaMigrationName(name);
    await query(
      'INSERT INTO schema_migrations(name, applied_at) VALUES ($1, NOW()) ON CONFLICT (name) DO NOTHING',
      [name],
    );
  },
} satisfies Partial<DatabaseAPI>;
