import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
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

  it('validates the opt-in YouTube upstream proxy', () => {
    const defaults = loadRuntimeConfig({});
    assert.equal(defaults.streaming.youtubeProxyUrl, '');
    assert.equal(defaults.streaming.youtubeProxyCacheSuffix, '');
    const enabled = loadRuntimeConfig({ YOUTUBE_UPSTREAM_PROXY_URL: 'http://proxy.local:3128' });
    assert.equal(enabled.streaming.youtubeProxyUrl, 'http://proxy.local:3128/');
    assert.match(enabled.streaming.youtubeProxyCacheSuffix, /^-[a-f0-9]{16}$/);
    for (const url of [
      'socks5://proxy.local',
      'http://user:secret@proxy.local',
      'https://proxy.local/path',
      'https://proxy.local/?mode=temporary',
    ]) {
      assert.throws(() => loadRuntimeConfig({ YOUTUBE_UPSTREAM_PROXY_URL: url }), /YOUTUBE_UPSTREAM_PROXY_URL/);
    }
  });

  it('accepts only a full release revision for readiness reporting', () => {
    const revision = 'a'.repeat(40);
    assert.equal(loadRuntimeConfig({}).environment.releaseSha, '');
    assert.equal(loadRuntimeConfig({ APP_RELEASE_SHA: revision }).environment.releaseSha, revision);
    assert.throws(() => loadRuntimeConfig({ APP_RELEASE_SHA: revision.slice(0, 7) }), /APP_RELEASE_SHA/);
  });

  it('keeps YouTube extraction and media on the configured upstream connection', async t => {
    const tunnels = [];
    const endpoint = createHttpServer((_request, response) => response.end('direct response'));
    endpoint.on('connect', (request, socket) => {
      tunnels.push(request.url);
      socket.end('HTTP/1.1 502 Bad Gateway\\r\\nConnection: close\\r\\n\\r\\n');
    });
    t.after(() => endpoint.close());
    endpoint.listen(0, '127.0.0.1');
    await once(endpoint, 'listening');
    const endpointOrigin = `http://127.0.0.1:${endpoint.address().port}`;
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { closeYouTubeUpstream, fetchUpstream, fetchWithBodyTimeout } from './lib/bounded-fetch.ts';
      import { findVideoQueueJob, videoQueueJobId } from './lib/queue-job-id.ts';
      import { ytdlpBaseArgs } from './ytdlp.ts';
      const args = ytdlpBaseArgs();
      assert.ok(args.includes('--proxy'));
      assert.equal(args[args.indexOf('--proxy') + 1], process.env.YOUTUBE_UPSTREAM_PROXY_URL + '/');
      const id = '4t4AQ15yj1M';
      assert.match(videoQueueJobId('extract', id), /^extract-[a-f0-9]{16}-4t4AQ15yj1M$/);
      assert.equal(videoQueueJobId('download', id), 'download-4t4AQ15yj1M');
      assert.equal(await findVideoQueueJob({
        async getJob(key) { return key === 'extract:4t4AQ15yj1M' ? 'old direct result' : undefined; }
      }, 'extract', id), undefined);
      try {
        await assert.rejects(fetchUpstream('https://www.youtube.com/youtubei/v1/player'));
        await assert.rejects(fetchWithBodyTimeout('https://example.googlevideo.com/videoplayback'));
        const direct = await fetchWithBodyTimeout(process.env.YOUTUBE_UPSTREAM_PROXY_URL);
        assert.equal(await direct.text(), 'direct response');
      } finally {
        await closeYouTubeUpstream();
      }
    `], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        YTDLP_BIN: '/bin/true',
        YOUTUBE_UPSTREAM_PROXY_URL: endpointOrigin,
      },
      timeout: 10_000,
    });
    assert.deepEqual([...new Set(tunnels)].sort(), ['example.googlevideo.com:443', 'www.youtube.com:443']);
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
