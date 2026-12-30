type SchemaDialect = 'sqlite' | 'postgres';
type SchemaCompatibility = 'baseline' | 'expand' | 'contract';

type SchemaVersion = Readonly<{
  order: number;
  id: string;
  dialects: readonly SchemaDialect[];
  compatibility: SchemaCompatibility;
}>;

// This is the immutable schema history shared by both adapters. Adapter code
// owns dialect-specific SQL, while ordering and durable identities live here
// so a SQLite and PostgreSQL deployment cannot silently name the same change
// differently.
const databaseSchemaPlan: readonly SchemaVersion[] = Object.freeze([
  { order: 10, id: 'subscription-search-backfill-v1', dialects: ['sqlite'], compatibility: 'baseline' },
  { order: 20, id: 'watch-queue-to-watch-later-v1', dialects: ['sqlite', 'postgres'], compatibility: 'baseline' },
  { order: 30, id: 'explore-user-channel-rollup-backfill-v1', dialects: ['sqlite', 'postgres'], compatibility: 'baseline' },
  { order: 40, id: 'normalized-rss-from-cache-v1', dialects: ['postgres'], compatibility: 'baseline' },
  { order: 50, id: 'rss-video-channel-rank-v1', dialects: ['sqlite', 'postgres'], compatibility: 'baseline' },
  { order: 60, id: 'subscription-activities-from-rss-v1', dialects: ['sqlite', 'postgres'], compatibility: 'baseline' },
  { order: 70, id: 'rss-channel-stats-from-cache-v1', dialects: ['postgres'], compatibility: 'baseline' },
  { order: 80, id: 'double-protocol-thumbnails-v1', dialects: ['postgres'], compatibility: 'baseline' },
  { order: 90, id: 'schema-generation-2026-08-28', dialects: ['sqlite', 'postgres'], compatibility: 'baseline' },
  { order: 100, id: 'watch-time-write-revision-v1', dialects: ['sqlite', 'postgres'], compatibility: 'expand' },
  { order: 110, id: 'video-category-metadata-v1', dialects: ['sqlite', 'postgres'], compatibility: 'expand' },
  { order: 120, id: 'video-topic-taxonomy-v1', dialects: ['sqlite', 'postgres'], compatibility: 'expand' },
  { order: 130, id: 'recommendation-exposure-v1', dialects: ['sqlite', 'postgres'], compatibility: 'expand' },
  { order: 140, id: 'explore-session-attribution-v1', dialects: ['sqlite', 'postgres'], compatibility: 'expand' },
  { order: 150, id: 'explore-played-progress-v1', dialects: ['sqlite', 'postgres'], compatibility: 'expand' },
  { order: 160, id: 'watch-played-coverage-v1', dialects: ['sqlite', 'postgres'], compatibility: 'expand' },
  { order: 170, id: 'watch-history-reset-v1', dialects: ['sqlite', 'postgres'], compatibility: 'expand' },
  { order: 180, id: 'individual-accounts-v1', dialects: ['sqlite', 'postgres'], compatibility: 'expand' },
]);

const schemaMigrationIds = Object.freeze(Object.fromEntries(
  databaseSchemaPlan.map(version => [version.id, version.id]),
) as Record<(typeof databaseSchemaPlan)[number]['id'], string>);

const currentSchemaVersion = databaseSchemaPlan.at(-1)!.id;
const currentServingSchemaVersion = [...databaseSchemaPlan]
  .reverse()
  .find(version => version.compatibility !== 'contract')!.id;

function assertSchemaMigrationName(name: string) {
  if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(name)) {
    throw new Error('Invalid schema migration name');
  }
}

function schemaMigrationAllowed(
  id: string,
  phase: 'all' | 'expand' | 'contract',
) {
  const version = databaseSchemaPlan.find(candidate => candidate.id === id);
  return !version || schemaCompatibilityAllowed(version.compatibility, phase);
}

function schemaCompatibilityAllowed(
  compatibility: SchemaCompatibility,
  phase: 'all' | 'expand' | 'contract',
) {
  return phase !== 'expand' || compatibility !== 'contract';
}

function validateDatabaseSchemaPlan(plan: readonly SchemaVersion[] = databaseSchemaPlan) {
  const ids = new Set<string>();
  let previousOrder = 0;
  for (const version of plan) {
    if (!Number.isSafeInteger(version.order) || version.order <= previousOrder) {
      throw new Error('Database schema versions must have strictly increasing positive order values');
    }
    if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(version.id) || ids.has(version.id)) {
      throw new Error(`Invalid or duplicate database schema version: ${version.id}`);
    }
    if (version.dialects.length === 0) throw new Error(`Schema version ${version.id} has no dialect`);
    if (!['baseline', 'expand', 'contract'].includes(version.compatibility)) {
      throw new Error(`Schema version ${version.id} has no compatibility phase`);
    }
    ids.add(version.id);
    previousOrder = version.order;
  }
}

validateDatabaseSchemaPlan();

export {
  assertSchemaMigrationName,
  currentSchemaVersion,
  currentServingSchemaVersion,
  databaseSchemaPlan,
  schemaMigrationIds,
  validateDatabaseSchemaPlan,
  schemaCompatibilityAllowed,
  schemaMigrationAllowed,
};
