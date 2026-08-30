import logger from './logger.js';
import { applyDatabaseMigrations } from './database-migrations.js';
import { databaseMigrationPlan } from './database-migration-plan.js';
import { runtimeConfig } from './runtime-config.js';

try {
  if (!runtimeConfig.database.migrationProcess) {
    throw new Error('Database migration runner requires DATABASE_PROCESS_ROLE=migrator');
  }
  const db = (await import('./database-provider.js')).default;
  if (db._ready !== undefined) await db._ready;
  const phase = runtimeConfig.database.migrationPhase;
  const plan = databaseMigrationPlan.filter(migration => phase === 'all'
    || phase === 'contract'
    || (migration.compatibility || 'expand') === 'expand');
  const outcomes = await applyDatabaseMigrations(db, plan);
  logger.info('database migrations complete', { outcomes });
  process.exit(0);
} catch (error) {
  logger.error('database migrations failed', {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
}
