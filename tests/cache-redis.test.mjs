import { after, describe, it } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fork } from 'node:child_process';

process.env.REDIS_URL ||= 'redis://127.0.0.1:6399';
process.env.CACHE_REDIS_URL ||= process.env.REDIS_URL;

const {
  SharedLRUMap,
  getCacheRedisClient,
  getRedisClient,
  initRedis,
} = await import('../lib/cache.js');
const {
  getSharedChatImageForTest,
  setSharedChatImageForTest,
} = await import('../routes/comments.js');

assert.strictEqual(await initRedis(), true, 'Redis cache regression requires a reachable Redis instance');

const namespace = `cache-regression-${process.pid}-${Date.now()}`;

after(async () => {
  const coordination = getRedisClient();
  const cache = getCacheRedisClient();
  if (cache && cache !== coordination) await cache.quit();
  if (coordination) await coordination.quit();
});

describe('SharedLRUMap with Redis', () => {
  it('publishes entries to cold workers before setAsync resolves', async () => {
    const writer = new SharedLRUMap(10, namespace);
    const coldWorker = new SharedLRUMap(10, namespace);
    const value = { data: 'shared', expires: Date.now() + 60_000 };

    await writer.setAsync('video', value);
    assert.deepStrictEqual(await coldWorker.getAsync('video'), value);
    await writer.deleteAsync('video');
  });

  it('local expiry cleanup cannot delete a newer shared value', async () => {
    const oldWorker = new SharedLRUMap(10, namespace);
    const writer = new SharedLRUMap(10, namespace);
    const coldWorker = new SharedLRUMap(10, namespace);

    await writer.setAsync('url', { generation: 1, expires: Date.now() + 60_000 });
    await oldWorker.getAsync('url');
    await writer.setAsync('url', { generation: 2, expires: Date.now() + 60_000 });
    oldWorker.deleteLocal('url');

    assert.strictEqual((await coldWorker.getAsync('url')).generation, 2);
    await writer.deleteAsync('url');
  });

  it('orders an asynchronous delete after an earlier write', async () => {
    const writer = new SharedLRUMap(10, namespace);
    const coldWorker = new SharedLRUMap(10, namespace);

    writer.set('ordered', { data: 'temporary', expires: Date.now() + 60_000 });
    await writer.deleteAsync('ordered');
    assert.strictEqual(await coldWorker.getAsync('ordered'), undefined);
  });

  it('does not resurrect Redis data after a synchronous invalidation', async () => {
    const worker = new SharedLRUMap(10, namespace);
    await worker.setAsync('invalidated', { data: 'stale', expires: Date.now() + 60_000 });
    worker.delete('invalidated');
    assert.strictEqual(await worker.getAsync('invalidated'), undefined);
  });
});

describe('Cluster live-chat coordination with Redis', () => {
  it('elects one upstream producer while both workers receive the page', async () => {
    const videoId = `R${Date.now().toString(36)}`.slice(-11).padStart(11, 'R');
    const workerPath = path.join(import.meta.dirname, 'fixtures', 'live-chat-broker-worker.mjs');
    const workers = [0, 1].map(() => fork(workerPath, [], {
      env: { ...process.env, LIVE_CHAT_TEST_VIDEO_ID: videoId },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    }));
    try {
      const results = await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
        let stderr = '';
        const timeout = setTimeout(() => reject(new Error(`live chat worker timeout: ${stderr}`)), 10_000);
        worker.stderr.on('data', chunk => { stderr += chunk; });
        worker.on('message', message => {
          if (message?.type !== 'page') return;
          clearTimeout(timeout);
          resolve(message);
        });
        worker.once('error', reject);
        worker.once('exit', code => {
          if (code && code !== 0) reject(new Error(`live chat worker exited ${code}: ${stderr}`));
        });
      })));
      assert.strictEqual(results.reduce((sum, result) => sum + result.loads, 0), 1);
      assert.deepStrictEqual(results.map(result => result.messageId), ['redis-shared-page', 'redis-shared-page']);
    } finally {
      await Promise.all(workers.map(worker => new Promise(resolve => {
        if (!worker.connected) return resolve();
        const timeout = setTimeout(() => { worker.kill('SIGTERM'); resolve(); }, 2_000);
        worker.once('exit', () => { clearTimeout(timeout); resolve(); });
        worker.send({ type: 'shutdown' });
      })));
    }
  });

  it('shares binary chat images through the cache Redis endpoint', async () => {
    const key = `${namespace}-chat-image`;
    const image = {
      body: Buffer.from([0, 1, 2, 10, 255, 128]),
      contentType: 'image/webp',
      etag: '"abcdefghijklmnopqrstuvwx"',
      expires: Date.now() + 60_000,
    };
    await setSharedChatImageForTest(key, image);
    const shared = await getSharedChatImageForTest(key);
    assert.ok(shared);
    assert.deepStrictEqual(shared.body, image.body);
    assert.strictEqual(shared.contentType, image.contentType);
    assert.strictEqual(shared.etag, image.etag);
    await getCacheRedisClient().del(`chat-image:v1:${key}`);
  });
});
