import { after, describe, it } from 'node:test';
import assert from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile, fork, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Queue, QueueEvents, Worker } from 'bullmq';
import { stopChild } from './helpers/child-process.mjs';

process.env.REDIS_URL ||= 'redis://127.0.0.1:6399';
process.env.CACHE_REDIS_URL ||= process.env.REDIS_URL;
process.env.QUEUE_REDIS_URL = process.env.REDIS_URL;
process.env.PLAYLIST_REFRESH_QUEUE_ENABLED = '1';
process.env.RSS_REFRESH_QUEUE_ENABLED = '1';

const {
  SharedLRUMap,
  acquireLock,
  getCacheRedisClient,
  getRedisClient,
  initRedis,
  releaseLock,
} = await import('../lib/cache.js');
const { publishTaskEvent } = await import('../lib/task-events.js');
const {
  getSharedChatImageForTest,
  setSharedChatImageForTest,
} = await import('../routes/comments.js');
const { createRedisSessionStore } = await import('../lib/redis-session-store.js');
const { getExploreCacheVersion } = await import('../youtube/explore-cache.js');
const { getExploreVideos } = await import('../youtube/explore.js');
const { getTodayVideosPage } = await import('../youtube/today.js');
const { invalidateSubscriptionFeed } = await import('../youtube/feed-refresh.js');
const { getWatchNextSnapshot, parseWatchNextSnapshot } = await import('../youtube/watch-next.js');
const { getLiveChatPage } = await import('../youtube/live-chat.js');
const { cache: youtubeCache } = await import('../youtube/shared.js');
const { closeDownloadQueue, enqueueDownload, initDownloadQueue } = await import('../lib/download-queue.js');
const { closeQueue, enqueueExtraction, initQueue } = await import('../lib/extraction-queue.js');
const { closePlaylistRefreshQueue, initPlaylistRefreshQueue } = await import('../lib/playlist-refresh-queue.js');
const { closeRssRefreshQueue, initRssRefreshQueue } = await import('../lib/rss-refresh-queue.js');
const { observeWorkerAvailability, startWorkerHeartbeat } = await import('../lib/worker-heartbeat.js');

assert.strictEqual(await initRedis(), true, 'Redis cache regression requires a reachable Redis instance');

const namespace = `cache-regression-${process.pid}-${Date.now()}`;

after(async () => {
  const coordination = getRedisClient();
  const cache = getCacheRedisClient();
  if (cache && cache !== coordination) await cache.quit();
  if (coordination) await coordination.quit();
});

it('initializes every BullMQ producer with the configured Redis URL', async () => {
  try {
    const ready = await Promise.all([
      initDownloadQueue(), initQueue(), initPlaylistRefreshQueue(), initRssRefreshQueue(),
    ]);
    assert.deepStrictEqual(ready, [true, true, true, true]);
  } finally {
    await Promise.all([closeDownloadQueue(), closeQueue(), closePlaylistRefreshQueue(), closeRssRefreshQueue()]);
  }
});

it('starts the download worker and processes a queued job with the configured Redis URL', async () => {
  const appRoot = await mkdtemp(path.join(tmpdir(), 'my-youtube-redis-download-worker-'));
  const connection = { url: process.env.QUEUE_REDIS_URL, maxRetriesPerRequest: null };
  const downloads = new Queue('downloads', { connection });
  const events = new QueueEvents('downloads', { connection });
  const worker = spawn(process.execPath, ['--import', 'tsx', 'download-worker.ts'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      APP_ROOT: appRoot,
      DATABASE_URL: '',
      DOWNLOAD_STORAGE_SHARED_FILESYSTEM: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  worker.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise((_, reject) => {
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error(`Download worker exited (${code}): ${stderr}`)));
  });
  const videoId = `D${Date.now().toString(36).padStart(10, '0')}`;
  const redis = getRedisClient();
  try {
    await Promise.race([events.waitUntilReady(), exited]);
    assert.strictEqual(await initDownloadQueue(), true);
    let workers = 0;
    for (let attempt = 0; attempt < 100 && workers === 0; attempt++) {
      await Promise.race([delay(50), exited]);
      ({ workers } = await observeWorkerAvailability(redis, 'downloads', 0));
    }
    assert.ok(workers > 0, 'download worker should publish a heartbeat');
    assert.strictEqual(await enqueueDownload({
      videoId,
      ownerId: namespace,
      existingBytes: Number.MAX_SAFE_INTEGER,
      formats: [{ formatId: '18', url: 'https://fixture.invalid/asset', headers: {}, expectedBytes: 1 }],
    }), true);
    const job = await downloads.getJob(`download-${videoId}`);
    assert.ok(job, 'the application should enqueue a valid BullMQ job');
    await Promise.race([
      assert.rejects(job.waitUntilFinished(events, 10_000), /exceeds the configured download size limit/),
      exited,
    ]);
  } finally {
    await stopChild(worker);
    const job = await downloads.getJob(`download-${videoId}`).catch(() => undefined);
    await job?.remove().catch(() => {});
    await Promise.allSettled([
      closeDownloadQueue(), downloads.close(), events.close(), rm(appRoot, { recursive: true, force: true }),
    ]);
  }
});

it('queues an extraction job through the application producer', async () => {
  const connection = { url: process.env.QUEUE_REDIS_URL, maxRetriesPerRequest: null };
  const extraction = new Queue('extraction', { connection });
  const worker = new Worker('extraction', job => ({ videoId: job.data.videoId }), { connection });
  worker.on('error', () => {});
  const redis = getRedisClient();
  const stopHeartbeat = startWorkerHeartbeat(redis, 'extraction');
  const videoId = `E${Date.now().toString(36).padStart(10, '0')}`;
  try {
    await worker.waitUntilReady();
    assert.strictEqual(await initQueue(), true);
    const result = await enqueueExtraction(videoId, { timeoutMs: 5_000 });
    assert.strictEqual(result?.status, 'completed');
    assert.deepStrictEqual(result.result, { videoId });
  } finally {
    await worker.close();
    const job = await extraction.getJob(`extract-${videoId}`).catch(() => undefined);
    await job?.remove().catch(() => {});
    await Promise.allSettled([stopHeartbeat(), closeQueue(), extraction.close()]);
  }
});

it('replaces a retained temporary extraction failure after its retry time', async () => {
  const connection = { url: process.env.QUEUE_REDIS_URL, maxRetriesPerRequest: null };
  const extraction = new Queue('extraction', { connection });
  let attempts = 0;
  const worker = new Worker('extraction', job => {
    attempts++;
    return attempts === 1
      ? { formats: [], _unavailable: 'Temporary extraction failure', _retryAt: Date.now() + 1000 }
      : { videoId: job.data.videoId, attempt: attempts };
  }, { connection });
  worker.on('error', () => {});
  const stopHeartbeat = startWorkerHeartbeat(getRedisClient(), 'extraction');
  const videoId = 'ER' + Date.now().toString(36).padStart(9, '0');
  try {
    await worker.waitUntilReady();
    assert.strictEqual(await initQueue(), true);
    const first = await enqueueExtraction(videoId, { timeoutMs: 5000 });
    assert.strictEqual(first.status, 'completed');
    assert.strictEqual(first.result._unavailable, 'Temporary extraction failure');
    const cached = await enqueueExtraction(videoId, { timeoutMs: 5000 });
    assert.deepStrictEqual(cached.result, first.result);
    assert.strictEqual(attempts, 1);

    await delay(Math.max(0, first.result._retryAt - Date.now()) + 10);
    const retries = await Promise.all([
      enqueueExtraction(videoId, { timeoutMs: 5000 }),
      enqueueExtraction(videoId, { timeoutMs: 5000 }),
    ]);
    for (const initial of retries) {
      const retry = initial?.status === 'pending'
        ? await enqueueExtraction(videoId, { timeoutMs: 5000 })
        : initial;
      assert.strictEqual(retry?.status, 'completed');
      assert.deepStrictEqual(retry.result, { videoId, attempt: 2 });
    }
    assert.strictEqual(attempts, 2);
    const refresh = await enqueueExtraction(videoId, { timeoutMs: 5000, forceRefresh: true });
    assert.strictEqual(refresh?.status, 'completed');
    assert.deepStrictEqual(refresh.result, { videoId, attempt: 3 });
  } finally {
    await worker.close();
    const job = await extraction.getJob('extract-' + videoId).catch(() => undefined);
    await job?.remove().catch(() => {});
    await Promise.allSettled([stopHeartbeat(), closeQueue(), extraction.close()]);
  }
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

  it('refreshes a warm Explore worker after another process invalidates its feed', async () => {
    const userId = `${namespace}-explore`;
    const previous = { videos: [{ videoId: 'before-dismissal' }] };
    const feedVersion = await getExploreCacheVersion(userId);
    await youtubeCache.exploreVideos.setAsync(userId, {
      data: previous, expires: Date.now() + 60_000, feedVersion,
    });
    try {
      assert.deepStrictEqual(await getExploreVideos(userId), previous);
      await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        import { closeRedis, initRedis } from './lib/cache.ts';
        import { getExploreCacheVersion, invalidateExploreCache } from './youtube/explore-cache.ts';
        import { cache } from './youtube/shared.ts';
        const [userId] = process.argv.slice(1);
        await initRedis();
        try {
          await invalidateExploreCache(userId);
          await cache.exploreVideos.setAsync(userId, {
            data: { videos: [] }, expires: Date.now() + 60_000,
            feedVersion: await getExploreCacheVersion(userId),
          });
        } finally {
          await closeRedis();
        }
      `, userId], { cwd: path.resolve(import.meta.dirname, '..'), timeout: 10_000 });
      assert.deepStrictEqual(await getExploreVideos(userId), { videos: [] });
    } finally {
      await youtubeCache.exploreVideos.deleteAsync(userId);
      await getCacheRedisClient().del(`explore-cache-version:${userId}`);
    }
  });

  it('shows new Today uploads and completed refresh state from another worker', async () => {
    const db = (await import('../lib/database-provider.js')).default;
    const userId = `${namespace}-today`;
    const channelId = `UC-${userId}`;
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    const first = { videoId: 'TODAYAUD001', title: 'Existing upload', publishedAt: date.toISOString() };
    const second = { videoId: 'TODAYAUD002', title: 'New upload', publishedAt: new Date(date.getTime() + 1000).toISOString() };
    const feed = { channelTitle: 'Fixture uploads', items: [second, first] };
    await db.upsertSubscriptions(userId, [{ channelId, title: feed.channelTitle }]);
    await db.setRssCache(channelId, { ...feed, items: [first] });
    await invalidateSubscriptionFeed(userId);
    await youtubeCache.feedRefreshState.setAsync(userId, { refreshing: false, expires: Date.now() + 60_000 });
    try {
      const firstPage = await getTodayVideosPage(userId);
      assert.deepStrictEqual(firstPage.videos.map(video => video.videoId), [first.videoId]);
      await youtubeCache.feedRefreshState.setAsync(userId, { refreshing: true, expires: Date.now() + 60_000 });
      await promisify(execFile)(process.execPath, ['--import', 'tsx', '-e', `
        (async () => {
          const { closeRedis, initRedis } = await import('./lib/cache.ts');
          const db = (await import('./lib/database-provider.ts')).default;
          const { cache } = await import('./youtube/shared.ts');
          const { invalidateSubscriptionFeed } = await import('./youtube/feed-refresh.ts');
          const [userId, channelId, feed] = process.argv.slice(1);
          await initRedis();
          try {
            await db.setRssCache(channelId, JSON.parse(feed));
            await invalidateSubscriptionFeed(userId);
            await cache.feedRefreshState.setAsync(userId, { refreshing: false, expires: Date.now() + 60_000 });
          } finally {
            await db.close();
            await closeRedis();
          }
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `, userId, channelId, JSON.stringify(feed)], {
        cwd: path.resolve(import.meta.dirname, '..'),
        timeout: 10_000,
      });

      const refreshed = await getTodayVideosPage(userId);
      assert.deepStrictEqual(refreshed.videos.map(video => video.videoId), [second.videoId, first.videoId]);
      assert.notStrictEqual(refreshed.refreshing, true);
    } finally {
      await db.deleteSubscription(userId, channelId);
      await Promise.all([
        youtubeCache.feedVersions.deleteAsync(userId),
        youtubeCache.feedRefreshState.deleteAsync(userId),
        getCacheRedisClient().del(`explore-cache-version:${userId}`),
      ]);
    }
  });

  it('waits for an active Explore rebuild despite an earlier completion for the same version', async () => {
    const userId = `${namespace}-explore-rebuild`;
    const feedVersion = await getExploreCacheVersion(userId);
    const lockKey = `explore-build:${userId}:${feedVersion}`;
    const result = { videos: [{ videoId: 'new-feed' }] };
    await publishTaskEvent(lockKey, 'complete');
    const lock = await acquireLock(lockKey, 30_000);
    assert.equal(lock?.scope, 'distributed');

    const outcome = getExploreVideos(userId).catch(error => error);
    try {
      assert.equal(await Promise.race([outcome, delay(100, 'pending')]), 'pending');
      await youtubeCache.exploreVideos.setAsync(userId, {
        data: result, expires: Date.now() + 60_000, feedVersion,
      });
      await releaseLock(lockKey, lock);
      assert.deepEqual(await outcome, result);
    } finally {
      await releaseLock(lockKey, lock);
      await youtubeCache.exploreVideos.deleteAsync(userId);
      await getCacheRedisClient().del(`explore-cache-version:${userId}`);
    }
  });

  it('serves a retained Explore feed during a rebuild and picks up a newer shared snapshot', async () => {
    const userId = `${namespace}-explore-retained`;
    const feedVersion = await getExploreCacheVersion(userId);
    const lockKey = `explore-build:${userId}:${feedVersion}`;
    const retained = { videos: [{ videoId: 'retained' }] };
    const refreshed = { videos: [{ videoId: 'refreshed' }] };
    const writer = new SharedLRUMap(10, 'explore-v3');
    const lock = await acquireLock(lockKey, 30_000);
    assert.equal(lock?.scope, 'distributed');
    try {
      await youtubeCache.exploreVideos.setAsync(userId, {
        data: retained, freshUntil: Date.now() - 100, expires: Date.now() + 60_000, feedVersion,
      });
      assert.deepEqual(await getExploreVideos(userId), retained);
      await writer.setAsync(userId, {
        data: refreshed, freshUntil: Date.now() + 30_000, expires: Date.now() + 60_000, feedVersion,
      });
      assert.deepEqual(await getExploreVideos(userId), refreshed);
    } finally {
      await releaseLock(lockKey, lock);
      await youtubeCache.exploreVideos.deleteAsync(userId);
      await getCacheRedisClient().del(`explore-cache-version:${userId}`);
    }
  });

  it('keeps the retained Explore feed through SQLite read failures until invalidation', async () => {
    const userId = `${namespace}-explore-read-failure`;
    const feedVersion = await getExploreCacheVersion(userId);
    await youtubeCache.exploreVideos.setAsync(userId, {
      data: { videos: [{ videoId: 'retained' }] },
      freshUntil: Date.now() - 100, expires: Date.now() + 60_000, feedVersion,
    });
    try {
      await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import db from './db.ts';
        import { closeRedis, initRedis } from './lib/cache.ts';
        import { invalidateExploreCache } from './youtube/explore-cache.ts';
        import { getExploreVideos } from './youtube/explore.ts';
        const [userId] = process.argv.slice(1);
        let reads = 0;
        db.getExploreRssSnapshotForUser = async () => {
          reads++;
          throw new Error('sqlite-explore-rss-snapshot-read-timeout');
        };
        assert.ok(await initRedis());
        try {
          const retained = { videos: [{ videoId: 'retained' }] };
          assert.deepEqual(await getExploreVideos(userId), retained);
          assert.deepEqual(await getExploreVideos(userId), retained);
          assert.equal(reads, 2);
          await invalidateExploreCache(userId);
          await assert.rejects(getExploreVideos(userId), /sqlite-explore-rss-snapshot-read-timeout/);
        } finally {
          await closeRedis();
          await db.close();
        }
      `, userId], {
        cwd: path.resolve(import.meta.dirname, '..'),
        env: { ...process.env, SQLITE_DATABASE_WORKER: '0', SQLITE_EXPLORE_WORKER: '0' },
        timeout: 10_000,
      });
    } finally {
      await youtubeCache.exploreVideos.deleteAsync(userId);
      await getCacheRedisClient().del(`explore-cache-version:${userId}`);
    }
  });
});

function watchNextWithCommentToken(token) {
  return { engagementPanels: [{ engagementPanelSectionListRenderer: {
    panelIdentifier: 'comments-panel',
    content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [{
      continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } },
    }] } }] } },
  } }] };
}

describe('Watch Next with Redis', () => {
  it('fetches a new continuation on a forced refresh of a fresh cached snapshot', async t => {
    const videoId = `${namespace}-watch-next`;
    let calls = 0;
    const upstream = t.mock.method(globalThis, 'fetch', async () => {
      return Response.json(watchNextWithCommentToken(`continuation-${++calls}`));
    });
    try {
      assert.equal((await getWatchNextSnapshot(videoId)).commentContinuation, 'continuation-1');
      assert.equal((await getWatchNextSnapshot(videoId, { forceRefresh: true })).commentContinuation, 'continuation-2');
      assert.equal((await getWatchNextSnapshot(videoId)).commentContinuation, 'continuation-2');
      assert.equal(upstream.mock.callCount(), 2);
    } finally {
      await youtubeCache.watchNext.deleteAsync(videoId);
    }
  });

  it('waits for a newer shared snapshot while another worker holds the refresh lock', async t => {
    const videoId = `${namespace}-watch-next-contended`;
    const lockKey = `watch-next:${videoId}`;
    const writer = new SharedLRUMap(10, 'watch-next-v1');
    const upstream = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('unexpected duplicate Watch Next refresh');
    });
    const lock = await acquireLock(lockKey, 30_000);
    assert.equal(lock?.scope, 'distributed');
    try {
      const now = Date.now();
      const stale = parseWatchNextSnapshot(watchNextWithCommentToken('cached'));
      const refreshed = parseWatchNextSnapshot(watchNextWithCommentToken('refreshed'));
      await youtubeCache.watchNext.setAsync(videoId, { data: stale, freshUntil: now + 30_000, expires: now + 60_000 });

      const pending = getWatchNextSnapshot(videoId, { forceRefresh: true }).catch(error => error);
      assert.equal(await Promise.race([pending, delay(100, 'pending')]), 'pending');
      await writer.setAsync(videoId, { data: refreshed, freshUntil: now + 31_000, expires: now + 60_000 });
      await releaseLock(lockKey, lock);
      assert.deepEqual(await pending, refreshed);
      assert.equal(upstream.mock.callCount(), 0);
    } finally {
      await releaseLock(lockKey, lock);
      await youtubeCache.watchNext.deleteAsync(videoId);
    }
  });

  it('recovers concurrent live-chat polls from a rejected continuation with one fresh bootstrap', async t => {
    const videoId = 'RCHATFIX001';
    const watchNext = token => ({ contents: { twoColumnWatchNextResults: { conversationBar: {
      liveChatRenderer: { continuations: [{ reloadContinuationData: { continuation: token } }] },
    } } } });
    await youtubeCache.watchNext.setAsync(videoId, {
      data: parseWatchNextSnapshot(watchNext('cached-bootstrap')),
      freshUntil: Date.now() + 60_000,
      expires: Date.now() + 60_000,
    });
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (resource, init) => {
      const url = new URL(resource);
      switch (url.pathname) {
        case '/youtubei/v1/live_chat/get_live_chat':
          requests.push(JSON.parse(init.body).continuation);
          return new Response('expired', { status: 410 });
        case '/youtubei/v1/next':
          requests.push('watch-next');
          return Response.json(watchNext('fresh-bootstrap'));
        case '/live_chat': {
          requests.push(url.searchParams.get('continuation'));
          const data = { continuationContents: { liveChatContinuation: {
            continuations: [{ timedContinuationData: { continuation: 'active-token' } }],
          } } };
          return new Response(`<script>var ytInitialData = ${JSON.stringify(data)};</script>`);
        }
        default:
          return new Response('');
      }
    });
    try {
      const options = { videoId, mode: 'live', continuation: 'expired-token' };
      const pages = await Promise.all([getLiveChatPage(options), getLiveChatPage(options)]);
      assert.deepStrictEqual(pages.map(page => page.continuation), ['active-token', 'active-token']);
      assert.deepStrictEqual(requests, ['expired-token', 'watch-next', 'fresh-bootstrap']);
    } finally {
      await youtubeCache.watchNext.deleteAsync(videoId);
    }
  });
});

describe('Redis-backed sessions', () => {
  it('stores, shares, renews, and deletes expiring sessions through ioredis', async () => {
    const redis = getRedisClient();
    const writer = createRedisSessionStore(redis);
    const reader = createRedisSessionStore(redis);
    writer.prefix = reader.prefix = `${namespace}:sess:`;
    const sid = 'login';
    const key = writer.prefix + sid;
    const stored = { userId: namespace, cookie: { expires: new Date(Date.now() + 30_000).toISOString() } };
    try {
      await writer.set(sid, stored);
      assert.deepStrictEqual(await reader.get(sid), stored);
      assert.ok(await redis.ttl(key) > 0);
      assert.deepStrictEqual(await reader.ids(), [sid]);
      await reader.touch(sid, { ...stored, cookie: { expires: new Date(Date.now() + 90_000).toISOString() } });
      assert.ok(await redis.ttl(key) > 30);
      await reader.destroy(sid);
      assert.strictEqual(await writer.get(sid), null);
    } finally {
      await writer.destroy(sid);
    }
  });

  it('applies a queue update only to its matching session snapshot and preserves expiry', async () => {
    const redis = getRedisClient();
    const writer = createRedisSessionStore(redis);
    const reader = createRedisSessionStore(redis);
    writer.prefix = reader.prefix = `${namespace}:atomic-session:`;
    const sid = 'queue';
    const key = writer.prefix + sid;
    const session = { userId: namespace, cookie: { expires: new Date(Date.now() + 30_000).toISOString() } };
    try {
      await writer.set(sid, session);
      const snapshot = await reader.readSerializedSession(sid);
      const replacement = JSON.stringify({ ...session, playbackQueue: ['current'] });
      assert.equal(await writer.compareAndSetSession(sid, snapshot, replacement), true);
      assert.equal(await reader.compareAndSetSession(sid, snapshot, JSON.stringify(session)), false);
      assert.deepEqual(await reader.get(sid), JSON.parse(replacement));
      assert.ok(await redis.ttl(key) > 0);
      await writer.destroy(sid);
      assert.equal(await reader.compareAndSetSession(sid, replacement, snapshot), false);
    } finally {
      await writer.destroy(sid);
    }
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
