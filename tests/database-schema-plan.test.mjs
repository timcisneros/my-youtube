import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  currentSchemaVersion,
  currentServingSchemaVersion,
  databaseSchemaPlan,
  schemaCompatibilityAllowed,
  schemaMigrationAllowed,
  validateDatabaseSchemaPlan,
} from '../lib/database-schema-plan.js';

describe('database schema history', () => {
  it('has one ordered immutable identity shared by dialect adapters', () => {
    assert.doesNotThrow(() => validateDatabaseSchemaPlan(databaseSchemaPlan));
    assert.equal(currentSchemaVersion, databaseSchemaPlan.at(-1).id);
    assert.ok(databaseSchemaPlan.some(version => version.dialects.includes('sqlite')));
    assert.ok(databaseSchemaPlan.some(version => version.dialects.includes('postgres')));
    assert.equal(currentServingSchemaVersion, 'watch-time-write-revision-v1');
    assert.equal(schemaMigrationAllowed('watch-time-write-revision-v1', 'expand'), true);
  });

  it('rejects reordered or duplicate versions before touching a database', () => {
    assert.throws(() => validateDatabaseSchemaPlan([
      { order: 20, id: 'later-v1', dialects: ['sqlite'], compatibility: 'expand' },
      { order: 10, id: 'earlier-v1', dialects: ['sqlite'], compatibility: 'expand' },
    ]), /strictly increasing/);
  });

  it('keeps contract migrations out of expand-only deployments', () => {
    const expanded = [
      ...databaseSchemaPlan,
      { order: 110, id: 'remove-legacy-column-v1', dialects: ['sqlite', 'postgres'], compatibility: 'contract' },
    ];
    assert.doesNotThrow(() => validateDatabaseSchemaPlan(expanded));
    assert.equal(schemaCompatibilityAllowed('contract', 'expand'), false);
    assert.equal(schemaCompatibilityAllowed('contract', 'contract'), true);
    assert.equal(expanded.find(version => version.compatibility === 'contract')?.id, 'remove-legacy-column-v1');
  });
});
