import type { DatabaseAPI } from '../types.js';

type MigrationContext = { db: DatabaseAPI };

type DatabaseMigration<TResult = unknown> = Readonly<{
  order: number;
  id: string;
  mode?: 'atomic' | 'checkpointed' | 'external';
  compatibility?: 'expand' | 'contract';
  run: (context: MigrationContext) => Promise<TResult> | TResult;
}>;

type AppliedMigration = Readonly<{
  id: string;
  order: number;
  applied: boolean;
  result?: unknown;
}>;

const MIGRATION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
const MIGRATION_LEASE = 'database-migrations';

function validateMigrationPlan(migrations: readonly DatabaseMigration[]) {
  const ids = new Set<string>();
  let previousOrder = 0;
  for (const migration of migrations) {
    if (!Number.isSafeInteger(migration.order) || migration.order <= previousOrder) {
      throw new Error('Database migrations must have unique, strictly increasing positive order values');
    }
    if (!MIGRATION_ID_PATTERN.test(migration.id)) {
      throw new Error(`Invalid database migration id: ${migration.id}`);
    }
    if (ids.has(migration.id)) throw new Error(`Duplicate database migration id: ${migration.id}`);
    if (migration.mode && !['atomic', 'checkpointed', 'external'].includes(migration.mode)) {
      throw new Error(`Invalid database migration mode: ${migration.mode}`);
    }
    ids.add(migration.id);
    previousOrder = migration.order;
  }
}

async function applyDatabaseMigrations(
  db: DatabaseAPI,
  migrations: readonly DatabaseMigration[],
  leaseSeconds = 2 * 60 * 60,
) {
  validateMigrationPlan(migrations);
  const acquired = await db.claimMaintenanceLease(MIGRATION_LEASE, leaseSeconds);
  if (!acquired) {
    throw new Error('Another database migration process owns the migration lease');
  }

  const outcomes: AppliedMigration[] = [];
  try {
    for (const migration of migrations) {
      const execute = async () => {
        if (await db.hasSchemaMigration(migration.id)) {
          return { id: migration.id, order: migration.order, applied: false };
        }
        const result = await migration.run({ db });
        await db.recordSchemaMigration(migration.id);
        return { id: migration.id, order: migration.order, applied: true, result };
      };
      // Atomic migrations are deliberately small and database-only. Long
      // backfills checkpoint their own idempotent batches, while external
      // migrations may touch files/object storage and cannot be made atomic
      // with a database transaction.
      const outcome = (migration.mode || 'atomic') === 'atomic'
        ? await db.runInSavepoint(execute)
        : await execute();
      outcomes.push(outcome);
    }
    return outcomes;
  } finally {
    await db.releaseMaintenanceLease(MIGRATION_LEASE);
  }
}

export { MIGRATION_LEASE, applyDatabaseMigrations, validateMigrationPlan };
export type { DatabaseMigration };
