import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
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

  it('keeps the download queue unavailable after Redis closes during startup', async t => {
    const endpoint = createServer(socket => {
      socket.on('error', () => socket.destroy());
      socket.once('data', () => socket.end());
    });
    t.after(() => endpoint.close());
    endpoint.listen(0, '127.0.0.1');
    await once(endpoint, 'listening');
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { closeDownloadQueue, hasDownloadQueue, initDownloadQueue } from './lib/download-queue.ts';
      try {
        assert.equal(await initDownloadQueue(), false);
        assert.equal(hasDownloadQueue(), false);
      } finally {
        await closeDownloadQueue();
      }
    `], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        QUEUE_REDIS_URL: `redis://127.0.0.1:${endpoint.address().port}`,
        REDIS_CONNECT_TIMEOUT_MS: '2500',
      },
      timeout: 8_000,
    });
  });

  it('prevents operational modules from bypassing the validated environment boundary', () => {
    const productionFiles = [
      'auth.ts',
      'db.ts',
      'db-pg.ts',
      'download-worker.ts',
      'extraction-worker.ts',
      'lib/database/postgres-schema.ts',
      'lib/database/postgres/connection.ts',
      'lib/database/sqlite-schema.ts',
      'lib/database/sqlite/connection.ts',
      'lib/server/lifecycle.ts',
      'lib/server/request-middleware.ts',
      'lib/server/sessions.ts',
      'routes/health.ts',
      'routes/player-telemetry.ts',
      'server.ts',
    ];
    for (const relativePath of productionFiles) {
      const source = readFileSync(resolve(repositoryRoot, relativePath), 'utf8');
      assert.doesNotMatch(source, /process\.env\./, relativePath);
    }
  });
});
