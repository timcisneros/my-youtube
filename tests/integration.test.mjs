import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import express from 'express';
import session from 'express-session';
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
} from 'jose';
import db from '../db.js';
import LRUMap from '../lib/lru-map.js';
import { SharedLRUMap } from '../lib/cache.js';
import {
  createShareVideoToken,
  createStreamToken,
  validateShareVideoToken,
  validateStreamToken,
} from '../auth.js';
import { initStorage, isS3, putBuffer, getStream, stat, del } from '../lib/storage.js';
import { getSegment, putSegment } from '../lib/segment-cache.js';
import { initQueue, enqueueExtraction, hasQueue } from '../lib/extraction-queue.js';
import { isAvailable } from '../lib/ws-status.js';
import { stopChild } from './helpers/child-process.mjs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import {
  appendHlsReloadParams,
  rewriteHlsManifest,
  trimLiveHlsManifest,
} from '../lib/hls-manifest.js';
import {
  deleteVideoDownloadFiles,
  downloadedFormatManifestPath,
  downloadedFormatPath,
  getDownloadedFormat,
  invalidateDownloadedVideo,
  listDownloadedFormats,
  recordDownloadedFormatRanges,
  recordDownloadedFormats,
} from '../lib/download-files.js';
import { parseSubscriptionHtmlOffThread } from '../lib/subscription-parser.js';
import { getTodayAutoplayNextVideo, getTodayVideosPage, TODAY_PAGE_SIZE } from '../youtube/today.js';
import { cache as youtubeCache } from '../youtube/shared.js';
import { subscriptionFeedRefreshTopic } from '../youtube/feed-refresh.js';
import { parseCommunityActivities, parsePlaylistActivities } from '../youtube/channel-activity.js';
import {
  extractChannelContinuationItems,
  extractChannelContinuationToken,
  parseChannelContentItems,
  selectedTabContents,
  tabFromTitle,
} from '../youtube/channel-content.js';
import { normalizeSubscriptionActivity } from '../lib/subscription-activity.js';
import eventsRouter from '../routes/events.js';
import { publishTaskEvent } from '../lib/task-events.js';
import { publishVideoStatus } from '../lib/video-status-topic.js';
import { mountBatchRoutes } from '../routes/stream/assets.js';
import { mountDashRoutes } from '../routes/stream/dash-routes.js';
import { cleanupVideoDownloads, getVideoDownloads, mountDownloadRoutes } from '../routes/stream/downloads.js';
import { extractionInflight, formatCache, mpdCache } from '../routes/stream/shared.js';
import { extractFormats } from '../routes/stream/extraction.js';
import { renderPerformanceMetrics } from '../lib/performance-metrics.js';
import {
  findEarliestAvailableSequence,
  generateSequenceLiveMPD,
  isSequenceAddressedLiveFormat,
} from '../routes/stream/mpd.js';
import shareMediaRouter from '../routes/share-media.js';
import { selectProgressiveFormat } from '../routes/stream/proxy.js';
import { setPlayerFixtureEnabledForTest } from '../routes/stream/player-fixture.js';
import { createStreamingHtmlMiddleware } from '../lib/streaming-html.js';
import {
  accessUserId,
  bindCloudflareAccessSession,
  createCloudflareAccessBoundary,
  createCloudflareAccessVerifier,
} from '../lib/cloudflare-access.js';
import {
  WATCH_LATER_PLAYLIST_ID,
  addToWatchLater,
  ensureWatchLaterPlaylist,
  getWatchLaterVideoIds,
  removeFromWatchLater,
} from '../lib/system-playlists.js';
import {
  MAX_PLAYBACK_QUEUE_ITEMS,
  addPlaybackQueueItem,
  activatePlaybackQueue,
  clearPlaybackQueue,
  createPlaybackQueue,
  filterPlaybackQueueItems,
  removePlaybackQueueItem,
  reorderPlaybackQueueItems,
  setRecommendedQueueNext,
} from '../lib/playback-queue.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TEST_USER = 'test-user-integration';
const TEST_VIDEO = 'dQw4w9WgXcQ';
const TEST_CHANNEL = 'UCuAXFkgsw1L7xaCfnd5JJOw'; // valid-looking channel ID

describe('Playback queue', () => {
  const items = [
    { videoId: 'QUEUEITEM01', title: 'First', channelTitle: 'Channel', channelId: 'channel-1' },
    { videoId: 'QUEUEITEM02', title: 'Second', channelTitle: 'Channel', channelId: 'channel-1' },
    { videoId: 'QUEUEITEM03', title: 'Third', channelTitle: 'Channel', channelId: 'channel-1' },
  ];

  it('advances an explicit queue without replacing its next item with a recommendation', () => {
    const queue = createPlaybackQueue('today', items, 'QUEUEITEM01');
    const active = activatePlaybackQueue(queue, 'QUEUEITEM02');
    const withRecommendation = setRecommendedQueueNext(active, 'QUEUEITEM02', {
      videoId: 'RECOMMEND01', title: 'Recommendation', channelTitle: '', channelId: '',
    });

    assert.equal(active.currentIndex, 1);
    assert.deepEqual(withRecommendation.items.map(item => item.videoId), items.map(item => item.videoId));
  });

  it('replaces and withdraws automatic suggestions while preserving explicit entries', () => {
    const current = items[0].videoId;
    let queue = setRecommendedQueueNext(null, current, items[1]);
    assert.equal(queue.items[1].automatic, true);
    queue = addPlaybackQueueItem(queue, current, items[2]);
    const replacement = { videoId: 'QUEUEITEM04', title: 'Replacement' };
    queue = setRecommendedQueueNext(queue, current, replacement);
    assert.deepEqual(queue.items.map(item => item.videoId), [current, replacement.videoId, items[2].videoId]);
    assert.equal(queue.items[1].automatic, true);
    queue = setRecommendedQueueNext(queue, current, undefined);
    assert.equal(queue.items[1].videoId, replacement.videoId);
    queue = setRecommendedQueueNext(queue, current, null);
    assert.deepEqual(queue.items.map(item => item.videoId), [current, items[2].videoId]);

    let promoted = setRecommendedQueueNext(null, current, items[1]);
    promoted = addPlaybackQueueItem(promoted, current, items[1]);
    assert.equal(promoted.items[1].automatic, undefined);
    assert.deepEqual(setRecommendedQueueNext(promoted, current, null).items, promoted.items);
  });

  it('only removes future items and clears back to the current video', () => {
    const queue = createPlaybackQueue('playlist', items, 'QUEUEITEM01');
    const keptCurrent = removePlaybackQueueItem(queue, 'QUEUEITEM01', 'QUEUEITEM01');
    const removedFuture = removePlaybackQueueItem(keptCurrent, 'QUEUEITEM01', 'QUEUEITEM02');
    const cleared = clearPlaybackQueue(removedFuture, 'QUEUEITEM01');

    assert.deepEqual(removedFuture.items.map(item => item.videoId), ['QUEUEITEM01', 'QUEUEITEM03']);
    assert.deepEqual(cleared.items.map(item => item.videoId), ['QUEUEITEM01']);
    assert.equal(cleared.source, 'recommended');
  });

  it('filters unreleased items and preserves only released queue entries', () => {
    const queue = createPlaybackQueue('playlist', [
      items[0],
      { ...items[1], liveStatus: 'is_upcoming' },
      { ...items[2], available: false },
      { videoId: 'QUEUEITEM04', title: 'Released', publishedAt: '2025-01-01T00:00:00.000Z' },
      { videoId: 'QUEUEITEM05', title: 'Future', publishedAt: '2099-01-01T00:00:00.000Z' },
    ], 'QUEUEITEM01');

    assert.deepEqual(queue.items.map(item => item.videoId), ['QUEUEITEM01', 'QUEUEITEM04']);
  });

  it('adds and reorders only future items without moving the current entry', () => {
    const queue = createPlaybackQueue('today', items, 'QUEUEITEM01');
    const added = addPlaybackQueueItem(queue, 'QUEUEITEM01', {
      videoId: 'QUEUEITEM04', title: 'Fourth', channelTitle: '', channelId: '',
    });
    const reordered = reorderPlaybackQueueItems(
      added,
      'QUEUEITEM01',
      ['QUEUEITEM04', 'QUEUEITEM03', 'QUEUEITEM02'],
    );
    const filtered = filterPlaybackQueueItems(reordered, 'QUEUEITEM01', ['QUEUEITEM03']);

    assert.deepEqual(reordered.items.map(item => item.videoId), [
      'QUEUEITEM01', 'QUEUEITEM04', 'QUEUEITEM03', 'QUEUEITEM02',
    ]);
    assert.deepEqual(filtered.items.map(item => item.videoId), [
      'QUEUEITEM01', 'QUEUEITEM04', 'QUEUEITEM02',
    ]);
    assert.equal(filtered.currentIndex, 0);
  });

  it('centers a bounded deep-playlist queue around the current item', () => {
    const deepItems = Array.from({ length: 150 }, (_, index) => ({
      videoId: `Q${String(index).padStart(10, '0')}`,
      title: `Item ${index + 1}`,
      channelTitle: '',
      channelId: '',
    }));
    const currentVideoId = deepItems[119].videoId;
    const queue = createPlaybackQueue('playlist', deepItems, currentVideoId);

    assert.equal(queue.items.length, MAX_PLAYBACK_QUEUE_ITEMS);
    assert.equal(queue.items[queue.currentIndex].videoId, currentVideoId);
    assert.ok(queue.currentIndex > 0);
    assert.ok(queue.currentIndex < queue.items.length - 1);
  });
});

describe('Public subscription activity parsing', () => {
  it('keeps activity links inside the proxy origin', () => {
    const base = {
      activityId: 'post:test', channelId: TEST_CHANNEL, kind: 'post', status: 'published',
      title: 'Post', source: 'public_browse',
    };
    assert.strictEqual(normalizeSubscriptionActivity({ ...base, canonicalPath: '/activity' }).canonicalPath, '/activity');
    assert.strictEqual(normalizeSubscriptionActivity({ ...base, canonicalPath: '//example.com' }).canonicalPath, '');
    assert.strictEqual(normalizeSubscriptionActivity({ ...base, canonicalPath: '/\\example.com' }).canonicalPath, '');
  });

  it('parses community posts into stable non-playable activities', () => {
    const now = Date.parse('2026-08-09T18:00:00.000Z');
    const activities = parseCommunityActivities({ contents: [{
      backstagePostThreadRenderer: { post: { backstagePostRenderer: {
        postId: 'Ugkx-post-1',
        contentText: { runs: [{ text: 'A public channel post' }] },
        publishedTimeText: { runs: [{ text: '2 hours ago' }] },
        voteCount: { simpleText: '42' },
        backstageAttachment: { videoRenderer: { videoId: 'attached001' } },
      } } },
    }] }, TEST_CHANNEL, now);
    assert.strictEqual(activities.length, 1);
    assert.deepStrictEqual(activities[0], {
      activityId: 'post:Ugkx-post-1',
      channelId: TEST_CHANNEL,
      kind: 'post',
      status: 'published',
      postId: 'Ugkx-post-1',
      title: 'A public channel post',
      description: 'A public channel post',
      thumbnail: '',
      canonicalPath: '/activity?focus=post%3AUgkx-post-1',
      occurredAt: '2026-08-09T16:00:00.000Z',
      source: 'public_browse',
      metadata: {
        publishedText: '2 hours ago',
        voteCount: '42',
        attachmentVideoId: 'attached001',
      },
    });
  });

  it('parses current playlist lockups without treating videos as playlists', () => {
    const activities = parsePlaylistActivities({ contents: [
      { lockupViewModel: {
        contentId: 'PL_public_1',
        contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
        metadata: { lockupMetadataViewModel: { title: { content: 'Public playlist' } } },
      } },
      { lockupViewModel: { contentId: 'video-id', contentType: 'LOCKUP_CONTENT_TYPE_VIDEO' } },
    ] }, TEST_CHANNEL);
    assert.strictEqual(activities.length, 1);
    assert.strictEqual(activities[0].kind, 'playlist');
    assert.strictEqual(activities[0].playlistId, 'PL_public_1');
    assert.strictEqual(activities[0].canonicalPath, '/playlist?list=PL_public_1');
  });
});

describe('Typed channel content parsing', () => {
  it('parses videos, current Shorts lockups, and live items without mixing their kinds', () => {
    const videos = parseChannelContentItems([{
      richItemRenderer: { content: { videoRenderer: {
        videoId: 'video000001',
        title: { runs: [{ text: 'A video' }] },
        publishedTimeText: { simpleText: '1 day ago' },
      } } },
    }], 'videos');
    const shorts = parseChannelContentItems([{
      richItemRenderer: { content: { shortsLockupViewModel: {
        entityId: 'shorts-shelf-item-short000001',
        overlayMetadata: {
          primaryText: { content: 'A short' },
          secondaryText: { content: '4.2K views' },
        },
      } } },
    }], 'shorts');
    const live = parseChannelContentItems([{
      richItemRenderer: { content: { videoRenderer: {
        videoId: 'stream00001', title: { simpleText: 'A stream' },
      } } },
    }], 'live');
    assert.deepStrictEqual(videos.map(item => item.kind), ['video']);
    assert.deepStrictEqual(shorts.map(item => [item.kind, item.videoId]), [['short', 'short000001']]);
    assert.strictEqual(shorts[0].publishedAt, '');
    assert.deepStrictEqual(live.map(item => item.kind), ['stream']);
  });

  it('keeps a post and its attached video as one post item', () => {
    const now = Date.parse('2026-08-09T18:00:00.000Z');
    const items = parseChannelContentItems([{
      backstagePostThreadRenderer: { post: { backstagePostRenderer: {
        postId: 'Ugkx-direct-post',
        contentText: { runs: [{ text: 'Post with an attachment' }] },
        publishedTimeText: { simpleText: '3 hours ago' },
        backstageAttachment: { videoRenderer: { videoId: 'attached002' } },
      } } },
    }], 'posts', now);
    assert.strictEqual(items.length, 1);
    assert.deepStrictEqual(items[0], {
      kind: 'post',
      postId: 'Ugkx-direct-post',
      title: 'Post with an attachment',
      description: 'Post with an attachment',
      publishedAt: '2026-08-09T15:00:00.000Z',
      publishedText: '3 hours ago',
      voteCount: '',
      attachmentVideoId: 'attached002',
    });
  });

  it('parses playlist lockups, item counts, and a proxyable thumbnail video id', () => {
    const items = parseChannelContentItems([{
      lockupViewModel: {
        contentId: 'PL_direct_1',
        contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
        contentImage: { thumbnailViewModel: {
          image: { sources: [{ url: 'https://i.ytimg.com/vi/thumb000001/hqdefault.jpg' }] },
          overlays: [{ thumbnailOverlayBadgeViewModel: { thumbnailBadges: [{
            thumbnailBadgeViewModel: { text: '12 videos' },
          }] } }],
        } },
        metadata: { lockupMetadataViewModel: {
          title: { content: 'Uploads collection' },
          metadata: { contentMetadataViewModel: { metadataRows: [] } },
        } },
        rendererContext: { commandContext: { onTap: { innertubeCommand: {
          watchEndpoint: {
            videoId: 'firstvid001',
            playlistId: 'PL_direct_1',
          },
        } } } },
      },
    }], 'playlists');
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].playlistId, 'PL_direct_1');
    assert.strictEqual(items[0].title, 'Uploads collection');
    assert.strictEqual(items[0].itemCountText, '12 videos');
    assert.strictEqual(items[0].thumbnailVideoId, 'thumb000001');
    assert.strictEqual(items[0].firstVideoId, 'firstvid001');
    assert.strictEqual(items[0].firstVideoIndex, 1);
    assert.strictEqual(items[0].canonicalPath, '/watch?v=firstvid001&list=PL_direct_1&index=1');
  });

  it('accepts action, endpoint, and continuationContents response shapes', () => {
    const renderer = id => ({ richItemRenderer: { content: { videoRenderer: {
      videoId: id, title: { simpleText: id },
    } } } });
    const data = {
      onResponseReceivedActions: [{ appendContinuationItemsAction: {
        continuationItems: [renderer('action00001')],
      } }],
      onResponseReceivedEndpoints: [{ appendContinuationItemsAction: {
        continuationItems: [renderer('endpoint001')],
      } }],
      continuationContents: { richGridContinuation: { contents: [
        renderer('content0001'),
        { continuationItemRenderer: { continuationEndpoint: {
          continuationCommand: { token: 'next-page-token' },
        } } },
      ] } },
    };
    const contents = extractChannelContinuationItems(data);
    assert.deepStrictEqual(
      parseChannelContentItems(contents, 'videos').map(item => item.videoId),
      ['action00001', 'endpoint001', 'content0001'],
    );
    assert.strictEqual(extractChannelContinuationToken(contents), 'next-page-token');
  });

  it('normalizes YouTube community and streams labels to local tab names', () => {
    assert.strictEqual(tabFromTitle('Community'), 'posts');
    assert.strictEqual(tabFromTitle('Streams'), 'live');
    assert.strictEqual(tabFromTitle('Home'), null);
  });

  it('discovers only the supported media tabs advertised by a channel', () => {
    const result = selectedTabContents({
      contents: { twoColumnBrowseResultsRenderer: { tabs: [
        { tabRenderer: { title: 'Home' } },
        { tabRenderer: { title: 'Videos', selected: true, content: { richGridRenderer: { contents: [] } } } },
        { tabRenderer: { title: 'Shorts' } },
        { tabRenderer: { title: 'Community' } },
        { tabRenderer: { title: 'Store' } },
      ] } },
    }, 'videos');
    assert.deepStrictEqual(result.availableTabs, ['videos', 'shorts', 'posts']);
    assert.strictEqual(result.selected, true);
  });
});

function httpRequest(port, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'localhost',
      port,
      path: urlPath,
      method,
      headers: { ...headers },
    };
    if (body) {
      const data = typeof body === 'string' ? body : JSON.stringify(body);
      options.headers['Content-Type'] = typeof body === 'string' ? 'text/plain' : 'application/json';
      options.headers['Content-Length'] = Buffer.byteLength(data);
    }
    const req = http.request(options, (res) => {
      let chunks = '';
      res.on('data', (d) => (chunks += d));
      res.on('end', () =>
        resolve({ status: res.statusCode, body: chunks, headers: res.headers })
      );
    });
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

describe('Manifest extraction responses', () => {
  it('prepares only the signed-in viewer’s highest ranked card without touching history or the queue', async () => {
    const { default: player } = await import('../routes/player.js');
    const app = express();
    app.use(express.json());
    const session = { userId:'ranked-cards', playbackQueue:{ currentVideoId:'KEEPQUEUE01' } };
    app.use((req, _res, next) => { req.session = session; req.sessionID = 'test-ranked'; next(); });
    app.use('/watch', player);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const first = 'RANKTEST001', resume = 'RANKTEST002';
    const request = candidates => httpRequest(server.address().port, 'POST', '/watch/prepare',
      { videoId:first, source:'ranked', candidates, userId:'wrong-account' });
    try {
      await db.setWatchTime(session.userId, resume, 42, 300);
      await db.setWatchTime('wrong-account', first, 53, 300);
      for (const id of [first, resume]) mpdCache.set(id, { data:'<MPD/>', expires:Date.now() + 60000 });
      assert.equal((await request([{ videoId:resume }])).status, 400);
      assert.equal((await request(Array(9).fill({ videoId:first }))).status, 400);
      const response = await request([{ videoId:first }, { videoId:resume }]);
      assert.equal(response.status, 204);
      assert.equal(response.headers['x-playback-preparation'], 'cached');
      assert.equal(response.headers['x-playback-video'], resume);
      assert.equal(await db.getWatchTime(session.userId, first), null);
      assert.equal((await db.getWatchTime(session.userId, resume)).last_position, 42);
      assert.deepEqual(session.playbackQueue, { currentVideoId:'KEEPQUEUE01' });
    } finally {
      for (const id of [first, resume]) mpdCache.deleteLocal(id);
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('distinguishes a busy preparation from an existing manifest without charging admission', async () => {
    const { default: player } = await import('../routes/player.js');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.session = { userId:1 }; next(); });
    app.use('/watch', player);
    let admissions = 0;
    app.extractionRateCheck = () => { admissions++; return false; };
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const videoId = 'PREPTEST001';
    const request = () => httpRequest(server.address().port, 'POST', '/watch/prepare', { videoId, source:'queue' });
    extractionInflight.set(videoId, Promise.resolve(null));
    try {
      const busy = await request();
      assert.equal(busy.status, 204);
      assert.equal(busy.headers['x-playback-preparation'], 'busy');
      assert.equal(busy.headers['retry-after'], '3');
      mpdCache.set(videoId, { data:'<MPD/>', expires: Date.now() + 60_000 });
      const cached = await request();
      assert.equal(cached.status, 204);
      assert.equal(cached.headers['x-playback-preparation'], 'cached');
      assert.equal(cached.headers['retry-after'], undefined);
      assert.equal(admissions, 0);
    } finally {
      extractionInflight.delete(videoId);
      mpdCache.deleteLocal(videoId);
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('answers recovery probes without charging admission, evicting data or extracting media', async () => {
    const app = express();
    const router = express.Router();
    mountDashRoutes(router);
    app.use(router);
    let admissions = 0;
    app.extractionRateCheck = () => { admissions++; return false; };
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const videoId = 'PROBETEST01';
    const manifest = { data: '<MPD/>', expires: Date.now() + 60_000 };
    mpdCache.set(videoId, manifest);
    try {
      for (const path of ['/PROBETEST02/dash.mpd', '/' + videoId + '/dash.mpd?refresh=1']) {
        const response = await httpRequest(server.address().port, 'HEAD', path);
        assert.equal(response.status, 204);
        assert.equal(response.headers['cache-control'], 'no-store');
      }
      assert.equal(admissions, 0);
      assert.deepEqual(mpdCache.get(videoId), manifest);
    } finally {
      mpdCache.deleteLocal(videoId);
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('joins a running playback refresh when another request arrives on a cache miss', async () => {
    const videoId = 'JOINFETCH01';
    const info = { formats: [{ format_id: 'fixture' }] };
    for (const key of ['refresh:' + videoId, 'refresh:rich:' + videoId]) {
      extractionInflight.set(key, Promise.resolve(info));
      try {
        assert.equal(await extractFormats(videoId), info);
      } finally {
        extractionInflight.delete(key);
      }
    }
  });

  it('uses Retry-After for temporary outcomes and keeps unavailable videos as 404', async () => {
    const app = express();
    const router = express.Router();
    mountDashRoutes(router);
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const scheduledStart = new Date(Date.now() + 60_000).toISOString();
    const fixtures = [
      ['RETRYTEST01', { _unavailable: 'Extraction timed out', _retryAt: Date.now() + 7000 }, 503],
      ['RETRYTEST02', { _unavailable: 'Extraction is queued', _pending: true }, 503],
      ['RETRYTEST03', { _unavailable: 'Extraction capacity is full', _overloaded: true }, 503],
      ['RETRYTEST04', { _unavailable: 'This video is unavailable' }, 404],
      ['RETRYTEST05', { _unavailable: 'Premieres in a moment', _scheduledStart: scheduledStart }, 404],
    ];

    try {
      for (const [videoId, info, expectedStatus] of fixtures) {
        formatCache.set(videoId, { expires: Date.now() + 15_000, data: { formats: [], ...info } });
        const response = await httpGet(server.address().port, '/' + videoId + '/dash.mpd');
        assert.strictEqual(response.status, expectedStatus, videoId);
        assert.strictEqual(JSON.parse(response.body).error, info._unavailable);
        assert.strictEqual(JSON.parse(response.body).scheduledStart, info._scheduledStart);
        if (expectedStatus === 503) {
          assert.strictEqual(response.headers['x-stream-extraction-retry'], '1');
          assert.strictEqual(response.headers['cache-control'], 'no-store');
          const retryAfter = Number(response.headers['retry-after']);
          if (info._retryAt) assert.ok(retryAfter >= 5 && retryAfter <= 7);
          else assert.strictEqual(retryAfter, 2);
        } else {
          assert.strictEqual(response.headers['retry-after'], undefined);
          assert.strictEqual(response.headers['x-stream-extraction-retry'], undefined);
        }
      }
    } finally {
      for (const [videoId] of fixtures) formatCache.deleteLocal(videoId);
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe('Streaming HTML completion deadline', () => {
  let server;
  let port;

  before(async () => {
    const app = express();
    app.render = function (template, _data, callback) {
      const html = template === 'partials/shell-start'
        ? '<!doctype html><html><body><main><section id="today-loading">Loading</section>'
        : '<p>complete</p>';
      callback(null, html);
    };
    app.use(createStreamingHtmlMiddleware({ deadlineMs: 40 }));
    app.get('/stalled-page', async (_req, res) => {
      await res.flushShell();
      // Intentionally never call streamContent: the middleware owns the
      // response's guaranteed terminal path after shell delivery.
    });
    server = await new Promise(resolve => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    port = server.address().port;
  });

  after(async () => {
    if (!server) return;
    await new Promise(resolve => server.close(resolve));
  });

  it('finishes a response whose shell arrived but content never did', async () => {
    const started = Date.now();
    const res = await httpGet(port, '/stalled-page');
    const elapsed = Date.now() - started;
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /This page took too long to load/);
    assert.match(res.body, /getElementById\("today-loading"\)/);
    assert.match(res.body, /Try again/);
    assert.match(res.body, /<\/body>\s*<\/html>$/);
    assert.ok(elapsed >= 25 && elapsed < 1000, `Expected bounded completion, got ${elapsed}ms`);
  });
});

// Follow redirects manually (one level)
async function httpGet(port, urlPath, headers) {
  const res = await httpRequest(port, 'GET', urlPath, undefined, headers);
  return res;
}

function httpGetUntil(port, urlPath, predicate, headers = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new Error(`Timed out waiting for streamed response marker: ${urlPath}`));
    }, 10000);
    const req = http.request({
      hostname: 'localhost',
      port,
      path: urlPath,
      method: 'GET',
      headers,
    }, (res) => {
      let chunks = '';
      res.on('data', (d) => {
        if (settled) return;
        chunks += d;
        if (predicate(chunks)) {
          settled = true;
          clearTimeout(timeout);
          resolve({ status: res.statusCode, body: chunks, headers: res.headers });
          req.destroy();
        }
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve({ status: res.statusCode, body: chunks, headers: res.headers });
      });
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET') return;
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(err);
    });
    req.end();
  });
}

describe('Sequence-addressed live DASH manifests', () => {
  it('publishes a full-history DVR window with independent audio and video templates', () => {
    const formats = [{
      format_id: '134',
      url: 'https://rr1.googlevideo.com/videoplayback?source=yt_live_broadcast&live=1',
      protocol: 'https',
      vcodec: 'avc1.4d401e',
      acodec: 'none',
      width: 640,
      height: 360,
      tbr: 500,
    }, {
      format_id: '140',
      url: 'https://rr1.googlevideo.com/videoplayback?source=yt_live_broadcast&live=1',
      protocol: 'https',
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      asr: 44100,
      tbr: 128,
    }];
    const probes = new Map([
      ['134', { headSequence: 1000, headTime: 1000 }],
      ['140', { headSequence: 1000, headTime: 1000 }],
    ]);
    const generatedAt = Date.parse('2026-08-09T12:00:00Z');
    const mpd = generateSequenceLiveMPD('PLAYERTEST1', formats, probes, generatedAt);

    assert.ok(mpd);
    assert.match(mpd, /type="dynamic"/);
    assert.match(mpd, /minimumUpdatePeriod="PT1\.000S"/);
    assert.match(mpd, /suggestedPresentationDelay="PT6\.000S"/);
    assert.doesNotMatch(mpd, /timeShiftBufferDepth=/);
    assert.match(mpd, /availabilityStartTime="2026-08-09T11:43:20\.000Z"/);
    assert.match(mpd, /startNumber="0"/);
    assert.match(mpd, /fmt\/134\?livePart=init&amp;sq=0/);
    assert.match(mpd, /fmt\/134\?livePart=media&amp;sq=\$Number\$/);
    assert.match(mpd, /mimeType="audio\/mp4"/);
    assert.strictEqual(isSequenceAddressedLiveFormat(formats[0]), true);
    assert.strictEqual(isSequenceAddressedLiveFormat({ ...formats[0], url: 'https://rr1.googlevideo.com/videoplayback' }), false);
  });

  it('refreshes the manifest before playback can consume the advertised live cushion', () => {
    const formats = [{
      format_id: '134',
      url: 'https://rr1.googlevideo.com/videoplayback?source=yt_live_broadcast&live=1',
      protocol: 'https',
      vcodec: 'avc1.4d401e',
      acodec: 'none',
      width: 640,
      height: 360,
      tbr: 500,
    }, {
      format_id: '140',
      url: 'https://rr1.googlevideo.com/videoplayback?source=yt_live_broadcast&live=1',
      protocol: 'https',
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      asr: 44100,
      tbr: 128,
    }];
    const probes = new Map([
      ['134', { headSequence: 200, headTime: 1000 }],
      ['140', { headSequence: 200, headTime: 1000 }],
    ]);
    const mpd = generateSequenceLiveMPD('PLAYERTEST2', formats, probes, Date.parse('2026-08-09T12:00:00Z'));
    const refreshSeconds = Number(mpd?.match(/minimumUpdatePeriod="PT([\d.]+)S"/)?.[1]);
    const cushionSeconds = Number(mpd?.match(/suggestedPresentationDelay="PT([\d.]+)S"/)?.[1]);

    assert.strictEqual(refreshSeconds, 2.5);
    assert.strictEqual(cushionSeconds, 15);
    assert.ok(refreshSeconds < cushionSeconds);
  });

  it('starts older continuous feeds at YouTube\'s earliest retained sequence', () => {
    const formats = [{
      format_id: '134',
      url: 'https://rr1.googlevideo.com/videoplayback?source=yt_live_broadcast&live=1',
      protocol: 'https',
      vcodec: 'avc1.4d401e',
      acodec: 'none',
      width: 640,
      height: 360,
      tbr: 500,
    }, {
      format_id: '140',
      url: 'https://rr1.googlevideo.com/videoplayback?source=yt_live_broadcast&live=1',
      protocol: 'https',
      vcodec: 'none',
      acodec: 'mp4a.40.2',
      asr: 44100,
      tbr: 128,
    }];
    const probes = new Map([
      ['134', { headSequence: 490000, headTime: 2450000, firstSequence: 403600 }],
      ['140', { headSequence: 490000, headTime: 2450000, firstSequence: 403600 }],
    ]);
    const generatedAt = Date.parse('2026-08-09T12:00:00Z');
    const mpd = generateSequenceLiveMPD('PLAYERTEST1', formats, probes, generatedAt);

    assert.match(mpd, /timeShiftBufferDepth="PT432000\.000S"/);
    assert.match(mpd, /availabilityStartTime="2026-08-04T12:00:00\.000Z"/);
    assert.match(mpd, /startNumber="403600"/);
    assert.match(mpd, /livePart=init&amp;sq=403600/);
  });

  it('discovers the provider sequence boundary and revalidates a learned capacity', async () => {
    const youngCalls = [];
    const young = await findEarliestAvailableSequence(1000, async sequence => {
      youngCalls.push(sequence);
      return sequence >= 0;
    });
    assert.strictEqual(young, 0);
    assert.deepStrictEqual(youngCalls, [0]);

    const boundary = 403600;
    const coldCalls = [];
    const cold = await findEarliestAvailableSequence(490000, async sequence => {
      coldCalls.push(sequence);
      return sequence >= boundary;
    });
    assert.strictEqual(cold, boundary);
    assert.ok(coldCalls.length <= 22, `expected a bounded search, made ${coldCalls.length} probes`);

    const warmCalls = [];
    const advanced = await findEarliestAvailableSequence(490100, async sequence => {
      warmCalls.push(sequence);
      return sequence >= boundary + 100;
    }, { retentionSegments: 86401 });
    assert.strictEqual(advanced, boundary + 100);
    assert.deepStrictEqual(warmCalls, [0, boundary + 100, boundary + 99]);
  });

  it('does not publish a guessed boundary when provider availability is indeterminate', async () => {
    const boundary = await findEarliestAvailableSequence(1000, async () => null);
    assert.strictEqual(boundary, null);
  });
});

describe('HLS manifest rewriting', () => {
  it('marks playlist references separately from segments and does not reuse same-length content', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="mp4a.40.5,avc1.42C00B",RESOLUTION=256x144',
      'video-he-aac.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720',
      'video-a.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
      'video-b.m3u8',
    ].join('\n');
    const rewrittenMaster = rewriteHlsManifest(master, TEST_VIDEO, 'https://example.googlevideo.com/master.m3u8', 'token-a');
    const masterUrls = rewrittenMaster.match(/\/api\/stream\/[^\s"]+/g) || [];
    assert.strictEqual(masterUrls.length, 2, 'audio plus the best 720p variant should remain');
    for (const value of masterUrls) {
      const url = new URL(value, 'https://local.test');
      assert.strictEqual(url.searchParams.get('kind'), 'playlist');
      assert.strictEqual(url.searchParams.get('token'), 'token-a');
    }
    assert.match(rewrittenMaster, /video-b\.m3u8/);
    assert.doesNotMatch(rewrittenMaster, /video-a\.m3u8/);
    assert.doesNotMatch(rewrittenMaster, /video-he-aac\.m3u8/);

    const mediaA = '#EXTM3U\n#EXTINF:4,\na.m4s';
    const mediaB = '#EXTM3U\n#EXTINF:4,\nb.m4s';
    assert.strictEqual(mediaA.length, mediaB.length);
    const rewrittenA = rewriteHlsManifest(mediaA, TEST_VIDEO, 'https://example.googlevideo.com/a/index.m3u8', 'token-a');
    const rewrittenB = rewriteHlsManifest(mediaB, TEST_VIDEO, 'https://example.googlevideo.com/b/index.m3u8', 'token-a');
    assert.notStrictEqual(rewrittenA, rewrittenB);
    const segmentUrl = new URL(rewrittenA.split('\n').at(-1), 'https://local.test');
    assert.strictEqual(segmentUrl.searchParams.has('kind'), false);
    assert.strictEqual(segmentUrl.searchParams.get('u'), 'https://example.googlevideo.com/a/a.m4s');
  });

  it('forwards only valid LL-HLS delivery directives', () => {
    const forwarded = new URL(appendHlsReloadParams('https://example.googlevideo.com/live.m3u8?keep=1', {
      _HLS_msn: '42',
      _HLS_part: '3',
      _HLS_skip: 'v2',
      ignored: 'value',
    }));
    assert.strictEqual(forwarded.searchParams.get('keep'), '1');
    assert.strictEqual(forwarded.searchParams.get('_HLS_msn'), '42');
    assert.strictEqual(forwarded.searchParams.get('_HLS_part'), '3');
    assert.strictEqual(forwarded.searchParams.get('_HLS_skip'), 'v2');
    assert.strictEqual(forwarded.searchParams.has('ignored'), false);

    const rejected = new URL(appendHlsReloadParams('https://example.googlevideo.com/live.m3u8', {
      _HLS_msn: '42&bad=1',
      _HLS_part: '-1',
      _HLS_skip: 'anything',
    }));
    assert.strictEqual(rejected.searchParams.has('_HLS_msn'), false);
    assert.strictEqual(rejected.searchParams.has('_HLS_part'), false);
    assert.strictEqual(rejected.searchParams.has('_HLS_skip'), false);
  });

  it('bounds a live DVR window while preserving its timeline and active map', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:5',
      '#EXT-X-MEDIA-SEQUENCE:100',
      '#EXT-X-DISCONTINUITY-SEQUENCE:7',
      '#EXT-X-PROGRAM-DATE-TIME:2026-08-08T22:30:00.000Z',
      '#EXT-X-MAP:URI="init-a.mp4"',
      '#EXTINF:5.0,',
      '100.m4s',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-MAP:URI="init-b.mp4"',
      '#EXTINF:5.0,',
      '101.m4s',
      '#EXT-X-PROGRAM-DATE-TIME:2026-08-08T22:30:10.000Z',
      '#EXTINF:5.0,',
      '102.m4s',
      '#EXTINF:5.0,',
      '103.m4s',
    ].join('\n');

    const trimmed = trimLiveHlsManifest(playlist, 2);
    assert.match(trimmed, /#EXT-X-MEDIA-SEQUENCE:102/);
    assert.match(trimmed, /#EXT-X-DISCONTINUITY-SEQUENCE:8/);
    assert.match(trimmed, /#EXT-X-PROGRAM-DATE-TIME:2026-08-08T22:30:10\.000Z/);
    assert.strictEqual((trimmed.match(/#EXT-X-PROGRAM-DATE-TIME:/g) || []).length, 1);
    assert.match(trimmed, /#EXT-X-MAP:URI="init-b\.mp4"/);
    assert.doesNotMatch(trimmed, /100\.m4s|101\.m4s/);
    assert.match(trimmed, /102\.m4s[\s\S]*103\.m4s/);
  });

  it('does not trim finalized VOD playlists', () => {
    const vod = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:5,\n1.ts\n#EXTINF:5,\n2.ts\n#EXT-X-ENDLIST';
    assert.strictEqual(trimLiveHlsManifest(vod, 1), vod);
  });

  it('does not treat a nested live master as a media playlist', () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=200\nhigh.m3u8';
    assert.strictEqual(trimLiveHlsManifest(master, 2), master);
  });
});

describe('Downloaded format manifests', () => {
  it('does not scan the download library on a request-time manifest miss', async () => {
    const videoId = `m${Date.now().toString(36).slice(-10)}`.padEnd(11, '0').slice(0, 11);
    const formatId = 'manifestTest';
    const filePath = downloadedFormatPath(videoId, formatId);
    const manifestPath = downloadedFormatManifestPath(videoId);
    try {
      await fs.promises.writeFile(filePath, Buffer.alloc(32));
      invalidateDownloadedVideo(videoId);
      assert.deepStrictEqual(await listDownloadedFormats(videoId), []);
      assert.strictEqual(await getDownloadedFormat(videoId, formatId), null);

      await recordDownloadedFormats(videoId, [{ formatId, size: 32 }]);
      await recordDownloadedFormatRanges(videoId, {
        [formatId]: { initRange: '0-15', indexRange: '16-31' },
      });
      invalidateDownloadedVideo(videoId);
      assert.deepStrictEqual((await listDownloadedFormats(videoId)).map(entry => ({
        formatId: entry.formatId,
        size: entry.size,
        ranges: entry.ranges,
      })), [{ formatId, size: 32, ranges: { initRange: '0-15', indexRange: '16-31' } }]);
      assert.deepStrictEqual(await getDownloadedFormat(videoId, formatId), {
        formatId,
        filePath,
        size: 32,
        ranges: { initRange: '0-15', indexRange: '16-31' },
      });
    } finally {
      invalidateDownloadedVideo(videoId);
      await fs.promises.unlink(filePath).catch(() => {});
      await fs.promises.unlink(manifestPath).catch(() => {});
    }
  });

  it('deletes committed files that an interrupted download did not add to its manifest', async () => {
    const videoId = 'DELFORMAT01';
    const audioPath = downloadedFormatPath(videoId, '140');
    const videoPath = downloadedFormatPath(videoId, '137');
    const manifestPath = downloadedFormatManifestPath(videoId);
    try {
      await fs.promises.writeFile(audioPath, Buffer.alloc(32));
      await recordDownloadedFormats(videoId, [{ formatId: '140', size: 32 }]);
      await fs.promises.writeFile(videoPath, Buffer.alloc(64));
      assert.deepStrictEqual((await listDownloadedFormats(videoId)).map(entry => entry.formatId), ['140']);
      assert.strictEqual(await deleteVideoDownloadFiles(videoId), 96);
      await assert.rejects(fs.promises.access(videoPath), { code: 'ENOENT' });
      await assert.rejects(fs.promises.access(audioPath), { code: 'ENOENT' });
      await assert.rejects(fs.promises.access(manifestPath), { code: 'ENOENT' });
    } finally {
      invalidateDownloadedVideo(videoId);
      await Promise.all([audioPath, videoPath, manifestPath].map(file => fs.promises.rm(file, { force: true })));
    }
  });
});

describe('Local download cleanup', () => {
  it('releases the reservation when audio fails after video finishes', { timeout: 8_000 }, async () => {
    const videoId = 'DLFAILAUD01';
    const releaseAudio = Promise.withResolvers();
    const upstream = http.createServer((req, res) => {
      if (req.url === '/audio') {
        void releaseAudio.promise.then(() => res.writeHead(502).end());
      } else {
        res.writeHead(200, { 'Content-Length': 32 }).end(Buffer.alloc(32));
      }
    }).listen(0, '127.0.0.1');
    const app = express();
    const router = express.Router();
    app.use((req, _res, next) => { req.session = { userId: TEST_USER }; next(); });
    mountDownloadRoutes(router);
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    const waitFor = async check => {
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await check()) return;
        await delay(25);
      }
      assert.fail('Download fixture did not reach its expected state');
    };
    try {
      await Promise.all([once(upstream, 'listening'), once(server, 'listening')]);
      const origin = `http://127.0.0.1:${upstream.address().port}`;
      formatCache.set(videoId, { expires: Date.now() + 60_000, data: { formats: [
        { format_id: '137', url: `${origin}/video`, vcodec: 'avc1', height: 720, filesize: 32 },
        { format_id: '140', url: `${origin}/audio`, vcodec: 'none', acodec: 'mp4a', filesize: 64 },
      ] } });
      const response = await fetch(`http://127.0.0.1:${server.address().port}/${videoId}/cache`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      assert.strictEqual(response.status, 202);
      await waitFor(() => getVideoDownloads(videoId).get('137')?.done);
      assert.match(renderPerformanceMetrics(), /^download_storage_bytes\{[^}]*state="reserved"[^}]*\} 96$/m);

      releaseAudio.resolve();
      await waitFor(() => !getVideoDownloads(videoId).has('140') && db.getDownload(videoId)?.status === 'error');
      await waitFor(() => /^download_storage_bytes\{[^}]*state="reserved"[^}]*\} 0$/m.test(renderPerformanceMetrics()));
      assert.strictEqual(db.getDownload(videoId).status, 'error');
    } finally {
      releaseAudio.resolve();
      await cleanupVideoDownloads(videoId);
      await db.deleteDownload(videoId);
      formatCache.deleteLocal(videoId);
      await Promise.all([server, upstream].map(listener => new Promise(resolve => listener.close(resolve))));
    }
  });
});

describe('Subscription parsing worker', () => {
  it('parses YouTube subscription HTML without using the request event loop', async () => {
    const html = '<script>var ytInitialData = '
      + JSON.stringify({ contents: [{ channelRenderer: {
        channelId: 'UC1234567890123456789012',
        title: { simpleText: 'Worker Channel' },
        thumbnail: { thumbnails: [{ url: 'worker.jpg' }] },
      } }] })
      + ';</script>';
    const snapshot = await parseSubscriptionHtmlOffThread(html);
    assert.deepStrictEqual(snapshot, { complete: true, subscriptions: [{
      channelId: 'UC1234567890123456789012',
      title: 'Worker Channel',
      thumbnail: 'worker.jpg',
      description: '',
    }] });
  });
});

// ---------------------------------------------------------------------------
// 1. Database layer (SQLite)
// ---------------------------------------------------------------------------

describe('Database layer (SQLite)', () => {
  before(() => {
    // Ensure no PG override
    delete process.env.DATABASE_URL;
  });

  after(() => {
    // Clean up test data
    try {
      db.removeTag(TEST_USER, TEST_VIDEO, 'testtag');
      db.removeTag(TEST_USER, TEST_VIDEO, 'anothertag');
      db.deleteSubscription(TEST_USER, TEST_CHANNEL);
      db.deleteDownload('test_dl_video');
    } catch {}
  });

  describe('addTag / getTags / removeTag', () => {
    it('should add a tag and return it in getTags', () => {
      const result = db.addTag(TEST_USER, TEST_VIDEO, 'TestTag');
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.tag, 'testtag'); // normalized

      const tags = db.getTags(TEST_USER, TEST_VIDEO);
      assert.ok(tags.includes('testtag'), 'Tag should be present');
    });

    it('should ignore duplicate tags (INSERT OR IGNORE)', () => {
      const result = db.addTag(TEST_USER, TEST_VIDEO, 'testtag');
      assert.strictEqual(result.ok, true);
      // Count should still be 1
      const tags = db.getTags(TEST_USER, TEST_VIDEO);
      const count = tags.filter((t) => t === 'testtag').length;
      assert.strictEqual(count, 1);
    });

    it('should remove a tag and verify it is gone', () => {
      db.addTag(TEST_USER, TEST_VIDEO, 'anothertag');
      let tags = db.getTags(TEST_USER, TEST_VIDEO);
      assert.ok(tags.includes('anothertag'));

      db.removeTag(TEST_USER, TEST_VIDEO, 'anothertag');
      tags = db.getTags(TEST_USER, TEST_VIDEO);
      assert.ok(!tags.includes('anothertag'), 'Tag should be removed');
    });

    it('should reject invalid tags', () => {
      const result = db.addTag(TEST_USER, TEST_VIDEO, '###');
      assert.strictEqual(result.ok, false);
    });
  });

  describe('upsertSubscriptions / getSubscriptions / deleteSubscription', () => {
    it('should upsert and retrieve subscriptions', () => {
      db.upsertSubscriptions(TEST_USER, [
        { channelId: TEST_CHANNEL, title: 'Test Channel', thumbnail: '//example.com/thumb.jpg', description: 'A test channel' },
      ]);
      const subs = db.getSubscriptions(TEST_USER);
      const found = subs.find((s) => s.channelId === TEST_CHANNEL);
      assert.ok(found, 'Subscription should exist');
      assert.strictEqual(found.title, 'Test Channel');
      // thumbnail should be normalized (protocol-relative -> https)
      assert.ok(found.thumbnail.startsWith('https:'), 'Thumbnail should be normalized to https');
    });

    it('should update existing subscription on upsert', () => {
      db.upsertSubscriptions(TEST_USER, [
        { channelId: TEST_CHANNEL, title: 'Updated Title', thumbnail: 'https://example.com/new.jpg', description: 'Updated' },
      ]);
      const subs = db.getSubscriptions(TEST_USER);
      const found = subs.find((s) => s.channelId === TEST_CHANNEL);
      assert.strictEqual(found.title, 'Updated Title');
    });

    it('should search subscriptions case-insensitively with bounded database pagination', () => {
      const searchUser = `${TEST_USER}-search`;
      const channelIds = Array.from({ length: 27 }, (_, index) => `UCsearch${String(index).padStart(17, '0')}`);
      try {
        db.upsertSubscriptions(searchUser, channelIds.map((channelId, index) => ({
          channelId,
          title: `Paged Match ${String(index).padStart(2, '0')}`,
          thumbnail: '',
          description: `Description ${index}`,
        })));
        db.upsertSubscriptions(searchUser, [{
          channelId: 'UCsearchUnmatched00000000',
          title: 'Different title',
          thumbnail: '',
          description: '',
        }]);

        const page = db.searchSubscriptions(searchUser, 'pAgEd MaTcH', 10, 10);
        assert.strictEqual(page.totalResults, 27);
        assert.strictEqual(page.items.length, 10);
        assert.strictEqual(page.items[0].title, 'Paged Match 10');
        assert.strictEqual(page.items[9].title, 'Paged Match 19');
      } finally {
        for (const channelId of channelIds) db.deleteSubscription(searchUser, channelId);
        db.deleteSubscription(searchUser, 'UCsearchUnmatched00000000');
      }
    });

    it('should cursor-page indexed subscription search without exact counts', () => {
      const searchUser = `${TEST_USER}-cursor-search`;
      const channelIds = Array.from({ length: 25 }, (_, index) => `UCcursor${String(index).padStart(18, '0')}`);
      try {
        db.upsertSubscriptions(searchUser, channelIds.map((channelId, index) => ({
          channelId,
          title: `Cursor Match ${String(index).padStart(2, '0')}`,
          thumbnail: '',
          description: '',
        })));
        const first = db.getSubscriptionsCursorPage(searchUser, 'cursor mat', 10, null, 'next');
        assert.strictEqual(first.items.length, 10);
        assert.strictEqual(first.hasMore, true);
        assert.strictEqual(first.items[0].title, 'Cursor Match 00');

        const firstLast = first.items.at(-1);
        const second = db.getSubscriptionsCursorPage(searchUser, 'CURSOR MATCH', 10, {
          title: firstLast.title,
          channelId: firstLast.channelId,
        }, 'next');
        assert.strictEqual(second.items[0].title, 'Cursor Match 10');
        assert.strictEqual(second.items.at(-1).title, 'Cursor Match 19');

        const secondFirst = second.items[0];
        const previous = db.getSubscriptionsCursorPage(searchUser, 'cursor match', 10, {
          title: secondFirst.title,
          channelId: secondFirst.channelId,
        }, 'previous');
        assert.deepStrictEqual(previous.items.map(item => item.channelId), first.items.map(item => item.channelId));
      } finally {
        for (const channelId of channelIds) db.deleteSubscription(searchUser, channelId);
      }
    });

    it('should delete a subscription', () => {
      db.deleteSubscription(TEST_USER, TEST_CHANNEL);
      const subs = db.getSubscriptions(TEST_USER);
      const found = subs.find((s) => s.channelId === TEST_CHANNEL);
      assert.strictEqual(found, undefined);
    });
  });

  describe('upsertChannel / getChannel', () => {
    it('should insert and retrieve a channel', () => {
      db.upsertChannel(TEST_CHANNEL, 'My Channel', 'https://example.com/ch.jpg', '@MyChannel');
      const ch = db.getChannel(TEST_CHANNEL);
      assert.ok(ch);
      assert.strictEqual(ch.channelId, TEST_CHANNEL);
      assert.strictEqual(ch.title, 'My Channel');
      assert.strictEqual(ch.channelHandle, '@MyChannel');
      db.upsertChannel(TEST_CHANNEL, 'My Channel', '', '');
      assert.strictEqual(db.getChannel(TEST_CHANNEL).channelHandle, '@MyChannel');
    });

    it('should return null for unknown channel', () => {
      const ch = db.getChannel('UC_NONEXISTENT_CHANNEL_XXXX');
      assert.strictEqual(ch, null);
    });
  });

  describe('setDuration / getDuration / getDurations', () => {
    it('should store and retrieve a single duration', () => {
      db.setDuration('vid_dur_1', 123.45, 'not_live');
      const dur = db.getDuration('vid_dur_1');
      assert.strictEqual(dur, 123.45);
    });

    it('should return null for unknown video', () => {
      const dur = db.getDuration('vid_nonexistent');
      assert.strictEqual(dur, null);
    });

    it('should batch-retrieve durations', () => {
      db.setDuration('vid_dur_2', 200, 'not_live');
      db.setDuration('vid_dur_3', 300, 'not_live');
      const durations = db.getDurations(['vid_dur_2', 'vid_dur_3', 'vid_nonexistent']);
      assert.strictEqual(durations['vid_dur_2'], 200);
      assert.strictEqual(durations['vid_dur_3'], 300);
      assert.strictEqual(durations['vid_nonexistent'], undefined);
    });

    it('should handle empty array in getDurations', () => {
      const durations = db.getDurations([]);
      assert.deepStrictEqual(durations, {});
    });

    it('stores view counts with freshness and preserves them on duration-only updates', () => {
      db.setVideoMetadata('vid_meta_1', 240, 'not_live', 123456, '2026-08-01T12:00:00Z');
      db.setDuration('vid_meta_1', 241, 'not_live');
      const metadata = db.getThumbnailMetadata(['vid_meta_1']);
      assert.strictEqual(metadata.durations.vid_meta_1, 241);
      assert.strictEqual(metadata.viewCounts.vid_meta_1, 123456);
      assert.strictEqual(metadata.publishedAt.vid_meta_1, '2026-08-01T12:00:00.000Z');
      assert.ok(Number.isFinite(Date.parse(metadata.viewCountUpdatedAt.vid_meta_1)));
      assert.ok(Number.isFinite(Date.parse(metadata.publishedAtCheckedAt.vid_meta_1)));
    });

    it('stores fill-only card identity in the shared metadata envelope', () => {
      const videoId = 'CARDMETA001';
      db.setVideoMetadata(videoId, 180, 'not_live', 42, '2026-08-03T10:00:00Z', {
        title: 'Recovered card title',
        channelTitle: 'Recovered channel',
        channelId: 'UCrecoveredCardIdentity',
        categoryId: '27',
        categoryTitle: 'Education',
      });
      db.setVideoMetadata(videoId, 181, 'not_live', 43, '2026-08-03T10:00:00Z');
      const metadata = db.getThumbnailMetadata([videoId]);
      assert.strictEqual(metadata.titles[videoId], 'Recovered card title');
      assert.strictEqual(metadata.channelTitles[videoId], 'Recovered channel');
      assert.strictEqual(metadata.channelIds[videoId], 'UCrecoveredCardIdentity');
      assert.strictEqual(metadata.categoryIds[videoId], '27');
      assert.strictEqual(metadata.categoryTitles[videoId], 'Education');
      assert.ok(Number.isFinite(Date.parse(metadata.categoryCheckedAt[videoId])));
      assert.ok(Number.isFinite(Date.parse(metadata.identityCheckedAt[videoId])));
    });

    it('returns a durable feed publication date before cosmetic enrichment completes', () => {
      const videoId = 'RSSPUBDATE1';
      db.setRssCache('UCrssPublicationDate', {
        channelTitle: 'RSS publication channel',
        items: [{
          videoId,
          title: 'RSS publication video',
          publishedAt: '2026-08-02T09:30:00.000Z',
          channelId: 'UCrssPublicationDate',
        }],
      });
      const metadata = db.getThumbnailMetadata([videoId]);
      assert.strictEqual(metadata.publishedAt[videoId], '2026-08-02T09:30:00.000Z');
    });
  });

  describe('getLiveStatus / getLiveStatuses', () => {
    it('should retrieve live status for a single video', () => {
      db.setDuration('vid_live_1', 0, 'is_live');
      const status = db.getLiveStatus('vid_live_1');
      assert.strictEqual(status, 'is_live');
    });

    it('should return null for unknown video', () => {
      assert.strictEqual(db.getLiveStatus('vid_live_none'), null);
    });

    it('should batch-retrieve live statuses', () => {
      db.setDuration('vid_live_2', 0, 'is_upcoming');
      const statuses = db.getLiveStatuses(['vid_live_1', 'vid_live_2', 'vid_live_none']);
      assert.strictEqual(statuses['vid_live_1'], 'is_live');
      assert.strictEqual(statuses['vid_live_2'], 'is_upcoming');
      assert.strictEqual(statuses['vid_live_none'], undefined);
    });

    it('should handle empty array in getLiveStatuses', () => {
      assert.deepStrictEqual(db.getLiveStatuses([]), {});
    });
  });

  describe('setRssCache / getRssCache', () => {
    it('should store and retrieve JSON data', () => {
      const testData = { videos: [{ id: 'abc', title: 'Hello' }] };
      db.setRssCache(TEST_CHANNEL, testData);
      const cached = db.getRssCache(TEST_CHANNEL);
      assert.ok(cached);
      assert.deepStrictEqual(cached.data, testData);
      assert.ok(cached.fetchedAt); // should have a timestamp
    });

    it('should return null for unknown channel', () => {
      assert.strictEqual(db.getRssCache('UC_NO_CACHE_CHANNEL_XXXXXX'), null);
    });

    it('should return only stale or missing RSS refresh candidates in one query', () => {
      const refreshUser = `${TEST_USER}-rss-refresh`;
      const freshChannel = 'UCfreshRefresh00000000001';
      const missingChannel = 'UCmissingRefresh000000001';
      try {
        db.upsertSubscriptions(refreshUser, [
          { channelId: freshChannel, title: 'Fresh', thumbnail: '', description: '' },
          { channelId: missingChannel, title: 'Missing', thumbnail: '', description: '' },
        ]);
        db.setRssCache(freshChannel, { channelTitle: 'Fresh', items: [] });
        const staleBefore = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const candidates = db.getStaleRssRefreshCandidatesForUser(refreshUser, staleBefore, 10);
        assert.deepStrictEqual(candidates.map(candidate => candidate.channelId), [missingChannel]);
        assert.strictEqual(candidates[0].fetchedAt, null);
      } finally {
        db.deleteSubscription(refreshUser, freshChannel);
        db.deleteSubscription(refreshUser, missingChannel);
      }
    });

    it('should not let a cached empty Today page hide newly normalized RSS rows', async () => {
      const todayUser = `${TEST_USER}-today-cache`;
      const todayChannel = 'UCtodayCacheRefresh000001';
      const todayVideo = 'todayCache01';
      const midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      const cacheKey = `${todayUser}:base:${midnight.toISOString()}:${TODAY_PAGE_SIZE}:first`;
      try {
        await db.upsertSubscriptions(todayUser, [{
          channelId: todayChannel, title: 'Today Cache', thumbnail: '', description: '',
        }]);
        await youtubeCache.todayVideos.setAsync(cacheKey, {
          data: {
            videos: [], durations: {}, liveStatuses: {},
            pageSize: TODAY_PAGE_SIZE, prevCursor: null, nextCursor: null,
          },
          expires: Date.now() + 60_000,
        });
        await db.setRssCache(todayChannel, {
          channelTitle: 'Today Cache',
          items: [{
            videoId: todayVideo,
            title: 'Arrived after the empty snapshot',
            publishedAt: new Date().toISOString(),
            channelId: todayChannel,
          }],
        });

        const page = await getTodayVideosPage(todayUser, null);
        assert.deepStrictEqual(page.videos.map(video => video.videoId), [todayVideo]);
      } finally {
        await youtubeCache.todayVideos.deleteAsync(cacheKey);
        await db.deleteSubscription(todayUser, todayChannel);
      }
    });

    it('should make every Today video reachable across cursor pages', async () => {
      const runSuffix = Date.now().toString(36).slice(-6);
      const todayUser = `${TEST_USER}-today-busy-${runSuffix}`;
      const channelIds = Array.from(
        { length: 9 },
        (_value, index) => `UCtodayBusy${runSuffix}${index}`,
      );
      const midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      const cacheKey = `${todayUser}:base:${midnight.toISOString()}:${TODAY_PAGE_SIZE}:first`;
      try {
        await db.upsertSubscriptions(todayUser, channelIds.map((channelId, index) => ({
          channelId,
          title: `Busy channel ${index + 1}`,
          thumbnail: '',
          description: '',
        })));
        for (let channelIndex = 0; channelIndex < channelIds.length; channelIndex++) {
          const channelId = channelIds[channelIndex];
          await db.setRssCache(channelId, {
            channelTitle: `Busy channel ${channelIndex + 1}`,
            items: Array.from({ length: 25 }, (_value, itemIndex) => {
              const sequence = channelIndex * 25 + itemIndex;
              return {
                videoId: `td${String(sequence).padStart(9, '0')}`,
                title: `Today's upload ${sequence + 1}`,
                publishedAt: new Date(Date.now() - sequence * 1_000).toISOString(),
                channelId,
              };
            }),
          });
        }
        // A later full RSS window from one busy channel must retain and expose
        // the earlier same-day window, including rows ranked beyond 30.
        await db.setRssCache(channelIds[0], {
          channelTitle: 'Busy channel 1',
          items: Array.from({ length: 25 }, (_value, itemIndex) => {
            const sequence = 225 + itemIndex;
            return {
              videoId: `td${String(sequence).padStart(9, '0')}`,
              title: `Today's upload ${sequence + 1}`,
              publishedAt: new Date(Date.now() - sequence * 1_000).toISOString(),
              channelId: channelIds[0],
            };
          }),
        });

        const page = await getTodayVideosPage(todayUser, null);
        assert.strictEqual(TODAY_PAGE_SIZE, 200);
        assert.strictEqual(page.videos.length, TODAY_PAGE_SIZE);
        assert.ok(page.nextCursor);

        const videos = [...page.videos];
        let nextCursor = page.nextCursor;
        while (nextCursor) {
          const nextPage = await getTodayVideosPage(todayUser, nextCursor);
          videos.push(...nextPage.videos);
          nextCursor = nextPage.nextCursor;
        }
        assert.strictEqual(videos.length, 250);
        assert.strictEqual(new Set(videos.map(video => video.videoId)).size, 250);
      } finally {
        await youtubeCache.todayVideos.deleteAsync(cacheKey);
        for (const channelId of channelIds) {
          await db.deleteSubscription(todayUser, channelId);
        }
      }
    });

    it('advances through Today order, then wraps only to newly published videos', async () => {
      const runSuffix = Date.now().toString(36).slice(-6);
      const todayUser = `${TEST_USER}-today-autoplay-${runSuffix}`;
      const todayChannel = `UCtodayAutoplay${runSuffix}`;
      const newest = 'tdAutoNew01';
      const middle = 'tdAutoMid01';
      const oldest = 'tdAutoOld01';
      const arrived = 'tdArrived01';
      const midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      const base = midnight.getTime() + 60_000;
      const startedAt = base + 4 * 60_000;
      const item = (videoId, title, publishedAt) => ({
        videoId, title, publishedAt: new Date(publishedAt).toISOString(), channelId: todayChannel,
      });
      try {
        await db.upsertSubscriptions(todayUser, [{
          channelId: todayChannel, title: 'Today Autoplay', thumbnail: '', description: '',
        }]);
        await db.setRssCache(todayChannel, {
          channelTitle: 'Today Autoplay',
          items: [
            item(newest, 'Newest', base + 3 * 60_000),
            item(middle, 'Middle', base + 2 * 60_000),
            item(oldest, 'Oldest', base + 60_000),
          ],
        });

        assert.strictEqual(
          await getTodayAutoplayNextVideo(todayUser, middle, [middle], startedAt),
          oldest,
        );
        // `newest` was above the initially selected card. It must not become a
        // wraparound candidate merely because it was not watched.
        assert.strictEqual(
          await getTodayAutoplayNextVideo(todayUser, oldest, [middle, oldest], startedAt),
          null,
        );

        await db.setRssCache(todayChannel, {
          channelTitle: 'Today Autoplay',
          items: [
            item(arrived, 'Arrived during playback', base + 5 * 60_000),
            item(newest, 'Newest', base + 3 * 60_000),
            item(middle, 'Middle', base + 2 * 60_000),
            item(oldest, 'Oldest', base + 60_000),
          ],
        });
        assert.strictEqual(
          await getTodayAutoplayNextVideo(todayUser, oldest, [middle, oldest], startedAt),
          arrived,
        );
      } finally {
        await db.deleteSubscription(todayUser, todayChannel);
      }
    });

    it('retires uploads omitted from an authoritative RSS window without deleting older history', async () => {
      const runSuffix = Date.now().toString(36).slice(-6);
      const userId = `${TEST_USER}-rss-reconcile-${runSuffix}`;
      const channelId = `UCrssReconcile${runSuffix}`;
      const newest = `rcNew${runSuffix}`;
      const removed = `rcGon${runSuffix}`;
      const windowOldest = `rcOld${runSuffix}`;
      const historical = `rcHis${runSuffix}`;
      const now = Date.now();
      const item = (videoId, offsetMs) => ({
        videoId,
        title: videoId,
        publishedAt: new Date(now + offsetMs).toISOString(),
        channelId,
      });
      try {
        await db.upsertSubscriptions(userId, [{
          channelId, title: 'RSS reconciliation', thumbnail: '', description: '',
        }]);
        await db.setRssCache(channelId, {
          channelTitle: 'RSS reconciliation',
          items: [
            item(newest, -60_000),
            item(removed, -120_000),
            item(windowOldest, -180_000),
            item(historical, -2 * 24 * 60 * 60_000),
          ],
        });

        await db.setRssCache(channelId, {
          channelTitle: 'RSS reconciliation',
          items: [item(newest, -60_000), item(windowOldest, -180_000)],
        }, {}, { complete: false });

        const windowRows = await db.getRssVideosForUser(userId, null, 30, 20);
        assert.ok(!windowRows.some(row => row.video_id === removed));
        assert.ok(windowRows.some(row => row.video_id === historical));
        const activities = await db.getSubscriptionActivitiesForUser(userId, '', 20);
        assert.ok(!activities.some(activity => activity.videoId === removed));
        assert.ok(activities.some(activity => activity.videoId === historical));

        await db.setRssCache(channelId, {
          channelTitle: 'RSS reconciliation',
          items: [item(newest, -60_000)],
        }, {}, { complete: true });
        const completeRows = await db.getRssVideosForUser(userId, null, 30, 20);
        assert.deepStrictEqual(completeRows.map(row => row.video_id), [newest]);
      } finally {
        await db.deleteSubscription(userId, channelId);
      }
    });

    it('should maintain queryable normalized RSS rows with SQL limits', async () => {
      const runSuffix = Date.now().toString(36).slice(-6);
      const normalizedUser = `${TEST_USER}-normalized-${runSuffix}`;
      const normalizedChannel = `UCnormalized${runSuffix}`;
      await db.upsertChannel(normalizedChannel, 'Normalized Feed', '', '@MyChannel');
      await db.upsertSubscriptions(normalizedUser, [{
        channelId: normalizedChannel, title: 'Normalized Feed', thumbnail: '', description: '',
      }]);
      assert.strictEqual(
        (await db.getSubscriptions(normalizedUser)).find(sub => sub.channelId === normalizedChannel)?.channelHandle,
        '@MyChannel',
      );
      await db.setRssCache(normalizedChannel, {
        channelTitle: 'Normalized Feed',
        items: [
          { videoId: 'rssOlder001', title: 'Older', publishedAt: '2026-07-30T12:00:00.000Z', channelId: normalizedChannel },
          { videoId: 'rssNewer001', title: 'Newer', publishedAt: '2026-08-01T12:00:00.000Z', channelId: normalizedChannel },
        ],
      });
      const rows = await db.getRssVideosForUser(normalizedUser, '2026-08-01T00:00:00.000Z', 1, 10);
      assert.deepStrictEqual(rows.map(row => row.video_id), ['rssNewer001']);
      assert.strictEqual(rows[0].sub_title, 'Normalized Feed');
      await db.setDuration('rssNewer001', 321, 'not_live');
      const todayPage = await db.getRssVideosPageForUser(
        normalizedUser, '2026-08-01T00:00:00.000Z', 30, 1, 0,
      );
      assert.strictEqual(todayPage.totalResults, 1);
      assert.strictEqual(todayPage.items[0].video_id, 'rssNewer001');
      assert.strictEqual(Number(todayPage.items[0].duration), 321);
      assert.strictEqual(todayPage.items[0].live_status, 'not_live');
      const cursorPage = await db.getRssVideosCursorPageForUser(
        normalizedUser, null, 30, 1, null, 'older',
      );
      assert.strictEqual(cursorPage.hasMore, true);
      assert.strictEqual(cursorPage.items[0].video_id, 'rssNewer001');
      const olderCursorPage = await db.getRssVideosCursorPageForUser(
        normalizedUser, null, 30, 1, {
          publishedAt: cursorPage.items[0].published_at,
          videoId: cursorPage.items[0].video_id,
        }, 'older',
      );
      assert.strictEqual(olderCursorPage.items[0].video_id, 'rssOlder001');
      const newerCursorPage = await db.getRssVideosCursorPageForUser(
        normalizedUser, null, 30, 1, {
          publishedAt: olderCursorPage.items[0].published_at,
          videoId: olderCursorPage.items[0].video_id,
        }, 'newer',
      );
      assert.strictEqual(newerCursorPage.items[0].video_id, 'rssNewer001');
      const display = await db.getVideoDisplayMetadata('rssNewer001');
      assert.deepStrictEqual(display, {
        title: 'Newer', channelId: normalizedChannel, channelHandle: '@MyChannel',
        channelTitle: 'Normalized Feed',
      });
      const beyondToday = await db.getRssVideosPageForUser(
        normalizedUser, '2026-08-01T00:00:00.000Z', 30, 1, 100,
      );
      assert.strictEqual(beyondToday.items.length, 0);
      assert.strictEqual(beyondToday.totalResults, 1);
      const snapshot = await db.getExploreRssSnapshotForUser(
        normalizedUser, 6, 10, 365, '2026-07-31T00:00:00.000Z'
      );
      assert.deepStrictEqual(snapshot.videos.map(row => row.video_id), ['rssNewer001', 'rssOlder001']);
      const stats = snapshot.channelStats.find(row => row.channel_id === normalizedChannel);
      assert.ok(stats, 'Expected materialized channel cadence stats');
      assert.strictEqual(Number(stats.video_count), 2);
      assert.strictEqual(stats.newest_published_at, '2026-08-01T12:00:00.000Z');
      assert.strictEqual(Number(stats.median_interval_ms), 2 * 24 * 60 * 60 * 1000);

      await db.setRssCache(normalizedChannel, {
        channelTitle: 'Normalized Feed',
        items: [
          { videoId: 'rssNewer001', title: 'Newer', publishedAt: '2026-08-01T12:00:00.000Z', channelId: normalizedChannel },
        ],
      }, { etag: '"feed-v2"', lastModified: 'Sat, 01 Aug 2026 12:00:00 GMT' });
      const updatedRows = await db.getRssVideosForUser(normalizedUser, null, 30, 10);
      assert.deepStrictEqual(updatedRows.map(row => row.video_id), ['rssNewer001', 'rssOlder001']);
      const updatedCache = await db.getRssCache(normalizedChannel);
      assert.deepStrictEqual(updatedCache.validators, {
        etag: '"feed-v2"',
        lastModified: 'Sat, 01 Aug 2026 12:00:00 GMT',
      });
      await db.touchRssCache(normalizedChannel, { etag: '"feed-v2"' });
      assert.strictEqual((await db.getRssCache(normalizedChannel)).validators.etag, '"feed-v2"');
      await db.deleteSubscription(normalizedUser, normalizedChannel);
    });

    it('persists typed subscription activity idempotently and reconciles live state', async () => {
      const runSuffix = Date.now().toString(36).slice(-6);
      const activityUser = `${TEST_USER}-activity-${runSuffix}`;
      const activityChannel = `UCactivity${runSuffix}`;
      const occurredAt = new Date().toISOString();
      try {
        await db.upsertSubscriptions(activityUser, [{
          channelId: activityChannel,
          title: 'Activity Channel',
          thumbnail: '',
          description: 'Old description',
        }]);
        await db.setRssCache(activityChannel, {
          channelTitle: 'Activity Channel',
          items: [{
            videoId: 'typedShort1',
            title: 'Typed short',
            publishedAt: occurredAt,
            channelId: activityChannel,
            kind: 'short',
            canonicalPath: '/watch?v=typedShort1',
          }],
        });
        const nonVideoActivities = [
          {
            activityId: 'post:post-1', channelId: activityChannel, kind: 'post', status: 'published',
            postId: 'post-1', title: 'A post', description: 'A post body', canonicalPath: '/activity',
            occurredAt, source: 'public_browse', metadata: { attachmentVideoId: 'attached001' },
          },
          {
            activityId: 'playlist:playlist-1', channelId: activityChannel, kind: 'playlist', status: 'available',
            playlistId: 'playlist-1', title: 'A playlist', canonicalPath: '/playlist?list=playlist-1',
            source: 'public_browse',
          },
        ];
        assert.strictEqual((await db.upsertSubscriptionActivities(nonVideoActivities)).changed, 2);
        assert.strictEqual((await db.upsertSubscriptionActivities(nonVideoActivities)).changed, 0);

        await db.upsertChannel(activityChannel, 'Activity Channel', '', '', 'Fresh public description');
        const subscription = (await db.getSubscriptions(activityUser))
          .find(item => item.channelId === activityChannel);
        assert.strictEqual(subscription.description, 'Fresh public description');

        await db.setDuration('typedShort1', 0, 'is_live');
        const activities = await db.getSubscriptionActivitiesForUser(
          activityUser,
          new Date(Date.now() - 60_000).toISOString(),
          20,
        );
        assert.deepStrictEqual(new Set(activities.map(item => item.kind)), new Set(['stream', 'post', 'playlist']));
        const stream = activities.find(item => item.videoId === 'typedShort1');
        assert.strictEqual(stream.status, 'live');
        const post = activities.find(item => item.postId === 'post-1');
        assert.deepStrictEqual(post.metadata, { attachmentVideoId: 'attached001' });

        const staleBefore = new Date(Date.now() + 60_000).toISOString();
        assert.deepStrictEqual(
          (await db.getStaleSubscriptionActivityCandidatesForUser(activityUser, staleBefore, 10))
            .map(item => item.channelId),
          [activityChannel],
        );
        await db.touchSubscriptionActivitySync(activityChannel);
        assert.deepStrictEqual(
          await db.getStaleSubscriptionActivityCandidatesForUser(
            activityUser,
            new Date(Date.now() - 60_000).toISOString(),
            10,
          ),
          [],
        );
      } finally {
        await db.deleteSubscription(activityUser, activityChannel);
      }
    });

    it('should elect only one database maintenance runner per lease', async () => {
      const lease = `integration-maintenance-${Date.now()}`;
      assert.strictEqual(await db.claimMaintenanceLease(lease, 60), true);
      assert.strictEqual(await db.claimMaintenanceLease(lease, 60), false);
      if (db.optimizeDatabase) assert.strictEqual(await db.optimizeDatabase(), true);
    });

    it('should persist versioned schema migration markers', async () => {
      const migration = 'integration-test-marker-v1';
      await db.recordSchemaMigration(migration);
      assert.strictEqual(await db.hasSchemaMigration(migration), true);
      await db.recordSchemaMigration(migration);
      assert.strictEqual(await db.hasSchemaMigration(migration), true);
    });

    it('should load all player bootstrap state in one database call', async () => {
      const videoId = 'bootstrap01';
      await db.setRssCache(TEST_CHANNEL, {
        channelTitle: 'Bootstrap Channel',
        items: [{
          videoId,
          title: 'Bootstrap Video',
          publishedAt: '2026-08-02T12:00:00.000Z',
          channelId: TEST_CHANNEL,
        }],
      });
      await db.addTag(TEST_USER, videoId, 'fast');
      await db.rateVideo(TEST_USER, videoId, 1);
      await db.setWatchTime(TEST_USER, videoId, 42, 300);
      await db.setDuration(videoId, 300, 'not_live');
      await db.upsertDownload(videoId, 'Downloaded Bootstrap', 'Bootstrap Channel', '');
      await db.saveDownloadOwner(TEST_USER, videoId);
      await db.completeDownload(videoId);

      const bootstrap = await db.getPlayerBootstrapData(TEST_USER, videoId, true);
      assert.deepStrictEqual(bootstrap.display, {
        title: 'Bootstrap Video',
        channelTitle: 'My Channel',
        channelId: TEST_CHANNEL,
        channelHandle: '@MyChannel',
      });
      assert.strictEqual(bootstrap.download?.status, 'complete');
      assert.deepStrictEqual(bootstrap.tags, ['fast']);
      assert.strictEqual(bootstrap.rating, 1);
      assert.deepStrictEqual(bootstrap.watchTime, { last_position: 42, duration: 300 });
      assert.strictEqual(bootstrap.liveStatus, 'not_live');
      assert.strictEqual(bootstrap.publishedAt, '2026-08-02T12:00:00.000Z');

      const withoutWatchTime = await db.getPlayerBootstrapData(TEST_USER, videoId, false);
      assert.strictEqual(withoutWatchTime.watchTime, null);

      // Metadata learned by the playback/thumbnail pipeline is authoritative
      // identity too; a direct first watch must not ignore it just because the
      // video was not discovered through this user's RSS feed.
      const metadataOnlyVideoId = 'metadata001';
      await db.setVideoMetadata(metadataOnlyVideoId, 120, 'not_live', null, '', {
        title: 'Metadata-only Video',
        channelTitle: 'Metadata-only Channel',
        channelId: TEST_CHANNEL,
      });
      const metadataBootstrap = await db.getPlayerBootstrapData(TEST_USER, metadataOnlyVideoId, true);
      assert.deepStrictEqual(metadataBootstrap.display, {
        title: 'Metadata-only Video',
        channelTitle: 'Metadata-only Channel',
        channelId: TEST_CHANNEL,
        channelHandle: '@MyChannel',
      });
      await db.removeTag(TEST_USER, videoId, 'fast');
      await db.unrateVideo(TEST_USER, videoId);
      await db.deleteDownload(videoId);
    });
  });

  describe('upsertDownload / getDownload / getAllDownloads / completeDownload / deleteDownload', () => {
    const DL_VIDEO = 'test_dl_video';

    it('should create a download record', () => {
      db.upsertDownload(DL_VIDEO, 'Test Download', 'Test Channel', 'https://example.com/dl.jpg');
      const dl = db.getDownload(DL_VIDEO);
      assert.ok(dl);
      assert.strictEqual(dl.video_id, DL_VIDEO);
      assert.strictEqual(dl.status, 'downloading');
      assert.strictEqual(dl.title, 'Test Download');
    });

    it('should appear in getAllDownloads', () => {
      const all = db.getAllDownloads();
      const found = all.find((d) => d.video_id === DL_VIDEO);
      assert.ok(found);
    });

    it('should return a bounded downloads page and total count', () => {
      db.deleteDownload('bootstrap01');
      const page = db.getDownloadsPage(1, 0);
      assert.ok(page.totalResults >= 1);
      assert.strictEqual(page.items.length, 1);
      assert.strictEqual(page.items[0].video_id, DL_VIDEO);
    });

    it('should traverse downloads in both cursor directions without gaps', () => {
      const ids = ['000cursorA1', '000cursorB1', '000cursorC1'];
      try {
        for (const id of ids) db.upsertDownload(id, id, 'Cursor Channel', '');
        const first = db.getDownloadsCursorPage(2, null, 'next');
        assert.strictEqual(first.hasMore, true);
        const second = db.getDownloadsCursorPage(2, {
          timestamp: first.items[1].created_at,
          id: first.items[1].video_id,
        }, 'next');
        assert.ok(second.items.length > 0);
        assert.ok(!first.items.some(item => item.video_id === second.items[0].video_id));
        const previous = db.getDownloadsCursorPage(2, {
          timestamp: second.items[0].created_at,
          id: second.items[0].video_id,
        }, 'previous');
        assert.deepStrictEqual(
          previous.items.map(item => item.video_id),
          first.items.map(item => item.video_id),
        );
      } finally {
        for (const id of ids) db.deleteDownload(id);
      }
    });

    it('should complete a download', () => {
      db.completeDownload(DL_VIDEO);
      const dl = db.getDownload(DL_VIDEO);
      assert.strictEqual(dl.status, 'complete');
    });

    it('should delete a download', () => {
      db.deleteDownload(DL_VIDEO);
      const dl = db.getDownload(DL_VIDEO);
      assert.strictEqual(dl, null);
    });

    it('should atomically account and reconcile download storage', async () => {
      const before = await db.getDownloadStorageUsage();
      const adjustedBytes = await db.adjustDownloadStorageBytes(1234);
      assert.strictEqual(adjustedBytes, before.storedBytes + 1234);
      const adjusted = await db.getDownloadStorageUsage();
      assert.strictEqual(await db.reconcileDownloadStorageBytes(42, before.version), false);
      assert.strictEqual(await db.reconcileDownloadStorageBytes(42, adjusted.version), true);
      const reconciled = await db.getDownloadStorageUsage();
      assert.strictEqual(reconciled.storedBytes, 42);
      assert.strictEqual(
        await db.reconcileDownloadStorageBytes(before.storedBytes, reconciled.version),
        true,
      );
    });
  });

  describe('setWatchTime / getWatchTime', () => {
    it('should save and restore position', () => {
      db.setWatchTime(TEST_USER, TEST_VIDEO, 42.5, 300);
      const wt = db.getWatchTime(TEST_USER, TEST_VIDEO);
      assert.ok(wt);
      assert.strictEqual(wt.last_position, 42.5);
      assert.strictEqual(wt.duration, 300);
    });

    it('should return null for untracked video', () => {
      const wt = db.getWatchTime(TEST_USER, 'xxxxxxxxxxx');
      assert.strictEqual(wt, null);
    });

    it('should update position on subsequent call', () => {
      db.setWatchTime(TEST_USER, TEST_VIDEO, 100, 300);
      const wt = db.getWatchTime(TEST_USER, TEST_VIDEO);
      assert.strictEqual(wt.last_position, 100);
    });

    it('should increment and reverse Explore rollups and co-watch edges', async () => {
      const user = `rollup-user-${Date.now()}`;
      const source = 'rollupA0001';
      const related = 'rollupB0001';
      db.setWatchTime(user, source, 50, 100);
      db.setWatchTime(user, related, 50, 100);
      let signals = await db.getExploreCandidateSignals(
        [related], [related], [related], [], 'different-user', 24,
      );
      assert.strictEqual(signals.videoPopularity[related], 1);
      let cowatched = await db.getCoWatchedVideos([source], 'different-user', 10, 90, 100);
      assert.ok(cowatched.some(row => row.video_id === related && Number(row.score) === 1));

      db.setWatchTime(user, related, 10, 100);
      signals = await db.getExploreCandidateSignals(
        [related], [related], [related], [], 'different-user', 24,
      );
      assert.strictEqual(signals.videoPopularity[related], 0);
      cowatched = await db.getCoWatchedVideos([source], 'different-user', 10, 90, 100);
      assert.ok(!cowatched.some(row => row.video_id === related));
      db.setWatchTime(user, source, 10, 100);
    });

    it('should aggregate Explore impressions once per channel batch and expose user behavior rollups', async () => {
      const user = `behavior-rollup-${Date.now()}`;
      const channelId = 'UCbehaviorRollup00000001';
      const firstVideo = 'behavVid001';
      const secondVideo = 'behavVid002';
      try {
        const requestId = `behavior-request-${Date.now()}`;
        db.logExploreImpressions(user, [
          { videoId: firstVideo, channelId, position: 1, requestId, surface: 'explore', shelf: 'main' },
          { videoId: secondVideo, channelId, position: 2, requestId, surface: 'explore', shelf: 'main' },
        ]);
        // A delivery retry for the same rendered exposure must not skew ranking feedback.
        db.logExploreImpressions(user, [
          { videoId: firstVideo, channelId, position: 1, requestId, surface: 'explore', shelf: 'main' },
        ]);
        db.logExploreImpressions(user, [{
          videoId: firstVideo,
          channelId,
          position: 3,
          requestId: `${requestId}-next`,
          surface: 'explore',
          shelf: 'main',
        }]);
        db.logExploreClick(user, firstVideo, channelId);
        db.logExploreClick(user, firstVideo, channelId);
        db.logExploreBounce(user, firstVideo, channelId, 12);
        db.logExploreReturn(user, firstVideo, channelId);
        db.logExploreReturn(user, firstVideo, channelId);

        const signals = await db.getExploreUserSignals(
          user,
          [firstVideo, secondVideo],
          [channelId],
          90,
        );
        assert.deepStrictEqual(signals.channelBehaviors[channelId], {
          impressions: 3,
          clicks: 1,
          bounces: 1,
          returns: 2,
        });
        assert.strictEqual(signals.returnChannelCounts[channelId], 2);
        const globalSignals = await db.getExploreCandidateSignals(
          [], [], [], [channelId], user, 24,
        );
        assert.strictEqual(globalSignals.channelImpressionCounts[channelId], 3);
      } finally {
        db.resetRecommendations(user);
      }
    });

    it('should cursor-page saved playlists and local playlist items', async () => {
      const user = `cursor-library-${Date.now()}`;
      const itemIds = ['queueCurA01', 'queueCurB01', 'queueCurC01'];
      const playlistIds = ['local_cursor_a', 'local_cursor_b', 'local_cursor_c'];
      const localId = 'local_cursor_items';
      try {
        for (const id of playlistIds) db.savePlaylist(user, id, id, '', '', '', '0 videos', 'local');
        const savedFirst = await db.getSavedPlaylistsCursorPage(user, 2, null, 'next');
        const savedNext = await db.getSavedPlaylistsCursorPage(user, 2, {
          timestamp: savedFirst.items[1].updated_at,
          id: savedFirst.items[1].playlist_id,
        }, 'next');
        assert.deepStrictEqual(savedFirst.items.concat(savedNext.items).map(item => item.playlist_id), playlistIds);

        const youtubePlaylistIds = ['PL_cursor_youtube_a', 'PL_cursor_youtube_b'];
        for (const id of youtubePlaylistIds) db.savePlaylist(user, id, id, '', '', '', '0 videos', 'youtube');
        const selectedYoutubePlaylists = await db.getSavedYoutubePlaylistIds(user, 1);
        assert.strictEqual(selectedYoutubePlaylists.length, 1);
        assert.ok(youtubePlaylistIds.includes(selectedYoutubePlaylists[0]));

        db.savePlaylist(user, localId, 'Items', '', '', '', '0 videos', 'local');
        for (const id of itemIds) db.addLocalPlaylistItem(user, localId, id, id, '', '');
        const localFirst = await db.getLocalPlaylistItemsCursorPage(user, localId, 2, null, 'next');
        const localNext = await db.getLocalPlaylistItemsCursorPage(user, localId, 2, {
          position: localFirst.items[1].position,
          createdAt: localFirst.items[1].created_at,
          videoId: localFirst.items[1].video_id,
        }, 'next');
        assert.deepStrictEqual(localFirst.items.concat(localNext.items).map(item => item.video_id), itemIds);
      } finally {
        for (const id of playlistIds) db.unsavePlaylist(user, id);
        for (const id of ['PL_cursor_youtube_a', 'PL_cursor_youtube_b']) db.unsavePlaylist(user, id);
        db.unsavePlaylist(user, localId);
      }
    });

    it('uses one pinned ordered Watch later playlist as the save-for-later source of truth', async () => {
      const user = `watch-later-${Date.now()}`;
      const firstId = 'watchLater1';
      const secondId = 'watchLater2';
      try {
        const playlist = await ensureWatchLaterPlaylist(db, user);
        assert.strictEqual(playlist.playlist_id, WATCH_LATER_PLAYLIST_ID);
        assert.strictEqual(playlist.title, 'Watch later');

        await addToWatchLater(db, user, {
          videoId: firstId, title: 'First', channelTitle: 'Channel', channelId: 'channel-1',
        });
        await addToWatchLater(db, user, {
          videoId: secondId, title: 'Second', channelTitle: 'Channel', channelId: 'channel-1',
        });
        await addToWatchLater(db, user, {
          videoId: firstId, title: 'First updated', channelTitle: 'Channel', channelId: 'channel-1',
        });

        assert.deepStrictEqual(await getWatchLaterVideoIds(db, user), [firstId, secondId]);
        const signals = await db.getExploreUserSignals(
          user, [firstId, secondId], ['channel-1'], 90,
        );
        assert.deepStrictEqual(signals.watchLaterVideoIdRows.sort(), [firstId, secondId].sort());
        const saved = db.getSavedPlaylist(user, WATCH_LATER_PLAYLIST_ID);
        assert.strictEqual(saved.item_count_text, '2 videos');
        assert.strictEqual(saved.thumbnail_video_id, firstId);
        assert.ok(!(await db.getSavedPlaylistsCursorPage(user, 20, null, 'next')).items
          .some(item => item.playlist_id === WATCH_LATER_PLAYLIST_ID));

        db.unsavePlaylist(user, WATCH_LATER_PLAYLIST_ID);
        assert.ok(db.getSavedPlaylist(user, WATCH_LATER_PLAYLIST_ID));

        await removeFromWatchLater(db, user, firstId);
        assert.deepStrictEqual(await getWatchLaterVideoIds(db, user), [secondId]);
        assert.strictEqual(db.getSavedPlaylist(user, WATCH_LATER_PLAYLIST_ID).item_count_text, '1 video');
      } finally {
        await removeFromWatchLater(db, user, firstId);
        await removeFromWatchLater(db, user, secondId);
      }
    });

    it('atomically replaces imported playlist snapshots in source order', async () => {
      const user = `playlist-import-${Date.now()}`;
      const playlistId = `local_import_${Date.now().toString(36)}`;
      try {
        await db.savePlaylist(user, playlistId, 'Imported', '', '', '', '0 videos', 'local');
        await db.replaceLocalPlaylistItems(user, playlistId, [
          { videoId: 'dQw4w9WgXcQ', title: 'First', channelTitle: 'One', channelId: 'UCone' },
          { videoId: '9bZkp7q19f0', title: 'Second', channelTitle: 'Two', channelId: 'UCtwo' },
        ]);
        await db.replaceLocalPlaylistItems(user, playlistId, [
          { videoId: '9bZkp7q19f0', title: 'Second updated', channelTitle: 'Two', channelId: 'UCtwo' },
        ]);
        await db.savePlaylist(user, playlistId, 'Imported updated', '', '', '9bZkp7q19f0', '1 video', 'imported');
        await db.replaceLocalPlaylistItems(user, playlistId, [
          { videoId: '9bZkp7q19f0', title: 'Second updated', channelTitle: 'Two', channelId: 'UCtwo' },
        ]);
        const items = await db.getLocalPlaylistItems(user, playlistId);
        assert.deepStrictEqual(items.map(item => [item.video_id, item.title, item.position]), [
          ['9bZkp7q19f0', 'Second updated', 1],
        ]);
        assert.strictEqual(
          (await db.getSavedPlaylists(user)).filter(item => item.playlist_id === playlistId).length,
          1,
        );
        assert.strictEqual((await db.getSavedPlaylist(user, playlistId)).playlist_type, 'imported');
      } finally {
        await db.unsavePlaylist(user, playlistId);
      }
    });
  });

  describe('getSubByChannel', () => {
    it('should find subscription by channel ID cross-table', () => {
      db.upsertSubscriptions(TEST_USER, [
        { channelId: TEST_CHANNEL, title: 'Sub Lookup', thumbnail: '', description: '' },
      ]);
      const sub = db.getSubByChannel(TEST_CHANNEL);
      assert.ok(sub);
      assert.strictEqual(sub.channelId, TEST_CHANNEL);
      assert.strictEqual(sub.title, 'Sub Lookup');
      // cleanup
      db.deleteSubscription(TEST_USER, TEST_CHANNEL);
    });

    it('should return null for unknown channel', () => {
      assert.strictEqual(db.getSubByChannel('UC_NOPE_CHANNEL_XXXXXXXXXXX'), null);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. LRU Map
// ---------------------------------------------------------------------------

describe('LRUMap', () => {
  it('should evict oldest entry when exceeding maxSize', () => {
    const lru = new LRUMap(3);
    lru.set('a', 1);
    lru.set('b', 2);
    lru.set('c', 3);
    lru.set('d', 4); // should evict 'a'
    assert.strictEqual(lru.has('a'), false);
    assert.strictEqual(lru.get('d'), 4);
    assert.strictEqual(lru.size, 3);
  });

  it('should promote entry on get (LRU ordering)', () => {
    const lru = new LRUMap(3);
    lru.set('a', 1);
    lru.set('b', 2);
    lru.set('c', 3);
    lru.get('a'); // touch 'a', so 'b' is now oldest
    lru.set('d', 4); // should evict 'b' (oldest untouched)
    assert.strictEqual(lru.has('a'), true);
    assert.strictEqual(lru.has('b'), false);
    assert.strictEqual(lru.has('d'), true);
  });

  it('should promote entry on set (replace)', () => {
    const lru = new LRUMap(3);
    lru.set('a', 1);
    lru.set('b', 2);
    lru.set('c', 3);
    lru.set('a', 10); // update 'a', 'b' becomes oldest
    lru.set('d', 4); // evicts 'b'
    assert.strictEqual(lru.has('b'), false);
    assert.strictEqual(lru.get('a'), 10);
  });

  it('should support delete', () => {
    const lru = new LRUMap(5);
    lru.set('x', 1);
    assert.strictEqual(lru.delete('x'), true);
    assert.strictEqual(lru.has('x'), false);
    assert.strictEqual(lru.size, 0);
  });

  it('should return undefined for missing key', () => {
    const lru = new LRUMap(5);
    assert.strictEqual(lru.get('missing'), undefined);
  });

  it('should support iteration', () => {
    const lru = new LRUMap(5);
    lru.set('a', 1);
    lru.set('b', 2);
    const entries = [...lru];
    assert.strictEqual(entries.length, 2);
    assert.deepStrictEqual(entries[0], ['a', 1]);
    assert.deepStrictEqual(entries[1], ['b', 2]);
  });

  it('should support keys(), values(), forEach()', () => {
    const lru = new LRUMap(5);
    lru.set('x', 10);
    lru.set('y', 20);
    assert.deepStrictEqual([...lru.keys()], ['x', 'y']);
    assert.deepStrictEqual([...lru.values()], [10, 20]);
    const collected = [];
    lru.forEach((v, k) => collected.push([k, v]));
    assert.strictEqual(collected.length, 2);
  });

  it('should support clear()', () => {
    const lru = new LRUMap(5);
    lru.set('a', 1);
    lru.set('b', 2);
    lru.clear();
    assert.strictEqual(lru.size, 0);
    assert.strictEqual(lru.has('a'), false);
  });
});

// ---------------------------------------------------------------------------
// 3. SharedLRUMap (without Redis)
// ---------------------------------------------------------------------------

describe('SharedLRUMap (no Redis)', () => {
  before(() => {
    // Ensure no Redis
    delete process.env.REDIS_URL;
  });

  it('should support sync get/set/delete like LRUMap', () => {
    const cache = new SharedLRUMap(10, 'test');
    cache.set('foo', { value: 42 });
    assert.deepStrictEqual(cache.get('foo'), { value: 42 });
    cache.delete('foo');
    assert.strictEqual(cache.get('foo'), undefined);
  });

  it('should return value from L1 via getAsync', async () => {
    const cache = new SharedLRUMap(10, 'test');
    cache.set('bar', { value: 99 });
    const result = await cache.getAsync('bar');
    assert.deepStrictEqual(result, { value: 99 });
  });

  it('should return undefined on getAsync miss (no Redis)', async () => {
    const cache = new SharedLRUMap(10, 'test');
    const result = await cache.getAsync('nonexistent');
    assert.strictEqual(result, undefined);
  });

  it('should evict like LRUMap', () => {
    const cache = new SharedLRUMap(2, 'test');
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    assert.strictEqual(cache.has('a'), false);
    assert.strictEqual(cache.get('c'), 3);
  });
});

describe('Shared task SSE', () => {
  it('returns fresh cached thumbnail view metadata as a one-shot stream', async () => {
    const videoId = 'THUMBVIEW01';
    await Promise.resolve(db.setVideoMetadata(
      videoId, 240, 'not_live', 123456, '2026-08-01T12:00:00Z', {
        title: 'Cached card title',
        channelTitle: 'Cached card channel',
        channelId: 'UCcachedCardChannel',
      },
    ));
    const app = express();
    const router = express.Router();
    mountBatchRoutes(router);
    app.use('/api/stream', router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const port = server.address().port;
      const res = await httpGet(port, `/api/stream/durations-live?ids=${videoId}`);
      assert.strictEqual(res.status, 200);
      assert.match(res.body, /"view_count":123456/);
      assert.match(res.body, /"view_count_known":true/);
      assert.match(res.body, /"published_at":"2026-08-01T12:00:00.000Z"/);
      assert.match(res.body, /"title":"Cached card title"/);
      assert.match(res.body, /"channel_title":"Cached card channel"/);
      assert.match(res.body, /"channel_id":"UCcachedCardChannel"/);
      assert.strictEqual((res.body.match(/event: done/g) || []).length, 1);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('emits one ready event and closes when refresh work is complete', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.session = { userId: `today-sse-${Date.now()}` };
      next();
    });
    app.use('/api/events', eventsRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const port = server.address().port;
      const res = await httpGet(port, '/api/events/subscription-feed');
      assert.strictEqual(res.status, 200);
      assert.match(res.headers['content-type'] || '', /text\/event-stream/);
      assert.match(res.headers['cache-control'] || '', /no-store/);
      assert.strictEqual(res.headers['x-accel-buffering'], 'no');
      assert.strictEqual((res.body.match(/event: ready/g) || []).length, 1);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('streams partial feed changes before the terminal ready event', async () => {
    const userId = `today-progress-sse-${Date.now()}`;
    await youtubeCache.feedRefreshState.setAsync(userId, {
      refreshing: true,
      expires: Date.now() + 60_000,
    });
    const app = express();
    app.use((req, _res, next) => {
      req.session = { userId };
      next();
    });
    app.use('/api/events', eventsRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const port = server.address().port;
      const response = httpGet(port, '/api/events/subscription-feed');
      // The state read sends `pending` after the listener is attached.
      await new Promise(resolve => setTimeout(resolve, 50));
      const topic = subscriptionFeedRefreshTopic(userId);
      await publishTaskEvent(topic, 'changed', { completed: 40, total: 537 });
      await youtubeCache.feedRefreshState.setAsync(userId, {
        refreshing: false,
        expires: Date.now() + 60_000,
      });
      await publishTaskEvent(topic, 'complete');

      const res = await response;
      assert.strictEqual(res.status, 200);
      assert.match(res.body, /event: pending/);
      assert.match(res.body, /event: changed\ndata: \{"completed":40,"total":537\}/);
      assert.strictEqual((res.body.match(/event: ready/g) || []).length, 1);
      assert.ok(res.body.indexOf('event: changed') < res.body.indexOf('event: ready'));
    } finally {
      await youtubeCache.feedRefreshState.deleteAsync(userId);
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('returns a stable thumbnail status once without starting a recurring stream', async () => {
    const videoId = 'STABLEVID01';
    await Promise.resolve(db.setDuration(videoId, 125, 'not_live'));
    const app = express();
    app.use((req, _res, next) => {
      req.session = { userId: `video-status-sse-${Date.now()}` };
      next();
    });
    app.use('/api/events', eventsRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const port = server.address().port;
      const res = await httpGet(port, `/api/events/video-status?ids=${videoId}`);
      assert.strictEqual(res.status, 200);
      assert.match(res.headers['content-type'] || '', /text\/event-stream/);
      assert.strictEqual((res.body.match(/event: status/g) || []).length, 1);
      assert.match(res.body, /"duration":125/);
      assert.match(res.body, /"liveStatus":"not_live"/);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('pushes a live thumbnail transition and closes after the terminal event', async () => {
    const videoId = 'EVENTLIVE01';
    await Promise.resolve(db.setDuration(videoId, 0, 'is_live'));
    await publishVideoStatus({ id: videoId, duration: 0, liveStatus: 'is_live' });
    const app = express();
    app.use((req, _res, next) => {
      req.session = { userId: `video-status-transition-${Date.now()}` };
      next();
    });
    app.use('/api/events', eventsRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const port = server.address().port;
      const response = httpGet(port, `/api/events/video-status?ids=${videoId}`);
      setTimeout(() => {
        void publishVideoStatus({ id: videoId, duration: 3600, liveStatus: 'was_live' });
      }, 50);
      const res = await response;
      assert.strictEqual(res.status, 200);
      assert.match(res.body, /"liveStatus":"is_live"/);
      assert.match(res.body, /"liveStatus":"was_live"/);
      assert.strictEqual((res.body.match(/event: status/g) || []).length, 2);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Auth tokens
// ---------------------------------------------------------------------------

describe('Auth tokens', () => {
  it('should create a token with a dot separator', () => {
    const token = createStreamToken(TEST_VIDEO);
    assert.ok(typeof token === 'string');
    assert.ok(token.includes('.'), 'Token should contain a dot separator');
    const parts = token.split('.');
    assert.strictEqual(parts.length, 2);
    // First part should be a numeric expiry timestamp
    assert.ok(!isNaN(parseInt(parts[0], 10)));
  });

  it('should validate a fresh token', () => {
    const token = createStreamToken(TEST_VIDEO);
    assert.strictEqual(validateStreamToken(TEST_VIDEO, token), true);
  });

  it('should reject token for wrong videoId', () => {
    const token = createStreamToken(TEST_VIDEO);
    assert.strictEqual(validateStreamToken('xxxxxxxxxxx', token), false);
  });

  it('should reject expired token', () => {
    // Create a token that looks valid but has an expiry in the past
    const expiry = Date.now() - 1000; // 1 second ago
    // We can't easily create a valid HMAC with the server secret,
    // but we can test that ANY token with a past expiry is rejected
    const fakeToken = expiry + '.abcdef1234567890';
    assert.strictEqual(validateStreamToken(TEST_VIDEO, fakeToken), false);
  });

  it('should reject malformed tokens', () => {
    assert.strictEqual(validateStreamToken(TEST_VIDEO, 'no-dot-here'), false);
    assert.strictEqual(validateStreamToken(TEST_VIDEO, ''), false);
    assert.strictEqual(validateStreamToken(TEST_VIDEO, '.'), false);
    assert.strictEqual(validateStreamToken(TEST_VIDEO, 'abc.'), false);
    assert.strictEqual(validateStreamToken(TEST_VIDEO, '9999999999999.a'), false);
  });

  it('keeps public share-media capabilities separate from stream authorization', () => {
    const shareToken = createShareVideoToken(TEST_VIDEO);
    const streamToken = createStreamToken(TEST_VIDEO);
    assert.strictEqual(validateShareVideoToken(TEST_VIDEO, shareToken), true);
    assert.strictEqual(validateStreamToken(TEST_VIDEO, shareToken), false);
    assert.strictEqual(validateShareVideoToken(TEST_VIDEO, streamToken), false);
    assert.strictEqual(validateShareVideoToken('xxxxxxxxxxx', shareToken), false);
  });

  it('should use timing-safe comparison (no early return on partial match)', () => {
    // Create a valid token, then tamper with one character of the signature
    const token = createStreamToken(TEST_VIDEO);
    const [expiry, sig] = token.split('.');
    // Flip one character in the signature
    const tampered =
      sig[0] === 'a'
        ? 'b' + sig.slice(1)
        : 'a' + sig.slice(1);
    const tamperedToken = expiry + '.' + tampered;
    // Must still be 16 chars for timingSafeEqual to not throw
    assert.strictEqual(tamperedToken.split('.')[1].length, sig.length);
    assert.strictEqual(validateStreamToken(TEST_VIDEO, tamperedToken), false);
  });
});

describe('Cloudflare Access production boundary', () => {
  it('cryptographically verifies the Access issuer and application audience', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const publicJwk = await exportJWK(publicKey);
    publicJwk.kid = 'access-test-key';
    const verifier = createCloudflareAccessVerifier({
      teamDomain: 'test-team.cloudflareaccess.com',
      audience: 'test-application-audience',
      keyResolver: createLocalJWKSet({ keys: [publicJwk] }),
    });
    const token = await new SignJWT({ email: 'person@example.com' })
      .setProtectedHeader({ alg: 'RS256', kid: publicJwk.kid })
      .setIssuer('https://test-team.cloudflareaccess.com')
      .setAudience('test-application-audience')
      .setSubject('stable-access-subject')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    const identity = await verifier(token);
    assert.strictEqual(identity.subject, 'stable-access-subject');
    assert.strictEqual(identity.email, 'person@example.com');

    const wrongAudience = await new SignJWT({ email: 'person@example.com' })
      .setProtectedHeader({ alg: 'RS256', kid: publicJwk.kid })
      .setIssuer('https://test-team.cloudflareaccess.com')
      .setAudience('different-application')
      .setSubject('stable-access-subject')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    await assert.rejects(() => verifier(wrongAudience));
  });

  it('keeps private routes fail-closed while mapping verified identity into the app session', async () => {
    const identity = {
      subject: 'stable-access-subject',
      email: 'person@example.com',
      issuer: 'https://test-team.cloudflareaccess.com',
      audience: 'test-application-audience',
    };
    const app = express();
    app.use(createCloudflareAccessBoundary({
      enabled: true,
      verifier: async token => {
        if (token !== 'valid-assertion') throw new Error('invalid');
        return identity;
      },
    }));
    app.use(session({ secret: 'cloudflare-access-test-secret', resave: false, saveUninitialized: false }));
    app.use(bindCloudflareAccessSession({ enabled: true }));
    app.get('/watch', (req, res) => res.json({ userId: req.session.userId || null }));
    app.get('/private', (req, res) => res.json({ userId: req.session.userId || null }));
    app.post('/watch', (_req, res) => res.status(204).end());
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const port = server.address().port;
      const publicWatch = await httpGet(port, '/watch');
      assert.strictEqual(publicWatch.status, 200);
      assert.strictEqual(JSON.parse(publicWatch.body).userId, null);
      const cookieAuthenticatedWatch = await httpGet(port, '/watch', {
        Cookie: 'CF_Authorization=valid-assertion',
      });
      assert.strictEqual(cookieAuthenticatedWatch.status, 200);
      assert.strictEqual(
        JSON.parse(cookieAuthenticatedWatch.body).userId,
        accessUserId(identity),
      );
      assert.strictEqual((await httpGet(port, '/private')).status, 403);
      assert.strictEqual((await httpGet(port, '/private', {
        'Cf-Access-Jwt-Assertion': 'invalid-assertion',
      })).status, 403);
      assert.strictEqual((await httpRequest(port, 'POST', '/watch')).status, 403);

      const privateResponse = await httpGet(port, '/private', {
        'Cf-Access-Jwt-Assertion': 'valid-assertion',
      });
      assert.strictEqual(privateResponse.status, 200);
      assert.strictEqual(JSON.parse(privateResponse.body).userId, accessUserId(identity));
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe('Public share media', () => {
  it('selects a bounded H.264/AAC MP4 instead of incompatible higher formats', () => {
    const formats = [
      { format_id: 'webm', url: 'https://media.test/webm', protocol: 'https', ext: 'webm', vcodec: 'vp9', acodec: 'opus', height: 2160 },
      { format_id: 'av1', url: 'https://media.test/av1', protocol: 'https', ext: 'mp4', vcodec: 'av01.0.08M.08', acodec: 'mp4a.40.2', height: 1080 },
      { format_id: 'h264-1080', url: 'https://media.test/1080', protocol: 'https', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'mp4a.40.2', height: 1080 },
      { format_id: 'h264-720', url: 'https://media.test/720', protocol: 'https', ext: 'mp4', vcodec: 'avc1.4d401f', acodec: 'mp4a.40.2', height: 720 },
      { format_id: 'h264-360', url: 'https://media.test/360', protocol: 'https', ext: 'mp4', vcodec: 'h264', acodec: 'aac', height: 360 },
    ];
    assert.strictEqual(
      selectProgressiveFormat(formats, { strictCompatibility: true })?.format_id,
      'h264-720',
    );
    assert.strictEqual(
      selectProgressiveFormat(formats.slice(0, 2), { strictCompatibility: true }),
      null,
    );
  });

  it('serves authorized MP4 byte ranges without granting broader stream access', async () => {
    setPlayerFixtureEnabledForTest(true);
    const app = express();
    app.use('/share', shareMediaRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
      const port = server.address().port;
      const token = createShareVideoToken('PLAYERTEST1');
      const response = await httpGet(
        port,
        `/share/PLAYERTEST1/video.mp4?token=${token}`,
        { Range: 'bytes=0-31' },
      );
      assert.strictEqual(response.status, 206);
      assert.match(response.headers['content-type'] || '', /^video\/mp4/);
      assert.strictEqual(response.headers['accept-ranges'], 'bytes');
      assert.match(response.headers['content-range'] || '', /^bytes 0-31\/\d+$/);
      assert.strictEqual(Buffer.byteLength(response.body, 'latin1'), 32);
    } finally {
      await new Promise(resolve => server.close(resolve));
      setPlayerFixtureEnabledForTest(null);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Rate limiter (via HTTP)
// ---------------------------------------------------------------------------

describe('Rate limiter', () => {
  const TEST_PORT = 13579;
  let child;

  before(async () => {
    // Fork the server as a child process
    child = fork(path.join(import.meta.dirname, '..', 'server.js'), [], {
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        SESSION_SECRET: 'test-secret-rate',
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    // Wait for server to be ready
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server start timeout')), 10000);
      child.stdout.on('data', (data) => {
        if (data.toString().includes('my-youtube running')) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      child.on('exit', (code) => {
        if (code) {
          clearTimeout(timeout);
          reject(new Error(`Server exited with code ${code}`));
        }
      });
    });
  });

  after(async () => stopChild(child));

  it('should allow initial requests and eventually return 429', async () => {
    // The rate limiter starts with 60 tokens (RATE_BURST)
    // Each request consumes 1 token. Replenishment is 8/sec.
    // Send 70 rapid requests — some should succeed, last ones should 429.
    const results = [];
    for (let i = 0; i < 70; i++) {
      const res = await httpGet(TEST_PORT, '/favicon.ico');
      results.push(res.status);
    }

    const successes = results.filter((s) => s === 204);
    const rateLimited = results.filter((s) => s === 429);

    assert.ok(successes.length > 0, 'Some requests should succeed');
    assert.ok(rateLimited.length > 0, `Should get 429s after burst exhausted (got ${successes.length} successes out of 70)`);
  });
});

// ---------------------------------------------------------------------------
// 6. Storage abstraction (local filesystem)
// ---------------------------------------------------------------------------

describe('Storage abstraction (local filesystem)', () => {
  const testKey = '__test_integration_storage_file.bin';
  const testData = Buffer.from('Hello storage integration test');

  before(() => {
    // Ensure local filesystem mode (no S3)
    delete process.env.STORAGE_URL;
  });

  after(async () => {
    // Cleanup
    await del(testKey);
  });

  it('should write a buffer and stat it', async () => {
    await putBuffer(testKey, testData);
    const info = await stat(testKey);
    assert.strictEqual(info.exists, true);
    assert.strictEqual(info.size, testData.length);
  });

  it('should read back via getStream', async () => {
    const stream = await getStream(testKey);
    assert.ok(stream, 'getStream should return a readable stream');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const result = Buffer.concat(chunks);
    assert.deepStrictEqual(result, testData);
  });

  it('should delete the file', async () => {
    await del(testKey);
    const info = await stat(testKey);
    assert.strictEqual(info.exists, false);
  });

  it('should return null for getStream on missing key', async () => {
    const stream = await getStream('__nonexistent_key_12345.bin');
    assert.strictEqual(stream, null);
  });

  it('should return { exists: false } for stat on missing key', async () => {
    const info = await stat('__nonexistent_key_12345.bin');
    assert.strictEqual(info.exists, false);
    assert.strictEqual(info.size, 0);
  });
});

// ---------------------------------------------------------------------------
// 7. Segment cache (without Redis)
// ---------------------------------------------------------------------------

describe('Segment cache (no Redis)', () => {
  before(() => {
    delete process.env.REDIS_URL;
  });

  it('should return null from getSegment when no Redis', async () => {
    const result = await getSegment('vid123', '140', 'bytes=0-1000');
    assert.strictEqual(result, null);
  });

  it('should not throw from putSegment when no Redis', async () => {
    // Should silently do nothing
    await assert.doesNotReject(async () => {
      await putSegment('vid123', '140', 'bytes=0-1000', Buffer.alloc(100), {
        contentType: 'video/mp4',
        contentRange: 'bytes 0-99/1000',
        status: 200,
      });
    });
  });
});

// ---------------------------------------------------------------------------
// 8. Extraction queue (without Redis)
// ---------------------------------------------------------------------------

describe('Extraction queue (no Redis)', () => {
  before(() => {
    delete process.env.REDIS_URL;
  });

  it('should report hasQueue() === false without REDIS_URL', () => {
    assert.strictEqual(hasQueue(), false);
  });

  it('should return null from enqueueExtraction without queue', async () => {
    const result = await enqueueExtraction('someVideoId', 5000);
    assert.strictEqual(result, null);
  });
});

// ---------------------------------------------------------------------------
// 9. WebSocket status (without server)
// ---------------------------------------------------------------------------

describe('WebSocket status (no server)', () => {
  it('should report isAvailable() === false before attach', () => {
    // ws-status may already be attached by server.js in the rate-limiter fork,
    // but in THIS process no server was created, so wss should be null
    // Actually server.js was required for db tests, which calls attach...
    // Use a fresh module check — since server.js was not required in this process,
    // ws-status should not have been attached.
    // Note: import('../lib/ws-status') returns the singleton. If server.js was required
    // earlier in another describe, wss could be set. But we only required db.js, not server.js.
    assert.strictEqual(isAvailable(), false);
  });
});

// ---------------------------------------------------------------------------
// 10. HTTP endpoint smoke tests
// ---------------------------------------------------------------------------

// Use the actual isolated guest identity when seeding request fixtures.
function sessionUser(cookie) {
  const sid = decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0];
  const sessions = new Database(path.join(process.env.APP_ROOT || path.join(import.meta.dirname, '..'), 'data', 'sessions.db'), { readonly: true });
  try {
    const id = JSON.parse(sessions.prepare('SELECT data FROM sessions WHERE sid = ?').get(sid).data).userId;
    assert.match(id, /^guest:/);
    return id;
  } finally {
    sessions.close();
  }
}

describe('HTTP endpoint smoke tests', () => {
  const TEST_PORT = 13580;
  let child;

  before(async () => {
    child = fork(path.join(import.meta.dirname, '..', 'server.js'), [], {
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        SESSION_SECRET: 'test-secret-http',
        NODE_ENV: 'test',
        TRUST_PROXY_HOPS: '1',
        EXTRACTION_DEADLINE_MS: '90000',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server start timeout')), 10000);
      child.stdout.on('data', (data) => {
        if (data.toString().includes('my-youtube running')) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      child.on('exit', (code) => {
        if (code) {
          clearTimeout(timeout);
          reject(new Error(`Server exited with code ${code}`));
        }
      });
    });
  });

  after(async () => stopChild(child));

  it('GET /favicon.ico should return 204', async () => {
    const res = await httpGet(TEST_PORT, '/favicon.ico');
    assert.strictEqual(res.status, 204);
  });

  it('GET /metrics should expose bounded Prometheus performance series', async () => {
    const res = await httpGet(TEST_PORT, '/metrics');
    assert.strictEqual(res.status, 200);
    assert.match(res.headers['content-type'] || '', /text\/plain/);
    assert.strictEqual(res.headers['cache-control'], 'no-store');
    assert.match(res.body, /process_uptime_seconds/);
    assert.match(res.body, /http_request_duration_ms/);
  });

  it('GET /metrics should reject a public client forwarded by the local reverse proxy', async () => {
    const res = await httpGet(TEST_PORT, '/metrics', { 'X-Forwarded-For': '203.0.113.5' });
    assert.strictEqual(res.status, 404);
  });

  it('records bounded stream completion, first-byte, byte, and duration telemetry', async () => {
    const streamRes = await httpGet(TEST_PORT, `/api/stream/${TEST_VIDEO}/progressive`);
    assert.strictEqual(streamRes.status, 401);
    // Metrics snapshots are intentionally cached to keep scrape cost bounded.
    await new Promise(resolve => setTimeout(resolve, 1100));
    const metrics = await httpGet(TEST_PORT, '/metrics');
    assert.match(metrics.body, /stream_responses_total\{operation="progressive",result="complete",status="4xx"\}/);
    assert.match(metrics.body, /stream_response_first_byte_seconds_count\{operation="progressive"\}/);
    assert.match(metrics.body, /stream_response_bytes_total\{operation="progressive",result="complete"\}/);
    assert.match(metrics.body, /stream_response_duration_seconds_count\{operation="progressive",result="complete",status="4xx"\}/);
  });

  it('GET /native-player-engine.min.js should cache the versioned player runtime immutably', async () => {
    const stale = await httpGet(TEST_PORT, '/native-player-engine.min.js?v=contenthash');
    assert.strictEqual(stale.status, 307);
    assert.match(stale.headers.location || '', /^\/assets\/[0-9a-f]{16}\/native-player-engine\.min\.js$/);
    const res = await httpGet(TEST_PORT, stale.headers.location);
    assert.strictEqual(res.status, 200);
    assert.match(res.headers['cache-control'] || '', /immutable/);
  });

  it('GET /native-player-engine.min.js should serve its precompressed Brotli build', async () => {
    const stale = await httpGet(TEST_PORT, '/native-player-engine.min.js?v=contenthash');
    assert.strictEqual(stale.status, 307);
    const res = await httpGet(TEST_PORT, stale.headers.location, {
      'Accept-Encoding': 'br, gzip',
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['content-encoding'], 'br');
    assert.match(res.headers.vary || '', /Accept-Encoding/i);
    assert.match(res.headers['cache-control'] || '', /immutable/);
  });

  it('does not serve current runtime bytes under another release digest', async () => {
    const res = await httpGet(TEST_PORT, '/assets/0000000000000000/native-player-engine.min.js');
    assert.strictEqual(res.status, 404);
    assert.strictEqual(res.headers['x-runtime-asset-generation'], 'unavailable');
    assert.strictEqual(res.headers['cache-control'], 'no-store');
  });

  it('GET /player-page.min.js should cache the versioned page runtime immutably', async () => {
    const stale = await httpGet(TEST_PORT, '/player-page.min.js?v=contenthash');
    assert.strictEqual(stale.status, 307);
    assert.match(stale.headers.location || '', /^\/assets\/[0-9a-f]{16}\/player-page\.min\.js$/);
    const res = await httpGet(TEST_PORT, stale.headers.location);
    assert.strictEqual(res.status, 200);
    assert.match(res.headers['cache-control'] || '', /immutable/);
    assert.match(res.body, /player-bootstrap/);
    assert.match(res.body, /JSON\.parse/);
  });

  it('GET /player-telemetry.min.js should serve the optional feature chunk immutably', async () => {
    const stale = await httpGet(TEST_PORT, '/player-telemetry.min.js?v=contenthash');
    assert.strictEqual(stale.status, 307);
    const res = await httpGet(TEST_PORT, stale.headers.location);
    assert.strictEqual(res.status, 200);
    assert.match(res.headers['cache-control'] || '', /immutable/);
    assert.match(res.body, /PlayerTelemetry/);
  });

  it('GET /live-chat-worker.js should serve the parser worker as a versioned compressed asset', async () => {
    const stale = await httpGet(TEST_PORT, '/live-chat-worker.js?v=contenthash');
    assert.strictEqual(stale.status, 307);
    const res = await httpGet(TEST_PORT, stale.headers.location, {
      'Accept-Encoding': 'br, gzip',
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['content-encoding'], 'br');
    assert.match(res.headers['cache-control'] || '', /immutable/);
  });

  it('GET /auth/login should return 200', async () => {
    const res = await httpGet(TEST_PORT, '/auth/login');
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.length > 0, 'Should have response body');
  });

  it('redirects a browser with a stale session to login and resumes its watch URL', async () => {
    const wanted = `/watch?v=${TEST_VIDEO}&t=37`;
    const staleCookie = 'connect.sid=s%3Astale-session.invalid-signature';
    const redirect = await httpGet(TEST_PORT, wanted, {
      Cookie: staleCookie,
      'User-Agent': 'Mozilla/5.0 AppleWebKit/537.36 Chrome/126 Safari/537.36',
    });
    const loginPath = '/auth/login?returnTo=' + encodeURIComponent(wanted);
    assert.strictEqual(redirect.status, 302);
    assert.strictEqual(redirect.headers.location, loginPath);
    assert.match(redirect.headers['cache-control'] || '', /no-store/);

    const loginPage = await httpGet(TEST_PORT, loginPath, { Cookie: staleCookie });
    assert.strictEqual(loginPage.status, 200);
    assert.ok(loginPage.body.includes(
      `action="/auth/free?returnTo=${encodeURIComponent(wanted)}"`,
    ));

    const login = await httpRequest(TEST_PORT, 'POST', `/auth/free?returnTo=${encodeURIComponent(wanted)}`, undefined, {
      Cookie: staleCookie,
    });
    assert.strictEqual(login.status, 303);
    assert.strictEqual(login.headers.location, wanted);
    const cookie = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'].map(value => value.split(';')[0]).join('; ')
      : '';
    assert.ok(cookie, 'Expected a regenerated auth session cookie');

    const resumed = await httpGetUntil(
      TEST_PORT,
      login.headers.location,
      body => /<main[^>]*class="[^"]*player-page/.test(body),
      { Cookie: cookie },
    );
    assert.strictEqual(resumed.status, 200);
    assert.match(resumed.body, /<main[^>]*class="[^"]*player-page/);
  });

  it('rejects external post-login return URLs', async () => {
    const external = await httpRequest(
      TEST_PORT,
      'POST',
      '/auth/free?returnTo=' + encodeURIComponent('https://evil.example/watch?v=' + TEST_VIDEO),
    );
    assert.strictEqual(external.status, 303);
    assert.strictEqual(external.headers.location, '/');
  });

  it('serves crawler-readable video metadata without exposing authenticated watch state', async () => {
    const res = await httpGet(TEST_PORT, `/watch?v=${TEST_VIDEO}`, {
      'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
    });
    assert.strictEqual(res.status, 200);
    assert.match(res.body, /property="og:type" content="video\.other"/);
    assert.match(res.body, new RegExp(`property="og:video" content="http://localhost:${TEST_PORT}/share/${TEST_VIDEO}/video\\.mp4\\?token=\\d+\\.[a-f0-9]{16}"`));
    assert.match(res.body, /property="og:video:type" content="video\/mp4"/);
    assert.match(res.body, new RegExp(`name="twitter:player:stream" content="http://localhost:${TEST_PORT}/share/${TEST_VIDEO}/video\\.mp4\\?token=\\d+\\.[a-f0-9]{16}"`));
    assert.match(res.body, /type="application\/json\+oembed"/);
    assert.doesNotMatch(res.body, /__playerBootstrap|watch-time|currentRating/);
    assert.match(res.headers['cache-control'] || '', /no-store/);
    assert.match(res.headers['content-security-policy'] || '', /frame-src 'none'/);
  });

  it('rejects missing and cross-scope share media authorization', async () => {
    const missing = await httpGet(TEST_PORT, `/share/${TEST_VIDEO}/video.mp4`);
    assert.strictEqual(missing.status, 401);
    const streamToken = createStreamToken(TEST_VIDEO);
    const crossScope = await httpGet(TEST_PORT, `/share/${TEST_VIDEO}/video.mp4?token=${streamToken}`);
    assert.strictEqual(crossScope.status, 401);
  });

  it('serves a signed Discord-frameable player without granting stream authorization', async () => {
    const metadata = await httpGet(TEST_PORT, `/watch?v=${TEST_VIDEO}`, {
      'User-Agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
    });
    const tokenMatch = metadata.body.match(new RegExp(
      `/share/${TEST_VIDEO}/player\\?token=(\\d+\\.[a-f0-9]{16})`,
    ));
    assert.ok(tokenMatch, 'Watch metadata should publish a scoped player capability');
    const shareToken = tokenMatch[1];
    const player = await httpGet(
      TEST_PORT,
      `/share/${TEST_VIDEO}/player?token=${shareToken}`,
    );
    assert.strictEqual(player.status, 200);
    assert.strictEqual(player.headers['x-frame-options'], undefined);
    assert.match(player.headers['content-security-policy'] || '', /frame-ancestors 'self' https:\/\/discord\.com/);
    assert.match(player.body, new RegExp(`/share/${TEST_VIDEO}/video\\.mp4\\?token=${shareToken.replace('.', '\\.')}"`));
    assert.doesNotMatch(player.body, /data-stream-token|data-token-url|native-player-engine/);

    const invalidPlayer = await httpGet(TEST_PORT, `/share/${TEST_VIDEO}/player?token=invalid`);
    assert.strictEqual(invalidPlayer.status, 401);
    assert.strictEqual((await httpGet(TEST_PORT, `/embed/${TEST_VIDEO}`)).status, 302);
    assert.strictEqual((await httpGet(TEST_PORT, `/embed/${TEST_VIDEO}/token`)).status, 302);
  });

  it('publishes a standards-shaped oEmbed response for shared watch URLs', async () => {
    const sharedUrl = encodeURIComponent(`http://localhost:${TEST_PORT}/watch?v=${TEST_VIDEO}`);
    const res = await httpGet(TEST_PORT, `/oembed?url=${sharedUrl}&format=json`);
    assert.strictEqual(res.status, 200);
    const payload = JSON.parse(res.body);
    assert.strictEqual(payload.type, 'video');
    assert.strictEqual(payload.version, '1.0');
    assert.match(payload.html, new RegExp(`src="http://localhost:${TEST_PORT}/share/${TEST_VIDEO}/player\\?token=\\d+\\.[a-f0-9]{16}"`));
    assert.match(payload.thumbnail_url, new RegExp(`^http://localhost:${TEST_PORT}/share/${TEST_VIDEO}/poster\\.jpg\\?token=\\d+\\.[a-f0-9]{16}$`));
  });

  it('GET / without session should redirect to /auth/login', async () => {
    const res = await httpGet(TEST_PORT, '/');
    // Express redirects typically return 302
    assert.ok(
      res.status === 302 || res.status === 301 || res.status === 303,
      `Expected redirect, got ${res.status}`
    );
    assert.ok(
      res.headers.location && res.headers.location.includes('/auth/login'),
      'Should redirect to /auth/login'
    );
  });

  it('POST /auth/free should redirect to / (creates session)', async () => {
    const res = await httpRequest(TEST_PORT, 'POST', '/auth/free');
    assert.ok(
      res.status === 302 || res.status === 301 || res.status === 303,
      `Expected redirect, got ${res.status}`
    );
    assert.ok(
      res.headers.location === '/' || res.headers.location === './',
      `Expected redirect to /, got ${res.headers.location}`
    );
  });

  it('persists the authenticated playback queue independently of watch URLs', async () => {
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free');
    const cookie = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'].map(value => value.split(';')[0]).join('; ')
      : '';
    assert.ok(cookie, 'Expected auth cookie from /auth/free');

    const seeded = await httpRequest(TEST_PORT, 'POST', '/watch/queue', {
      action: 'replace',
      source: 'today',
      currentVideoId: 'QUEUEITEM01',
      items: [
        { videoId: 'QUEUEITEM01', title: 'Current' },
        { videoId: 'QUEUEITEM02', title: 'Next' },
        { videoId: 'QUEUEITEM03', title: 'After next' },
      ],
    }, { Cookie: cookie });
    assert.strictEqual(seeded.status, 200);
    assert.deepStrictEqual(
      JSON.parse(seeded.body).items.map(item => item.videoId),
      ['QUEUEITEM01', 'QUEUEITEM02', 'QUEUEITEM03'],
    );

    const reordered = await httpRequest(TEST_PORT, 'POST', '/watch/queue', {
      action: 'reorder',
      currentVideoId: 'QUEUEITEM01',
      videoIds: ['QUEUEITEM03', 'QUEUEITEM02'],
    }, { Cookie: cookie });
    assert.strictEqual(reordered.status, 200);
    assert.deepStrictEqual(
      JSON.parse(reordered.body).items.map(item => item.videoId),
      ['QUEUEITEM01', 'QUEUEITEM03', 'QUEUEITEM02'],
    );

    const removed = await httpRequest(TEST_PORT, 'POST', '/watch/queue', {
      action: 'remove',
      currentVideoId: 'QUEUEITEM01',
      videoId: 'QUEUEITEM02',
    }, { Cookie: cookie });
    assert.strictEqual(removed.status, 200);
    assert.deepStrictEqual(
      JSON.parse(removed.body).items.map(item => item.videoId),
      ['QUEUEITEM01', 'QUEUEITEM03'],
    );
  });

  it('persists and clears automatic suggestions without treating explicit queue entries as suggestions', async () => {
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free');
    const cookie = login.headers['set-cookie']?.map(value => value.split(';')[0]).join('; ');
    assert.ok(cookie);
    const headers = { Cookie: cookie };
    const currentVideoId = 'QUEUEITEM01';
    const send = (action, fields) => httpRequest(TEST_PORT, 'POST', '/watch/queue', { action, currentVideoId, ...fields }, headers);
    const item = { videoId: 'QUEUEITEM02', title: 'Suggested video' };

    const set = await send('set-next', { item });
    assert.equal(set.status, 200);
    assert.equal(JSON.parse(set.body).items[1].automatic, true);
    const restored = await httpGet(TEST_PORT, `/watch/queue?v=${currentVideoId}`, headers);
    assert.equal(JSON.parse(restored.body).items[1].automatic, true);
    const withdrawn = await send('set-next', { item: null });
    assert.equal(withdrawn.status, 200);
    assert.deepEqual(JSON.parse(withdrawn.body).items.map(entry => entry.videoId), [currentVideoId]);

    assert.equal((await send('replace', { source: 'today', items: [{ videoId: currentVideoId }, item] })).status, 200);
    const explicit = await send('set-next', { item: null });
    assert.deepEqual(JSON.parse(explicit.body).items.map(entry => entry.videoId), [currentVideoId, item.videoId]);
  });

  it('preserves the queue while browsing and carries playlist edits into the next video', async () => {
    const client = { 'X-Forwarded-For': '192.0.2.10' };
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free', undefined, client);
    const cookie = login.headers['set-cookie']?.map(value => value.split(';')[0]).join('; ');
    assert.ok(cookie);
    const headers = { ...client, Cookie: cookie };
    const userId = sessionUser(cookie);
    const channelId = 'UCPlaybackQueueBrowseTest';
    const playlistId = 'local_queue_browse_test';
    const publishedAt = new Date().toISOString();
    const feedIds = ['TODAYITEM01', 'TODAYITEM02', 'TODAYITEM03', 'TODAYITEM04'];
    const selectedIds = feedIds.slice(1);
    const cursor = Buffer.from(JSON.stringify({
      publishedAt, videoId: feedIds[0], direction: 'older',
    })).toString('base64url');
    const manualIds = ['QUEUEITEM01', 'QUEUEITEM02'];
    const getQueue = async currentVideoId => {
      const response = await httpGet(TEST_PORT, `/watch/queue?v=${currentVideoId}`, headers);
      assert.equal(response.status, 200);
      return JSON.parse(response.body);
    };
    const assertQueue = async (source, ids) => {
      const queue = await getQueue(ids[0]);
      assert.equal(queue.source, source);
      assert.deepEqual(queue.items.map(item => item.videoId), ids);
    };

    try {
      await db.upsertSubscriptions(userId, [{ channelId, title: 'Queue browse test', thumbnail: '', description: '' }]);
      await db.setRssCache(channelId, {
        channelTitle: 'Queue browse test',
        items: feedIds.map((videoId, i) => ({ videoId, channelId, title: `Feed item ${i + 1}`, publishedAt })),
      });
      await db.savePlaylist(userId, playlistId, 'Queue test playlist', '', '', '', '3 videos', 'local');
      const playlistIds = selectedIds.slice().reverse();
      await db.replaceLocalPlaylistItems(userId, playlistId,
        playlistIds.map(videoId => ({ videoId, title: videoId, channelTitle: '', channelId })));
      const seeded = await httpRequest(TEST_PORT, 'POST', '/watch/queue', {
        action: 'replace',
        currentVideoId: manualIds[0],
        items: manualIds.map(videoId => ({ videoId })),
      }, headers);
      assert.equal(seeded.status, 200);

      const today = await httpGet(TEST_PORT, `/?cursor=${cursor}`, headers);
      const playlist = await httpGet(TEST_PORT, `/playlist?list=${playlistId}`, headers);
      assert.equal(today.status, 200);
      assert.equal(playlist.status, 200);
      await assertQueue('recommended', manualIds);

      const todayHref = `/watch?v=${selectedIds[0]}&todayCursor=${cursor}`;
      const playlistHref = `/watch?v=${playlistIds[0]}&list=${playlistId}&index=1`;
      assert.ok(today.body.includes(todayHref.replaceAll('&', '&amp;')));
      assert.ok(playlist.body.includes(playlistHref));
      assert.equal((await httpGet(TEST_PORT, todayHref, headers)).status, 200);
      await assertQueue('today', selectedIds);
      assert.equal((await httpGet(TEST_PORT, playlistHref, headers)).status, 200);
      await assertQueue('playlist', playlistIds);

      const [current, next, removed] = playlistIds;
      const removal = await httpRequest(TEST_PORT, 'POST', '/watch/queue', {
        action: 'remove', currentVideoId: current, videoId: removed,
      }, headers);
      assert.equal(removal.status, 200);
      const advanced = await httpGet(TEST_PORT, `/watch?v=${next}&list=${playlistId}&index=2`, headers);
      assert.equal(advanced.status, 200);
      const queue = await getQueue(next);
      assert.deepEqual(queue.items.map(item => item.videoId), [current, next]);
      assert.equal(queue.currentIndex, 1);
      assert.equal(queue.playlistId, playlistId);
      const deferred = await httpRequest(TEST_PORT, 'POST', '/watch/queue', {
        action: 'replace', source: 'playlist', playlistId, currentVideoId: next,
        items: playlistIds.map(videoId => ({ videoId })),
      }, headers);
      assert.equal(deferred.status, 200);
      assert.deepEqual(JSON.parse(deferred.body).items.map(item => item.videoId), [current, next]);
    } finally {
      await db.deleteSubscription(userId, channelId);
      await db.unsavePlaylist(userId, playlistId);
    }
  });

  it('rejects edits from old playback attempts and extends a long edited playlist', async () => {
    const client = { 'X-Forwarded-For': '192.0.2.11' };
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free', undefined, client);
    const cookie = login.headers['set-cookie']?.map(value => value.split(';')[0]).join('; ');
    assert.ok(cookie);
    const headers = { ...client, Cookie: cookie };
    const userId = sessionUser(cookie);
    const playlistId = 'local_queue_page_test';
    const items = Array.from({ length: 60 }, (_, index) => ({
      videoId: `QUEUE${String(index + 1).padStart(6, '0')}`,
      title: `Queue item ${index + 1}`, channelTitle: '', channelId: '',
    }));
    const watch = async index => {
      const response = await httpGet(TEST_PORT,
        `/watch?v=${items[index - 1].videoId}&list=${playlistId}&index=${index}`, headers);
      assert.equal(response.status, 200);
      const bootstrap = response.body.match(/<template id="player-bootstrap">([\s\S]*?)<\/template>/);
      assert.ok(bootstrap);
      return JSON.parse(bootstrap[1]);
    };
    const edit = (action, playback, fields = {}) => httpRequest(TEST_PORT, 'POST', '/watch/queue', {
      action, currentVideoId: playback.videoId, playbackAttemptId: playback.playbackAttemptId, ...fields,
    }, headers);

    try {
      await db.savePlaylist(userId, playlistId, 'Long playback queue', '', '', '', '60 videos', 'local');
      await db.replaceLocalPlaylistItems(userId, playlistId, items);
      const older = await watch(1);
      const active = await watch(1);
      assert.equal(active.playbackQueue.playlistLoadedThrough, 50);
      assert.notEqual(older.playbackAttemptId, active.playbackAttemptId);
      assert.equal((await edit('clear', older)).status, 409);

      assert.equal((await edit('remove', active, { videoId: items[1].videoId })).status, 200);
      const boundary = await watch(50);
      assert.equal((await edit('clear', active)).status, 409);
      const queue = boundary.playbackQueue;
      assert.equal(queue.playlistLoadedThrough, 60);
      assert.equal(queue.items.some(item => item.videoId === items[1].videoId), false);
      assert.deepEqual(queue.items.slice(queue.currentIndex + 1).map(item => item.videoId),
        items.slice(50).map(item => item.videoId));

      assert.equal((await edit('clear', boundary)).status, 200);
      const reopened = await watch(50);
      assert.deepEqual(reopened.playbackQueue.items.map(item => item.videoId), [boundary.videoId]);
      assert.equal(reopened.playbackQueue.playlistLoadedThrough, null);
    } finally {
      await db.unsavePlaylist(userId, playlistId);
    }
  });

  it('pins Watch later in Playlists and keeps /queue as a compatibility redirect', async () => {
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free');
    const cookie = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'].map(value => value.split(';')[0]).join('; ')
      : '';
    assert.ok(cookie, 'Expected auth cookie from /auth/free');

    const legacy = await httpGet(TEST_PORT, '/queue', { Cookie: cookie });
    assert.strictEqual(legacy.status, 308);
    assert.strictEqual(legacy.headers.location, '/playlist?list=local_watch_later');

    const playlists = await httpGet(TEST_PORT, '/playlists', { Cookie: cookie });
    assert.strictEqual(playlists.status, 200);
    assert.match(playlists.body, /Watch later/);
    assert.match(playlists.body, /list=local_watch_later/);
    assert.doesNotMatch(playlists.body, />Queue<\/a>/);
  });

  it('serves the event-driven subscription activity surface without a Google account', async () => {
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free');
    const cookie = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'].map(value => value.split(';')[0]).join('; ')
      : '';
    const activity = await httpGet(TEST_PORT, '/activity', { Cookie: cookie });
    assert.strictEqual(activity.status, 200);
    assert.match(activity.body, /Subscription Activity/);
    assert.match(activity.body, /href="\/activity" class="active"/);
    assert.doesNotMatch(activity.body, /updating/i);
  });

  it('GET /watch shell should default to native player without eager Shaka', async () => {
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free');
    const cookie = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'].map((value) => value.split(';')[0]).join('; ')
      : '';
    assert.ok(cookie, 'Expected auth cookie from /auth/free');

    const res = await httpGetUntil(
      TEST_PORT,
      `/watch?v=${TEST_VIDEO}`,
      (body) => /\/assets\/[a-f0-9]{16}\/player-page\.min\.js/.test(body)
        && body.includes('id="player-live-chat"'),
      { Cookie: cookie }
    );

    assert.strictEqual(res.status, 200);
    assert.match(res.body, /<main[^>]*class="[^"]*player-page/);
    assert.match(res.body, /\/assets\/[a-f0-9]{16}\/native-player-engine\.min\.js/, 'Should load the content-versioned native player engine in the shell');
    assert.match(res.body, /\/assets\/[a-f0-9]{16}\/player-telemetry\.min\.js/, 'Should load the content-versioned telemetry chunk');
    assert.match(res.body, /\/assets\/[a-f0-9]{16}\/playback-session\.js/, 'Should load the playback-session coordinator in the shell');
    assert.match(res.body, /\/assets\/[a-f0-9]{16}\/player-page\.min\.js/, 'Should load the content-versioned page runtime in the shell');
    assert.match(res.body, /"liveChatWorkerUrl":"\/assets\/[a-f0-9]{16}\/live-chat-worker\.js"/, 'Should bootstrap the content-versioned chat parser worker');
    assert.match(res.body, /"playbackAttemptId":"[a-f0-9]{24}"/, 'Should correlate one playback attempt across browser and server diagnostics');
    assert.match(res.body, /id="player-live-chat"[^>]*data-mode="replay"[^>]*hidden/);
    assert.ok(!res.body.includes('/vendor/shaka/shaka-player.compiled.js'), 'Should not eager-load Shaka in the watch shell');
    assert.ok(!res.body.includes('/player-engine.js'), 'Should not load the legacy Shaka-primary engine in the watch shell');
    assert.strictEqual(res.headers['x-accel-buffering'], 'no');
  });

  it('server-renders a stored publication date on the first watch response', async () => {
    const videoId = 'COLDLOAD001';
    const publishedAt = '2026-08-02T09:30:00.000Z';
    await Promise.resolve(db.setVideoMetadata(videoId, 120, 'not_live', 10, publishedAt, {
      title: 'Cold-load date fixture',
      channelTitle: 'Cold-load channel',
      channelId: TEST_CHANNEL,
    }));
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free');
    const cookie = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'].map((value) => value.split(';')[0]).join('; ')
      : '';

    const res = await httpGet(TEST_PORT, `/watch?v=${videoId}`, { Cookie: cookie });

    assert.strictEqual(res.status, 200);
    assert.match(res.body, new RegExp(
      `id="player-date" data-published="${publishedAt}"[^>]*>[^<]+<\\/span>`,
    ));
  });

  it('GET /live/:videoId should redirect to /watch?v= (YouTube live share links)', async () => {
    const res = await httpGet(TEST_PORT, `/live/${TEST_VIDEO}`);
    assert.ok(
      res.status === 302 || res.status === 301 || res.status === 303,
      `Expected redirect, got ${res.status}`
    );
    assert.strictEqual(res.headers.location, `/watch?v=${TEST_VIDEO}`);
  });

  it('GET /live/:videoId should preserve the t param', async () => {
    const res = await httpGet(TEST_PORT, `/live/${TEST_VIDEO}?t=123`);
    assert.strictEqual(res.headers.location, `/watch?v=${TEST_VIDEO}&t=123`);
  });

  it('GET /live/:videoId with invalid ID should return 400', async () => {
    const res = await httpGet(TEST_PORT, '/live/not-a-valid-id');
    assert.strictEqual(res.status, 400);
  });

  it('POST /api/watch-time/dQw4w9WgXcQ without session should return 401', async () => {
    const res = await httpRequest(TEST_PORT, 'POST', '/api/watch-time/dQw4w9WgXcQ', {
      position: 10,
      duration: 300,
    });
    assert.strictEqual(res.status, 401);
  });

  it('keeps SponsorBlock segment lookups behind the player session', async () => {
    const res = await httpGet(TEST_PORT, `/api/sponsorblock/${TEST_VIDEO}`);
    assert.strictEqual(res.status, 401);
    assert.deepStrictEqual(JSON.parse(res.body), { error: 'Not logged in' });
  });

  it('keeps the live chat polling endpoint behind the watch-page session', async () => {
    const res = await httpGet(TEST_PORT, `/api/live-chat/${TEST_VIDEO}?mode=live`);
    assert.ok([301, 302, 303].includes(res.status));
    assert.match(res.headers.location || '', /\/auth\/login/);
  });

  it('commits versioned watch-time updates before acknowledgement and rejects stale writes', async () => {
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free');
    const cookie = Array.isArray(login.headers['set-cookie'])
      ? login.headers['set-cookie'].map((value) => value.split(';')[0]).join('; ')
      : '';
    assert.ok(cookie, 'Expected auth cookie from /auth/free');
    const headers = { Cookie: cookie };
    const revision = Date.now() * 1024;

    const first = await httpRequest(TEST_PORT, 'POST', `/api/watch-time/${TEST_VIDEO}`, {
      position: 25,
      duration: 300,
      revision,
    }, headers);
    const second = await httpRequest(TEST_PORT, 'POST', `/api/watch-time/${TEST_VIDEO}`, {
      position: 50,
      duration: 300,
      revision: revision + 2,
    }, headers);
    assert.strictEqual(first.status, 200);
    assert.strictEqual(second.status, 200);
    assert.strictEqual(JSON.parse(second.body).applied, true);
    const visible = await httpGet(TEST_PORT, `/api/watch-time/${TEST_VIDEO}`, headers);
    assert.deepStrictEqual(JSON.parse(visible.body), { position: 50, duration: 300 });
    const stale = await httpRequest(TEST_PORT, 'POST', `/api/watch-time/${TEST_VIDEO}`, {
      position: 10,
      duration: 300,
      revision: revision + 1,
    }, headers);
    assert.strictEqual(stale.status, 200);
    assert.strictEqual(JSON.parse(stale.body).applied, false);
    const afterStale = await httpGet(TEST_PORT, `/api/watch-time/${TEST_VIDEO}`, headers);
    assert.deepStrictEqual(JSON.parse(afterStale.body), { position: 50, duration: 300 });

    const completed = await httpRequest(TEST_PORT, 'POST', `/api/watch-time/${TEST_VIDEO}`, {
      position: 295,
      duration: 300,
      revision: revision + 3,
    }, headers);
    assert.strictEqual(completed.status, 200);
    const final = await httpGet(TEST_PORT, `/api/watch-time/${TEST_VIDEO}`, headers);
    assert.deepStrictEqual(JSON.parse(final.body), { position: 0, duration: 300 });
  });

  it('preserves short-video resume positions until at least 90 percent', async () => {
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free');
    const cookie = login.headers['set-cookie']?.map(value => value.split(';')[0]).join('; ');
    assert.ok(cookie);
    const headers = { Cookie: cookie };
    const videoId = 'SHORTTEST01';
    const url = `/api/watch-time/${videoId}`;
    try {
      assert.equal((await httpRequest(TEST_PORT, 'POST', url, { position: 0.2, duration: 12 }, headers)).status, 200);
      assert.deepEqual(JSON.parse((await httpGet(TEST_PORT, url, headers)).body), { position: 0.2, duration: 12 });
      assert.deepEqual(await db.getVideoPopularity([videoId]), {});
      assert.equal((await httpRequest(TEST_PORT, 'POST', url, { position: 10.8, duration: 12 }, headers)).status, 200);
      assert.deepEqual(JSON.parse((await httpGet(TEST_PORT, url, headers)).body), { position: 0, duration: 12 });
      assert.deepEqual(await db.getVideoPopularity([videoId]), { [videoId]: 1 });
    } finally {
      await db.setWatchTime(sessionUser(cookie), videoId, 0, 0, Date.now() * 1024 + 1023);
    }
  });

  it('accepts checkpoints after a skewed device and ignores an old server-relative report', async () => {
    const client = { 'X-Forwarded-For': '192.0.2.214' };
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free', undefined, client);
    const cookie = login.headers['set-cookie']?.map(value => value.split(';')[0]).join('; ');
    assert.ok(cookie);
    const headers = { ...client, Cookie: cookie };
    const videoId = 'CLOCKTEST01';
    const url = `/api/watch-time/${videoId}`;
    try {
      const fastClock = (Date.now() + 3_600_000) * 1024;
      const fast = await httpRequest(TEST_PORT, 'POST', url, { position: 40, duration: 300, revision: fastClock }, headers);
      assert.equal(fast.status, 200);
      assert.equal(JSON.parse(fast.body).applied, true);
      assert.ok(JSON.parse(fast.body).revision < fastClock);

      const revision = Date.now() * 1024 + 1023;
      const current = await httpRequest(TEST_PORT, 'POST', url, {
        position: 90, duration: 300, revision, serverClock: true,
      }, headers);
      assert.equal(current.status, 200);
      assert.equal(JSON.parse(current.body).applied, true);

      const stale = await httpRequest(TEST_PORT, 'POST', url, {
        position: 20, duration: 300, revision: revision - 120_000 * 1024, serverClock: true,
      }, headers);
      assert.equal(stale.status, 200);
      assert.equal(JSON.parse(stale.body).applied, false);
      const newer = await httpGet(TEST_PORT, url, headers);
      assert.equal(newer.status, 200);
      assert.deepEqual(JSON.parse(newer.body), { position: 90, duration: 300 });

      const slow = await httpRequest(TEST_PORT, 'POST', url, {
        position: 100, duration: 300, revision: revision - 3_600_000 * 1024,
      }, headers);
      assert.equal(slow.status, 200);
      assert.equal(JSON.parse(slow.body).applied, true);
      const latest = await httpGet(TEST_PORT, url, headers);
      assert.equal(latest.status, 200);
      assert.deepEqual(JSON.parse(latest.body), { position: 100, duration: 300 });
    } finally {
      await db.setWatchTime(sessionUser(cookie), videoId, 0, 0, Date.now() * 1024 + 1023);
    }
  });

  it('passes the Explore session through the watch page and credits only measured playback', async () => {
    const videoId = 'EXSESSION01';
    const channelId = 'UCExploreAttributionTest';
    const title = 'Explore attribution fixture';
    const sessionId = `${Date.now().toString(36)}-http-attribution`;
    const publishedAt = new Date().toISOString();
    const client = { 'X-Forwarded-For': '192.0.2.12' };
    const login = await httpRequest(TEST_PORT, 'POST', '/auth/free', undefined, client);
    const cookie = login.headers['set-cookie']?.map(value => value.split(';')[0]).join('; ');
    assert.ok(cookie);
    const headers = { ...client, Cookie: cookie };
    const userId = sessionUser(cookie);
    try {
      await db.upsertSubscriptions(userId, [{ channelId, title, thumbnail: '', description: '' }]);
      await db.setRssCache(channelId, { channelTitle: title, items: [{ videoId, channelId, title, publishedAt }] });
      await db.setVideoMetadata(videoId, 300, 'not_live', 0, publishedAt, { title, channelTitle: title, channelId });
      const explore = await httpGet(TEST_PORT, `/explore?sid=${sessionId}`, headers);
      assert.equal(explore.status, 200);
      assert.ok(explore.body.includes(`/watch?v=${videoId}&amp;exploreSession=${sessionId}`));
      const watch = await httpGet(TEST_PORT, `/watch?v=${videoId}&exploreSession=${sessionId}`, headers);
      assert.equal(watch.status, 200);
      const bootstrap = watch.body.match(/<template id="player-bootstrap">([\s\S]*?)<\/template>/)?.[1];
      const payload = JSON.parse(bootstrap);
      assert.equal(payload.exploreSessionId, sessionId);
      assert.equal(payload.manifestRequestTimeoutMs, 115_000);
      assert.ok(Math.abs(Date.now() - payload.watchTimeServerMs) < 30_000);
      assert.ok(Number.isSafeInteger(payload.watchHistoryResetRevision));

      const click = await httpRequest(TEST_PORT, 'POST', '/api/explore-events', { videoId, channelId, sessionId }, headers);
      assert.equal(click.status, 200);
      const loadSessions = () => db.getRecentExploreSessions(userId, 10);
      const oldClient = await httpRequest(TEST_PORT, 'POST', `/api/watch-time/${videoId}`, {
        position: 285, duration: 300, exploreSessionId: sessionId,
      }, headers);
      assert.equal(oldClient.status, 200);
      assert.equal((await loadSessions()).find(item => item.session_id === sessionId)?.best_completion, 0);

      const progress = await httpRequest(TEST_PORT, 'POST', `/api/watch-time/${videoId}`, {
        position: 285, duration: 300, exploreSessionId: sessionId, playedRanges: [[0, 15]],
      }, headers);
      assert.equal(progress.status, 200);
      const tracked = (await loadSessions()).find(item => item.session_id === sessionId);
      assert.equal(tracked?.clicks, 1);
      assert.equal(tracked?.best_completion, 0.05);
      assert.equal(tracked?.total_watch_seconds, 15);
      assert.equal((await db.getWatchTime(userId, videoId)).last_position, 285);
      assert.deepEqual(await db.getVideoPopularity([videoId]), {});
      const malformed = await httpRequest(TEST_PORT, 'POST', `/api/watch-time/${videoId}`, {
        position: 290, duration: 300, playedRanges: [[20, 15]],
      }, headers);
      assert.equal(malformed.status, 400);
    } finally {
      await db.deleteSubscription(userId, channelId);
      await db.setRssCache(channelId, { channelTitle: title, items: [] });
      await db.setWatchTime(userId, videoId, 0, 0);
    }
  });

  it('POST /api/player-events should accept sanitized first-party telemetry without session', async () => {
    const res = await httpRequest(TEST_PORT, 'POST', '/api/player-events', {
      events: [{
        type: 'first-frame',
        videoId: 'dQw4w9WgXcQ',
        provider: 'native-dash',
        mode: 'dash',
        transmuxerProvider: 'first-party-ts',
        transmuxedSegmentCount: 2,
        activeHeight: 720,
        bufferAhead: 12,
      }],
    });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { ok: true });
  });

  it('isolates bursty chat-image traffic from the watch control-plane rate limit', async () => {
    const client = { 'X-Forwarded-For': '192.0.2.13' };
    const invalidImage = `/api/comments/avatar/${encodeURIComponent('https://example.com/not-youtube.png')}`;
    const burst = await Promise.all(Array.from({ length: 70 }, () => httpGet(TEST_PORT, invalidImage, client)));
    assert.ok(burst.every(response => response.status === 400));

    const controlRequest = await httpGet(TEST_PORT, '/auth/login', client);
    assert.notStrictEqual(controlRequest.status, 429);
  });

  it('should include security headers', async () => {
    const res = await httpGet(TEST_PORT, '/auth/login', { 'X-Forwarded-For': '192.0.2.14' });
    const csp = res.headers['content-security-policy'] || '';
    assert.match(csp, /script-src 'self' 'nonce-[^']+'/);
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
    assert.strictEqual(res.headers['referrer-policy'], 'no-referrer');
    assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(res.headers['x-frame-options'], 'DENY');
    assert.strictEqual(res.headers['x-dns-prefetch-control'], 'off');
  });
});
