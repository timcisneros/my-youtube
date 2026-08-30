import type { DatabaseMigration } from './database-migrations.js';
import { runtimeConfig } from './runtime-config.js';

const databaseMigrationPlan: readonly DatabaseMigration[] = Object.freeze([
  {
    order: 10,
    id: 'legacy-rss-normalization-v1',
    mode: 'checkpointed',
    compatibility: 'expand',
    async run({ db }) {
      let rows = 0;
      let batches = 0;
      while (true) {
        const processed = await db.backfillLegacyRssBatch(
          runtimeConfig.database.legacyRssMigrationBatchSize,
        );
        if (processed === 0) break;
        rows += processed;
        batches++;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      return { rows, batches };
    },
  },
  {
    order: 20,
    id: 'explore-signal-rollups-v1',
    mode: 'checkpointed',
    compatibility: 'expand',
    run({ db }) {
      return db.rebuildExploreSignalRollups(
        runtimeConfig.database.exploreCowatchMaximumAgeDays,
        runtimeConfig.database.exploreCowatchPerUserLimit,
      );
    },
  },
  {
    order: 30,
    id: 'download-format-manifests-v1',
    mode: 'external',
    compatibility: 'expand',
    async run() {
      const { backfillDownloadedFormatManifests } = await import('./download-files.js');
      return {
        manifestsCreated: await backfillDownloadedFormatManifests(
          runtimeConfig.storage.manifestMigrationConcurrency,
          runtimeConfig.storage.manifestMigrationBatchSize,
        ),
      };
    },
  },
]);

export { databaseMigrationPlan };
