import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  loadRuntimeConfig,
  validatedOperationalEnvironment,
} from '../lib/runtime-config.js';

const repositoryRoot = resolve(import.meta.dirname, '..');

describe('central runtime configuration', () => {
  it('rejects invalid operational values at their shared boundary', () => {
    const numeric = validatedOperationalEnvironment({ SEGMENT_CACHE_MAX_BYTES: 'many' });
    assert.throws(() => numeric.SEGMENT_CACHE_MAX_BYTES, /finite number/);
    const boolean = validatedOperationalEnvironment({ METRICS_ALLOW_PUBLIC: 'true' });
    assert.throws(() => boolean.METRICS_ALLOW_PUBLIC, /must be 0 or 1/);
  });

  it('validates migration phase and required durable worker capabilities', () => {
    assert.throws(() => loadRuntimeConfig({ DATABASE_MIGRATION_PHASE: 'unsafe' }), /all, expand, or contract/);
    assert.throws(() => loadRuntimeConfig({
      REQUIRED_WORKER_CAPABILITIES: 'playlist-refresh',
      PLAYLIST_REFRESH_QUEUE_ENABLED: '1',
    }), /requires QUEUE_REDIS_URL or REDIS_URL/);
    const config = loadRuntimeConfig({
      REDIS_URL: 'redis://localhost:6379',
      REQUIRED_WORKER_CAPABILITIES: 'playlist-refresh',
      PLAYLIST_REFRESH_QUEUE_ENABLED: '1',
    });
    assert.deepEqual(config.workers.requiredCapabilities, ['playlist-refresh']);
  });

  it('prevents operational modules from bypassing the validated environment boundary', () => {
    const productionFiles = [
      'auth.ts',
      'db.ts',
      'db-pg.ts',
      'download-worker.ts',
      'extraction-worker.ts',
      'server.ts',
    ];
    for (const relativePath of productionFiles) {
      const source = readFileSync(resolve(repositoryRoot, relativePath), 'utf8');
      assert.doesNotMatch(source, /process\.env\./, relativePath);
    }
  });
});
