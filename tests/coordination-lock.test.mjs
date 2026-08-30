import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { acquireLock, releaseLock, renewLock } from '../lib/cache.js';

describe('coordination lock ownership', () => {
  it('enforces process-local exclusion when distributed coordination is absent', async () => {
    const key = `local-lock-${process.pid}-${Date.now()}`;
    const owner = await acquireLock(key, 5_000, 'best-effort');
    assert.equal(owner?.scope, 'local');
    assert.equal(await acquireLock(key, 5_000, 'best-effort'), null);
    assert.equal(await renewLock(key, owner, 5_000), true);
    await releaseLock(key, { token: 'not-the-owner', scope: 'local' });
    assert.equal(await acquireLock(key, 5_000, 'best-effort'), null);
    await releaseLock(key, owner);
    const successor = await acquireLock(key, 5_000, 'best-effort');
    assert.equal(successor?.scope, 'local');
    await releaseLock(key, successor);
  });

  it('fails closed for required coordination in a clustered process', () => {
    const output = execFileSync(process.execPath, [
      '--import', 'tsx',
      '--input-type=module',
      '-e',
      `import { acquireLock } from './lib/cache.ts';
       try { await acquireLock('required-cluster-lock', 1000, 'required'); }
       catch (error) { process.stdout.write(error.constructor.name); }`,
    ], {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
      env: {
        ...process.env,
        CLUSTER_WORKER_COUNT: '2',
        REDIS_URL: '',
        CACHE_REDIS_URL: '',
      },
    });
    assert.equal(output, 'CoordinationUnavailableError');
  });
});
