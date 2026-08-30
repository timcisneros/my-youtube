import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MIGRATION_LEASE,
  applyDatabaseMigrations,
  validateMigrationPlan,
} from '../lib/database-migrations.js';

function migrationDatabase() {
  const applied = new Set();
  const events = [];
  let lease = false;
  return {
    applied,
    events,
    async claimMaintenanceLease(name) {
      events.push(`claim:${name}`);
      if (lease) return false;
      lease = true;
      return true;
    },
    async releaseMaintenanceLease(name) {
      events.push(`release:${name}`);
      lease = false;
    },
    async runInSavepoint(fn) {
      const snapshot = new Set(applied);
      events.push('begin');
      try {
        const result = await fn();
        events.push('commit');
        return result;
      } catch (error) {
        applied.clear();
        for (const id of snapshot) applied.add(id);
        events.push('rollback');
        throw error;
      }
    },
    async hasSchemaMigration(id) {
      return applied.has(id);
    },
    async recordSchemaMigration(id) {
      applied.add(id);
    },
  };
}

describe('versioned database migration runner', () => {
  it('applies ordered migrations once and releases its global lease', async () => {
    const db = migrationDatabase();
    const ran = [];
    const plan = [
      { order: 10, id: 'first-v1', run: () => ran.push('first') },
      { order: 20, id: 'second-v1', run: () => ran.push('second') },
    ];

    const first = await applyDatabaseMigrations(db, plan);
    const second = await applyDatabaseMigrations(db, plan);

    assert.deepEqual(ran, ['first', 'second']);
    assert.deepEqual(first.map(item => item.applied), [true, true]);
    assert.deepEqual(second.map(item => item.applied), [false, false]);
    assert.equal(db.events.filter(event => event === `release:${MIGRATION_LEASE}`).length, 2);
  });

  it('rolls back the migration marker and releases the lease on failure', async () => {
    const db = migrationDatabase();
    await assert.rejects(
      applyDatabaseMigrations(db, [{ order: 10, id: 'broken-v1', run() { throw new Error('broken'); } }]),
      /broken/,
    );
    assert.equal(db.applied.has('broken-v1'), false);
    assert.equal(db.events.at(-1), `release:${MIGRATION_LEASE}`);
  });

  it('keeps checkpointed and external work outside long database transactions', async () => {
    const db = migrationDatabase();
    await applyDatabaseMigrations(db, [
      { order: 10, id: 'checkpoint-v1', mode: 'checkpointed', run() { db.events.push('checkpoint'); } },
      { order: 20, id: 'files-v1', mode: 'external', run() { db.events.push('external'); } },
      { order: 30, id: 'schema-v1', mode: 'atomic', run() { db.events.push('schema'); } },
    ]);
    assert.deepEqual(
      db.events.filter(event => ['begin', 'commit', 'checkpoint', 'external', 'schema'].includes(event)),
      ['checkpoint', 'external', 'begin', 'schema', 'commit'],
    );
  });

  it('rejects ambiguous plans before acquiring a lease', () => {
    assert.throws(() => validateMigrationPlan([
      { order: 10, id: 'same-v1', run() {} },
      { order: 10, id: 'same-v2', run() {} },
    ]), /strictly increasing/);
    assert.throws(() => validateMigrationPlan([
      { order: 10, id: 'same-v1', run() {} },
      { order: 20, id: 'same-v1', run() {} },
    ]), /Duplicate/);
  });
});
