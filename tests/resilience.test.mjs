import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { readWatchPageSource } from './helpers/watch-page-source.mjs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fork, spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { SharedLRUMap, resolveRedisUrls } from '../lib/cache.js';
import { claimPrediction, predictionCandidates, selectPrediction, trackPrediction } from '../lib/playback-prediction.js';
import * as extractionQueue from '../lib/extraction-queue.js';
import * as rssRefreshQueue from '../lib/rss-refresh-queue.js';
import * as storage from '../lib/storage.js';
import * as segCache from '../lib/segment-cache.js';
import * as wsStatus from '../lib/ws-status.js';
import {
  dedup,
  fetchWithConnTimeout,
  getOutboundMediaState,
  extractionInflight, formatCache, mpdCache, urlLookup,
  hlsCache,
  runYtdlpTaskWithAdmission,
} from '../routes/stream/shared.js';
import { compactExtractionResult, mergeCaptionMetadata } from '../lib/extraction-result.js';
import { hasCaptionTracks } from '../lib/extraction-richness.js';
import { listAvailableSubtitleTracks } from '../routes/stream/subtitles.js';
import { mountHlsRoutes } from '../routes/stream/hls.js';
import { mountDashRoutes } from '../routes/stream/dash-routes.js';
import { playbackCacheTtl } from '../routes/stream/extraction.js';
import { extractWithStrategy } from '../lib/extraction-strategy.js';
import { renderPerformanceMetrics } from '../lib/performance-metrics.js';
import { preparationIntervalMs } from '../lib/playback-capacity.js';
import { createPreparationScheduler } from '../routes/stream/preparation.js';
import { requestAdmission } from '../lib/request-admission.js';
import { recordPlayerRejection, verificationDeadline } from '../lib/playback-availability.js';
import { channelHandleFromEndpoint, channelHandleFromUrl, normalizeChannelHandle } from '../lib/channel-handle.js';
import { normalizeInnertubePlayerResponse } from '../lib/innertube-player.js';
import { buildMPD, completedQualities, isCurrentManifestShape, prepareFeedVideo, selectProgressiveFormats, sourceMP4Ranges } from '../routes/stream/mpd.js';
import { receivePlayerTelemetry } from '../routes/player-telemetry.js';
import { runWithPlaybackTrace } from '../lib/playback-trace.ts';
import logger from '../lib/logger.ts';
import { startupRange } from '../routes/stream/startup-bytes.js';
import { getWatchChapters } from '../youtube/chapters.js';
import { mapExploreCandidateSignalRows } from '../lib/explore-candidate-signals.js';
import { mapExploreUserSignalRows } from '../lib/explore-user-signals.js';
import { acquireRedisSemaphore } from '../lib/distributed-semaphore.js';
import { isMetricsRequestAuthorized } from '../lib/metrics-access.js';
import { getTodayVideosPage, paginateTodayVideos } from '../youtube/today.js';
import { collectAllRefreshCandidates } from '../youtube/feed-refresh.js';
import { rssResponseMatchesChannel } from '../youtube/rss.js';
import {
  mergeRefreshedVideoDetails,
  mergeVideoDetailSources,
  shouldEnrichVideoDetails,
} from '../youtube/video-details.js';
import { getWatchNextSnapshot, mergeWatchNextSnapshots, parseWatchNextSnapshot } from '../youtube/watch-next.js';
import { LiveChatContinuationRejectedError, parseLiveChatResponse } from '../youtube/live-chat.js';
import { trustedChannelThumbnail } from '../youtube/channel.js';
import { cache as youtubeCache } from '../youtube/shared.js';
import {
  isTransientUpstreamError,
  readBodyBounded,
  retryTransientUpstream,
  upstreamHostLabel,
} from '../lib/bounded-fetch.js';
import { createCircuitBreaker, parseInnertubeUnavailable } from '../extractors.js';
import { isYtdlpAuthenticationChallenge } from '../lib/ytdlp-extract.js';
import { classifyPermanentYouTubeUnavailable } from '../lib/extraction-errors.js';
import {
  INNERTUBE_HEDGE_DELAY_MS,
  YTDLP_PLAYBACK_HEDGE_DELAY_MS,
} from '../lib/extraction-strategy.js';
import { parseEmbeddedJsonBuffer, parseExtractionJsonBuffer, parseJsonBuffer } from '../lib/upstream-parser.js';
import { parseVideoMetadataResponse } from '../yt-meta.js';
import { ytdlpBaseArgs } from '../ytdlp.js';
import { insertPriorityItem } from '../lib/ordered-priority-queue.js';
import { runBoundedSingleFlight, SingleFlightCapacityError } from '../lib/bounded-singleflight.js';
import { createSqliteReadWorker } from '../lib/sqlite-explore-reader.js';
import { acquireStatusConnection, getStatusConnectionState } from '../lib/status-connection-limiter.js';
import { openEventStream } from '../lib/sse.js';
import { queueAdmissionKeys, releaseQueueJob, reserveQueueJob } from '../lib/queue-admission.js';
import { loadOffsetPage } from '../lib/pagination.js';
import { estimateDownloadBytes } from '../lib/download-storage.js';
import { formatStatCount } from '../lib/stat-count.js';
import { formatRelativeTime } from '../lib/relative-time.js';
import {
  getYouTubeVideoCategory,
  listAssignableYouTubeVideoCategories,
  normalizeYouTubeVideoCategory,
} from '../lib/youtube-video-categories.js';
import {
  deriveVideoTopics,
  extractUpstreamVideoTopics,
  normalizeTopicKey,
} from '../lib/video-topics.js';
import {
  fetchExpiringHttpResource,
  isExpiredResourceStatus,
  useExpiringResource,
} from '../lib/expiring-resource.js';
import { loadRuntimeConfig } from '../lib/runtime-config.js';
import { DOWNLOAD_CANCELLATION_CHANNEL, publishDownloadCancellation } from '../lib/download-queue.js';
import { watchQueueMetricEvents } from '../lib/queue-metrics-events.js';
import { stopChild } from './helpers/child-process.mjs';
import {
  publishTaskEvent,
  subscribeTaskEvents,
} from '../lib/task-events.js';
import {
  closeLiveChatBrokers,
  setLiveChatPageLoaderForTest,
  subscribeLiveChat,
} from '../lib/live-chat-broker.js';
import {
  normalizeSponsorBlockResponse,
  sponsorBlockRequestUrl,
  sponsorBlockVideoHash,
} from '../lib/sponsorblock.js';

describe('Central runtime configuration', () => {
  it('normalizes core topology and resource endpoints in one validated contract', () => {
    const config = loadRuntimeConfig({
      NODE_ENV: 'production',
      SESSION_SECRET: 'a-production-only-secret-that-is-long-enough',
      PORT: '65000',
      WORKER_COUNT: '12',
      REDIS_URL: 'redis://localhost:6379/0',
      CACHE_REDIS_URL: 'rediss://cache.example.test:6380/1',
      DATABASE_URL: 'postgres://db.example.test/app',
      TRUST_PROXY_HOPS: '2',
      DOWNLOAD_STORAGE_MODE: 'local',
      STATUS_MAX_CONNECTIONS: '2400',
    });
    assert.strictEqual(config.environment.production, true);
    assert.strictEqual(config.http.port, 65_000);
    assert.strictEqual(config.cluster.requestedWorkers, 12);
    assert.strictEqual(config.http.trustProxyHops, 2);
    assert.strictEqual(config.redis.coordinationUrl, 'redis://localhost:6379/0');
    assert.strictEqual(config.redis.cacheUrl, 'rediss://cache.example.test:6380/1');
    assert.strictEqual(config.database.url, 'postgres://db.example.test/app');
    assert.strictEqual(config.storage.downloadMode, 'local');
    assert.deepStrictEqual(config.workers.requiredCapabilities, []);
    assert.strictEqual(config.statusConnections.maximum, 2400);
  });

  it('fails fast for unsafe production secrets and malformed service URLs', () => {
    assert.throws(
      () => loadRuntimeConfig({ NODE_ENV: 'production', SESSION_SECRET: 'dev-secret' }),
      /Production requires SESSION_SECRET/,
    );
    assert.throws(
      () => loadRuntimeConfig({ REDIS_URL: 'https://not-redis.example.test' }),
      /REDIS_URL must use redis: or rediss:/,
    );
    assert.throws(
      () => loadRuntimeConfig({ PUBLIC_BASE_URL: 'https://example.test/private?token=secret' }),
      /PUBLIC_BASE_URL must be an HTTP\(S\) origin/,
    );
    assert.throws(
      () => loadRuntimeConfig({ DATABASE_SSL: 'sometimes' }),
      /DATABASE_SSL must be a boolean/,
    );
    assert.throws(
      () => loadRuntimeConfig({ PORT: '70000' }),
      /PORT must be between 1 and 65535/,
    );
    assert.throws(
      () => loadRuntimeConfig({ WORKER_COUNT: '2.5' }),
      /WORKER_COUNT must be an integer/,
    );
    assert.throws(
      () => loadRuntimeConfig({ PLAYER_EVENT_LOG_SAMPLE_RATE: 'NaN' }),
      /PLAYER_EVENT_LOG_SAMPLE_RATE must be a finite number/,
    );
    assert.throws(
      () => loadRuntimeConfig({ DOWNLOAD_STORAGE_MODE: 's3' }),
      /supports only local persistent filesystems/,
    );
    assert.throws(
      () => loadRuntimeConfig({ REQUIRED_WORKER_CAPABILITIES: 'transcoding' }),
      /unsupported capability/,
    );
    assert.throws(
      () => loadRuntimeConfig({
        REDIS_URL: 'redis://localhost:6379',
        REQUIRED_WORKER_CAPABILITIES: 'downloads',
      }),
      /DOWNLOAD_STORAGE_SHARED_FILESYSTEM/,
    );
  });

  it('keeps security, persistence, and worker topology reads behind the validated contract', () => {
    const criticalSources = [
      '../auth.ts', '../db.ts', '../db-pg.ts', '../lib/cache.ts', '../lib/client-ip.ts',
      '../lib/database/postgres/connection.ts',
      '../lib/database/sqlite/connection.ts',
      '../lib/cloudflare-access.ts', '../lib/video-sharing.ts', '../lib/extraction-queue.ts',
      '../lib/download-queue.ts', '../lib/rss-refresh-queue.ts', '../lib/status-connection-limiter.ts',
      '../routes/stream/player-fixture.ts', '../routes/stream/shared.ts',
      '../routes/stream/downloads.ts', '../youtube/shared.ts',
    ];
    const directCriticalRead = /process\.env\.(?:NODE_ENV|SESSION_SECRET|REDIS_URL|CACHE_REDIS_URL|QUEUE_REDIS_URL|DATABASE_URL|DATABASE_SSL|PUBLIC_BASE_URL|PORT|TRUST_PROXY_HOPS|WORKER_COUNT|WEB_CONCURRENCY|CLUSTER_WORKER_COUNT|CLUSTER_WORKER_SLOT|SKIP_DATABASE_MIGRATIONS|PLAYER_FIXTURES|DEPLOYMENT_PROFILE)/;
    for (const sourcePath of criticalSources) {
      const source = readFileSync(new URL(sourcePath, import.meta.url), 'utf8');
      assert.doesNotMatch(source, directCriticalRead, `${sourcePath} bypasses runtimeConfig`);
    }
  });
});

describe('Playback availability', () => {
  it('extends only fully dated VOD until five minutes before the first signed expiry', () => {
    const now = 1800000000000;
    const hour = 3600000;
    const url = hours => 'https://example.test/media?expire=' + (now + hour * hours) / 1000;
    const video = { url: url(7), acodec: 'none', vcodec: 'avc1' };
    const audio = { url: url(6), acodec: 'mp4a', vcodec: 'none' };
    const info = { live_status: 'not_live', formats: [video, audio] };
    assert.equal(playbackCacheTtl(info, now), 6 * hour - 300000);
    assert.equal(playbackCacheTtl(info, now + hour * 6), 0);
    assert.equal(playbackCacheTtl({ ...info, is_live: true }, now), 4 * hour);
    assert.equal(playbackCacheTtl({ ...info, formats: [audio, { ...video, url: 'https://example.test/file' }] }, now), 4 * hour);
    assert.ok(playbackCacheTtl({ ...info, formats: [video] }, now) < 4 * hour);
  });

  it('pauses only challenged sessions, respects verification on forced refresh and reports the remaining wait', async t => {
    const videoId = 'VERIFYTEST1';
    let now = Date.now() - 120000;
    t.mock.method(Date, 'now', () => now);
    const upstream = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request'); });
    t.after(() => formatCache.delete(videoId));
    assert.equal(recordPlayerRejection('guest', 'HTTP 403 Forbidden'), false);
    assert.equal(recordPlayerRejection('configured', 'LOGIN_REQUIRED'), false);
    assert.equal(verificationDeadline(), 0);
    assert.equal(recordPlayerRejection('guest', 'Sign in to confirm you’re not a bot'), true);
    assert.equal(verificationDeadline('guest'), now + 60000);
    assert.equal(verificationDeadline('configured'), 0);
    recordPlayerRejection('configured', "Sign in to confirm you're not a bot");
    const result = await extractWithStrategy(videoId, async () => assert.fail('paused session used a slot'),
      { forceRefresh: true, deadlineMs: 500 });
    assert.equal(result._verificationRequired, true);
    assert.equal(result._retryAt, now + 60000);
    formatCache.set(videoId, { data: compactExtractionResult(result), expires: result._retryAt });
    now += 51000;
    const routes = new Map();
    mountDashRoutes({ head() {}, get: (path, handler) => routes.set(path, handler) });
    const headers = new Map();
    const response = {
      status(code) { this.code = code; return this; },
      set(key, value) { headers.set(key, value); },
      json(body) { this.body = body; },
    };
    await routes.get('/:videoId/dash.mpd')({ params: { videoId }, query: { refresh: '1' }, app: {} }, response);
    assert.equal(response.code, 503);
    assert.equal(response.body.verificationRetrySeconds, 9);
    assert.equal(headers.get('Retry-After'), '9');
    assert.equal(headers.get('X-Stream-Extraction-Retry'), '1');
    assert.equal(upstream.mock.callCount(), 0);
    assert.match(renderPerformanceMetrics(), /playback_verification_pauses_total.*guest/);
    now += 9000;
    assert.equal(verificationDeadline(), 0);
  });
});

describe('Prepared playback', () => {
  it('decodes split and batched worker frames without promoting partial metadata', async t => {
    const { PlaybackWorker } = await import('../lib/playback-worker.ts');
    const worker = new PlaybackWorker(process.execPath, ['-e', `
      process.stdin.once('data', () => {
        const video = {format_id:'137', url:'https://a.googlevideo.com/v', protocol:'https',
          ext:'mp4', vcodec:'avc1', acodec:'none', height:1080, tbr:2000};
        const audio = {format_id:'140', url:'https://a.googlevideo.com/a', protocol:'https',
          ext:'m4a', vcodec:'none', acodec:'mp4a', tbr:128};
        const id = 'PROTOCOL001', meta = {duration:60, live_status:'not_live'};
        const text = [['partial', id, [audio], meta], ['partial', id, [video]],
          ['tracks', id, [video, audio], meta], {id, chapters:[{title:'End'}]}]
          .map(value => JSON.stringify(value) + String.fromCharCode(10)).join('');
        process.stdout.write(text.slice(0, 18));
        setImmediate(() => process.stdout.write(text.slice(18)));
      });
    `]);
    t.after(() => worker.stop());
    const frames = [];
    const result = await worker.extract('PROTOCOL001', '', 5000, undefined, false, (tracks, media) => {
      frames.push([tracks.map(f => f.format_id), media?.duration]);
    });
    assert.deepEqual(frames, [[['140'], undefined], [['137'], undefined], [['137', '140'], 60]]);
    assert.equal(JSON.parse(result).chapters[0].title, 'End');
  });

  it('publishes validated media while captions, chapters, storyboards and fallback formats finish in one lookup', {
    skip: process.platform !== 'linux',
  }, () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'worker-media-'));
    try {
      const cookiePath = path.join(directory, 'cookies.txt');
      writeFileSync(cookiePath, '# Netscape HTTP Cookie File\n');
      const scenario = spawnSync(process.execPath, ['--import', 'tsx', '--eval', `
        import assert from 'node:assert/strict';
        const { playbackWorker } = await import('./lib/playback-worker.ts');
        const { buildMPD, completedQualities } = await import('./routes/stream/mpd.ts');
        const { extractFormats } = await import('./routes/stream/extraction.ts');
        const { formatCache, mpdCache, urlLookup, playbackIdle } = await import('./routes/stream/shared.ts');
        const { mountSubtitleRoutes } = await import('./routes/stream/subtitles.ts');
        const { mountAssetRoutes } = await import('./routes/stream/assets.ts');
        const { renderPerformanceMetrics } = await import('./lib/performance-metrics.ts');
        const videoId = 'EARLYTEST01';
        const routes = new Map();
        const router = {get: (name, handler) => routes.set(name, handler)};
        mountSubtitleRoutes(router);
        mountAssetRoutes(router);
        const get = async name => {
          let result;
          await routes.get('/:videoId/' + name)({params:{videoId},query:{cacheOnly:'1'}}, {
            set() {}, json(data) { result = data; }, status(code) { assert.fail(name + ' ' + code); }
          });
          return result;
        };
        const modes = [], calls = [];
        let finishDetails, finishHd;
        const details = new Promise(resolve => { finishDetails = resolve; });
        const hd = new Promise(resolve => { finishHd = resolve; });
        const next = () => new Promise(resolve => setImmediate(resolve));
        globalThis.fetch = async url => {
          calls.push(url);
          if (url.includes('/expired/')) return new Response(null, {status:403});
          if (url.endsWith('/137')) await hd;
          return new Response('data', {status:206, headers:{
            'content-type':url.endsWith('/140') ? 'audio/mp4' : 'video/mp4', 'content-range':'bytes 0-3/40'}});
        };
        playbackWorker.extract = async (id, file, timeout, signal, renew, onTracks) => {
          modes.push(renew);
          const base = 'https://a.googlevideo.com/' + (renew ? 'valid/' : 'expired/');
          const formats = [[140,0], [134,360], [137,1080]].map(([n,h]) => ({
            url:base+n, format_id:String(n), ext:h?'mp4':'m4a', tbr:h||128, height:h,
            vcodec:h?'avc1':'none', acodec:h?'none':'mp4a', protocol:'https', init_range:'0-1', index_range:'2-3'
          }));
          const media = {duration: 45, live_status:'not_live'};
          onTracks(formats, media);
          if (renew) await details;
          else {
            await next();
            assert.equal(mpdCache.has(id), false);
            assert.equal(urlLookup.has(id + ':134'), false);
          }
          return Buffer.from(JSON.stringify({id, ...media, formats:renew ? formats.concat([
            {protocol:'mhtml',format_id:'sb0',rows:2,columns:3,fragments:[{url:'https://i.ytimg.com/sb/x',duration:45}]},
            {protocol:'m3u8_native',url:base+'fallback',vcodec:'avc1',format_id:'96'},
            {protocol:'https',url:base+'dub',format_id:'251',language:'fr',acodec:'opus',vcodec:'none'}]) : formats,
            chapters:[{start_time:0,end_time:45,title:'Start'}],
            subtitles:{es:[{ext:'vtt',url:'https://example.org/es'}]},
            automatic_captions:{'en-orig':[{ext:'vtt',url:'https://example.org/en'}]},
            _workerProfile:{initial:65,tracks:95,runtime:4,other:99,hintReasons:['deferred','private-identifier']}}));
        };
        const [first, joined] = await Promise.all([buildMPD(videoId), buildMPD(videoId)]);
        assert.equal(joined,first);
        assert.match(first,/height="360"/);
        assert.doesNotMatch(first,/height="1080"/);
        assert.equal(formatCache.has(videoId), false);
        assert.equal(playbackIdle(), false);
        assert.ok(urlLookup.get(videoId+':134').url.endsWith('/valid/134'));
        let premature = false;
        const others = Promise.all([get('subtitles'), get('chapters'), get('storyboard'), extractFormats(videoId)])
          .then(data => {premature=true; return data});
        await next();
        assert.equal(premature,false);
        finishHd();
        const complete = await completedQualities(videoId, mpdCache.get(videoId).meta.generation);
        assert.match(complete,/height="1080"/);
        finishDetails();
        const [captions, chapters, storyboard, info] = await others;
        assert.deepEqual(captions.map(c => c.lang),['es','en-orig']);
        assert.equal(chapters[0].title,'Start');
        assert.equal(storyboard.cols,3);
        assert.equal(info.formats.length,6);
        assert.equal(info.formats.at(-1).language,'fr');
        assert.equal(info.formats.at(-2).protocol,'m3u8_native');
        assert.equal(formatCache.get(videoId).data._completion,undefined);
        assert.deepEqual(modes,[false,true]);
        assert.equal(calls.length,6);
        const metrics=renderPerformanceMetrics();
        assert.ok(metrics.includes('playback_early_media_total{mode="standard"} 1'));
        assert.ok(metrics.includes('stage="tracks"'));
        assert.ok(!metrics.includes('stage="other"'));
        assert.ok(metrics.includes('playback_hint_reason_total{mode="standard",reason="deferred"} 1'));
        assert.ok(!metrics.includes('private-identifier'));
      `], {
        cwd: new URL('..', import.meta.url),
        env: { ...process.env, APP_ROOT: directory, REDIS_URL: '', QUEUE_REDIS_URL: '', CACHE_REDIS_URL: '',
          MAX_CONCURRENT_YTDLP: '1', YTDLP_PLAYBACK_WORKER: '1', YTDLP_BIN: 'yt-dlp',
          COOKIES_FILE_PATH: cookiePath, YT_COOKIES_FROM_BROWSER: '' },
        encoding: 'utf8', timeout: 12000,
      });
      assert.equal(scenario.status, 0, scenario.stderr || scenario.error?.message);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('starts media before metadata, reuses matching probes and discards replaced URLs', {
    skip: process.platform !== 'linux',
  }, () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'worker-overlap-'));
    try {
      const cookiePath = path.join(directory, 'cookies.txt');
      writeFileSync(cookiePath, '# Netscape HTTP Cookie File\n');
      const scenario = spawnSync(process.execPath, ['--import', 'tsx', '--eval', `
        import assert from 'node:assert/strict';
        const { playbackWorker } = await import('./lib/playback-worker.ts');
        const { buildMPD } = await import('./routes/stream/mpd.ts');
        const { formatCache, mpdCache, urlLookup, captionInfoCache } = await import('./routes/stream/shared.ts');
        const { startupRange } = await import('./routes/stream/startup-bytes.ts');
        const { renderPerformanceMetrics } = await import('./lib/performance-metrics.ts');
        const calls = [], modes = [];
        let cancelled = false;
        globalThis.fetch = async (url, options) => {
          calls.push(url);
          if (url.includes('/expired/')) return new Response(null, { status: 403 });
          if (url.endsWith('/old')) return new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => { cancelled = true; reject(options.signal.reason); });
          });
          if (url.includes('OVERLAP0003') && url.endsWith('/video')) {
            const boxes = Buffer.alloc(16);
            boxes.writeUInt32BE(8); boxes.write('moov', 4);
            boxes.writeUInt32BE(8, 8); boxes.write('sidx', 12);
            return new Response(boxes, { status:206, headers:{
              'content-type':'video/mp4', 'content-range':'bytes 0-15/40',
            }});
          }
          return new Response('data', { status: 206, headers: {
            'content-type': url.endsWith('/audio') ? 'audio/mp4' : 'video/mp4',
            'content-range': 'bytes 0-3/40',
          } });
        };
        playbackWorker.extract = async (id, file, timeout, signal, renew, onTracks) => {
          const mode = renew ? 'standard' : 'quick';
          modes.push(mode);
          const base = 'https://a.googlevideo.com/' + id + (renew ? '/valid/' : '/expired/');
          const formats = [
            {url: base + 'audio', format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a'},
            {url: base + 'video', format_id: '137', ext: 'mp4', vcodec: 'avc1', acodec: 'none', height: 1080},
          ].map(f => ({...f, protocol:'https', init_range:'0-1', index_range:'2-3'}));
          const before = calls.length;
          if (id === 'OVERLAP0003') delete formats[1].index_range;
          const hints = structuredClone(formats);
          if (id === 'OVERLAP0002') hints[1].url = base + 'old';
          onTracks([hints[1]]);
          await new Promise(resolve => setImmediate(resolve));
          assert.deepEqual(calls.slice(before), [hints[1].url]);
          onTracks([hints[0]]);
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(calls.length, before + 2);
          onTracks(hints);
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(calls.length, before + 2);
          assert.equal(mpdCache.has(id), false);
          assert.equal(urlLookup.has(id + ':137'), false);
          return Buffer.from(JSON.stringify({id, duration: 20, live_status: 'not_live', formats,
            chapters: [{start_time:0, end_time:20, title:'Chapter'}],
            subtitles:{en:[{ext:'vtt', url:'https://example.org/caption'}]}}));
        };
        for (const id of ['OVERLAP0001', 'OVERLAP0002', 'OVERLAP0003']) {
          const mpd = await buildMPD(id);
          assert.match(mpd, /height="1080"/);
          const url = urlLookup.get(id + ':137').url;
          assert.ok(url.endsWith('/valid/video'));
          if (id === 'OVERLAP0003') {
            assert.match(mpd, /indexRange="8-15"/);
            assert.equal(await (await startupRange(url, 'bytes=4-7')).text(), 'moov');
          } else assert.equal(await (await startupRange(url, 'bytes=0-1')).text(), 'da');
          assert.equal(formatCache.get(id).data.chapters[0].title, 'Chapter');
          assert.equal(captionInfoCache.get(id).data.subtitles.en[0].ext, 'vtt');
          assert.equal(captionInfoCache.get(id).data.formats, undefined);
        }
        assert.deepEqual(modes, ['quick', 'standard', 'standard', 'quick', 'standard']);
        assert.equal(calls.length, 11);
        assert.equal(new Set(calls).size, 11);
        assert.ok(cancelled);
        assert.match(renderPerformanceMetrics(), /playback_media_head_start_ms_count 5/);
      `], {
        cwd: new URL('..', import.meta.url),
        env: { ...process.env, APP_ROOT: directory, REDIS_URL: '', QUEUE_REDIS_URL: '', CACHE_REDIS_URL: '',
          MAX_CONCURRENT_YTDLP: '1', YTDLP_PLAYBACK_WORKER: '1', YTDLP_BIN: 'yt-dlp',
          COOKIES_FILE_PATH: cookiePath, YT_COOKIES_FROM_BROWSER: '' },
        encoding: 'utf8', timeout: 12000,
      });
      assert.equal(scenario.status, 0, scenario.stderr || scenario.error?.message);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function vod(mode, origin, heights = [144, 240, 360, 480, 720, 1080]) {
    const formats = [...heights, 0].map(height => ({
      format_id: String(height), height, tbr: height || 128,
      url: 'https://example.test/' + origin + '/' + height, protocol: 'https',
      ext: height ? 'mp4' : 'm4a', vcodec: height ? 'avc1' : 'none', acodec: height ? 'none' : 'mp4a',
      init_range: '0-1', index_range: '2-3',
    }));
    return { formats, duration: 60, _extractedVia: 'yt-dlp', _playbackMode: mode };
  }

  function acceptedMedia(url) {
    return new Response('data', {
      status: 206, headers: {
        'content-type': url.endsWith('/0') ? 'audio/mp4' : 'video/mp4',
        'content-range': 'bytes 0-3/40',
      },
    });
  }

  it('warms just the selected audio and video indexes without publishing the fixture', async t => {
    const { warmPlayback } = await import('../routes/stream/mpd.js');
    const id = 'WARMTEST001';
    const data = { ...vod('quick','warm'), id, live_status:'not_live' };
    for (const f of data.formats) f.url = f.url.replace('example.test','fixture.googlevideo.com');
    const request = t.mock.method(globalThis, 'fetch', async url => acceptedMedia(url));
    const warm = obj => warmPlayback(id, Buffer.from(JSON.stringify(obj)));
    assert.equal(await warm({ ...data, live_status:'is_live' }), false);
    await warm({ ...data, id:'wrong' });
    await warm({ ...data, formats:data.formats.map(f => ({ ...f, has_drm:true })) });
    assert.equal(request.mock.callCount(), 0);
    assert.equal(await warm(data), true);
    assert.deepEqual(request.mock.calls.map(c => c.arguments[0].split('/').at(-1)), ['144','0']);
    for (const {arguments:[,init]} of request.mock.calls) {
      assert.equal(init.headers.Range, 'bytes=0-16383');
      assert.equal(init.headers.Cookie, '');
    }
    assert.match(renderPerformanceMetrics(), /playback_warmup_total\{result="ready"\} 1/);
    assert.equal(formatCache.has(id) || mpdCache.has(id) || urlLookup.has(id + ':144'), false);
    assert.equal(await startupRange(data.formats[0].url, 'bytes=0-1'), null);
  });

  it('waits for the advertised availability without using media slots or renewing a valid generation', async t => {
    const id = 'WAITTEST001';
    const data = vod('quick', id, [144, 1080]);
    const at = Date.now() + 180;
    for (const f of data.formats) f.available_at = at / 1000;
    seedVod(t, id, data);
    const starts = [];
    t.mock.method(globalThis, 'fetch', async url => {
      starts.push(Date.now());
      return Date.now() < at ? new Response(null, { status:403 }) : acceptedMedia(url);
    });
    const pending = buildMPD(id);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getOutboundMediaState().active, 0);
    const manifest = await pending;
    assert.match(manifest, /height="144"/);
    const generation = mpdCache.get(id).meta.generation;
    assert.match(generation ? await completedQualities(id, generation) : manifest, /height="1080"/);
    assert.equal(starts.length, 3);
    assert.ok(starts.every(time => time >= at));
  });

  it('uses an eligible equivalent without waiting for a deferred copy or losing quality', async t => {
    const id = 'COPYTEST001';
    const data = vod('quick', id, [1080]);
    const copies = data.formats.map(f => ({ ...f, format_id:'ready' + f.format_id, url:f.url + '/ready' }));
    for (const f of data.formats) f.available_at = Date.now() / 1000 + 60;
    data.formats.push(...copies);
    seedVod(t, id, data);
    const request = t.mock.method(globalThis, 'fetch', async url => acceptedMedia(url));
    assert.match(await buildMPD(id), /height="1080"/);
    assert.deepEqual(request.mock.calls.map(c => c.arguments[0]).sort(), copies.map(f => f.url).sort());
  });

  it('chooses the earliest matching future tracks and excludes earlier incompatible copies', async t => {
    const id = 'WAITCOPY001';
    const data = vod('quick', id, [1080]);
    const time = Date.now() + 150;
    for (const f of [...data.formats]) {
      f.available_at = Date.now() / 1000 + 60;
      data.formats.push({ ...f, format_id:'early' + f.format_id, url:f.url + '/early', available_at:time / 1000 },
        { ...f, format_id:'wrong' + f.format_id, url:f.url + '/wrong', available_at:0,
          ...(f.height ? { fps:60 } : { language:'fr' }) });
    }
    seedVod(t, id, data);
    const calls = [];
    t.mock.method(globalThis, 'fetch', async url => {
      calls.push({ url, at:Date.now() });
      return acceptedMedia(url);
    });
    const manifest = await buildMPD(id);
    assert.match(manifest, /id="early1080"/);
    assert.match(manifest, /id="early0"/);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(c => c.url.endsWith('/early') && c.at >= time));
  });

  it('can start with a ready intermediate resolution then publish the full original ladder', async t => {
    const id = 'READYMID001';
    const data = vod('quick', id);
    const release = Promise.withResolvers();
    t.after(() => release.resolve());
    for (const f of data.formats) {
      f.width = f.height * 2;
      if (f.height && f.height !== 360) f.available_at = (Date.now() + 180) / 1000;
    }
    seedVod(t, id, data);
    t.mock.method(globalThis, 'fetch', async url => {
      if (!url.endsWith('/360') && !url.endsWith('/0')) await release.promise;
      return acceptedMedia(url);
    });
    const first = await buildMPD(id);
    assert.match(first, /height="360"/);
    assert.doesNotMatch(first, /height="1080"/);
    const generation = mpdCache.get(id).meta.generation;
    release.resolve();
    const full = await completedQualities(id, generation);
    for (const h of [144, 360, 480, 1080]) assert.ok(full.includes('height="' + h + '"'));
  });

  it('can start an equivalent available muxed file with the same audio and video quality', async t => {
    const id = 'MUXREADY001';
    const base = { ...vod('quick', id, [720]).formats[0], acodec:'mp4a', vbr:600, abr:120, language:'en' };
    const formats = [
      { ...base, available_at:Date.now() / 1000 + 60 },
      { ...base, format_id:'lower', url:base.url + '/lower', abr:60 },
      { ...base, format_id:'dub', url:base.url + '/dub', language:'fr' },
      { ...base, format_id:'ready', url:base.url + '/ready' },
    ];
    seedVod(t, id, { duration: 60, formats });
    const request = t.mock.method(globalThis, 'fetch', async url => acceptedMedia(url));
    const manifest = await buildMPD(id);
    assert.equal(manifest.source.selectedVariantId, 'ready');
    assert.deepEqual(request.mock.calls.map(c => c.arguments[0]), [base.url + '/ready']);
  });

  it('marks only short availability waits backed by retained VOD formats for automatic resume', async t => {
    const id = 'TIMEDWAIT01';
    const data = vod('quick', id, [1080]);
    seedVod(t, id, data);
    const request = t.mock.method(globalThis, 'fetch', async url => acceptedMedia(url));
    for (const f of data.formats) f.available_at = Date.now() / 1000 + 20;
    const result = await buildMPD(id);
    assert.equal(result.mediaPending, true);
    assert.ok(result.retryAfterSeconds >= 19 && result.retryAfterSeconds <= 21);
    formatCache.set(id, { data, expires: Date.now() + 3000 });
    assert.equal((await buildMPD(id)).mediaPending, false);
    assert.equal(request.mock.callCount(), 0);
  });

  it('cancels deferred preparation and returns a bounded retry for distant availability', async t => {
    const request = t.mock.method(globalThis, 'fetch', async url => acceptedMedia(url));
    const id = 'LATERTEST01';
    const data = vod('quick', id, [1080]);
    for (const f of data.formats) f.available_at = Date.now() / 1000 + 60;
    seedVod(t, id, data);
    const retry = await buildMPD(id);
    assert.ok(retry.retryAfterSeconds >= 59 && retry.retryAfterSeconds <= 61);
    const next = 'LATERTEST02';
    const deferred = vod('quick', next);
    for (const f of deferred.formats) f.available_at = Date.now() / 1000 + 5;
    seedVod(t, next, deferred);
    const controller = new AbortController();
    const building = buildMPD(next, { signal:controller.signal, priority:'prefetch' });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(building, { name:'AbortError' });
    assert.equal(request.mock.callCount(), 0);
    assert.equal(mpdCache.has(id) || mpdCache.has(next), false);
  });

  it('starts the phone pair first and releases HD even if both are still pending', { timeout:3000 }, async t => {
    const id = 'LEADTEST001';
    seedVod(t, id, vod('quick', 'primary'));
    const pair = Promise.withResolvers(), hd = Promise.withResolvers();
    t.after(() => pair.resolve());
    const calls = [];
    t.mock.method(globalThis, 'fetch', async url => {
      const track = url.split('/').at(-1);
      calls.push(track);
      if (track === '144' || track === '0') await pair.promise;
      if (track === '1080') hd.resolve();
      return acceptedMedia(url);
    });
    const building = buildMPD(id);
    await hd.promise;
    assert.deepEqual(calls, ['0','144','480','1080']);
    assert.equal(getOutboundMediaState().activeByPriority.interactive, 2);
    pair.resolve();
    assert.match(await building, /height="1080"/);
  });

  function seedVod(t, id, data) {
    formatCache.set(id, { data, expires: Date.now() + 60_000 });
    t.after(() => {
      mpdCache.delete(id);
      formatCache.delete(id);
      extractionInflight.delete('refresh:rich:' + id);
      for (const f of data.formats) urlLookup.delete(id + ':' + f.format_id);
    });
  }

  function deferredAlternatives(id, ms = 900) {
    const data = vod('quick', id, [360, 720]);
    const at = (Date.now() + ms) / 1000;
    for (const f of data.formats) f.available_at = at;
    const combined = [360, 720].map(height => ({
      format_id:'mux' + height, height, tbr:height + 128, vbr:height, abr:128, ext:'mp4',
      url:'https://fixture.googlevideo.com/' + id + '/mux' + height, vcodec:'avc1', acodec:'mp4a',
    }));
    data.formats.push(...combined, ...combined.map(f => ({ ...f, format_id:'hls' + f.height, protocol:'m3u8_native',
      manifest_url:'https://fixture.googlevideo.com/' + id + '/master.m3u8' })));
    return data;
  }

  it('reports opening-only media without replacing DASH or probing a partial ladder', async t => {
    const id = 'OPENONLY001';
    const data = deferredAlternatives(id, 150);
    data.formats = data.formats.filter(f => !['mux720', 'hls720'].includes(f.format_id));
    seedVod(t, id, data);
    const request = t.mock.method(globalThis, 'fetch', async url => acceptedMedia(url));
    assert.match(await buildMPD(id), /height="720"/);
    assert.ok(request.mock.calls.every(c => c.arguments[0].startsWith('https://example.test/')));
    for (const provider of ['hls', 'progressive']) {
      assert.ok(renderPerformanceMetrics().includes('playback_opening_candidates_total{provider="' + provider + '",state="opening_only"}'));
    }
  });

  it('inspects other masters independently and checks muxed copies before collapsing heights', async t => {
    for (const playlist of [true, false]) {
      const id = playlist ? 'OPENMAST001' : 'OPENCOPY001';
      const data = deferredAlternatives(id);
      data.formats = data.formats.filter(f => !f.format_id.startsWith(playlist ? 'mux' : 'hls'));
      const original = data.formats.at(-1);
      data.formats.unshift({ ...original, format_id: 'other', url: original.url + '/other', tbr: 2500,
        ...(playlist ? {manifest_url: original.manifest_url + '?partial'} : {language: 'de'}) });
      seedVod(t, id, data);
      t.after(() => hlsCache.delete(id));
      const request = t.mock.method(globalThis, 'fetch', async url => playlist
        ? new Response('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=640x360\n360.m3u8\n'
          + '#EXT-X-STREAM-INF:RESOLUTION=1280x720\n720.m3u8\n') : acceptedMedia(url));
      const result = await buildMPD(id);
      assert.equal(result.source.type, playlist ? 'hls' : 'progressive');
      assert.equal(request.mock.callCount(), 1);
      assert.equal(request.mock.calls[0].arguments[0], playlist ? original.manifest_url : original.url);
      if (!playlist) assert.deepEqual(result.source.variants.map(v => v.id), ['mux720','mux360']);
      request.mock.restore();
    }
  });

  it('waits for the earliest compatible future pair and publishes HD before slower qualities', async t => {
    const id = 'OPENLATE001';
    const data = vod('quick', id);
    const now = Date.now();
    for (const f of data.formats) {
      f.width = f.height * 2;
      f.available_at = (now + (f.height === 360 ? 130 : f.height ? 320 : 50)) / 1000;
    }
    const stalled = Promise.withResolvers();
    t.after(() => stalled.resolve());
    seedVod(t, id, data);
    const times = new Map();
    t.mock.method(globalThis, 'fetch', async url => {
      times.set(url, Date.now());
      if (url.endsWith('/144') || url.endsWith('/480')) await stalled.promise;
      return acceptedMedia(url);
    });
    const origins = [];
    const run = () => buildMPD(id, { onLookup: source => origins.push(source) });
    const [first, joined] = await Promise.all([run(), run()]);
    assert.equal(first, joined);
    assert.deepEqual(origins, ['formats', 'joined']);
    assert.match(first, /height="360"/);
    assert.doesNotMatch(first, /height="1080"/);
    const generation = mpdCache.get(id).meta.generation;
    const second = await completedQualities(id, generation, 1);
    assert.match(second, /height="1080"/);
    assert.match(second, /pending-qualities/);
    assert.equal(await completedQualities(id, 'stale', 1), null);
    stalled.resolve();
    const final = await completedQualities(id, generation);
    for (const height of [144, 360, 480, 1080]) assert.ok(final.includes('height="' + height + '"'));
    assert.doesNotMatch(final, /pending-qualities/);
    for (const f of data.formats) if (times.has(f.url)) assert.ok(times.get(f.url) >= f.available_at * 1000);
  });

  it('never probes a deferred optional worker track before availability', async t => {
    const { earlyMediaProbes } = await import('../routes/stream/media-validation.js');
    const { StartupTiming, recordLookupStage } = await import('../lib/startup-timing.js');
    const timing = new StartupTiming();
    const early = earlyMediaProbes(timing);
    const data = vod('quick', 'PROBEONLY01', [360, 1080]);
    data.formats[1].available_at = Date.now() / 1000 + 7;
    const request = t.mock.method(globalThis, 'fetch', async url => acceptedMedia(url));
    const ready = await timing.extract(async () => {
      await Promise.resolve();
      recordLookupStage('open', 30.4);
      recordLookupStage('open', 10);
      return early.start(data.formats, { duration: 60, live_status: 'not_live' });
    });
    recordLookupStage('open', 100);
    assert.deepEqual(timing.lookupMs, { open: 40 });
    assert.equal(ready, true);
    assert.equal(request.mock.callCount(), 2);
    assert.ok(!request.mock.calls.some(c => c.arguments[0].endsWith('/1080')));
    early.retain();
  });

  it('starts feed prediction only for foreground trusted navigations with a suitable connection', async () => {
    const { feedNavigation } = await import('../routes/feed-preparation.js');
    const allowed = extra => feedNavigation(name => ({
      'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'document', ...extra,
    })[name]);
    assert.equal(allowed({}), true);
    assert.equal(allowed({ 'Sec-Fetch-Site': 'none' }), true);
    assert.equal(allowed({ 'Sec-Fetch-Dest': 'empty', 'X-Playback-Feed': 'visible' }), true);
    for (const headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Dest': 'empty' },
      { 'Sec-Fetch-Dest': 'iframe' }, { 'Save-Data': 'on' }, { ECT: '3g' }, { 'Sec-Purpose': 'prefetch' }]) {
      assert.equal(allowed(headers), false);
    }
  });

  it('checks eligible providers together and only publishes the validated full-quality winner', async t => {
    const id = 'PLANVALID01';
    const data = deferredAlternatives(id);
    seedVod(t, id, data);
    t.after(() => hlsCache.delete(id));
    const requested = [];
    const request = t.mock.method(globalThis, 'fetch', async (url, init) => {
      requested.push(url);
      if (url.endsWith('m3u8')) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=640x360\n360.m3u8\n'
        + '#EXT-X-STREAM-INF:RESOLUTION=1280x720\n720.m3u8\n');
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    });
    const result = await buildMPD(id);
    assert.equal(result.source.type, 'hls');
    assert.equal(requested.length, 2);
    assert.ok(requested.every(url => url.endsWith('m3u8') || url.endsWith('mux720')));
    assert.ok(request.mock.calls.find(c => c.arguments[0].endsWith('mux720')).arguments[1].signal.aborted);
    assert.equal(urlLookup.has(id + ':mux720'), false);
    assert.equal(mpdCache.get(id).meta.playback, 'hls');
  });

  it('skips a partial playlist and publishes a validated progressive ladder once', async t => {
    const id = 'PLANPROGR01';
    const data = deferredAlternatives(id);
    seedVod(t, id, data);
    const request = t.mock.method(globalThis, 'fetch', async url => url.endsWith('m3u8')
      ? new Response('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=640x360\n360.m3u8\n') : acceptedMedia(url));
    const result = await buildMPD(id);
    assert.equal(result.source.type, 'progressive');
    assert.deepEqual(result.source.variants.map(f => f.height), [720,360]);
    assert.equal(request.mock.callCount(), 2);
    assert.equal(hlsCache.has(id), false);
  });

  it('honors excluded providers, audio, availability and every manual quality when choosing a shortcut', async t => {
    const id = 'PLANSAFETY1';
    const data = deferredAlternatives(id, 210);
    for (const f of data.formats) {
      if (f.format_id === 'mux720') f.language = 'fr';
      if (f.format_id === 'hls360') f.abr = 32;
    }
    seedVod(t, id, data);
    const request = t.mock.method(globalThis, 'fetch', async url => acceptedMedia(url));
    const mpd = await buildMPD(id);
    assert.match(mpd, /height="360"/);
    assert.ok(request.mock.calls.every(c => c.arguments[0].startsWith('https://example.test/')));
    const { planSources } = await import('../routes/stream/source-plan.js');
    const good = deferredAlternatives(id, 4000).formats;
    const plan = (formats, avoidHls = false, avoidProgressive = false) => planSources(formats,
      formats.filter(f => !f.protocol?.startsWith('m3u8')), null, { videos:good.slice(0,2), audios:[good[2]] },
      false, { avoidHls, avoidProgressive });
    assert.deepEqual(plan(good, true, true).alternatives, []);
    assert.deepEqual(plan(good, true).alternatives, ['progressive']);
    assert.deepEqual(plan(good, false, true).alternatives, ['hls']);
    for (const change of [{has_drm:true}, {vbr:1}, {available_at:Date.now()/1000 + 30}, {format_note:'DRC'}]) {
      assert.deepEqual(plan(good.map(f => f.height === 720 ? { ...f, ...change } : f)).alternatives, []);
    }
    assert.deepEqual(plan(good.slice(0,4)).alternatives, []);
  });

  it('keeps DASH available after invalid alternatives and leaves immediate tracks alone', async t => {
    const id = 'PLANFALLB01';
    const data = deferredAlternatives(id, 280);
    seedVod(t, id, data);
    const request = t.mock.method(globalThis, 'fetch', async url => url.includes('googlevideo')
      ? new Response('Not a video', { headers:{'content-type':'text/html'} }) : acceptedMedia(url));
    assert.match(await buildMPD(id), /height="360"/);
    assert.equal(request.mock.calls.filter(c => c.arguments[0].includes('googlevideo')).length, 2);
    const next = 'PLANREADY01';
    seedVod(t, next, deferredAlternatives(next, -1000));
    assert.match(await buildMPD(next), /height="360"/);
    assert.equal(request.mock.calls.filter(c => c.arguments[0].includes('googlevideo')).length, 2);
  });


  for (const audio of [true, false]) {
    it('starts with one equivalent delayed backup and retains the original ' + (audio ? 'audio' : 'video'), async t => {
      const id = audio ? 'BACKUPAUD01' : 'BACKUPVID01';
      const data = vod('quick', id, [1080]);
      const original = data.formats[audio ? 1 : 0];
      original.language = 'en';
      for (const [key, fields] of Object.entries({
        wrong: audio ? { language:'de' } : { fps:60 },
        lower: { tbr:32 }, future: {available_at:Date.now() / 1000 + 60},
        drm: {has_drm:true}, matching: {}, unused: {},
      })) {
        data.formats.push({ ...original, ...fields, format_id:key, url:original.url + '/' + key });
      }
      seedVod(t, id, data);
      const release = Promise.withResolvers();
      t.after(() => release.resolve());
      const request = t.mock.method(globalThis, 'fetch', async url => {
        if (url === original.url) await release.promise;
        return acceptedMedia(url);
      });
      const first = await buildMPD(id);
      assert.match(first, /id="matching"/);
      assert.equal(request.mock.callCount(), 3);
      assert.equal(request.mock.calls[2].arguments[0], original.url + '/matching');
      const generation = mpdCache.get(id).meta.generation;
      release.resolve();
      const final = await completedQualities(id, generation);
      assert.ok(final.includes('id="' + original.format_id + '"'));
      assert.match(final, /height="1080"/);
      assert.equal(request.mock.callCount(), 3);
    });
  }

  it('never spends a backup request on a slow optional quality', async t => {
    const id = 'OPTIONAL001';
    const data = vod('quick', id, [144, 1080]);
    data.formats.push({ ...data.formats[1], format_id:'extra', url:'https://example.test/extra' });
    seedVod(t, id, data);
    const request = t.mock.method(globalThis, 'fetch', async url => {
      if (url.endsWith('/1080')) await new Promise(resolve => setTimeout(resolve, 500));
      return acceptedMedia(url);
    });
    assert.match(await buildMPD(id), /height="144"/);
    await completedQualities(id, mpdCache.get(id).meta.generation);
    assert.equal(request.mock.callCount(), 3);
  });

  it('retains bounded alternate video indexes without downloading alternate media segments', async t => {
    const id = 'INDEXTEST01';
    const data = vod('quick', 'indexes', [144, 360, 720]);
    const [, middle, high] = data.formats;
    Object.assign(middle, { init_range: '0-799', index_range: '800-959' });
    Object.assign(high, { init_range: '0-799', index_range: '800-24000' });
    seedVod(t, id, data);
    const request = t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url !== middle.url) return acceptedMedia(url);
      const length = Number(init.headers.Range.split('-')[1]) + 1;
      return new Response(Buffer.alloc(length, 7), { status: 206, headers: {
        'content-type': 'video/mp4', 'content-range': 'bytes 0-' + (length - 1) + '/100000',
      } });
    });
    const mpd = await buildMPD(id);
    assert.match(mpd, /height="720"/);
    assert.equal(request.mock.callCount(), 4);
    const range = url => request.mock.calls.find(c => c.arguments[0] === url).arguments[1].headers.Range;
    assert.equal(range(middle.url), 'bytes=0-959');
    assert.equal(range(high.url), 'bytes=0-0');
    assert.equal((await startupRange(middle.url, 'bytes=0-799')).status, 206);
    assert.equal((await startupRange(middle.url, 'bytes=800-959')).headers.get('content-length'), '160');
    assert.equal(await startupRange(middle.url, 'bytes=960-999'), null);
    assert.equal(await startupRange(middle.url + '?new', 'bytes=0-799'), null);
  });

  it('renews a completely rejected quick generation once without redundant reserves or muxed probes', async t => {
    const id = 'COLDTEST001';
    const stale = vod('quick', 'old');
    stale.formats.push({ ...stale.formats[0], format_id: '18', acodec: 'mp4a', url: 'https://example.test/old/18' });
    const fresh = vod('standard', 'new');
    seedVod(t, id, stale);
    extractionInflight.set('refresh:rich:' + id, Promise.resolve(fresh));
    const calls = [];
    t.mock.method(globalThis, 'fetch', async url => {
      calls.push(url);
      return url.includes('/old/') ? new Response(null, { status: 403 }) : acceptedMedia(url);
    });
    const mpd = await buildMPD(id);
    assert.match(mpd, /height="1080"/);
    assert.equal(calls.filter(url => url.includes('/old/')).length, 4);
    assert.equal(calls.filter(url => url.includes('/new/')).length, 4);
    assert.equal(urlLookup.get(id + ':1080').url, 'https://example.test/new/1080');
    assert.equal(verificationDeadline(), 0);
  });

  it('rejects non-media responses without discarding playable tracks or treating them as expired', async t => {
    const id = 'COLDTEST004';
    seedVod(t, id, vod('quick', 'partial'));
    t.mock.method(globalThis, 'fetch', async url => {
      if (url.endsWith('/1080')) return new Response('error page', { headers: { 'content-type': 'text/html' } });
      if (url.endsWith('/144')) return new Response(null, { status: 204 });
      return acceptedMedia(url);
    });
    const mpd = await buildMPD(id);
    assert.match(mpd, /height="480"/);
    assert.doesNotMatch(mpd, /height="1080"|height="144"/);
  });

  for (const replace of [false, true]) {
    it('publishes the playable pair ahead of slow HD and ' + (replace ? 'discards a superseded upgrade' : 'adds HD without extraction'), { timeout: 3000 }, async t => {
      const id = replace ? 'COLDTEST002' : 'COLDTEST003';
      seedVod(t, id, vod('quick', 'first'));
      const release = Promise.withResolvers();
      t.after(() => release.resolve());
      const request = t.mock.method(globalThis, 'fetch', async url => {
        if (url.endsWith('/1080')) await release.promise;
        return acceptedMedia(url);
      });
      const prepared = t.mock.fn();
      const first = await buildMPD(id, { onPrepared: prepared });
      assert.match(first, /height="480"/);
      assert.doesNotMatch(first, /height="1080"/);
      assert.equal(prepared.mock.callCount(), 0);
      assert.equal(await buildMPD(id, { onPrepared: prepared }), first);
      assert.equal(prepared.mock.callCount(), 1);
      const generation = /pending-qualities" value="([0-9a-f]+)"/.exec(first)[1];
      assert.equal(await completedQualities(id, 'wrong'), null);
      const pending = completedQualities(id, generation);
      if (replace) mpdCache.set(id, { data: 'newer', expires: Date.now() + 10000 });
      release.resolve();
      const final = await pending;
      if (replace) {
        assert.equal(final, null);
        assert.equal(mpdCache.get(id).data, 'newer');
        assert.equal(urlLookup.get(id + ':1080'), undefined);
      } else {
        assert.match(final, /height="1080"/);
        assert.doesNotMatch(final, /pending-qualities/);
        assert.equal(await buildMPD(id), final);
        assert.equal(urlLookup.get(id + ':1080').url, 'https://example.test/first/1080');
      }
      assert.equal(request.mock.callCount(), 4);
    });
  }

  it('separates actual watch taps by preparation state without counting direct visits', () => {
    const events = ['prepared', 'unprepared', 'bogus', 'unprepared'].map((startupState, i) => ({
      type: 'first-frame', provider: 'native-dash', startupState, tapToFirstFrameMs: [1800, 2200, 400, 0][i],
    }));
    receivePlayerTelemetry({ body: { events } }, { json() {} });
    const metrics = renderPerformanceMetrics();
    assert.match(metrics, /player_tap_to_first_frame_ms_bucket\{preparation="prepared",provider="native-dash",le="2000"\} 1\n/);
    assert.match(metrics, /player_tap_to_first_frame_ms_bucket\{preparation="unprepared",provider="native-dash",le="2000"\} 0\n/);
    assert.match(metrics, /player_tap_to_first_frame_ms_count\{preparation="unprepared",provider="native-dash"\} 1\n/);
    assert.doesNotMatch(metrics, /preparation="bogus"/);
  });

  it('links a joined prediction and a cached watch to their own playback timings without identifier labels', async t => {
    const id = 'JOINTIME001';
    const data = vod('quick', id, [480]);
    for (const f of data.formats) f.available_at = (Date.now() + 120) / 1000;
    seedVod(t, id, data);
    const records = t.mock.method(logger, 'info', () => {});
    t.mock.method(globalThis, 'fetch', async url => acceptedMedia(url));
    const preparation = buildMPD(id, { priority:'prefetch' });
    const watch = attempt => runWithPlaybackTrace(attempt, () => buildMPD(id, { onPrepared() {} }));
    const [, manifest] = await Promise.all([preparation, watch('joined-01')]);
    assert.equal(await watch('cache-02'), manifest);
    receivePlayerTelemetry({ body:{ events:[{
      type:'first-frame', attemptId:'joined-01', tapToFirstFrameMs:1600, startupState:'unprepared',
      startupBufferMs:252, readyToFrameMs:45, provider:'native-dash',
    }] } }, { json() {} });
    const timings = records.mock.calls.filter(c => c.arguments[0].startsWith('playback-startup-')).map(c => c.arguments[1]);
    assert.deepEqual(timings.map(s => s.playbackAttemptId), ['joined-01','cache-02','joined-01']);
    assert.equal(timings[0].source, 'joined');
    assert.ok(timings[0].availabilityMs <= timings[0].buildMs && timings[0].extractionMs >= 0 && timings[0].validationMs >= 0);
    assert.equal(timings[1].source, 'cached');
    assert.equal(timings[1].availabilityMs, 0);
    assert.equal(timings[2].startupBufferMs, 252);
    assert.equal(timings[2].readyToFrameMs, 45);
    assert.doesNotMatch(renderPerformanceMetrics(), /cache-02|joined-01|JOINTIME001/);
  });

  it('separates the tap, buffer readiness, browser denial and manual play without raw identifiers', () => {
    const events = [
      { type:'play-request', playOrigin:'tap', tapElapsedMs:9 },
      { type:'play-result', playOrigin:'tap', playResult:'blocked', tapElapsedMs:90 },
      { type:'startup-buffer-ready', tapElapsedMs:1700 },
      { type:'play-request', playOrigin:'manual', tapElapsedMs:2900 },
      { type:'play-result', playOrigin:'manual', playResult:'accepted', tapElapsedMs:3012 },
      { type:'play-result', playOrigin:'unsafe-label', playResult:'unsafe-label', tapElapsedMs:910 },
      { type:'play-request', playOrigin:'tap', tapElapsedMs:null },
    ].map(e => ({ ...e, standalone:true }));
    receivePlayerTelemetry({ headers:{ 'user-agent':'iPhone' }, body:{ events } }, { json() {} });
    const metrics = renderPerformanceMetrics();
    assert.match(metrics, /player_tap_play_ms_count\{device="iphone_pwa",origin="tap",result="requested"\} 1\n/);
    assert.match(metrics, /player_tap_play_ms_sum\{device="iphone_pwa",origin="tap",result="blocked"\} 90\n/);
    assert.match(metrics, /player_tap_stage_ms_sum\{device="iphone_pwa",stage="startup-buffer-ready"\} 1700\n/);
    assert.match(metrics, /player_tap_play_ms_sum\{device="iphone_pwa",origin="manual",result="accepted"\} 3012\n/);
    assert.doesNotMatch(metrics, /unsafe-label/);
  });

  it('starts replacement audio while video is pending and warms the phone’s startup quality', async (t) => {
    const videoId = 'PAIRTEST001';
    const formats = [
      ['low', 144, 50], ['mid', 480, 125], ['high', 1080, 800],
      ['original', 0, 128], ['backup', 0, 96],
    ].map(([id, height, tbr]) => ({
      format_id: id, url: 'https://example.test/' + id, height, tbr,
      ext: height ? 'mp4' : 'm4a', vcodec: height ? 'avc1' : 'none', acodec: height ? 'none' : 'mp4a',
      init_range: '0-1', index_range: '2-3',
    }));
    formatCache.set(videoId, { data: { duration: 20, formats }, expires: Date.now() + 60_000 });
    const video = Promise.withResolvers();
    const audio = Promise.withResolvers();
    const ranges = {};
    t.after(() => {
      video.resolve();
      mpdCache.delete(videoId);
      formatCache.delete(videoId);
      for (const f of formats) urlLookup.delete(videoId + ':' + f.format_id);
    });
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const id = url.split('/').at(-1);
      ranges[id] = init.headers.Range;
      if (id === 'original') return new Response(null, { status: 403 });
      if (id === 'high') await video.promise;
      if (id === 'backup') audio.resolve();
      return new Response('data', { status: 206, headers: {
        'content-type': id === 'backup' ? 'audio/mp4' : 'video/mp4', 'content-range': 'bytes 0-3/40',
      } });
    });
    const building = buildMPD(videoId);
    const timeout = setTimeout(() => audio.reject(new Error('replacement blocked on video')), 2000);
    try { await audio.promise; } finally { clearTimeout(timeout); video.resolve(); }
    const mpd = await building;
    for (const id of ['low', 'mid', 'high', 'backup']) assert.ok(mpd.includes('id="' + id + '"'));
    assert.ok(!mpd.includes('id="original"'));
    assert.equal(ranges.low, 'bytes=0-0');
    assert.equal(ranges.high, 'bytes=0-0');
    for (const id of ['mid', 'backup']) {
      assert.equal(ranges[id], 'bytes=0-262143');
      assert.equal(await (await startupRange('https://example.test/' + id, 'bytes=0-1')).text(), 'da');
    }
  });

  it('retains low and high AVC options if the first video links are rejected', async (t) => {
    const videoId = 'PAIRTEST002';
    const formats = [144, 240, 360, 480, 720, 1080].map(height => ({
      format_id: String(height), url: 'https://example.test/v' + height, height, tbr: height,
      ext: 'mp4', vcodec: 'avc1', acodec: 'none', init_range: '0-1', index_range: '2-3',
    }));
    formats.unshift({ ...formats[0], vcodec: 'av01', format_id: 'av1', url: 'https://example.test/av1' });
    formats.push({ ...formats[0], vcodec: 'none', acodec: 'mp4a', ext: 'm4a', format_id: 'audio', url: 'https://example.test/audio' });
    formatCache.set(videoId, { data: { duration: 30, formats }, expires: Date.now() + 60_000 });
    t.after(() => {
      mpdCache.delete(videoId);
      formatCache.delete(videoId);
      for (const f of formats) urlLookup.delete(videoId + ':' + f.format_id);
    });
    const request = t.mock.method(globalThis, 'fetch', async url => {
      if (/v(144|480|1080)$/.test(url)) return new Response(null, { status: 403 });
      return new Response('data', { status: 206, headers: {
        'content-type': url.endsWith('audio') ? 'audio/mp4' : 'video/mp4', 'content-range': 'bytes 0-3/40',
      } });
    });
    const mpd = await buildMPD(videoId);
    assert.match(mpd, /height="240"/);
    assert.match(mpd, /height="720"/);
    assert.doesNotMatch(mpd, /height="144"|height="480"|height="1080"/);
    assert.equal(request.mock.callCount(), 6);
  });

  it('ranks a bounded prediction by progress, channel preference, and viewing behavior', async () => {
    const cards = predictionCandidates(['a','b','c','d'].map(channelId => ({
      videoId: 'PREDICT000' + channelId, channelId,
    })));
    const [a, b, c, d] = cards.map(card => card.videoId);
    assert.deepEqual(predictionCandidates([...cards, ...cards, ...cards]), []);
    assert.deepEqual(predictionCandidates([{ videoId: '../invalid' }]), []);
    const signals = {
      dismissedVideoIds: [], ratingRows: [], mutedChannelIdRows: [], boostedChannelIdRows: [],
      watchLaterVideoIdRows: [], channelBehaviors: {},
    };
    const progress = {}, history = [], liveStatuses = {};
    const db = {
      getThumbnailMetadata: () => ({ liveStatuses, channelIds: { [b]: 'stored' } }),
      getWatchTimes: user => { assert.equal(user, 'account'); return progress; },
      getExploreWatchTimes: (user, days, count) => {
        assert.deepEqual([user, days, count], ['account', 90, 32]);
        return history;
      },
      getExploreUserSignals: () => signals,
    };
    const choose = () => selectPrediction(db, 'account', cards);
    assert.equal(await choose(), a);
    signals.channelBehaviors.d = { impressions:5, clicks:2, bounces:0, returns:1 };
    assert.equal(await choose(), d);
    history.push({ video_id:'older', channel_id:'c', completion:0.8 });
    assert.equal(await choose(), c);
    signals.boostedChannelIdRows.push('stored');
    assert.equal(await choose(), b);
    progress[d] = { last_position:20, duration:60 };
    assert.equal(await choose(), d);
    assert.equal(await selectPrediction(db, 'account', cards, id => id === d), b);
    assert.equal(await selectPrediction(db, 'account', cards, () => true), d);
    signals.mutedChannelIdRows.push('d');
    signals.dismissedVideoIds.push(b);
    signals.ratingRows.push({ video_id:c, rating:-1 });
    assert.equal(await choose(), a);
    liveStatuses[a] = 'is_upcoming';
    assert.equal(await choose(), '');
    liveStatuses[a] = 'not_live';
    history.push({ video_id:a, completion:1 });
    assert.equal(await choose(), '');
  });

  it('attributes one prediction per session, including unused work and actual iPhone PWA taps', t => {
    t.mock.timers.enable({ apis:['setTimeout', 'Date'], now:10000 });
    const id = 'PREDICT0001';
    trackPrediction('one', id, 'ranked')('ready');
    trackPrediction('two', id, 'ranked')('ready');
    assert.equal(claimPrediction('three', id, true), 'none');
    assert.equal(claimPrediction('one', id, true), 'ranked');
    assert.equal(claimPrediction('one', id, true), 'none');
    t.mock.timers.tick(300_001);
    assert.equal(claimPrediction('two', id, true), 'none');
    const events = [2000, 2001, 0].map((tapToFirstFrameMs, i) => ({
      type:'first-frame', provider:'native', standalone:true, tapToFirstFrameMs,
      predictionSource:i ? 'untrusted-source' : 'ranked',
    }));
    receivePlayerTelemetry({ body:{ events }, headers:{ 'user-agent':'Mozilla/5.0 (iPhone)' } }, { json() {} });
    const metrics = renderPerformanceMetrics();
    assert.match(metrics, /playback_prediction_total\{result="hit",source="ranked"\} 1\n/);
    assert.match(metrics, /playback_prediction_total\{result="unused",source="ranked"\} 1\n/);
    assert.match(metrics, /player_tap_target_total\{device="iphone_pwa",result="within_2s",source="ranked"\} 1\n/);
    assert.match(metrics, /player_tap_target_total\{device="iphone_pwa",result="over_2s",source="none"\} 1\n/);
    assert.match(metrics, /player_iphone_tap_to_first_frame_ms_sum\{device="iphone_pwa",source="ranked"\} 2000\n/);
    assert.doesNotMatch(metrics, /untrusted-source|PREDICT0001/);
  });

  it('adjusts preparation capacity under CPU, memory and queue pressure and reserves normal lookups', async () => {
    assert.equal(preparationIntervalMs(0.1, 1, 0, 320), 12000);
    for (const sample of [[0.6, 0, 0, 320], [0, 9, 0, 320], [0, 0, 2, 300], [0, 0, 0, 210]]) {
      assert.equal(preparationIntervalMs(...sample), 30000);
    }
    for (const sample of [[1, 0, 0, 300], [0, 25, 0, 320], [0, 0, 6, 320], [0, 0, 0, 128]]) {
      assert.equal(preparationIntervalMs(...sample), 0);
    }
    const count = (video, prediction = false) => requestAdmission.consumeExtraction('idle-budget', video, prediction);
    assert.equal(await count('a', true), true);
    assert.equal(await count('b', true), true);
    assert.equal(await count('c', true), false);
    for (const id of ['a', 'b', 'c', 'd', 'e']) assert.equal(await count(id), true);
    assert.equal(await count('f'), false);
  });

  it('gives playback priority, shares a correct prediction and limits speculative starts', async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const first = 'FEEDTEST001', next = 'FEEDTEST002', other = 'FEEDTEST003';
    const admit = t.mock.fn(async () => true);
    const started = Promise.withResolvers();
    const claimed = Promise.withResolvers();
    const finish = Promise.withResolvers();
    for (const id of [first, next, other]) {
      const format = { format_id: '18', url: 'https://example.test/' + id, height: 360, ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a' };
      formatCache.set(id, { data: { formats: [format], duration: 60 }, expires: now + 600_000 });
      t.after(() => {
        finish.resolve();
        formatCache.delete(id);
        mpdCache.delete(id);
        urlLookup.delete(id + ':18');
      });
    }
    const request = t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url.endsWith(first)) {
        started.resolve();
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
      }
      if (url.endsWith(next)) { claimed.resolve(); await finish.promise; }
      return new Response('data', { status: 206, headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/40' } });
    });
    const prepare = (id, ms = 12000, source = 'feed') => prepareFeedVideo(id, admit, source, async () => ms);
    assert.equal((await prepare(first, 0)).state, 'pressure');
    assert.equal(admit.mock.callCount(), 0);
    const prediction = await prepare(first);
    assert.equal(prediction.state, 'started');
    await started.promise;
    assert.equal((await prepare(next, 12000, 'queue')).state, 'busy');
    await buildMPD(other);
    await prediction.completion;
    assert.equal(mpdCache.has(first), false);
    assert.equal((await prepare(next)).retrySeconds, 12);
    assert.equal(admit.mock.callCount(), 1);
    now += 12_000;
    assert.equal((await prepare(next, 30000)).retrySeconds, 18);
    assert.equal((await prepareFeedVideo(next, async () => false, 'feed', async () => 12000)).state, 'limited');
    const correct = await prepare(next, 12000, 'queue');
    assert.equal(correct.state, 'started');
    await claimed.promise;
    const watching = buildMPD(next);
    await buildMPD(other);
    finish.resolve();
    await correct.completion;
    assert.equal((await watching).source.type, 'progressive');
    assert.equal((await prepare(next)).state, 'cached');
    for (const id of [first, next]) {
      assert.equal(request.mock.calls.filter(call => call.arguments[0].endsWith(id)).length, 1);
    }
    assert.equal(admit.mock.callCount(), 2);
  });

  it('only lets a healthy, admitted touch replace its own unclaimed prediction', async t => {
    const first = 'TOUCHTEST01', second = 'TOUCHTEST02';
    const now = Date.now() + 120_000;
    t.mock.method(Date, 'now', () => now);
    const started = Promise.withResolvers();
    for (const id of [first, second]) {
      const format = { format_id:'18', url:'https://example.test/' + id, height:360, ext:'mp4', vcodec:'avc1', acodec:'mp4a' };
      formatCache.set(id, { data:{ formats:[format], duration:60 }, expires:now + 600_000 });
      t.after(() => {
        formatCache.delete(id);
        mpdCache.delete(id);
        urlLookup.delete(id + ':18');
      });
    }
    const request = t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url.endsWith(first)) {
        started.resolve();
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
      }
      return new Response('data', { status:206, headers:{ 'content-type':'video/mp4', 'content-range':'bytes 0-3/40' } });
    });
    const touch = (id, owner, ms = 12000, admitted = true) =>
      prepareFeedVideo(id, async () => admitted, 'touch', async () => ms, owner);
    const guess = await prepareFeedVideo(first, async () => true, 'ranked', async () => 12000, 'owner');
    assert.equal(guess.state, 'started');
    await started.promise;
    assert.equal((await touch(first, 'owner')).state, 'joined');
    assert.equal((await touch(second, 'different')).state, 'busy');
    assert.equal((await touch(second, 'owner', 0)).state, 'pressure');
    assert.equal((await touch(second, 'owner', 30000)).state, 'cooldown');
    assert.equal((await touch(second, 'owner', 12000, false)).state, 'limited');
    assert.equal(request.mock.calls[0].arguments[1].signal.aborted, false);
    const selected = await touch(second, 'owner');
    assert.equal(selected.state, 'started');
    assert.equal(request.mock.calls[0].arguments[1].signal.aborted, true);
    assert.equal(claimPrediction('owner', second, false), 'touch');
    await Promise.all([selected.completion, buildMPD(second)]);
    assert.equal(request.mock.callCount(), 2);
    assert.equal(claimPrediction('owner', first, false), 'none');
  });

  it('releases the preparation slot during a source wait and protects claimed work from a stale deadline', async t => {
    t.mock.timers.enable({ apis:['setTimeout', 'Date'], now:Date.now() });
    const finish = Promise.withResolvers();
    const first = 'SLEEPTEST01', second = 'SLEEPTEST02';
    const signals = new Map();
    const scheduler = createPreparationScheduler(async (id, options) => {
      signals.set(id, options.signal);
      if (id === first) await scheduler.park(options.signal, Date.now() + 14000);
      await finish.promise;
    }, () => 0);
    const prepare = id => scheduler.prepare(id, async () => true, 'feed', async () => 12000);
    const a = await prepare(first);
    assert.equal(a.state, 'started');
    assert.equal(scheduler.idle(), true);
    assert.equal((await prepare(first)).state, 'joined');
    t.mock.timers.tick(12000);
    const b = await prepare(second);
    assert.equal(b.state, 'started');
    assert.equal(scheduler.idle(), false);
    scheduler.claim(first, true);
    t.mock.timers.tick(30000);
    assert.equal(signals.get(first).aborted, false);
    assert.equal(signals.get(second).aborted, true);
    finish.resolve();
    await Promise.all([a.completion, b.completion]);
    assert.equal(scheduler.idle(), true);
  });

  it('rechecks server pressure before resuming a sleeping preparation', async () => {
    const id = 'SLEEPTEST03';
    let checks = 0, resumed = false;
    const scheduler = createPreparationScheduler(async (_, { signal }) => {
      await scheduler.park(signal, Date.now() + 380);
      resumed = true;
    }, () => 0);
    const result = await scheduler.prepare(id, async () => true, 'ranked', async () => ++checks === 1 ? 12000 : 0);
    await result.completion;
    assert.equal(checks, 2);
    assert.equal(resumed, false);
    assert.equal(scheduler.idle(), true);
  });

  it('counts the entire navigation up to the first moving frame against two seconds', () => {
    const events = [2000, 2001].map(pageToFirstFrameMs => ({
      type: 'first-frame', provider: 'native-dash', pageToFirstFrameMs, videoStartupMs: 100,
    }));
    receivePlayerTelemetry({ body: { events } }, { json() {} });
    assert.match(renderPerformanceMetrics(), /player_page_to_first_frame_ms_bucket\{provider="native-dash",le="2000"\} 1\n/);
  });
});

describe('Progressive rendition discovery', () => {
  it('preserves one playable muxed format per height and prefers compatible codecs', () => {
    const formats = selectProgressiveFormats([
      { format_id: 'dash-video', url: 'https://media/video', height: 1080, vcodec: 'avc1.640028', acodec: 'none', ext: 'mp4' },
      { format_id: 'audio-only', url: 'https://media/audio', vcodec: 'none', acodec: 'mp4a.40.2', ext: 'm4a' },
      { format_id: '360-webm', url: 'https://media/360-webm', height: 360, vcodec: 'vp9', acodec: 'opus', ext: 'webm', tbr: 500 },
      { format_id: '360-mp4', url: 'https://media/360-mp4', height: 360, vcodec: 'avc1.4d401e', acodec: 'mp4a.40.2', ext: 'mp4', tbr: 450 },
      { format_id: '720-mp4', url: 'https://media/720', height: 720, vcodec: 'avc1.64001f', acodec: 'mp4a.40.2', ext: 'mp4', tbr: 1200 },
      { format_id: '240-mp4', url: 'https://media/240', height: 240, vcodec: 'avc1.4d400d', acodec: 'mp4a.40.2', ext: 'mp4', tbr: 250 },
    ]);

    assert.deepStrictEqual(formats.map(format => format.format_id), [
      '720-mp4',
      '360-mp4',
      '240-mp4',
    ]);
  });

  it('renews rejected progressive URLs once before publication and serves the WebKit probe locally', async (t) => {
    const videoId = 'WEBKITTEST1';
    const source = name => ({
      duration: 600,
      formats: [{ format_id: '18', height: 360, ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a',
        url: 'https://example.test/' + name }],
    });
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      calls.push([url, init.headers.Range]);
      if (url.endsWith('/stale')) return new Response(null, { status: 403 });
      return new Response('test', { status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-3/4' } });
    });
    const key = 'refresh:rich:' + videoId;
    try {
      formatCache.set(videoId, { data: source('stale'), expires: Date.now() + 10000 });
      extractionInflight.set(key, Promise.resolve(source('fresh')));
      const [first, second] = await Promise.all([buildMPD(videoId), buildMPD(videoId)]);
      assert.deepStrictEqual(first, second);
      assert.equal(first.source.type, 'progressive');
      const url = urlLookup.get(videoId + ':18').url;
      assert.equal(url, 'https://example.test/fresh');
      assert.equal(await (await startupRange(url, 'bytes=0-1')).text(), 'te');
      assert.deepStrictEqual(calls.map(([u]) => u), ['https://example.test/stale', url]);
      assert.match(renderPerformanceMetrics(), /playback_media_rejections_total.*403/);
      assert.equal(verificationDeadline(), 0);
      assert.match(calls[1][1], /^bytes=0-\d+$/);
      mpdCache.delete(videoId);
      formatCache.set(videoId, { data: source('stale'), expires: Date.now() + 10000 });
      extractionInflight.set(key, Promise.resolve(source('stale')));
      assert.equal(await buildMPD(videoId), null);
      assert.equal(mpdCache.has(videoId), false);
      assert.equal(calls.length, 4);
    } finally {
      extractionInflight.delete(key);
      formatCache.delete(videoId);
      mpdCache.delete(videoId);
      urlLookup.delete(videoId + ':18');
    }
  });

  it('invalidates cached progressive manifests that predate the rendition ladder', () => {
    assert.strictEqual(isCurrentManifestShape({ progressive: '/api/stream/video/progressive' }), false);
    assert.strictEqual(isCurrentManifestShape({
      progressive: '/api/stream/video/fmt/18',
      progressiveFormats: [{ id: '18', url: '/api/stream/video/fmt/18', height: 360 }],
    }), true);
    assert.strictEqual(isCurrentManifestShape({
      source: {
        type: 'progressive',
        url: '/api/stream/video/fmt/18',
        variants: [{ id: '18', url: '/api/stream/video/fmt/18', height: 360 }],
      },
    }), true);
    assert.strictEqual(isCurrentManifestShape({
      source: { type: 'progressive', url: '/api/stream/video/fmt/18', variants: [] },
    }), false);
    assert.strictEqual(isCurrentManifestShape({ hls: '/api/stream/video/hls.m3u8' }), true);
  });
});

describe('Watch chapters', () => {
  function chapterData(videoId) {
    const marker = (timeRangeStartMillis, title) => ({ chapterRenderer: { timeRangeStartMillis, title } });
    const markersMap = [
      { key: 'HEATSEEKER', value: {} },
      { key: 'AUTO_CHAPTERS', value: { chapters: [
        marker(0, { simpleText: 'Intro' }), marker(642240, { runs: [{ text: 'Second' }] }),
        marker(642240, { simpleText: 'Duplicate' }), marker(-1, { simpleText: 'Invalid' }),
      ] } },
    ];
    return { currentVideoEndpoint: { watchEndpoint: { videoId } },
      playerOverlays: { playerOverlayRenderer: { decoratedPlayerBarRenderer: {
        decoratedPlayerBarRenderer: { playerBar: { multiMarkersPlayerBarRenderer: { markersMap } } },
      } } } };
  }

  it('reads automatic watch-page chapters independently of playback and shares the lookup', async (t) => {
    const videoId = 'CHAPTERTEST';
    const data = chapterData(videoId);
    const request = t.mock.method(globalThis, 'fetch', async () =>
      new Response('<script>var ytInitialData = ' + JSON.stringify(data) + ';</script>'));
    const [a, b] = await Promise.all([getWatchChapters(videoId, 3027), getWatchChapters(videoId, 3027)]);
    assert.deepStrictEqual(a, [
      { title: 'Intro', start_time: 0, end_time: 642.24 },
      { title: 'Second', start_time: 642.24, end_time: 3027 },
    ]);
    assert.deepStrictEqual(a, b);
    assert.deepStrictEqual(await getWatchChapters(videoId, 3027), a);
    assert.equal(request.mock.callCount(), 1);
    assert.deepStrictEqual(await getWatchChapters('OTHERTEST01', 3027), []);
  });

  it('reuses pending and cached video details without requesting a watch page', async (t) => {
    const videoId = 'DETAILSCHAP';
    t.after(() => youtubeCache.watchNext.deleteLocal(videoId));
    const request = t.mock.method(globalThis, 'fetch', async () => {
      await new Promise(resolve => setImmediate(resolve));
      return Response.json(chapterData(videoId));
    });
    const [snapshot, chapters] = await Promise.all([
      getWatchNextSnapshot(videoId), getWatchChapters(videoId, 3027),
    ]);
    assert.equal(chapters.length, 2);
    assert.deepStrictEqual(chapters[1], { title: 'Second', start_time: 642.24, end_time: 3027 });
    assert.equal((await getWatchChapters(videoId, 1500))[1].end_time, 1500);
    assert.equal(request.mock.callCount(), 1);
    const partial = parseWatchNextSnapshot(chapterData('OTHERTEST01'), videoId);
    assert.equal(partial.chapters, undefined);
    assert.deepStrictEqual(mergeWatchNextSnapshots(snapshot, partial).chapters, snapshot.chapters);
  });

  it('fills an empty chapter lookup from details that arrive during or after the page request', async (t) => {
    for (const videoId of ['CHAPDURING1', 'CHAPAFTER01']) {
      t.after(() => youtubeCache.watchNext.deleteLocal(videoId));
      const snapshot = parseWatchNextSnapshot(chapterData(videoId), videoId);
      const remember = () => youtubeCache.watchNext.set(videoId, { data: snapshot, expires: Date.now() + 60_000 });
      const request = t.mock.method(globalThis, 'fetch', async () => {
        if (videoId === 'CHAPDURING1') remember();
        return new Response('<script>var ytInitialData = {};</script>');
      });
      const first = await getWatchChapters(videoId, 3027);
      assert.equal(first.length, videoId === 'CHAPDURING1' ? 2 : 0);
      if (!first.length) remember();
      assert.equal((await getWatchChapters(videoId, 3027)).length, 2);
      assert.equal(request.mock.callCount(), 1);
      request.mock.restore();
    }
  });
});

describe('YouTube RSS channel identity', () => {
  it('accepts the prefixless yt:channelId returned for a UC channel URL', () => {
    assert.strictEqual(
      rssResponseMatchesChannel('UCbJM1gNba1wxN1GKDcBn0bw', 'bJM1gNba1wxN1GKDcBn0bw'),
      true,
    );
  });

  it('still rejects malformed and mismatched feed identities', () => {
    assert.strictEqual(
      rssResponseMatchesChannel('UCbJM1gNba1wxN1GKDcBn0bw', 'nty0z0pNRDgnuoirYXnC5A'),
      false,
    );
    assert.strictEqual(rssResponseMatchesChannel('not-a-channel', 'not-a-channel'), false);
  });
});

describe('stat count formatting', () => {
  it('preserves compact counts without manufacturing precision', () => {
    assert.strictEqual(formatStatCount('1.9K'), '1.9K');
    assert.strictEqual(formatStatCount('4.2M'), '4.2M');
  });

  it('groups exact counts and never renders invalid numeric sentinels', () => {
    assert.strictEqual(formatStatCount('1900'), '1,900');
    assert.strictEqual(formatStatCount('001900'), '1,900');
    assert.strictEqual(formatStatCount(1234567), '1,234,567');
    assert.strictEqual(formatStatCount(Number.NaN), '');
    assert.strictEqual(formatStatCount('NaN'), '');
  });
});

describe('server-rendered relative time', () => {
  const now = Date.parse('2026-08-10T12:00:00.000Z');

  it('renders the same compact labels used by the browser on a cold document', () => {
    assert.strictEqual(formatRelativeTime('2026-08-10T11:59:31.000Z', now), 'just now');
    assert.strictEqual(formatRelativeTime('2026-08-08T12:00:00.000Z', now), '2 days ago');
    assert.strictEqual(formatRelativeTime('2025-08-10T12:00:00.000Z', now), '1 year ago');
    assert.strictEqual(formatRelativeTime('2009-10-24T07:00:00.000Z', now), '16 years ago');
    assert.strictEqual(formatRelativeTime('not-a-date', now), '');
  });
});

describe('Innertube live playback normalization', () => {
  const allowed = (url) => new URL(url).hostname.endsWith('.googlevideo.com');

  it('preserves the live HLS master as a first-class stream format', () => {
    const info = normalizeInnertubePlayerResponse({
      streamingData: {
        hlsManifestUrl: 'https://manifest.googlevideo.com/live/master.m3u8',
        dashManifestUrl: 'https://manifest.googlevideo.com/live/manifest.mpd',
        adaptiveFormats: [{
          itag: 134,
          url: 'https://rr1.googlevideo.com/videoplayback',
          mimeType: 'video/mp4; codecs="avc1.4d401e"',
          height: 360,
          width: 640,
          bitrate: 500000,
          targetDurationSec: 1,
        }],
      },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [{
            baseUrl: 'https://rr1.googlevideo.com/timedtext?lang=en',
            languageCode: 'en',
            kind: 'asr',
            name: { simpleText: 'English' },
          }],
        },
      },
      videoDetails: {
        title: 'Active broadcast',
        isLiveContent: true,
        lengthSeconds: '0',
      },
    }, allowed);

    assert.strictEqual(info.live_status, 'is_live');
    assert.strictEqual(info.is_live, true);
    assert.strictEqual(info.formats[0].protocol, 'm3u8_native');
    assert.strictEqual(info.formats[0].url, 'https://manifest.googlevideo.com/live/master.m3u8');
    assert.strictEqual(info.formats[1].target_duration, 1);
    assert.strictEqual(info.automatic_captions['en-orig'][0].ext, 'vtt');
    assert.match(info.automatic_captions['en-orig'][0].url, /[?&]fmt=vtt/);
    assert.deepStrictEqual(listAvailableSubtitleTracks(info), [
      { lang: 'en-orig', name: 'English (auto)', auto: true },
    ]);
  });

  it('turns an ended broadcast into was_live instead of retaining stale is_live state', () => {
    const info = normalizeInnertubePlayerResponse({
      streamingData: { adaptiveFormats: [] },
      videoDetails: {
        title: 'Ended broadcast',
        isLiveContent: true,
        lengthSeconds: '13056',
      },
      microformat: {
        playerMicroformatRenderer: {
          liveBroadcastDetails: {
            isLiveNow: false,
            startTimestamp: '2026-08-08T19:38:56Z',
            endTimestamp: '2026-08-08T23:16:42Z',
          },
        },
      },
    }, allowed);

    assert.strictEqual(info.live_status, 'was_live');
    assert.strictEqual(info.is_live, false);
    assert.strictEqual(info.was_live, true);
  });

  it('retains trusted MP4 box ranges so cold manifests do not need CDN probes', () => {
    const info = normalizeInnertubePlayerResponse({
      streamingData: { adaptiveFormats: [{
        itag: 137,
        url: 'https://rr1.googlevideo.com/videoplayback',
        mimeType: 'video/mp4; codecs="avc1.640028"',
        height: 1080,
        width: 1920,
        bitrate: 4_000_000,
        initRange: { start: '0', end: '739' },
        indexRange: { start: '740', end: '1203' },
      }] },
      videoDetails: { lengthSeconds: '60' },
    }, allowed);

    assert.strictEqual(info.formats[0].init_range, '0-739');
    assert.strictEqual(info.formats[0].index_range, '740-1203');
    assert.deepStrictEqual(sourceMP4Ranges(info.formats[0]), {
      initRange: '0-739',
      indexRange: '740-1203',
    });
    assert.deepStrictEqual(sourceMP4Ranges({ init_range: 'nope', index_range: '1-2' }), null);
    const compacted = compactExtractionResult(info);
    assert.strictEqual(compacted.formats[0].init_range, '0-739');
    assert.strictEqual(compacted.formats[0].index_range, '740-1203');
  });
});

describe('Innertube scheduled playback state', () => {
  it('returns the player countdown contract instead of a generic extraction failure', () => {
    const scheduledSeconds = Math.floor(Date.now() / 1000) + 16 * 24 * 60 * 60;
    const result = parseInnertubeUnavailable('UPCOMING001', {
      playabilityStatus: {
        status: 'LIVE_STREAM_OFFLINE',
        reason: 'This live event will begin in 16 days.',
        liveStreamability: {
          liveStreamabilityRenderer: {
            offlineSlate: {
              liveStreamOfflineSlateRenderer: {
                scheduledStartTime: String(scheduledSeconds),
              },
            },
          },
        },
      },
      videoDetails: {
        title: 'Scheduled broadcast',
        channelId: 'UC123',
        author: 'Channel',
        isLiveContent: true,
      },
    });

    assert.strictEqual(result._permanent, true);
    assert.strictEqual(result._extractedVia, 'innertube');
    assert.strictEqual(result.live_status, 'is_upcoming');
    assert.strictEqual(result._unavailable, 'This live event will begin in 16 days.');
    assert.strictEqual(result._scheduledStart, new Date(scheduledSeconds * 1000).toISOString());
  });

  it('leaves authentication failures available to independent fallbacks', () => {
    assert.strictEqual(parseInnertubeUnavailable('UPCOMING001', {
      playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' },
    }), null);
  });

  it('preserves an ended livestream as a permanent source state', () => {
    const result = parseInnertubeUnavailable('ENDEDLIVE01', {
      playabilityStatus: {
        status: 'UNPLAYABLE',
        reason: 'This live stream recording is not available.',
      },
      videoDetails: { isLiveContent: true },
    });
    assert.strictEqual(result._permanent, true);
    assert.strictEqual(result.live_status, 'was_live');
    assert.strictEqual(result.was_live, true);
    assert.strictEqual(result.is_live, false);
  });
});

describe('YouTube extraction reliability', () => {
  it('opens the circuit after consecutive failures and keeps a stable cooldown', ({ mock }) => {
    mock.timers.enable({ apis: ['Date'], now: 1000 });
    const circuit = createCircuitBreaker('test-extractor', { threshold: 3, cooldownMs: 1000 });
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.equal(circuit.isOpen, false);
      circuit.recordFailure();
    }
    assert.equal(circuit.isOpen, true);
    mock.timers.tick(999);
    circuit.recordFailure();
    assert.equal(circuit.isOpen, true);
    mock.timers.tick(1);
    assert.equal(circuit.isOpen, false);

    circuit.recordFailure();
    circuit.recordSuccess();
    circuit.recordFailure();
    circuit.recordFailure();
    assert.equal(circuit.isOpen, false);
  });

  for (const { name, signedInStalls, guestHlsOnly } of [
    { name: 'uses a viable fallback when signed-in extraction stalls', signedInStalls: true },
    { name: 'accepts guest HLS when signed-in extraction stalls', signedInStalls: true, guestHlsOnly: true },
    { name: 'pauses challenged sessions without browser reauthentication or repeat work on refresh', signedInStalls: false },
  ]) {
    it(name, () => {
      const directory = mkdtempSync(path.join(os.tmpdir(), 'extraction-fallback-'));
      try {
        const binary = path.join(directory, 'yt-dlp');
        const cookiePath = path.join(directory, 'cookies.txt');
        const calls = path.join(directory, 'calls');
        writeFileSync(cookiePath, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tfixture\n', { mode: 0o600 });
        writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) process.exit(0);
const signedIn = args.includes('--cookies');
const source = signedIn ? 'signed-in' : args.includes('--cookies-from-browser') ? 'browser' : 'guest';
const signedInStalls = process.env.FIXTURE_SIGNED_IN_STALLS === '1';
fs.appendFileSync(process.env.FIXTURE_EXTRACTION_CALLS, source + '\\n');
if (!signedInStalls) {
  console.error('Sign in to confirm you are not a bot.');
  process.exit(1);
}
if (signedIn) {
  setInterval(() => {}, 1000);
} else {
  const hlsOnly = process.env.FIXTURE_GUEST_HLS_ONLY === '1';
  console.log(JSON.stringify({ formats: hlsOnly ? [
    { url: 'https://example.test/audio.m3u8', protocol: 'm3u8_native', acodec: 'mp4a', vcodec: 'none' },
    { url: 'https://example.test/video.m3u8', protocol: 'm3u8_native', acodec: 'none', vcodec: 'avc1' },
  ] : [
    { url: 'https://example.test/audio', acodec: 'mp4a', vcodec: 'none' },
    { url: 'https://example.test/video', acodec: 'none', vcodec: 'avc1' },
  ] }));
}
`, { mode: 0o700 });

        const scenario = spawnSync(process.execPath, [
          '--import', 'tsx', '--eval', `
            import assert from 'node:assert/strict';
            import { readFileSync } from 'node:fs';
            globalThis.fetch = () => { throw new Error('Network disabled in extraction test'); };
            const { extractWithStrategy } = await import('./lib/extraction-strategy.ts');
            const steps = [];
            const result = await extractWithStrategy('LOFIPROBE01', work => work(), {
              priority: 'playback',
              deadlineMs: 3500,
              onStep: step => steps.push(step),
            });
            const signedInStalls = process.env.FIXTURE_SIGNED_IN_STALLS === '1';
            if (signedInStalls) {
              assert.equal(result?._extractedVia, 'yt-dlp-alt:guest');
              assert.equal(result.formats.length, 2);
              if (process.env.FIXTURE_GUEST_HLS_ONLY === '1') {
                assert.equal(result.formats[1].protocol, 'm3u8_native');
              }
            } else {
              assert.equal(result._verificationRequired, true);
              assert.ok(result._retryAt > Date.now());
              const next = await extractWithStrategy('LOFIPROBE01', work => work(), {
                priority: 'playback', forceRefresh: true, deadlineMs: 1000,
              });
              assert.equal(next._retryAt, result._retryAt);
            }
            const calls = readFileSync(process.env.FIXTURE_EXTRACTION_CALLS, 'utf8').trim().split('\\n');
            assert.deepEqual(calls, ['signed-in', 'guest']);
            assert.equal(steps[0], 'yt-dlp');
            assert.equal(steps.filter(step => step === 'yt-dlp-alt').length, 1);
            assert.equal(steps.filter(step => step === 'innertube').length, 1);
          `,
        ], {
          cwd: new URL('..', import.meta.url),
          env: { ...process.env, APP_ROOT: directory, REDIS_URL: '', QUEUE_REDIS_URL: '',
            YTDLP_BIN: binary, COOKIES_FILE_PATH: cookiePath, YT_COOKIES_FROM_BROWSER: 'firefox:unused-fixture-profile',
            FIXTURE_EXTRACTION_CALLS: calls, FIXTURE_SIGNED_IN_STALLS: signedInStalls ? '1' : '0',
            FIXTURE_GUEST_HLS_ONLY: guestHlsOnly ? '1' : '0' },
          encoding: 'utf8',
          timeout: 12000,
        });
        assert.equal(scenario.status, 0, scenario.stderr || scenario.error?.message);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

describe('yt-dlp YouTube challenge support', () => {
  it('uses the caption cache during cold guest startup without running an extractor', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'cached-captions-'));
    try {
      const binary = path.join(directory, 'yt-dlp');
      const calls = path.join(directory, 'calls');
      writeFileSync(calls, '');
      writeFileSync(binary, '#!/bin/sh\n[ "$1" = --version ] || echo extraction >> "$CAPTION_TEST_CALLS"\n', { mode: 0o700 });
      const scenario = spawnSync(process.execPath, ['--import', 'tsx', '--eval', `
        import assert from 'node:assert/strict';
        import { readFileSync } from 'node:fs';
        globalThis.fetch = async () => { throw new Error('network disabled'); };
        const { mountSubtitleRoutes } = await import('./routes/stream/subtitles.ts');
        const { captionInfoCache } = await import('./routes/stream/shared.ts');
        const routes = new Map();
        mountSubtitleRoutes({ get: (pathname, handler) => routes.set(pathname, handler) });
        const videoId = 'CACHEONLY01';
        const list = async () => {
          let payload;
          await routes.get('/:videoId/subtitles')({ params: { videoId }, query: { cacheOnly: '1' } }, {
            set() {},
            json: value => { payload = value; },
            status: status => assert.fail('Caption listing returned ' + status),
          });
          return payload;
        };
        assert.deepEqual(await list(), []);
        captionInfoCache.set(videoId, {
          data: { subtitles: { en: [{ ext: 'vtt', url: 'https://example.test/caption' }] } },
          expires: Date.now() + 60_000,
        });
        assert.deepEqual(await list(), [{ lang: 'en', name: 'English', auto: false }]);
        assert.equal(readFileSync(process.env.CAPTION_TEST_CALLS, 'utf8'), '');
      `], {
        cwd: new URL('..', import.meta.url),
        env: { ...process.env, APP_ROOT: directory, REDIS_URL: '', QUEUE_REDIS_URL: '',
          YTDLP_BIN: binary, COOKIES_FILE_PATH: path.join(directory, 'unused-cookies.txt'),
          YT_COOKIES_FROM_BROWSER: '', CAPTION_TEST_CALLS: calls },
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.strictEqual(scenario.status, 0, scenario.stderr || scenario.error?.message);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('starts signed-in playback before the fallback and protects the configured cookie file', () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'configured-extractor-'));
    try {
      const binary = path.join(directory, 'yt-dlp');
      const cookiePath = path.join(directory, 'cookies.txt');
      const calls = path.join(directory, 'calls.jsonl');
      const cookies = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tfixture\n';
      writeFileSync(cookiePath, cookies, { mode: 0o600 });
      writeFileSync(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) process.exit(0);
const cookieOption = args.indexOf('--cookies');
if (cookieOption < 0) process.exit(1);
const workingCookiePath = args[cookieOption + 1];
const hasSession = fs.readFileSync(workingCookiePath, 'utf8').includes('SID\\tfixture');
fs.writeFileSync(workingCookiePath, '# Netscape HTTP Cookie File\\n');
fs.appendFileSync(process.env.EXTRACTOR_TEST_CALLS, JSON.stringify({
  videoId: args.at(-1),
  authenticated: args.includes('--cookies'),
  captions: args.includes('--write-auto-subs'),
  workingCookiePath,
  hasSession,
}) + '\\n');
if (args.includes('--print')) {
  console.log(['12', 'not_live', '5', '0', 'NA', 'NA', 'NA', JSON.stringify('Fixture metadata')].join('\\t'));
  process.exit(0);
}
if (args.includes('--sub-format')) {
  fs.writeFileSync(args[args.indexOf('-o') + 1] + '.en.vtt', 'WEBVTT\\n\\n');
  process.exit(0);
}
console.log(JSON.stringify({
  live_status: 'is_live',
  formats: [
    { url: 'https://example.test/live-audio', protocol: 'https', acodec: 'mp4a', vcodec: 'none' },
    { url: 'https://example.test/live-video', protocol: 'https', acodec: 'none', vcodec: 'avc1' },
  ],
  automatic_captions: args.includes('--write-auto-subs')
    ? { en: [{ ext: 'vtt', url: 'https://example.test/captions' }] } : {},
}));
`, { mode: 0o700 });

      const scenario = spawnSync(process.execPath, [
        '--import', 'tsx', '--eval', `
          import assert from 'node:assert/strict';
          import { existsSync, readFileSync } from 'node:fs';
          globalThis.fetch = () => { throw new Error('Network disabled in extraction test'); };
          const { extractWithStrategy } = await import('./lib/extraction-strategy.ts');
          const { mountSubtitleRoutes } = await import('./routes/stream/subtitles.ts');
          const { fetchVideoMeta } = await import('./yt-meta.ts');
          const videoId = 'LOFIPROBE01';
          const route = new Map();
          mountSubtitleRoutes({ get: (pathname, handler) => route.set(pathname, handler) });
          const headers = new Map();
          let payload;
          await route.get('/:videoId/subtitles')({ params: { videoId }, query: {} }, {
            set: (name, value) => headers.set(name, value),
            json: value => { payload = value; },
          });
          assert.deepEqual(payload, []);
          assert.equal(headers.get('Cache-Control'), 'private, no-store');

          const run = work => work();
          const playback = await extractWithStrategy(videoId, run, { priority: 'playback', deadlineMs: 4000 });
          assert.equal(playback.formats.length, 2);
          const requested = await extractWithStrategy('CAPPROBE001', run, {
            priority: 'playback', preferCaptions: true, deadlineMs: 4000,
          });
          assert.equal(requested.automatic_captions.en[0].ext, 'vtt');

          const metadata = await fetchVideoMeta('METAPROBE01');
          assert.equal(metadata?.title, 'Fixture metadata');
          let vtt;
          await route.get('/:videoId/subtitles/:lang.vtt')({ params: { videoId: 'VTTTEST0001', lang: 'en' } }, {
            set() {},
            send: value => { vtt = value; },
            status: status => assert.fail('Caption fallback returned HTTP ' + status),
          });
          assert.ok(vtt?.startsWith('WEBVTT'));

          const calls = readFileSync(process.env.EXTRACTOR_TEST_CALLS, 'utf8')
            .trim().split('\\n').map(line => JSON.parse(line));
          assert.deepEqual(calls.filter(call => call.videoId === videoId)
            .map(({ workingCookiePath, hasSession, ...call }) => call), [
            { videoId, authenticated: true, captions: false },
          ]);
          assert.ok(calls.some(call => call.videoId === 'CAPPROBE001' && call.authenticated && call.captions));
          assert.ok(calls.every(call => call.hasSession));
          assert.ok(calls.every(call => call.workingCookiePath !== process.env.COOKIES_FILE_PATH));
          assert.ok(calls.every(call => !existsSync(call.workingCookiePath)));
        `,
      ], {
        cwd: new URL('..', import.meta.url),
        env: { ...process.env, DATA_DIR: directory, REDIS_URL: '', QUEUE_REDIS_URL: '',
          YTDLP_BIN: binary, COOKIES_FILE_PATH: cookiePath, YT_COOKIES_FROM_BROWSER: '', EXTRACTOR_TEST_CALLS: calls },
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.strictEqual(scenario.status, 0, scenario.stderr || scenario.error?.message);
      assert.strictEqual(readFileSync(cookiePath, 'utf8'), cookies);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('recognizes upstream authentication challenges with typographic punctuation', () => {
    assert.strictEqual(isYtdlpAuthenticationChallenge(
      'Sign in to confirm you’re not a bot. Use --cookies-from-browser for authentication.',
    ), true);
    assert.strictEqual(isYtdlpAuthenticationChallenge(
      "Sign in to confirm you're not a bot. Use --cookies for authentication.",
    ), true);
    assert.strictEqual(isYtdlpAuthenticationChallenge('Requested format is not available.'), false);
  });

  it('distinguishes ended livestream recordings from retryable extraction failures', () => {
    assert.strictEqual(classifyPermanentYouTubeUnavailable(
      'ERROR: [youtube] abc: This live stream recording is not available.',
    ), 'ended_live');
    assert.strictEqual(classifyPermanentYouTubeUnavailable(
      'Sign in to confirm you are not a bot.',
    ), null);
    assert.strictEqual(classifyPermanentYouTubeUnavailable(
      "This video isn't available, try again later.",
    ), null);
  });

  it('hedges the lightweight Innertube extractor before the yt-dlp subprocess deadline', () => {
    assert.ok(INNERTUBE_HEDGE_DELAY_MS >= 0);
    assert.ok(INNERTUBE_HEDGE_DELAY_MS < 5_000);
    assert.ok(YTDLP_PLAYBACK_HEDGE_DELAY_MS >= 0);
    assert.ok(YTDLP_PLAYBACK_HEDGE_DELAY_MS < 5_000);
  });

  it('enables the application JavaScript runtime for every yt-dlp request', () => {
    const args = ytdlpBaseArgs();
    const runtimeFlag = args.indexOf('--js-runtimes');
    assert.notStrictEqual(runtimeFlag, -1);
    assert.ok(args[runtimeFlag + 1]);
  });
});

describe('Lightweight video status metadata', () => {
  const videoId = 'STATUSMETA1';

  it('uses the full player response to distinguish upcoming, live, and ended broadcasts', () => {
    const upcoming = parseVideoMetadataResponse(videoId, {
      videoDetails: { lengthSeconds: '0', isLiveContent: true },
      playabilityStatus: {
        liveStreamability: {
          liveStreamabilityRenderer: {
            offlineSlate: {
              liveStreamOfflineSlateRenderer: {
                scheduledStartTime: String(Math.floor(Date.now() / 1000) + 3600),
              },
            },
          },
        },
      },
    });
    const live = parseVideoMetadataResponse(videoId, {
      videoDetails: {
        lengthSeconds: '0',
        isLiveContent: true,
        viewCount: '42000',
        concurrentViewCount: '1234',
        title: 'Live card title',
        author: 'Live card channel',
        channelId: 'UCliveCardIdentity',
      },
      microformat: {
        playerMicroformatRenderer: {
          liveBroadcastDetails: { isLiveNow: true, startTimestamp: '2026-08-08T12:00:00Z' },
        },
      },
    });
    const ended = parseVideoMetadataResponse(videoId, {
      videoDetails: { lengthSeconds: '3600', isLiveContent: true, viewCount: '98765' },
      microformat: {
        playerMicroformatRenderer: {
          liveBroadcastDetails: {
            isLiveNow: false,
            startTimestamp: '2026-08-08T12:00:00Z',
            endTimestamp: '2026-08-08T13:00:00Z',
          },
        },
      },
    });

    assert.strictEqual(upcoming.liveStatus, 'is_upcoming');
    assert.strictEqual(live.liveStatus, 'is_live');
    assert.strictEqual(live.viewCount, 1234);
    assert.strictEqual(live.publishedAt, '2026-08-08T12:00:00.000Z');
    assert.strictEqual(live.title, 'Live card title');
    assert.strictEqual(live.channelTitle, 'Live card channel');
    assert.strictEqual(live.channelId, 'UCliveCardIdentity');
    assert.strictEqual(ended.liveStatus, 'was_live');
    assert.strictEqual(ended.duration, 3600);
    assert.strictEqual(ended.viewCount, 98765);
  });

  it('preserves YouTube category identity across API and title-only player responses', () => {
    const fromApi = parseVideoMetadataResponse(videoId, {
      snippet: { categoryId: '28' },
      videoDetails: { lengthSeconds: '120' },
      microformat: { playerMicroformatRenderer: { category: 'Science & Technology' } },
    });
    const fromPlayer = parseVideoMetadataResponse(videoId, {
      videoDetails: { lengthSeconds: '120' },
      microformat: { playerMicroformatRenderer: { category: 'Gaming' } },
    });
    assert.deepStrictEqual(
      { id: fromApi.categoryId, title: fromApi.categoryTitle },
      { id: '28', title: 'Science & Technology' },
    );
    assert.deepStrictEqual(
      { id: fromPlayer.categoryId, title: fromPlayer.categoryTitle },
      { id: '20', title: 'Gaming' },
    );
  });

  it('keeps upstream topics multi-label and separate from the upload category', () => {
    const parsed = parseVideoMetadataResponse(videoId, {
      snippet: { categoryId: '28' },
      topicDetails: {
        topicCategories: [
          'https://en.wikipedia.org/wiki/Software',
          'https://en.wikipedia.org/wiki/Artificial_intelligence',
        ],
      },
      videoDetails: {
        lengthSeconds: '120',
        title: 'Build an AI application with TypeScript',
        keywords: ['programming', 'software'],
      },
      microformat: { playerMicroformatRenderer: { category: 'Science & Technology' } },
    });
    assert.strictEqual(parsed.categoryId, '28');
    assert.ok(parsed.topics.some(topic => topic.topicKey === 'software' && topic.source === 'youtube'));
    assert.ok(parsed.topics.some(topic => topic.topicKey === 'artificial-intelligence'));
    assert.ok(parsed.topics.some(topic => topic.topicKey === 'technology' && topic.source === 'derived'));
  });
});

describe('YouTube video category contract', () => {
  it('uses stable IDs, keeps the uploader taxonomy distinct, and preserves unknown upstream IDs', () => {
    assert.deepStrictEqual(normalizeYouTubeVideoCategory({ title: 'How to & Style' }), {
      categoryId: '26',
      categoryTitle: 'How to & Style',
    });
    assert.deepStrictEqual(normalizeYouTubeVideoCategory({ id: '099' }), {
      categoryId: '99',
      categoryTitle: '',
    });
    assert.strictEqual(getYouTubeVideoCategory('34')?.assignable, false);
    assert.strictEqual(getYouTubeVideoCategory('23')?.title, 'Comedy');
    assert.ok(listAssignableYouTubeVideoCategories().every(category => category.assignable));
  });

  it('retains the category title exposed by an Innertube player response', () => {
    const normalized = normalizeInnertubePlayerResponse({
      videoDetails: { lengthSeconds: '30', title: 'Categorized video' },
      microformat: { playerMicroformatRenderer: { category: 'Education' } },
      streamingData: { formats: [], adaptiveFormats: [] },
    }, () => true);
    assert.deepStrictEqual(normalized.categories, ['Education']);
  });
});

describe('personalized video topic contract', () => {
  it('normalizes upstream concepts and derives multiple confidence-scored interests', () => {
    const upstream = extractUpstreamVideoTopics({
      topicCategories: ['https://en.wikipedia.org/wiki/Computer_programming'],
      relevantTopicIds: ['/m/07c1v'],
    });
    assert.deepStrictEqual(upstream.map(topic => topic.topicKey), ['computer-programming', 'technology']);
    const derived = deriveVideoTopics({
      title: 'Programming tutorial: a music visualizer',
      tags: ['software', 'piano music'],
      description: 'A coding tutorial for musicians.',
      uploadCategoryTitle: 'Science & Technology',
    });
    assert.ok(derived.some(topic => topic.topicKey === 'technology'));
    assert.ok(derived.some(topic => topic.topicKey === 'music'));
    assert.ok(derived.some(topic => topic.topicKey === 'education'));
    assert.strictEqual(normalizeTopicKey('Film & Television'), 'film-and-television');
  });

  it('preserves alias boundaries, phrase matching, and one vote per field', () => {
    assert.deepStrictEqual(deriveVideoTopics({ title: 'carpet cars2', tags: ['video', 'game'] }), []);
    assert.deepStrictEqual(
      deriveVideoTopics({ title: 'ＣＡＲ／car', tags: ['CAR', 'car magazine'], description: 'car show' })
        .map(({ topicKey, confidence }) => [topicKey, confidence]),
      [['vehicles', 0.88]],
    );
    assert.deepStrictEqual(
      deriveVideoTopics({ title: 'retro videogaming', tags: ['classic video game'] })
        .map(({ topicKey, confidence }) => [topicKey, confidence]),
      [['gaming', 0.3]],
    );
  });
});

describe('Deployment asset caching', () => {
  it('recognizes generated content hashes and keeps Compose assets on the active release', () => {
    const nginx = readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8');
    const ansibleNginx = readFileSync(new URL('../deploy/ansible/templates/nginx-site.j2', import.meta.url), 'utf8');
    const varnish = readFileSync(new URL('../deploy/varnish.vcl', import.meta.url), 'utf8');
    const composeNginx = readFileSync(new URL('../deploy/nginx-compose.conf', import.meta.url), 'utf8');
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const dockerignore = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8');
    const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');

    for (const config of [nginx, ansibleNginx]) {
      assert.ok(config.includes('~^[0-9a-f]+$ "public, max-age=31536000, immutable"'));
      assert.match(config, /location = \/style\.css[\s\S]*?Cache-Control \$[A-Za-z0-9_]+ always;/);
      assert.match(config, /location ~ "\^\/assets\/\[0-9a-f\]\{16\}\//);
    }
    assert.ok(varnish.includes('^/assets/[0-9a-f]{16}/'));
    const playerBuild = readFileSync(new URL('../scripts/build-player-page.mjs', import.meta.url), 'utf8');
    assert.match(playerBuild, /addressedAssetsDirectory/);
    assert.match(playerBuild, /addressedAssetsCurrent/);
    assert.match(playerBuild, /retainedAssetRevisionCount = 3/);
    assert.match(playerBuild, /pruneUnretainedAddressedAssets/);
    assert.doesNotMatch(playerBuild, /fs\.rmSync\(addressedAssetsDirectory/);
    assert.match(dockerfile, /FROM nginx:1\.27-alpine AS edge[\s\S]*COPY --from=builder \/app\/public \/srv\/my-youtube\/public/);
    assert.match(dockerignore, /^tmp$/m);
    assert.match(compose, /edge:[\s\S]*target: edge/);
    assert.match(composeNginx, /include \/etc\/nginx\/runtime\/active-upstream\.conf/);
    assert.match(composeNginx, /location ~ "\^\/\(\?:assets\/[\s\S]*?proxy_pass http:\/\/app_web/);
    assert.doesNotMatch(composeNginx, /root \/srv\/my-youtube\/public;/);
  });
});

describe('Compiled production runtime', () => {
  it('starts compiled entrypoints without shipping the TypeScript toolchain or source tree', () => {
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const compose = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');

    assert.strictEqual(packageJson.scripts.start, 'node dist/cluster.js');
    assert.strictEqual(packageJson.scripts.worker, 'node dist/extraction-worker.js');
    assert.strictEqual(packageJson.dependencies.tsx, undefined);
    assert.ok(packageJson.devDependencies.tsx);
    assert.match(dockerfile, /RUN pnpm run build/);
    assert.match(dockerfile, /COPY --from=app-builder \/app\/dist \.\/dist/);
    assert.doesNotMatch(dockerfile, /COPY --from=app-builder \/app \/app/);
    assert.match(dockerfile, /CMD \["node", "dist\/cluster\.js"\]/);
    assert.match(compose, /command: \["node", "dist\/migrate\.js"\]/);
    assert.match(compose, /command: \["node", "dist\/extraction-worker\.js"\]/);
  });
});

describe('Bounded upstream parsing', () => {
  it('retries a transient request failure once without recurring work', async () => {
    let attempts = 0;
    const result = await retryTransientUpstream(async () => {
      attempts++;
      if (attempts === 1) throw new Error('upstream-header-timeout');
      return 'available';
    }, { attempts: 2, baseDelayMs: 0 });

    assert.strictEqual(result, 'available');
    assert.strictEqual(attempts, 2);
    assert.strictEqual(isTransientUpstreamError(new Error('YouTube comments returned 503')), true);
  });

  it('does not retry permanent or bounded-body failures', async () => {
    let attempts = 0;
    await assert.rejects(retryTransientUpstream(async () => {
      attempts++;
      throw new Error('comments-response-too-large');
    }, { attempts: 3, baseDelayMs: 0 }), /comments-response-too-large/);

    assert.strictEqual(attempts, 1);
    assert.strictEqual(isTransientUpstreamError(new Error('YouTube comments returned 404')), false);
  });

  it('moves large JSON decoding off the event loop', async () => {
    const source = Buffer.from(JSON.stringify({
      videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Worker parsed' },
      padding: 'x'.repeat(512 * 1024),
    }));
    let timerRan = false;
    const timer = setTimeout(() => { timerRan = true; }, 0);
    const parsed = await parseJsonBuffer(source);
    clearTimeout(timer);

    assert.strictEqual(parsed.videoDetails.title, 'Worker parsed');
    assert.strictEqual(timerRan, true, 'large parsing should yield to other event-loop work');
  });

  it('extracts embedded playlist JSON through the same reusable worker', async () => {
    const data = {
      metadata: { playlistMetadataRenderer: { title: 'Worker playlist' } },
      quoted: 'a } brace and an escaped " quote',
      padding: 'y'.repeat(512 * 1024),
    };
    const html = Buffer.from(`<html><script>var ytInitialData = ${JSON.stringify(data)};</script></html>`);
    const parsed = await parseEmbeddedJsonBuffer(html, 'ytInitialData');

    assert.strictEqual(parsed.metadata.playlistMetadataRenderer.title, 'Worker playlist');
    assert.strictEqual(parsed.quoted, data.quoted);
  });

  it('parses and compacts large yt-dlp output in an isolated worker lane', async () => {
    const source = Buffer.from(JSON.stringify({
      title: 'Worker extraction',
      description: 'd'.repeat(30_000),
      formats: Array.from({ length: 600 }, (_, index) => ({
        format_id: String(index),
        url: `https://example.test/${index}`,
        protocol: 'https',
        internal: 'drop-me',
      })),
      unused: 'z'.repeat(512 * 1024),
    }));
    let timerRan = false;
    const timer = setTimeout(() => { timerRan = true; }, 0);
    const parsed = await parseExtractionJsonBuffer(source, 'yt-dlp:test');
    clearTimeout(timer);

    assert.strictEqual(timerRan, true, 'large extraction parsing should yield to event-loop work');
    assert.strictEqual(parsed._extractedVia, 'yt-dlp:test');
    assert.strictEqual(parsed.description.length, 20_000);
    assert.strictEqual(parsed.formats.length, 512);
    assert.strictEqual(parsed.formats[0].internal, undefined);
    assert.strictEqual(parsed.unused, undefined);
  });
});

// ---------------------------------------------------------------------------
// These tests verify the app doesn't crash when optional services fail
// ---------------------------------------------------------------------------

describe('In-flight request deduplication', () => {
  it('shares one request and clears it after success', async () => {
    const inflight = new Map();
    let calls = 0;
    const first = dedup(inflight, 'video', async () => {
      calls++;
      await new Promise(resolve => setTimeout(resolve, 5));
      return 'ready';
    });
    const second = dedup(inflight, 'video', async () => {
      calls++;
      return 'duplicate';
    });

    assert.strictEqual(first, second);
    assert.deepStrictEqual(await Promise.all([first, second]), ['ready', 'ready']);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(calls, 1);
    assert.strictEqual(inflight.has('video'), false);
  });

  it('cleans up rejected and synchronously failing requests without an orphan rejection', async () => {
    const inflight = new Map();
    const asyncFailure = dedup(inflight, 'async-failure', async () => {
      throw new Error('async boom');
    });
    await assert.rejects(asyncFailure, /async boom/);

    const syncFailure = dedup(inflight, 'sync-failure', () => {
      throw new Error('sync boom');
    });
    await assert.rejects(syncFailure, /sync boom/);
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(inflight.has('async-failure'), false);
    assert.strictEqual(inflight.has('sync-failure'), false);
  });

  it('joins existing keys but rejects new keys at bounded capacity', async () => {
    const inflight = new Map();
    let release;
    const first = runBoundedSingleFlight(inflight, 'first', () => new Promise(resolve => {
      release = resolve;
    }), { name: 'test', maxEntries: 1 });
    const follower = runBoundedSingleFlight(inflight, 'first', () => 'duplicate', {
      name: 'test', maxEntries: 1,
    });
    const overload = runBoundedSingleFlight(inflight, 'second', () => 'should-not-run', {
      name: 'test', maxEntries: 1,
    });

    assert.strictEqual(first, follower);
    await assert.rejects(overload, error => error instanceof SingleFlightCapacityError);
    release('ready');
    assert.deepStrictEqual(await Promise.all([first, follower]), ['ready', 'ready']);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(inflight.size, 0);
    assert.strictEqual(await runBoundedSingleFlight(inflight, 'second', () => 'next', {
      name: 'test', maxEntries: 1,
    }), 'next');
  });
});

describe('Expiring upstream resource lifecycle', () => {
  it('disposes an expired HTTP generation and retries exactly once with a fresh locator', async () => {
    const resolutions = [];
    const invalidations = [];
    let expiredResponse;
    const result = await fetchExpiringHttpResource({
      resolve: ({ forceRefresh, reason }) => {
        resolutions.push({ forceRefresh, reason });
        return { generation: forceRefresh ? 2 : 1 };
      },
      use: resource => {
        if (resource.generation === 1) {
          expiredResponse = new Response('expired', { status: 410 });
          return expiredResponse;
        }
        return new Response('fresh', { status: 200 });
      },
      invalidate: (resource, context) => {
        invalidations.push({ generation: resource.generation, reason: context.reason });
      },
    });

    assert.strictEqual(result.resource.generation, 2);
    assert.strictEqual(result.value.status, 200);
    assert.strictEqual(result.refreshed, true);
    assert.strictEqual(result.attempts, 2);
    assert.strictEqual(expiredResponse.bodyUsed, true);
    assert.deepStrictEqual(resolutions, [
      { forceRefresh: false, reason: 'initial' },
      { forceRefresh: true, reason: 'stale-result' },
    ]);
    assert.deepStrictEqual(invalidations, [{ generation: 1, reason: 'stale-result' }]);
  });

  it('can validate parsed resources and refresh an empty signed payload generation', async () => {
    const result = await useExpiringResource({
      resolve: ({ forceRefresh }) => ({ url: forceRefresh ? 'fresh.vtt' : 'expired.vtt' }),
      use: resource => resource.url === 'fresh.vtt' ? 'WEBVTT' : '',
      shouldRefresh: value => !value.startsWith('WEBVTT'),
    });

    assert.strictEqual(result.value, 'WEBVTT');
    assert.strictEqual(result.resource.url, 'fresh.vtt');
    assert.strictEqual(result.attempts, 2);
  });

  it('keeps sequence misses distinct from expired non-sequence resources', () => {
    assert.strictEqual(isExpiredResourceStatus(403), true);
    assert.strictEqual(isExpiredResourceStatus(404), true);
    assert.strictEqual(isExpiredResourceStatus(410), true);
    assert.strictEqual(isExpiredResourceStatus(416), false);
    assert.strictEqual(isExpiredResourceStatus(404, { includeNotFound: false }), false);
    assert.strictEqual(isExpiredResourceStatus(416, { includeRangeNotSatisfiable: true }), true);
  });

  it('never loops when the refreshed generation is also stale', async () => {
    let resolutions = 0;
    let uses = 0;
    const result = await useExpiringResource({
      resolve: ({ forceRefresh }) => {
        resolutions++;
        return { generation: forceRefresh ? 2 : 1 };
      },
      use: resource => {
        uses++;
        return { generation: resource.generation, stale: true };
      },
      shouldRefresh: value => value.stale,
    });

    assert.strictEqual(result.resource.generation, 2);
    assert.strictEqual(result.value.generation, 2);
    assert.strictEqual(result.attempts, 2);
    assert.strictEqual(resolutions, 2);
    assert.strictEqual(uses, 2);
  });
});

describe('Bounded stream admission', () => {
  it('never replays a failed yt-dlp task after Redis admission succeeds', async () => {
    let taskCalls = 0;
    let releases = 0;
    const redis = {
      async eval() { return 1; },
      async zrem() { releases++; return 1; },
    };
    await assert.rejects(
      runYtdlpTaskWithAdmission(async () => {
        taskCalls++;
        throw new Error('extractor failed');
      }, {}, redis),
      /extractor failed/,
    );
    assert.strictEqual(taskCalls, 1);
    assert.strictEqual(releases, 1);
  });

  it('enforces status connection capacity and releases leases idempotently', () => {
    const initial = getStatusConnectionState();
    assert.strictEqual(initial.active, 0);
    const leases = [];
    const capacity = Math.min(initial.localLimit, initial.perIpLimit);
    for (let index = 0; index < capacity; index++) {
      const release = acquireStatusConnection('203.0.113.10', 'sse');
      assert.ok(release);
      leases.push(release);
    }
    assert.strictEqual(acquireStatusConnection('203.0.113.10', 'sse'), null);
    for (const release of leases) {
      release();
      release();
    }
    assert.strictEqual(getStatusConnectionState().active, 0);
  });

  it('queues incremental SSE pages in order while a slow socket drains', () => {
    const req = new EventEmitter();
    req.ip = '203.0.113.11';
    const res = new EventEmitter();
    res.writableEnded = false;
    res.frames = [];
    res.set = () => {};
    res.flushHeaders = () => {};
    res.flush = () => {};
    let firstWrite = true;
    res.write = frame => {
      res.frames.push(frame);
      if (firstWrite) {
        firstWrite = false;
        return false;
      }
      return true;
    };
    res.end = () => { res.writableEnded = true; };

    const stream = openEventStream(req, res, 60_000);
    assert.ok(stream);
    assert.strictEqual(stream.send('page', { sequence: 1 }), false);
    assert.strictEqual(stream.send('page', { sequence: 2 }), false);
    assert.strictEqual(stream.send('page', { sequence: 3 }), false);
    assert.strictEqual(res.frames.length, 1, 'new pages stay queued while the socket is blocked');
    res.emit('drain');
    assert.deepStrictEqual(res.frames.map(frame => JSON.parse(frame.match(/data: (.*)\n/)[1]).sequence), [1, 2, 3]);
    assert.strictEqual(stream.closed, false);
    stream.close();
    assert.strictEqual(res.writableEnded, true);
    assert.strictEqual(getStatusConnectionState().active, 0);
  });
});

describe('Bounded SQLite read worker', () => {
  it('migrates the legacy watch queue into the ordered Watch later playlist exactly once', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'watch-later-migration-'));
    const dataDirectory = path.join(root, 'data');
    const databasePath = path.join(dataDirectory, 'tags.db');
    mkdirSync(dataDirectory);
    const database = new Database(databasePath);
    database.exec(`
      CREATE TABLE saved_playlists (
        user_id TEXT NOT NULL, playlist_id TEXT NOT NULL, playlist_type TEXT NOT NULL DEFAULT 'youtube',
        title TEXT NOT NULL DEFAULT '', channel_title TEXT NOT NULL DEFAULT '', channel_id TEXT NOT NULL DEFAULT '',
        thumbnail_video_id TEXT NOT NULL DEFAULT '', item_count_text TEXT NOT NULL DEFAULT '',
        updated_at TEXT DEFAULT (datetime('now')), PRIMARY KEY(user_id, playlist_id)
      );
      CREATE TABLE local_playlist_items (
        user_id TEXT NOT NULL, playlist_id TEXT NOT NULL, video_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '', channel_title TEXT NOT NULL DEFAULT '', channel_id TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL, created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY(user_id, playlist_id, video_id)
      );
      CREATE TABLE watch_queue (
        user_id TEXT NOT NULL, video_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
        channel_title TEXT NOT NULL DEFAULT '', channel_id TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT (datetime('now')), PRIMARY KEY(user_id, video_id)
      );
      INSERT INTO saved_playlists VALUES (
        'migration-user', 'local_watch_later', 'local', 'Old title', '', '', '', '1 video',
        '2026-08-01T00:00:00Z'
      );
      INSERT INTO local_playlist_items VALUES (
        'migration-user', 'local_watch_later', 'existing001', 'Existing', '', 'channel-0', 5,
        '2026-08-01T00:00:00Z'
      );
      INSERT INTO watch_queue VALUES
        ('migration-user', 'newer000001', 'Newer', 'Channel 1', 'channel-1', '2026-08-03T00:00:00Z'),
        ('migration-user', 'older000001', 'Older', 'Channel 2', 'channel-2', '2026-08-02T00:00:00Z');
    `);
    database.close();

    const child = fork(path.join(import.meta.dirname, 'fixtures', 'import-database.mjs'), [], {
      env: { ...process.env, APP_ROOT: root, DATABASE_URL: '', SQLITE_EXPLORE_WORKER: '0' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    try {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Database migration child timed out')), 15_000);
        child.once('message', message => {
          clearTimeout(timeout);
          message?.ready ? resolve() : reject(new Error('Database migration child failed'));
        });
        child.once('error', error => {
          clearTimeout(timeout);
          reject(error);
        });
        child.once('exit', code => {
          if (code) {
            clearTimeout(timeout);
            reject(new Error(`Database migration child exited with code ${code}`));
          }
        });
      });

      const migrated = new Database(databasePath, { readonly: true });
      const legacyTable = migrated.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watch_queue'",
      ).get();
      const items = migrated.prepare(`SELECT video_id, position FROM local_playlist_items
        WHERE user_id = ? AND playlist_id = ? ORDER BY position`).all('migration-user', 'local_watch_later');
      const saved = migrated.prepare(`SELECT title, thumbnail_video_id, item_count_text FROM saved_playlists
        WHERE user_id = ? AND playlist_id = ?`).get('migration-user', 'local_watch_later');
      migrated.close();
      assert.strictEqual(legacyTable, undefined);
      assert.deepStrictEqual(items, [
        { video_id: 'existing001', position: 5 },
        { video_id: 'older000001', position: 6 },
        { video_id: 'newer000001', position: 7 },
      ]);
      assert.deepStrictEqual(saved, {
        title: 'Watch later', thumbnail_video_id: 'existing001', item_count_text: '3 videos',
      });
    } finally {
      await stopChild(child);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns the Explore RSS snapshot without running its query on the caller thread', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'sqlite-explore-snapshot-worker-'));
    const databasePath = path.join(directory, 'test.db');
    const database = new Database(databasePath);
    database.exec(`
      CREATE TABLE subscriptions (user_id TEXT, channel_id TEXT, title TEXT);
      CREATE TABLE rss_videos (channel_id TEXT, video_id TEXT, title TEXT, published_at TEXT, channel_rank INTEGER);
      CREATE TABLE watch_time (user_id TEXT, video_id TEXT, updated_at TEXT, duration REAL, last_position REAL, watch_completion REAL);
      CREATE TABLE tags (user_id TEXT, video_id TEXT);
      CREATE TABLE dismissals (user_id TEXT, video_id TEXT);
      CREATE TABLE channel_mutes (user_id TEXT, channel_id TEXT);
      CREATE TABLE channel_boosts (user_id TEXT, channel_id TEXT);
      CREATE TABLE local_playlist_items (
        user_id TEXT, playlist_id TEXT, video_id TEXT, channel_id TEXT,
        title TEXT DEFAULT '', channel_title TEXT DEFAULT '', position INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE rss_channel_stats (
        channel_id TEXT, video_count INTEGER, newest_published_at TEXT, median_interval_ms REAL
      );
      INSERT INTO subscriptions VALUES ('user-1', 'channel-1', 'Channel One');
      INSERT INTO rss_videos VALUES ('channel-1', 'video-1', 'Newest', '2026-08-01T12:00:00Z', 1);
      INSERT INTO rss_channel_stats VALUES ('channel-1', 1, '2026-08-01T12:00:00Z', 86400000);
    `);
    database.close();
    const worker = createSqliteReadWorker(databasePath);
    try {
      assert.ok(worker);
      let timerRan = false;
      const timer = setTimeout(() => { timerRan = true; }, 0);
      const result = await worker.queryExploreRssSnapshot({
        userId: 'user-1',
        perChannelLimit: 6,
        candidateLimit: 20,
        watchMaxAgeDays: 365,
        deepCutBefore: '2026-07-01T00:00:00Z',
      });
      clearTimeout(timer);
      assert.strictEqual(timerRan, true);
      assert.strictEqual(result.status, 'success');
      assert.deepStrictEqual(result.value.videos.map(row => row.video_id), ['video-1']);
      assert.deepStrictEqual(result.value.channelStats.map(row => row.channel_id), ['channel-1']);
    } finally {
      await worker?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('load-sheds excess distinct work before it enters the worker message queue', async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'sqlite-read-worker-'));
    const databasePath = path.join(directory, 'test.db');
    new Database(databasePath).close();
    const previousMax = process.env.SQLITE_EXPLORE_WORKER_MAX_PENDING;
    const previousEnabled = process.env.SQLITE_EXPLORE_WORKER;
    process.env.SQLITE_EXPLORE_WORKER_MAX_PENDING = '4';
    delete process.env.SQLITE_EXPLORE_WORKER;
    const worker = createSqliteReadWorker(databasePath);
    try {
      assert.ok(worker);
      const args = {
        metadataVideoIds: [], richMetadataVideoIds: [], candidateVideoIds: [], candidateChannelIds: [],
        excludeUserId: 'test-user', recentWithinHours: 24,
      };
      const requests = Array.from({ length: 5 }, () => worker.queryCandidateSignals(args));
      assert.deepStrictEqual(await requests[4], { status: 'overloaded' });
      await worker.close();
      const remaining = await Promise.all(requests.slice(0, 4));
      assert.ok(remaining.every(result => result.status === 'unavailable' || result.status === 'success'));
    } finally {
      await worker?.close();
      if (previousMax === undefined) delete process.env.SQLITE_EXPLORE_WORKER_MAX_PENDING;
      else process.env.SQLITE_EXPLORE_WORKER_MAX_PENDING = previousMax;
      if (previousEnabled === undefined) delete process.env.SQLITE_EXPLORE_WORKER;
      else process.env.SQLITE_EXPLORE_WORKER = previousEnabled;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 1. SharedLRUMap with failed Redis
// ---------------------------------------------------------------------------

describe('SharedLRUMap with failed Redis', () => {
  before(() => {
    // Ensure no Redis
    delete process.env.REDIS_URL;
  });

  it('set/get/delete should work even when Redis operations would fail', () => {
    const cache = new SharedLRUMap(10, 'resilience-test');
    cache.set('key1', { data: 'hello' });
    assert.deepStrictEqual(cache.get('key1'), { data: 'hello' });
    assert.strictEqual(cache.has('key1'), true);
    cache.delete('key1');
    assert.strictEqual(cache.get('key1'), undefined);
    assert.strictEqual(cache.has('key1'), false);
  });

  it('getAsync should resolve to undefined on miss (no Redis)', async () => {
    const cache = new SharedLRUMap(10, 'resilience-test');
    const result = await cache.getAsync('nonexistent');
    assert.strictEqual(result, undefined);
  });

  it('getAsync should return L1 value when present', async () => {
    const cache = new SharedLRUMap(10, 'resilience-test');
    cache.set('present', 42);
    const result = await cache.getAsync('present');
    assert.strictEqual(result, 42);
  });

  it('deleteAsync should remove a local value without Redis', async () => {
    const cache = new SharedLRUMap(10, 'resilience-test');
    cache.set('present', 42);
    assert.strictEqual(await cache.deleteAsync('present'), true);
    assert.strictEqual(cache.get('present'), undefined);
  });

  it('eviction should still work correctly', () => {
    const cache = new SharedLRUMap(2, 'resilience-test');
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3); // should evict 'a'
    assert.strictEqual(cache.has('a'), false);
    assert.strictEqual(cache.get('b'), 2);
    assert.strictEqual(cache.get('c'), 3);
  });

  it('bounds L1 memory by serialized bytes and drops oversized values', () => {
    const cache = new SharedLRUMap(10, 'byte-budget-test', {
      maxL1Bytes: 64 * 1024,
      maxL1ValueBytes: 64 * 1024,
    });
    cache.set('first', { payload: 'a'.repeat(40 * 1024) });
    cache.set('second', { payload: 'b'.repeat(40 * 1024) });
    assert.strictEqual(cache.has('first'), false);
    assert.strictEqual(cache.has('second'), true);

    const valueBounded = new SharedLRUMap(10, 'value-budget-test', {
      maxL1Bytes: 64 * 1024,
      maxL1ValueBytes: 16 * 1024,
    });
    valueBounded.set('oversized', { payload: 'x'.repeat(20 * 1024) });
    assert.strictEqual(valueBounded.has('oversized'), false);
  });
});

describe('Video detail enrichment retry policy', () => {
  it('discards generated YouTube titles from either cache without hiding legitimate titles', () => {
    const videoId = 'TESTTITLE01';
    const generated = { videoId, title:'youtube video #' + videoId, detailsComplete:true };
    const real = { videoId, title:'The complete video title' };
    assert.equal(mergeVideoDetailSources(generated, real).title, real.title);
    assert.equal(mergeVideoDetailSources(real, generated).title, real.title);
    assert.equal(mergeVideoDetailSources(null, generated).title, '');
    assert.equal(mergeVideoDetailSources({ videoId, title:videoId }, null).title, '');
    const valid = { videoId, title:'YouTube video #1' };
    assert.equal(mergeVideoDetailSources(valid, generated).title, valid.title);
    assert.equal(generated.title, 'youtube video #' + videoId);
  });
  it('merges independent extraction and Watch Next envelopes without last-writer field loss', () => {
    const merged = mergeVideoDetailSources({
      videoId: 'dQw4w9WgXcQ',
      title: 'Watch Next title',
      description: 'Complete description',
      likeCount: '321',
      subscriberCount: '4.5M',
      detailsComplete: true,
      liveStatus: 'not_live',
    }, {
      videoId: 'dQw4w9WgXcQ',
      title: 'Extraction title',
      description: '',
      likeCount: null,
      subscriberCount: null,
      viewCount: '987',
      duration: 120,
      liveStatus: 'is_live',
    });
    assert.deepStrictEqual(merged, {
      videoId: 'dQw4w9WgXcQ',
      title: 'Watch Next title',
      description: 'Complete description',
      likeCount: '321',
      subscriberCount: '4.5M',
      subscriberCountResolved: true,
      viewCount: '987',
      viewCountKind: 'concurrent',
      duration: 120,
      detailsComplete: true,
      liveStatus: 'is_live',
    });
  });

  it('keeps partial metrics and gives live concurrent viewers precedence over lifetime views', () => {
    const merged = mergeRefreshedVideoDetails({
      videoId: 'liveVideo01',
      title: 'Cached live title',
      viewCount: '800',
      likeCount: '321',
      subscriberCount: '4.5M',
      liveStatus: 'is_live',
    }, {
      primaryFound: true,
      secondaryFound: true,
      title: 'Fresh live title',
      viewCount: '9000000',
      viewCountKind: 'lifetime',
      likeCount: null,
      publishedAt: '',
      channelTitle: '',
      channelId: '',
      channelHandle: '',
      description: '',
      descriptionLinks: [],
      subscriberCount: null,
    }, {
      liveStatus: 'is_live',
      viewCount: 4321,
      publishedAt: '2026-08-10T12:00:00.000Z',
      title: '',
      channelTitle: '',
      channelId: '',
    });
    assert.strictEqual(merged.title, 'Fresh live title');
    assert.strictEqual(merged.viewCount, '4321');
    assert.strictEqual(merged.likeCount, '321');
    assert.strictEqual(merged.subscriberCount, '4.5M');
    assert.strictEqual(merged.publishedAt, '2026-08-10T12:00:00.000Z');
    assert.strictEqual(merged.detailsComplete, true);
  });

  it('never substitutes cumulative lifetime views for a missing live viewer count', () => {
    const parsed = parseVideoMetadataResponse('liveVideo01', {
      videoDetails: {
        lengthSeconds: '0',
        isLiveContent: true,
        isLive: true,
        viewCount: '9000000',
      },
    });
    assert.strictEqual(parsed.liveStatus, 'is_live');
    assert.strictEqual(parsed.viewCount, null);
    assert.strictEqual(parsed.viewCountKind, 'concurrent');
    assert.strictEqual(parsed.viewCountKnown, false);
  });

  it('normalizes handles from YouTube URLs and browse endpoints', () => {
    assert.strictEqual(normalizeChannelHandle(' @Creator.Name '), '@Creator.Name');
    assert.strictEqual(channelHandleFromUrl('https://www.youtube.com/@Creator.Name/videos'), '@Creator.Name');
    assert.strictEqual(channelHandleFromEndpoint({
      browseEndpoint: { canonicalBaseUrl: '/@Creator.Name' },
    }), '@Creator.Name');
    assert.strictEqual(channelHandleFromUrl('https://example.com/channel/UC123'), '');
  });

  it('uses root handle routes while retaining channel IDs only as the fallback path', () => {
    const routeMounts = readFileSync(new URL('../lib/server/production-routes.ts', import.meta.url), 'utf8');
    const routeSource = readFileSync(new URL('../routes/channel.ts', import.meta.url), 'utf8');
    const playerSource = readWatchPageSource();
    const subscriptionSource = readFileSync(new URL('../views/subscriptions.ejs', import.meta.url), 'utf8');
    const playlistSource = readFileSync(new URL('../views/playlist.ejs', import.meta.url), 'utf8');
    const linkifySource = playerSource;
    const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

    assert.match(routeMounts, /app\.use\('\/', channelHandleRouter\)/);
    assert.match(routeSource, /channelHandleRouter\.get\('\/:channelHandle'/);
    assert.match(playerSource, /d\.channelHandle \? '\/' \+ d\.channelHandle : '\/channel\/' \+ d\.channelId/);
    assert.match(subscriptionSource, /ch\.channelHandle \? '\/' \+ ch\.channelHandle : '\/channel\/' \+ ch\.channelId/);
    assert.match(playlistSource, /playlist\.channelHandle \? '\/' \+ playlist\.channelHandle : '\/channel\/' \+ playlist\.channelId/);
    assert.match(appSource, /startsWith\('\/@'\)\) return u\.pathname/);
    assert.match(linkifySource, /window\.youtubeUrlToLocal\(url\)/);
  });

  it('does not retry valid negative fields after a completed response', () => {
    assert.strictEqual(shouldEnrichVideoDetails({
      videoId: 'dQw4w9WgXcQ', likeCount: null, viewCount: '10',
      publishedAt: '2026-08-01', descriptionLinks: [], detailsComplete: true,
      channelId: 'UCcomplete', channelHandleResolved: true,
      subscriberCountResolved: true,
    }), false);
  });

  it('refreshes a legacy completed cache entry that predates channel identity', () => {
    assert.strictEqual(shouldEnrichVideoDetails({
      videoId: 'dQw4w9WgXcQ', detailsComplete: true,
      channelHandleResolved: true, subscriberCountResolved: true,
      publishedAt: '2026-08-01',
    }), true);
  });

  it('does not trust a non-YouTube thumbnail from an older channel cache record', () => {
    assert.strictEqual(trustedChannelThumbnail('https://example.com/avatar.jpg'), '');
    assert.strictEqual(
      trustedChannelThumbnail('https://yt3.googleusercontent.com/avatar.jpg'),
      'https://yt3.googleusercontent.com/avatar.jpg',
    );
  });

  it('refreshes a legacy completed cache entry that predates subscriber resolution', () => {
    assert.strictEqual(shouldEnrichVideoDetails({
      videoId: 'dQw4w9WgXcQ', detailsComplete: true, channelHandleResolved: true,
      subscriberCount: null,
    }), true);
  });

  it('refreshes a completed cache entry that is missing the publication date', () => {
    assert.strictEqual(shouldEnrichVideoDetails({
      videoId: 'dQw4w9WgXcQ', detailsComplete: true,
      channelHandleResolved: true, subscriberCountResolved: true,
      publishedAt: '',
    }), true);
  });

  it('upgrades a legacy completed cache entry that predates channel handles', () => {
    assert.strictEqual(shouldEnrichVideoDetails({
      videoId: 'dQw4w9WgXcQ', channelId: 'UClegacy', detailsComplete: true,
    }), true);
  });

  it('backs off transient enrichment failures and retries after the window', () => {
    const now = Date.now();
    const details = { videoId: 'dQw4w9WgXcQ', enrichmentAttemptedAt: now };
    assert.strictEqual(shouldEnrichVideoDetails(details, now + 1_000), false);
    assert.strictEqual(shouldEnrichVideoDetails(details, now + 10 * 60_000), true);
  });

  it('compacts Watch Next details and the comments continuation into one snapshot', () => {
    const snapshot = parseWatchNextSnapshot({
      contents: {
        twoColumnWatchNextResults: {
          conversationBar: { liveChatRenderer: { continuations: [{
            reloadContinuationData: { continuation: 'LIVE_CHAT_TOKEN' },
          }] } },
          results: { results: { contents: [
            {
              videoPrimaryInfoRenderer: {
                title: { runs: [{ text: 'Shared payload' }] },
                viewCount: { videoViewCountRenderer: { viewCount: { simpleText: '1,234 views' } } },
                videoActions: { menuRenderer: { topLevelButtons: [{
                  segmentedLikeDislikeButtonViewModel: { likeButtonViewModel: { likeButtonViewModel: {
                    toggleButtonViewModel: { toggleButtonViewModel: {
                      defaultButtonViewModel: { buttonViewModel: { title: '99' } },
                    } },
                  } } },
                }] } },
              },
            },
            {
              videoSecondaryInfoRenderer: {
                owner: { videoOwnerRenderer: {
                  title: { runs: [{ text: 'Creator' }] },
                  thumbnail: { thumbnails: [
                    { url: 'https://yt3.googleusercontent.com/small' },
                    { url: 'https://yt3.googleusercontent.com/large' },
                  ] },
                  navigationEndpoint: {
                    browseEndpoint: {
                      browseId: 'UCcreator',
                      canonicalBaseUrl: '/@Creator.Name',
                    },
                  },
                } },
                attributedDescription: {
                  content: 'See @OtherCreator',
                  commandRuns: [{
                    startIndex: 4,
                    length: 13,
                    onTap: { innertubeCommand: {
                      browseEndpoint: {
                        browseId: 'UCother',
                        canonicalBaseUrl: '/@OtherCreator',
                      },
                    } },
                  }],
                },
              },
            },
            {
              itemSectionRenderer: {
                sectionIdentifier: 'comment-item-section',
                contents: [{ continuationItemRenderer: {
                  continuationEndpoint: { continuationCommand: { token: 'COMMENTS_TOKEN' } },
                } }],
              },
            },
          ] } },
        },
      },
    });
    assert.strictEqual(snapshot.title, 'Shared payload');
    assert.strictEqual(snapshot.viewCount, '1234');
    assert.strictEqual(snapshot.viewCountKind, 'lifetime');
    assert.strictEqual(snapshot.likeCount, '99');
    assert.strictEqual(snapshot.channelHandle, '@Creator.Name');
    assert.strictEqual(snapshot.channelThumbnail, 'https://yt3.googleusercontent.com/large');
    assert.strictEqual(snapshot.descriptionLinks[0].channelHandle, '@OtherCreator');
    assert.strictEqual(snapshot.commentContinuation, 'COMMENTS_TOKEN');
    assert.strictEqual(snapshot.commentsState, 'available');
    assert.strictEqual(snapshot.liveChatContinuation, 'LIVE_CHAT_TOKEN');
    assert.strictEqual(snapshot.liveChatState, 'available');
    assert.strictEqual(snapshot.primaryFound, true);
    assert.strictEqual(snapshot.secondaryFound, true);
  });

  it('preserves full live-chat link destinations instead of shortened display text', () => {
    const destination = 'https://example.com/a/very-long-chat-link?from=livestream';
    const page = parseLiveChatResponse({
      continuationContents: { liveChatContinuation: {
        actions: [{ addChatItemAction: { item: { liveChatTextMessageRenderer: {
          id: 'linked-chat',
          authorName: { simpleText: 'Viewer' },
          message: { runs: [{
            text: 'https://example.com/a/very-long…',
            navigationEndpoint: { urlEndpoint: {
              url: `/redirect?q=${encodeURIComponent(destination)}`,
            } },
          }] },
        } } } }],
        continuations: [],
      } },
    }, 'live');

    assert.deepStrictEqual(page.messages[0].messageRuns, [{
      type: 'text',
      text: destination,
      url: destination,
    }]);
    assert.strictEqual(page.messages[0].message, destination);
  });

  it('normalizes live chat replay messages, timing, moderation, and continuation cadence', () => {
    const page = parseLiveChatResponse({
      continuationContents: { liveChatContinuation: {
        actions: [{
          replayChatItemAction: {
            videoOffsetTimeMsec: '12500',
            actions: [{ addChatItemAction: { item: {
              liveChatTextMessageRenderer: {
                id: 'chat-1',
                timestampUsec: '1786420800000000',
                authorName: { simpleText: 'Viewer' },
                authorExternalChannelId: 'UCviewer',
                authorPhoto: { thumbnails: [{ url: 'https://yt3.ggpht.com/avatar' }] },
                authorBadges: [{ liveChatAuthorBadgeRenderer: {
                  tooltip: 'Member (2 months)',
                  customThumbnail: { thumbnails: [{ url: 'https://yt3.ggpht.com/member-badge' }] },
                } }, { liveChatAuthorBadgeRenderer: {
                  tooltip: 'Moderator',
                  icon: { iconType: 'MODERATOR' },
                } }],
                timestampText: { simpleText: '9:00 PM' },
                authorNameTextColor: 4294967295,
                message: { runs: [
                  { text: 'Hello ' },
                  { emoji: {
                    shortcuts: [':wave:'],
                    isCustomEmoji: true,
                    image: { thumbnails: [{ url: 'https://yt3.ggpht.com/wave-emoji' }] },
                  } },
                ] },
              },
            } } }],
          },
        }, {
          markChatItemAsDeletedAction: { targetItemId: 'deleted-chat' },
        }],
        continuations: [{ liveChatReplayContinuationData: {
          continuation: 'REPLAY_NEXT',
          timeUntilLastMessageMsec: 2500,
        } }],
      } },
    }, 'replay');

    assert.strictEqual(page.mode, 'replay');
    assert.strictEqual(page.status, 'active');
    assert.strictEqual(page.continuation, 'REPLAY_NEXT');
    assert.strictEqual(page.timeoutMs, 2500);
    assert.deepStrictEqual(page.removedIds, ['deleted-chat']);
    assert.deepStrictEqual(page.messages[0], {
      id: 'chat-1',
      type: 'message',
      author: 'Viewer',
      authorChannelId: 'UCviewer',
      authorImage: 'https://yt3.ggpht.com/avatar',
      authorBadges: [{
        label: 'Member (2 months)',
        type: 'member',
        imageUrl: 'https://yt3.ggpht.com/member-badge',
      }, {
        label: 'Moderator',
        type: 'moderator',
        imageUrl: '',
      }],
      message: 'Hello :wave:',
      messageRuns: [{ type: 'text', text: 'Hello ' }, {
        type: 'emoji',
        text: ':wave:',
        imageUrl: 'https://yt3.ggpht.com/wave-emoji',
        isCustomEmoji: true,
      }],
      amount: '',
      timestamp: '2026-08-11T04:00:00.000Z',
      timestampText: '9:00 PM',
      offsetMs: 12500,
      stickerImage: '',
      stickerLabel: '',
      colors: { authorText: '#ffffff' },
    });
  });

  it('preserves Super Sticker artwork, accessible text, and YouTube colors', () => {
    const page = parseLiveChatResponse({
      continuationContents: { liveChatContinuation: {
        actions: [{ addChatItemAction: { item: { liveChatPaidStickerRenderer: {
          id: 'sticker-1',
          authorName: { simpleText: 'Supporter' },
          purchaseAmountText: { simpleText: '$5.00' },
          sticker: {
            accessibility: { accessibilityData: { label: 'Party popper' } },
            thumbnails: [{ url: 'https://yt3.ggpht.com/super-sticker' }],
          },
          backgroundColor: 4278255360,
          moneyChipBackgroundColor: 4278190335,
          moneyChipTextColor: 4294967295,
        } } } }],
        continuations: [],
      } },
    }, 'live');

    assert.strictEqual(page.messages[0].type, 'sticker');
    assert.strictEqual(page.messages[0].message, 'Party popper');
    assert.strictEqual(page.messages[0].stickerImage, 'https://yt3.ggpht.com/super-sticker');
    assert.strictEqual(page.messages[0].stickerLabel, 'Party popper');
    assert.deepStrictEqual(page.messages[0].colors, {
      headerBackground: '#0000ff',
      bodyBackground: '#00ff00',
      amountText: '#ffffff',
    });
  });

  it('normalizes nested membership gift announcements as real chat events', () => {
    const page = parseLiveChatResponse({
      continuationContents: { liveChatContinuation: {
        actions: [{ addChatItemAction: { item: {
          liveChatSponsorshipsGiftPurchaseAnnouncementRenderer: {
            id: 'gift-1',
            header: { liveChatSponsorshipsHeaderRenderer: {
              authorName: { simpleText: 'Generous member' },
              authorPhoto: { thumbnails: [{ url: 'https://yt3.ggpht.com/gifter' }] },
              primaryText: { runs: [{ text: 'Gifted 5 memberships' }] },
              timestampText: { simpleText: '9:01 PM' },
            } },
          },
        } } }],
        continuations: [],
      } },
    }, 'live');

    assert.deepStrictEqual({
      type: page.messages[0].type,
      author: page.messages[0].author,
      authorImage: page.messages[0].authorImage,
      message: page.messages[0].message,
      timestampText: page.messages[0].timestampText,
    }, {
      type: 'membership',
      author: 'Generous member',
      authorImage: 'https://yt3.ggpht.com/gifter',
      message: 'Gifted 5 memberships',
      timestampText: '9:01 PM',
    });
  });

  it('excludes repeated YouTube replay boilerplate from the chat timeline', () => {
    const replayNotice = {
      addChatItemAction: { item: { liveChatViewerEngagementMessageRenderer: {
        message: { runs: [{ text: 'Live chat replay is on. Messages that appeared when the stream was live will show up here.' }] },
      } } },
    };
    const page = parseLiveChatResponse({
      continuationContents: { liveChatContinuation: {
        actions: [replayNotice, replayNotice, {
          addChatItemAction: { item: { liveChatTextMessageRenderer: {
            id: 'real-message',
            authorName: { simpleText: 'Viewer' },
            message: { runs: [{ text: 'Actual chat message' }] },
          } } },
        }],
        continuations: [],
      } },
    }, 'replay');

    assert.deepStrictEqual(page.messages.map(message => message.id), ['real-message']);
    assert.strictEqual(page.messages[0].message, 'Actual chat message');
  });

  it('switches the initial live chat response from Top chat to the unfiltered chat continuation', () => {
    const page = parseLiveChatResponse({
      continuationContents: { liveChatContinuation: {
        header: { liveChatHeaderRenderer: { viewSelector: { sortFilterSubMenuRenderer: {
          subMenuItems: [{
            title: 'Top chat',
            continuation: { reloadContinuationData: { continuation: 'TOP_CHAT' } },
          }, {
            title: 'Live chat',
            continuation: { reloadContinuationData: { continuation: 'ALL_CHAT' } },
          }],
        } } } },
        actions: [],
        continuations: [{ timedContinuationData: {
          continuation: 'DEFAULT_NEXT',
          timeoutMs: 5000,
        } }],
      } },
    }, 'live');

    assert.strictEqual(page.continuation, 'ALL_CHAT');
    assert.strictEqual(page.timeoutMs, 5000);
    assert.strictEqual(page.status, 'active');
  });

  it('keeps ordinary emoji as text while preserving custom emoji artwork', () => {
    const page = parseLiveChatResponse({
      continuationContents: { liveChatContinuation: {
        actions: [{ addChatItemAction: { item: { liveChatTextMessageRenderer: {
          id: 'emoji-message',
          authorName: { simpleText: 'Viewer' },
          message: { runs: [{ emoji: {
            shortcuts: ['🙂'],
            image: { thumbnails: [{ url: 'https://fonts.gstatic.com/standard-emoji.png' }] },
          } }, { text: ' ' }, { emoji: {
            shortcuts: [':party:'],
            isCustomEmoji: true,
            image: { thumbnails: [{ url: 'https://yt3.ggpht.com/custom-emoji' }] },
          } }] },
        } } } }],
        continuations: [],
      } },
    }, 'live');

    assert.deepStrictEqual(page.messages[0].messageRuns, [{
      type: 'emoji',
      text: '🙂',
    }, {
      type: 'text',
      text: ' ',
    }, {
      type: 'emoji',
      text: ':party:',
      imageUrl: 'https://yt3.ggpht.com/custom-emoji',
      isCustomEmoji: true,
    }]);
  });

  it('parses alternate live action/subscriber shapes and preserves complete cached sections', () => {
    const complete = parseWatchNextSnapshot({
      contents: { twoColumnWatchNextResults: { results: { results: { contents: [
        { videoPrimaryInfoRenderer: {
          title: { simpleText: 'Live title' },
          videoActions: { menuRenderer: { topLevelButtons: [{
            segmentedLikeDislikeButtonRenderer: {
              likeButton: { toggleButtonRenderer: { defaultText: { simpleText: '1.2K' } } },
            },
          }] } },
        } },
        { videoSecondaryInfoRenderer: { owner: { videoOwnerRenderer: {
          title: { simpleText: 'Live creator' },
          subscriberCountText: { runs: [{ text: '4.5M subscribers' }] },
          navigationEndpoint: { browseEndpoint: { browseId: 'UClive' } },
        } } } },
        { itemSectionRenderer: {
          sectionIdentifier: 'comment-item-section',
          contents: [{ continuationItemRenderer: {
            continuationEndpoint: { continuationCommand: { token: 'LIVE_COMMENTS' } },
          } }],
        } },
      ] } } } },
    });
    assert.strictEqual(complete.likeCount, '1.2K');
    assert.strictEqual(complete.subscriberCount, '4.5M');
    assert.strictEqual(complete.subscriberCountResolved, true);

    const partialRefresh = parseWatchNextSnapshot({
      contents: { twoColumnWatchNextResults: { results: { results: { contents: [
        { videoPrimaryInfoRenderer: { title: { simpleText: 'Live title updated' } } },
      ] } } } },
    });
    const merged = mergeWatchNextSnapshots(complete, partialRefresh);
    assert.strictEqual(merged.title, 'Live title updated');
    assert.strictEqual(merged.likeCount, '1.2K');
    assert.strictEqual(merged.channelTitle, 'Live creator');
    assert.strictEqual(merged.subscriberCount, '4.5M');
    assert.strictEqual(merged.commentContinuation, 'LIVE_COMMENTS');
    assert.strictEqual(merged.commentsState, 'available');
    assert.strictEqual(merged.secondaryFound, true);
  });

  it('recognizes an explicit comments-disabled response without treating an upstream miss as empty', () => {
    const snapshot = parseWatchNextSnapshot({
      contents: { twoColumnWatchNextResults: { results: { results: { contents: [{
        itemSectionRenderer: {
          sectionIdentifier: 'comment-item-section',
          contents: [{ messageRenderer: { text: { simpleText: 'Comments are turned off.' } } }],
        },
      }] } } } },
    });
    assert.strictEqual(snapshot.commentsState, 'disabled');
    assert.strictEqual(snapshot.commentContinuation, null);
  });

  it('classifies Watch Next VOD, live, and upcoming candidates for safe autoplay', () => {
    function related(videoId, channelId, extra = {}) {
      return { compactVideoRenderer: {
        videoId,
        title: { simpleText: videoId },
        longBylineText: { runs: [{
          text: channelId,
          navigationEndpoint: { browseEndpoint: { browseId: channelId } },
        }] },
        ...extra,
      } };
    }
    const snapshot = parseWatchNextSnapshot({
      contents: { twoColumnWatchNextResults: {
        secondaryResults: { secondaryResults: { results: [
          related('vodVideo001', 'UC_VOD'),
          related('liveVideo01', 'UC_LIVE', {
            thumbnailOverlays: [{ thumbnailOverlayTimeStatusRenderer: { style: 'LIVE' } }],
          }),
          related('futureVid01', 'UC_FUTURE', {
            upcomingEventData: { startTime: '1786244400' },
          }),
        ] } },
      } },
    });

    assert.deepStrictEqual(
      snapshot.relatedVideos.map(video => [video.videoId, video.liveStatus]),
      [
        ['vodVideo001', 'not_live'],
        ['liveVideo01', 'is_live'],
        ['futureVid01', 'is_upcoming'],
      ],
    );
  });

  it('keeps the complete stale Watch Next snapshot when both bounded attempts time out', async () => {
    const videoId = 'staleTest01';
    const snapshot = parseWatchNextSnapshot({
      contents: {
        twoColumnWatchNextResults: {
          results: { results: { contents: [{
            videoPrimaryInfoRenderer: {
              title: { runs: [{ text: 'Last known details' }] },
              viewCount: { videoViewCountRenderer: { viewCount: { simpleText: '2,468 views' } } },
              videoActions: { menuRenderer: { topLevelButtons: [{
                segmentedLikeDislikeButtonViewModel: { likeButtonViewModel: { likeButtonViewModel: {
                  toggleButtonViewModel: { toggleButtonViewModel: {
                    defaultButtonViewModel: { buttonViewModel: { title: '123' } },
                  } },
                } } },
              }] } },
            },
          }] } },
        },
      },
    });
    const now = Date.now();
    youtubeCache.watchNext.set(videoId, {
      data: snapshot,
      freshUntil: now - 1,
      expires: now + 60_000,
    });

    const originalFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts++;
      throw new Error('upstream-header-timeout');
    };
    try {
      const fallback = await getWatchNextSnapshot(videoId);
      assert.strictEqual(attempts, 2);
      assert.strictEqual(fallback.title, 'Last known details');
      assert.strictEqual(fallback.likeCount, '123');
      assert.strictEqual(fallback.viewCount, '2468');
    } finally {
      globalThis.fetch = originalFetch;
      youtubeCache.watchNext.deleteLocal(videoId);
    }
  });

  it('keeps upstream timeout details out of the comments UI and retains stale pages', () => {
    const routeSource = readFileSync(new URL('../routes/comments.ts', import.meta.url), 'utf8');
    const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

    assert.match(routeSource, /COMMENT_STALE_TTL_MS/);
    assert.match(routeSource, /comment_stale_fallbacks_total/);
    assert.match(routeSource, /retryTransientUpstream/);
    assert.match(routeSource, /temporarily_unavailable/);
    assert.doesNotMatch(appSource, /Could not load comments \(/);
    assert.match(appSource, /Comments are temporarily unavailable\./);
  });
});

describe('Redis workload isolation', () => {
  it('keeps the single-Redis default while allowing a dedicated cache endpoint', () => {
    assert.deepStrictEqual(resolveRedisUrls({ REDIS_URL: 'redis://coord:6379' }), {
      coordinationUrl: 'redis://coord:6379',
      cacheUrl: 'redis://coord:6379',
    });
    assert.deepStrictEqual(resolveRedisUrls({
      REDIS_URL: 'redis://coord:6379',
      CACHE_REDIS_URL: 'redis://cache:6379',
    }), {
      coordinationUrl: 'redis://coord:6379',
      cacheUrl: 'redis://cache:6379',
    });
  });
});

describe('Today pagination', () => {
  it('does not treat the refresh scan window as a hard subscription ceiling', async () => {
    const candidates = Array.from({ length: 4_501 }, (_value, index) => ({
      channelId: `channel-${index}`,
      fetchedAt: null,
    }));
    const requestedLimits = [];
    const collected = await collectAllRefreshCandidates((limit) => {
      requestedLimits.push(limit);
      return candidates.slice(0, limit);
    }, 2_000);

    assert.deepStrictEqual(requestedLimits, [2_000, 4_000, 6_000]);
    assert.deepStrictEqual(collected.map(candidate => candidate.channelId),
      candidates.map(candidate => candidate.channelId));
  });

  it('serves an empty first page without requiring upstream work', async () => {
    const result = await getTodayVideosPage(`resilience-empty-${Date.now()}`, null);
    assert.deepStrictEqual(result.videos, []);
  });

  it('bounds cards and clamps invalid or out-of-range pages', () => {
    const videos = Array.from({ length: 125 }, (_, index) => ({ videoId: `video-${index}` }));
    const second = paginateTodayVideos(videos, 2, 60);
    assert.strictEqual(second.videos.length, 60);
    assert.strictEqual(second.videos[0].videoId, 'video-60');
    assert.strictEqual(second.prevPage, 1);
    assert.strictEqual(second.nextPage, 3);
    assert.strictEqual(second.totalPages, 3);

    const clamped = paginateTodayVideos(videos, 999, 60);
    assert.strictEqual(clamped.page, 3);
    assert.strictEqual(clamped.videos.length, 5);
    assert.strictEqual(clamped.nextPage, null);
  });
});

describe('Shared task events', () => {
  it('delivers one-shot local completion events and removes subscribers', async () => {
    const topic = `test-event:${Date.now()}`;
    const received = [];
    const unsubscribe = await subscribeTaskEvents(topic, event => received.push(event.status));
    await publishTaskEvent(topic, 'complete');
    assert.deepStrictEqual(received, ['complete']);
    unsubscribe();
    await publishTaskEvent(topic, 'failed');
    assert.deepStrictEqual(received, ['complete']);
  });

  it('allows bounded live-chat fan-out pages without widening ordinary task events', async () => {
    await assert.doesNotReject(() => publishTaskEvent(`live-chat:EVENTTEST1`, 'page', {
      payload: 'x'.repeat(40 * 1024),
    }));
    await assert.rejects(() => publishTaskEvent(`ordinary-event:${Date.now()}`, 'progress', {
      payload: 'x'.repeat(40 * 1024),
    }), /Task event is too large/);
  });
});

describe('Shared live-chat producer', () => {
  after(async () => {
    setLiveChatPageLoaderForTest(null);
    await closeLiveChatBrokers();
  });

  it('fans one upstream continuation page out to concurrent viewers', async () => {
    await closeLiveChatBrokers();
    let loads = 0;
    setLiveChatPageLoaderForTest(async () => {
      loads++;
      return {
        mode: 'live',
        status: 'active',
        continuation: 'NEXT_PAGE',
        timeoutMs: 10_000,
        removedIds: [],
        messages: [{ id: 'shared-message', message: 'One upstream page' }],
      };
    });
    const viewerPages = Array.from({ length: 100 }, () => []);
    const unsubscribers = await Promise.all(viewerPages.map(pages => (
      subscribeLiveChat('BROKERTEST1', page => pages.push(page))
    )));
    const deadline = Date.now() + 2_000;
    while (viewerPages.some(pages => !pages.length) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.strictEqual(loads, 1);
    assert.strictEqual(viewerPages.length, 100);
    assert.ok(viewerPages.every(pages => pages[0]?.messages[0]?.id === 'shared-message'));
    assert.ok(viewerPages.every(pages => pages[0]?.continuation === null), 'continuations stay producer-owned');
    for (const unsubscribe of unsubscribers) unsubscribe();
  });

  it('bootstraps again when an active continuation expires', { timeout: 7_000 }, async () => {
    await closeLiveChatBrokers();
    const continuations = [];
    const recovered = Promise.withResolvers();
    setLiveChatPageLoaderForTest(async ({ continuation }) => {
      continuations.push(continuation);
      if (continuation === 'expired') throw new LiveChatContinuationRejectedError(410);
      const firstPage = continuations.length === 1;
      return {
        mode: 'live',
        status: 'active',
        continuation: firstPage ? 'expired' : 'fresh-continuation',
        timeoutMs: firstPage ? 1000 : 10_000,
        removedIds: [],
        messages: [{ id: firstPage ? 'initial' : 'recovered', message: 'Fixture chat' }],
      };
    });
    const unsubscribe = await subscribeLiveChat('CHATRECOV01', page => {
      if (page.messages[0]?.id === 'recovered') recovered.resolve();
    });
    let timer;
    try {
      await Promise.race([
        recovered.promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Live chat did not recover')), 5000);
        }),
      ]);
      assert.deepStrictEqual(continuations, ['', 'expired', '']);
    } finally {
      clearTimeout(timer);
      unsubscribe();
      await closeLiveChatBrokers();
    }
  });
});

describe('Download storage admission', () => {
  it('uses declared format sizes when reserving a video download', () => {
    assert.strictEqual(estimateDownloadBytes([
      { expectedBytes: 10_000 },
      { expectedBytes: 20_000 },
    ]), 30_000);
  });

  it('stores and publishes cancellation in one Redis operation', async () => {
    const calls = [];
    const client = {
      async eval(...args) { calls.push(args); return 1; },
    };
    await publishDownloadCancellation(client, 'dQw4w9WgXcQ');
    assert.strictEqual(calls.length, 1);
    assert.match(calls[0][0], /redis\.call\('set'/);
    assert.match(calls[0][0], /redis\.call\('publish'/);
    assert.deepStrictEqual(calls[0].slice(1), [
      1,
      'download:cancel:dQw4w9WgXcQ',
      '7200',
      DOWNLOAD_CANCELLATION_CHANNEL,
      'dQw4w9WgXcQ',
    ]);
  });
});

describe('Event-driven queue metrics', () => {
  it('coalesces queue state transitions without a recurring timer', async () => {
    const events = new EventEmitter();
    let refreshes = 0;
    watchQueueMetricEvents(events, async () => { refreshes++; }, 5);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.strictEqual(refreshes, 1);

    events.emit('waiting');
    events.emit('active');
    events.emit('completed');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.strictEqual(refreshes, 2);
  });
});

describe('Bounded page and distributed queue admission', () => {
  it('caps deep numbered-page offsets before invoking a database loader', async () => {
    const offsets = [];
    const page = await loadOffsetPage(999_999_999, 40, async (offset) => {
      offsets.push(offset);
      return { items: [{ offset }], totalResults: 1_000_000 };
    });
    assert.deepStrictEqual(offsets, [99_960]);
    assert.strictEqual(page.page, 2_500);
    assert.strictEqual(page.totalPages, 2_500);
  });

  it('uses Redis-cluster-safe keys and releases global, background, and owner leases', async () => {
    let evalCall;
    const removals = [];
    const client = {
      async eval(...args) {
        evalCall = args;
        return [1, 4, 2, 1];
      },
      async zrem(key, member) {
        removals.push([key, member]);
        return 1;
      },
    };
    const result = await reserveQueueJob(client, {
      namespace: 'downloads',
      jobId: 'download:video1234567',
      maxJobs: 100,
      leaseMs: 120_000,
      owner: 'owner-a',
      maxOwnerJobs: 5,
    });
    assert.deepStrictEqual(result, { status: 'reserved', total: 4, background: 2, owner: 1 });
    const keys = queueAdmissionKeys('downloads', 'owner-a');
    assert.ok(Object.values(keys).every(key => key.includes('{downloads}')));
    assert.deepStrictEqual(evalCall.slice(2, 5), [keys.global, keys.background, keys.owner]);

    await releaseQueueJob(client, 'downloads', 'download:video1234567', 'owner-a');
    assert.deepStrictEqual(removals, [
      [keys.global, 'download:video1234567'],
      [keys.background, 'download:video1234567'],
      [keys.owner, 'download:video1234567'],
    ]);
  });
});

describe('Production control-plane routing', () => {
  it('routes WebSocket/SSE controls before media regexes and applies extraction limits to prefetch', () => {
    for (const relativePath of ['../nginx.conf', '../deploy/ansible/templates/nginx-site.j2']) {
      const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
      const statusIndex = source.indexOf('location ~ "^/api/stream/[A-Za-z0-9_-]{11}/status$"');
      const durationIndex = source.indexOf('location = /api/stream/durations-live');
      const prefetchIndex = source.indexOf('/prefetch$');
      const mediaIndex = source.indexOf('location ~ ^/api/stream/ {');
      assert.match(source, /location = \/ws\/status[\s\S]*proxy_set_header Upgrade \$http_upgrade/);
      assert.match(source, /location \^~ \/api\/events\/[\s\S]*proxy_buffering off;[\s\S]*proxy_read_timeout 43260s/);
      assert.ok(statusIndex >= 0 && durationIndex >= 0 && prefetchIndex >= 0);
      assert.ok(statusIndex < mediaIndex && durationIndex < mediaIndex && prefetchIndex < mediaIndex);
      assert.match(source, /prefetch\$[\s\S]*limit_req zone=extraction/);
    }
  });

  it('bounds duration SSE work and keeps media bytes outside the control-plane limiter', () => {
    const assets = readFileSync(new URL('../routes/stream/assets.ts', import.meta.url), 'utf8');
    const requestMiddleware = readFileSync(new URL('../lib/server/request-middleware.ts', import.meta.url), 'utf8');
    assert.match(assets, /DURATION_STATUS_MAX_AGE_MS/);
    assert.match(assets, /acquireStatusConnection\(req\.ip, 'duration_sse'\)/);
    assert.match(assets, /resolveVideoMetadata\(refreshIds, 3, \{[\s\S]*mode: 'lightweight'/);
    assert.match(assets, /skipStoredLookup: true/);
    assert.match(assets, /THUMBNAIL_VIEW_COUNT_TTL_MS/);
    assert.match(assets, /THUMBNAIL_PUBLICATION_RETRY_MS/);
    assert.match(assets, /publishedAtCheckedAt/);
    assert.doesNotMatch(assets, /while \(extractionInflight/);
    assert.match(requestMiddleware, /isStreamDataPlanePath\(req\.path\)/);
    assert.doesNotMatch(requestMiddleware, /req\.path\.startsWith\('\/api\/stream'\)/);
  });

  it('uses one PostgreSQL window-count query on ordinary pages and installs trigram search', () => {
    const [subscriptions, feeds, downloads, playlists] = ['subscriptions', 'feeds', 'downloads', 'playlists'].map(name =>
      readFileSync(new URL(`../lib/database/postgres/${name}.ts`, import.meta.url), 'utf8'));
    const schema = readFileSync(new URL('../lib/database/postgres-schema.ts', import.meta.url), 'utf8');
    const feedSql = readFileSync(new URL('../lib/postgres-performance-queries.ts', import.meta.url), 'utf8');
    assert.match(subscriptions, /COUNT\(\*\) OVER \(\)/);
    assert.match(downloads, /COUNT\(\*\) OVER \(\)/);
    assert.ok((playlists.match(/COUNT\(\*\) OVER \(\)/g) || []).length >= 2);
    assert.match(feeds, /POSTGRES_TODAY_PAGE_SQL,/);
    assert.match(feedSql, /const POSTGRES_TODAY_PAGE_SQL = `[\s\S]*?COUNT\(\*\) OVER\(\)/);
    for (const source of [subscriptions, feeds, downloads, playlists]) {
      assert.match(source, /\bpageFromWindowRows(?:<\w+>)?\(/);
    }
    assert.match(schema, /CREATE EXTENSION IF NOT EXISTS pg_trgm/);
    assert.match(schema, /gin_trgm_ops/);
    assert.match(schema, /idx_local_playlist_items_page/);
    assert.match(playlists, /pg_advisory_xact_lock[\s\S]*MAX\(position\)/);
  });
});

describe('Bounded performance labels and ordered wait queues', () => {
  it('collapses signed CDN hosts into bounded upstream categories', () => {
    assert.strictEqual(upstreamHostLabel('rr1---sn-a5mekn7z.googlevideo.com'), 'youtube_media');
    assert.strictEqual(upstreamHostLabel('i.ytimg.com'), 'youtube_image');
    assert.strictEqual(upstreamHostLabel('www.youtube.com'), 'youtube');
    assert.strictEqual(upstreamHostLabel('youtube.googleapis.com'), 'youtube_api');
    assert.strictEqual(upstreamHostLabel('unexpected.example'), 'other');
  });

  it('inserts priority waiters in stable FIFO order without a full sort', () => {
    const queue = [];
    for (const item of [
      { priority: 10, order: 0, value: 'background-1' },
      { priority: 1, order: 1, value: 'interactive-1' },
      { priority: 10, order: 2, value: 'background-2' },
      { priority: 1, order: 3, value: 'interactive-2' },
    ]) insertPriorityItem(queue, item);
    assert.deepStrictEqual(queue.map(item => item.value), [
      'interactive-1', 'interactive-2', 'background-1', 'background-2',
    ]);
  });

  it('rejects oversized upstream bodies with and without a declared length', async () => {
    const declared = new Response('small', { headers: { 'Content-Length': '4096' } });
    await assert.rejects(readBodyBounded(declared, 1024, 'declared-too-large'), /declared-too-large/);

    const streamed = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(768));
        controller.enqueue(new Uint8Array(768));
        controller.close();
      },
    }));
    await assert.rejects(readBodyBounded(streamed, 1024, 'stream-too-large'), /stream-too-large/);
  });
});

// ---------------------------------------------------------------------------
// 2. Extraction queue fallback
// ---------------------------------------------------------------------------

describe('Extraction queue fallback', () => {
  before(() => {
    delete process.env.REDIS_URL;
  });

  it('hasQueue() should return false without REDIS_URL', () => {
    assert.strictEqual(extractionQueue.hasQueue(), false);
  });

  it('enqueueExtraction() should return null gracefully', async () => {
    const result = await extractionQueue.enqueueExtraction('someVideoId', 5000);
    assert.strictEqual(result, null);
  });

  it('enqueueExtraction() should not throw', async () => {
    await assert.doesNotReject(async () => {
      await extractionQueue.enqueueExtraction('anotherVideoId', 1000);
    });
  });
});

describe('RSS refresh queue fallback', () => {
  it('stays disabled unless a worker-backed queue is explicitly enabled', async () => {
    const previousEnabled = process.env.RSS_REFRESH_QUEUE_ENABLED;
    const previousQueueUrl = process.env.QUEUE_REDIS_URL;
    try {
      delete process.env.RSS_REFRESH_QUEUE_ENABLED;
      delete process.env.QUEUE_REDIS_URL;
      assert.strictEqual(await rssRefreshQueue.initRssRefreshQueue(), false);
      assert.strictEqual(rssRefreshQueue.hasRssRefreshQueue(), false);
      assert.strictEqual(await rssRefreshQueue.enqueueRssRefresh('UC_test_channel'), null);
      assert.strictEqual(await rssRefreshQueue.enqueueRssRefreshBatch([
        { channelId: 'UC_test_channel' },
      ]), null);
    } finally {
      if (previousEnabled === undefined) delete process.env.RSS_REFRESH_QUEUE_ENABLED;
      else process.env.RSS_REFRESH_QUEUE_ENABLED = previousEnabled;
      if (previousQueueUrl === undefined) delete process.env.QUEUE_REDIS_URL;
      else process.env.QUEUE_REDIS_URL = previousQueueUrl;
    }
  });
});

describe('Extraction performance coordination', () => {
  it('uses renewable owned leases, one queue path, and bounded hedged fallbacks', () => {
    const cacheSource = readFileSync(new URL('../lib/cache.ts', import.meta.url), 'utf8');
    const sharedSource = readFileSync(new URL('../routes/stream/shared.ts', import.meta.url), 'utf8');
    const extractionSource = readFileSync(new URL('../routes/stream/extraction.ts', import.meta.url), 'utf8');
    const queueSource = readFileSync(new URL('../lib/extraction-queue.ts', import.meta.url), 'utf8');
    const strategySource = readFileSync(new URL('../lib/extraction-strategy.ts', import.meta.url), 'utf8');
    const extractorsSource = readFileSync(new URL('../extractors.ts', import.meta.url), 'utf8');
    const ytdlpSource = readFileSync(new URL('../ytdlp.ts', import.meta.url), 'utf8');
    const mpdSource = ['mpd', 'media-validation', 'manifest-cache', 'local-dash', 'dash-startup']
      .map(name => readFileSync(new URL('../routes/stream/' + name + '.ts', import.meta.url), 'utf8')).join('\n');
    const dashSource = readFileSync(new URL('../routes/stream/dash-routes.ts', import.meta.url), 'utf8');
    const hlsSource = readFileSync(new URL('../routes/stream/hls.ts', import.meta.url), 'utf8');
    const proxySource = readFileSync(new URL('../routes/stream/proxy.ts', import.meta.url), 'utf8');
    const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    const playerSource = readWatchPageSource();
    const pnpmWorkspace = readFileSync(new URL('../pnpm-workspace.yaml', import.meta.url), 'utf8');

    assert.match(cacheSource, /randomUUID\(\)/);
    assert.match(cacheSource, /redis\.call\('get', KEYS\[1\]\) == ARGV\[1\]/);
    assert.match(sharedSource, /ytdlp:leases/);
    assert.match(sharedSource, /zremrangebyscore/);
    assert.match(queueSource, /changePriority\(\{ priority \}\)/);
    assert.match(extractionSource, /status === 'pending'/);
    assert.doesNotMatch(extractionSource, /falling back to in-process/);
    assert.match(strategySource, /EXTRACTION_DEADLINE_MS/);
    assert.match(strategySource, /firstUsable/);
    assert.match(strategySource, /if \(options\.forceRefresh[\s\S]*extractViaInnertube/);
    assert.match(strategySource, /sourcePreferenceCache/);
    assert.match(strategySource, /learnedHedgeDelay/);
    assert.match(strategySource, /bypassCircuitBreaker: options\.forceRefresh === true/);
    assert.doesNotMatch(strategySource, /invidious/i);
    assert.doesNotMatch(extractorsSource, /invidious/i);
    assert.doesNotMatch(playerSource, /invidious/i);
    assert.match(pnpmWorkspace, /allowBuilds:[\s\S]*youtube-dl-exec: true/);
    assert.match(ytdlpSource, /developmentYtdlpBin && fs\.existsSync\(developmentYtdlpBin\)/);
    assert.match(dashSource, /mpdCache\.deleteAsync\(videoId\)/);
    assert.match(dashSource, /formatCache\.deleteAsync\(videoId\)/);
    assert.match(dashSource, /buildMPD\(videoId, \{[\s\S]*forceRefresh,[\s\S]*avoidHls,[\s\S]*avoidDash,[\s\S]*avoidProgressive,/);
    assert.match(dashSource, /shouldRefreshResponse:[\s\S]*includeNotFound: !sequence,[\s\S]*includeRangeNotSatisfiable: !sequence/);
    assert.match(dashSource, /Retry-After', '1'/);
    assert.match(dashSource, /X-Stream-Source-Exhausted/);
    assert.match(dashSource, /status\(410\)/);
    assert.match(extractionSource, /scheduleBasicExtractionEnrichment/);
    assert.match(extractionSource, /priority: 'background',[\s\S]*forceRefresh: true,[\s\S]*preferRich: true/);
    assert.match(extractionSource, /mpdCache\.deleteAsync\(videoId\)/);
    assert.match(strategySource, /options\.preferRich !== true[\s\S]*requestedExtractionRichness\(recovery, options\) >= RICH_EXTRACTION/);
    assert.match(strategySource, /satisfiesRequestedCapability[\s\S]*hasAdaptiveMedia\(info\)/);
    assert.match(extractionSource, /options\.preferRich[\s\S]*hasAdaptiveMedia\(info\)/);
    assert.match(dashSource, /urlLookup\.deleteAsync\(lookupKey\)/);
    assert.match(dashSource, /extractFormats\(videoId, \{[\s\S]*forceRefresh: true/);
    assert.match(proxySource, /invalidate: \(\) => evictVideoCache\(videoId, String\(itag\)\)/);
    assert.match(proxySource, /extractFormats\(videoId, \{ priority: 'playback', forceRefresh \}\)/);
    assert.match(proxySource, /resolve: \(\{ forceRefresh \}\) => resolveProxyResource\(forceRefresh\)/);
    assert.match(hlsSource, /hlsCache\.deleteAsync\(videoId\)/);
    assert.match(hlsSource, /forceRefreshHlsEntry\(videoId\)/);
    assert.match(mpdSource, /selectStartupProbeFormats/);
    assert.match(mpdSource, /mapWithConcurrency\(formats, 4/);
    assert.match(mpdSource, /validateDirectMP4Source/);
    assert.match(mpdSource, /Range: 'bytes=0-0'/);
    assert.match(mpdSource, /acquireLock\(manifestLockKey/);
    assert.match(mpdSource, /manifest_lock_wait_seconds/);
    assert.doesNotMatch(appSource, /Hover prefetch: start yt-dlp extraction/);
  });
});

describe('Bounded extraction transport', () => {
  it('keeps playback fields while removing unconsumed and oversized metadata', () => {
    const formats = Array.from({ length: 600 }, (_, index) => ({
      format_id: String(index),
      url: `https://example.test/${index}`,
      ext: index === 0 ? 'm4a' : 'mp4',
      acodec: index === 0 ? 'mp4a.40.2' : 'none',
      vcodec: index === 0 ? 'none' : 'avc1.4d401f',
      http_headers: { Cookie: 'must-not-cross-processes' },
      extractor_internal_state: 'drop',
    }));
    formats.push({
      format_id: 'storyboard', protocol: 'mhtml', rows: 10, columns: 10,
      fragments: [{ url: 'https://example.test/sheet', duration: 200, internal: 'drop' }],
    });
    const compact = compactExtractionResult({
      title: 'Video',
      uploader_id: '@CreatorName',
      uploader_url: 'https://www.youtube.com/@CreatorName',
      description: 'x'.repeat(30_000),
      categories: ['Science & Technology'],
      formats,
      subtitles: { es: [{ ext: 'vtt', url: 'signed-caption-url' }] },
      automatic_captions: { en: [{ ext: 'vtt', url: 'signed-auto-url' }], fr: [{ ext: 'vtt' }] },
      chapters: [{ start_time: 0, end_time: 10, title: 'Intro', internal: 'drop' }],
      thumbnails: Array.from({ length: 500 }, () => ({ url: 'unused' })),
    });

    assert.ok(compact.formats.length <= 512);
    assert.ok(compact.formats.some(format => format.protocol === 'mhtml'));
    assert.strictEqual(compact.formats[0].http_headers, undefined);
    assert.strictEqual(compact.formats[0].extractor_internal_state, undefined);
    assert.strictEqual(compact.description.length, 20_000);
    assert.strictEqual(compact.uploader_id, '@CreatorName');
    assert.strictEqual(compact.uploader_url, 'https://www.youtube.com/@CreatorName');
    assert.deepStrictEqual(compact.categories, ['Science & Technology']);
    assert.strictEqual(compact.subtitles.es[0].url, 'signed-caption-url');
    assert.strictEqual(compact.automatic_captions.en[0].url, 'signed-auto-url');
    assert.deepStrictEqual(Object.keys(compact.automatic_captions), ['en']);
    assert.strictEqual(compact.thumbnails, undefined);
  });

  it('merges caption discovery without replacing the published playback generation', () => {
    const playback = {
      formats: [{ format_id: '136', url: 'signed-playback-url' }],
      duration: 120,
      _extractedVia: 'playback-generation',
      subtitles: {},
    };
    const merged = mergeCaptionMetadata(playback, {
      formats: [{ format_id: '18', url: 'different-caption-extraction-format' }],
      duration: 119,
      _extractedVia: 'caption-generation',
      automatic_captions: { en: [{ ext: 'vtt', url: 'signed-caption-url' }] },
    });

    assert.strictEqual(merged.formats, playback.formats);
    assert.strictEqual(merged.duration, 120);
    assert.strictEqual(merged._extractedVia, 'playback-generation');
    assert.deepStrictEqual(merged.automatic_captions, {
      en: [{ ext: 'vtt', url: 'signed-caption-url' }],
    });
  });
});

describe('Live caption discovery', () => {
  it('exposes live auto captions while excluding the live-chat pseudo track', () => {
    assert.deepStrictEqual(listAvailableSubtitleTracks({
      live_status: 'is_live',
      subtitles: { live_chat: [{ ext: 'json' }] },
      automatic_captions: { en: [{ ext: 'srv3' }, { ext: 'vtt', url: 'signed' }] },
    }), [{ lang: 'en', name: 'English (auto)', auto: true }]);
  });

  it('does not let live-chat metadata suppress caption-specific re-extraction', () => {
    assert.strictEqual(hasCaptionTracks({
      subtitles: { live_chat: [{ ext: 'json' }] },
    }), false);
  });
});

describe('Explore candidate signal mapping', () => {
  it('maps the consolidated video and channel rows into ranking inputs', () => {
    const signals = mapExploreCandidateSignalRows([
      {
        entity_type: 'video', entity_id: 'video-1', duration: 120, live_status: 'not_live', view_count: 4567,
        tags: '["topic"]', description: 'description', popularity: 5, recent_popularity: 2,
        rating_up: 3, rating_down: 1, subscriber_count: null, impression_count: null,
      },
      {
        entity_type: 'channel', entity_id: 'channel-1', duration: null, live_status: null, view_count: null,
        tags: null, description: null, popularity: null, recent_popularity: null,
        rating_up: null, rating_down: null, subscriber_count: 7, impression_count: 11,
      },
      {
        entity_type: 'video', entity_id: 'unrated-video', duration: null, live_status: null, view_count: null,
        tags: null, description: null, popularity: 0, recent_popularity: null,
        rating_up: 0, rating_down: 0, subscriber_count: null, impression_count: null,
      },
    ]);
    assert.strictEqual(signals.videoMetadata.durations['video-1'], 120);
    assert.strictEqual(signals.videoMetadata.viewCounts['video-1'], 4567);
    assert.deepStrictEqual(signals.videoMetadata.tags['video-1'], ['topic']);
    assert.strictEqual(signals.videoPopularity['video-1'], 5);
    assert.strictEqual(signals.recentVideoPopularity['video-1'], 2);
    assert.deepStrictEqual(signals.communityRatings['video-1'], { up: 3, down: 1 });
    assert.strictEqual(signals.communityRatings['unrated-video'], undefined);
    assert.strictEqual(signals.channelSubscriberCounts['channel-1'], 7);
    assert.strictEqual(signals.channelImpressionCounts['channel-1'], 11);
  });
});

describe('Metrics access control', () => {
  it('allows loopback or a valid token and rejects forwarded public clients by default', () => {
    const previousToken = process.env.METRICS_TOKEN;
    const previousPublic = process.env.METRICS_ALLOW_PUBLIC;
    process.env.METRICS_TOKEN = 'test-metrics-token';
    delete process.env.METRICS_ALLOW_PUBLIC;
    const request = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
    try {
      assert.strictEqual(isMetricsRequestAuthorized(request('127.0.0.1')), true);
      assert.strictEqual(isMetricsRequestAuthorized(request('203.0.113.5', { 'x-forwarded-for': '127.0.0.1' })), false);
      assert.strictEqual(isMetricsRequestAuthorized(request('127.0.0.1', { 'x-forwarded-for': '203.0.113.5' })), false);
      assert.strictEqual(isMetricsRequestAuthorized(request('203.0.113.5', { authorization: 'Bearer test-metrics-token' })), true);
      assert.strictEqual(isMetricsRequestAuthorized(request('203.0.113.5', { authorization: 'Bearer wrong' })), false);
    } finally {
      if (previousToken === undefined) delete process.env.METRICS_TOKEN;
      else process.env.METRICS_TOKEN = previousToken;
      if (previousPublic === undefined) delete process.env.METRICS_ALLOW_PUBLIC;
      else process.env.METRICS_ALLOW_PUBLIC = previousPublic;
    }
  });
});

describe('Remaining performance coordination', () => {
  it('maps one scoped Explore signal result without full-history follow-up reads', () => {
    const result = mapExploreUserSignalRows([
      { kind: 'event', video_id: 'v1', channel_id: 'c1', text_value: 'bounce', numeric_value: 2, position: 4, created_at: '2026-01-01T00:00:00Z', bounce_seconds: 12, duration: 321 },
      { kind: 'tag', video_id: 'v1', channel_id: null, text_value: null, numeric_value: null, position: null, created_at: null, bounce_seconds: null },
      { kind: 'dismissal', video_id: 'v2', channel_id: null, text_value: null, numeric_value: null, position: null, created_at: null, bounce_seconds: null },
      { kind: 'boost', video_id: null, channel_id: 'c1', text_value: null, numeric_value: null, position: null, created_at: null, bounce_seconds: null },
      { kind: 'watch_later', video_id: 'v3', channel_id: 'c1', text_value: null, numeric_value: null, position: null, created_at: null, bounce_seconds: null },
      { kind: 'rating', video_id: 'v1', channel_id: null, text_value: null, numeric_value: -1, position: null, created_at: null, bounce_seconds: null },
      { kind: 'topic', video_id: 'technology', channel_id: null, text_value: 'boost', numeric_value: null, position: null, created_at: null, bounce_seconds: null },
      { kind: 'return', video_id: null, channel_id: 'c1', text_value: null, numeric_value: 3, position: null, created_at: null, bounce_seconds: null },
      { kind: 'behavior', video_id: null, channel_id: 'c2', text_value: null, numeric_value: null, position: null, created_at: null, bounce_seconds: null, behavior_json: '{"impressions":12,"clicks":4,"bounces":1,"returns":2}' },
    ]);
    assert.deepStrictEqual(result.taggedVideoIds, ['v1']);
    assert.deepStrictEqual(result.dismissedVideoIds, ['v2']);
    assert.deepStrictEqual(result.boostedChannelIdRows, ['c1']);
    assert.deepStrictEqual(result.watchLaterVideoIdRows, ['v3']);
    assert.deepStrictEqual(result.ratingRows, [{ video_id: 'v1', rating: -1 }]);
    assert.deepStrictEqual(result.exploreBounces, [{ video_id: 'v1', channel_id: 'c1', bounce_seconds: 12 }]);
    assert.deepStrictEqual(result.returnChannelCounts, { c1: 3, c2: 2 });
    assert.deepStrictEqual(result.channelBehaviors.c2, { impressions: 12, clicks: 4, bounces: 1, returns: 2 });
    assert.deepStrictEqual(result.eventDurations, { v1: 321 });
  });

  it('acquires and idempotently releases a renewable Redis semaphore lease', async () => {
    const calls = [];
    const client = {
      async eval(...args) { calls.push(['eval', ...args]); return 1; },
      async zrem(...args) { calls.push(['zrem', ...args]); return 1; },
    };
    const lease = await acquireRedisSemaphore(client, {
      key: 'semaphore:test', limit: 2, leaseMs: 5_000, waitTimeoutMs: 1_000,
    });
    assert.ok(lease.waitMs >= 0);
    await lease.release();
    await lease.release();
    assert.strictEqual(calls.filter(call => call[0] === 'zrem').length, 1);
  });

  it('does not enter a distributed semaphore after cancellation', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled-before-slot'));
    const client = {
      async eval() { throw new Error('should not execute'); },
      async zrem() { return 1; },
    };
    await assert.rejects(
      acquireRedisSemaphore(client, {
        key: 'semaphore:test', limit: 1, leaseMs: 5_000, waitTimeoutMs: 1_000,
      }, controller.signal),
      /cancelled-before-slot/,
    );
  });

  it('uses async database reads, cross-worker caches, bounded Today work, and metadata deduplication', () => {
    const dbSource = readFileSync(new URL('../db.ts', import.meta.url), 'utf8');
    const sqliteFeedSource = readFileSync(new URL('../lib/database/sqlite/feeds.ts', import.meta.url), 'utf8');
    const sqliteRecommendationSource = readFileSync(new URL('../lib/database/sqlite/recommendations.ts', import.meta.url), 'utf8');
    const pgSource = name => readFileSync(new URL(`../lib/database/postgres/${name}.ts`, import.meta.url), 'utf8');
    const pgFeedSource = pgSource('feeds');
    const pgConnectionSource = pgSource('connection');
    const sqliteSchemaSource = readFileSync(new URL('../lib/database/sqlite-schema.ts', import.meta.url), 'utf8');
    const postgresSchemaSource = readFileSync(new URL('../lib/database/postgres-schema.ts', import.meta.url), 'utf8');
    const cacheSource = readFileSync(new URL('../lib/cache.ts', import.meta.url), 'utf8');
    const queueSource = readFileSync(new URL('../lib/extraction-queue.ts', import.meta.url), 'utf8');
    const rssQueueSource = readFileSync(new URL('../lib/rss-refresh-queue.ts', import.meta.url), 'utf8');
    const sqliteReadWorkerSource = readFileSync(new URL('../lib/sqlite-explore-worker.ts', import.meta.url), 'utf8');
    const sqliteReadReaderSource = readFileSync(new URL('../lib/sqlite-explore-reader.ts', import.meta.url), 'utf8');
    const playlistSchedulerSource = readFileSync(new URL('../lib/playlist-refresh-scheduler.ts', import.meta.url), 'utf8');
    const playlistRouteSource = readFileSync(new URL('../routes/playlists.ts', import.meta.url), 'utf8');
    const pgBenchmarkSource = readFileSync(new URL('../scripts/backend-performance-pg.ts', import.meta.url), 'utf8');
    const pgQuerySource = readFileSync(new URL('../lib/postgres-performance-queries.ts', import.meta.url), 'utf8');
    const todaySource = readFileSync(new URL('../youtube/today.ts', import.meta.url), 'utf8');
    const feedRefreshSource = readFileSync(new URL('../youtube/feed-refresh.ts', import.meta.url), 'utf8');
    const channelActivitySource = readFileSync(new URL('../youtube/channel-activity.ts', import.meta.url), 'utf8');
    const activityRouteSource = readFileSync(new URL('../routes/activity.ts', import.meta.url), 'utf8');
    const activityViewSource = readFileSync(new URL('../views/activity.ejs', import.meta.url), 'utf8');
    const rssSource = readFileSync(new URL('../youtube/rss.ts', import.meta.url), 'utf8');
    const exploreSource = readFileSync(new URL('../youtube/explore.ts', import.meta.url), 'utf8');
    const exploreBuildSource = readFileSync(new URL('../youtube/explore/build.ts', import.meta.url), 'utf8');
    const exploreCatalogSource = readFileSync(new URL('../youtube/explore/catalog.ts', import.meta.url), 'utf8');
    const exploreCandidateSource = readFileSync(new URL('../youtube/explore/candidates.ts', import.meta.url), 'utf8');
    const exploreFeedbackSource = readFileSync(new URL('../youtube/explore/feedback.ts', import.meta.url), 'utf8');
    const explorePipelineSource = [exploreSource, exploreBuildSource, exploreCatalogSource, exploreCandidateSource, exploreFeedbackSource].join('\n');
    const youtubeSharedSource = readFileSync(new URL('../youtube/shared.ts', import.meta.url), 'utf8');
    const streamSharedSource = readFileSync(new URL('../routes/stream/shared.ts', import.meta.url), 'utf8');
    const dashSource = readFileSync(new URL('../routes/stream/dash-routes.ts', import.meta.url), 'utf8');
    const mpdSource = ['mpd', 'media-validation', 'manifest-cache', 'local-dash', 'dash-startup']
      .map(name => readFileSync(new URL('../routes/stream/' + name + '.ts', import.meta.url), 'utf8')).join('\n');
    const proxySource = readFileSync(new URL('../routes/stream/proxy.ts', import.meta.url), 'utf8');
    const playlistSource = readFileSync(new URL('../youtube/playlists.ts', import.meta.url), 'utf8');
    const videoDetailsSource = readFileSync(new URL('../youtube/video-details.ts', import.meta.url), 'utf8');
    const durationSource = readFileSync(new URL('../lib/duration-metadata.ts', import.meta.url), 'utf8');
    const videoStatusSource = readFileSync(new URL('../lib/video-status-events.ts', import.meta.url), 'utf8');
    const videoStatusTopicSource = readFileSync(new URL('../lib/video-status-topic.ts', import.meta.url), 'utf8');
    const maintenanceSource = readFileSync(new URL('../lib/database-maintenance.ts', import.meta.url), 'utf8');
    const swSource = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
    const idbSource = readFileSync(new URL('../public/idb-helpers.js', import.meta.url), 'utf8');
    const playerRouteSource = readFileSync(new URL('../routes/player.ts', import.meta.url), 'utf8');
    const playerShellSource = readFileSync(new URL('../views/player-shell.ejs', import.meta.url), 'utf8');
    const playerRuntimeSource = readWatchPageSource();
    const watchTimeServiceSource = readFileSync(new URL('../lib/watch-time-service.ts', import.meta.url), 'utf8');
    const playerVideoContainerSource = readFileSync(new URL('../views/player/video-container.ejs', import.meta.url), 'utf8');
    const styleSource = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
    const nativePlayerSource = readFileSync(new URL('../player/native-player-engine.js', import.meta.url), 'utf8');
    const streamingHtmlSource = readFileSync(new URL('../lib/streaming-html.ts', import.meta.url), 'utf8');
    const sharedHeadSource = readFileSync(new URL('../views/partials/head.ejs', import.meta.url), 'utf8');
    const playerPageSource = readFileSync(new URL('../public/player-page.min.js', import.meta.url), 'utf8');
    const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    const serverLifecycleSource = readFileSync(new URL('../lib/server/lifecycle.ts', import.meta.url), 'utf8');
    const serverSessionSource = readFileSync(new URL('../lib/server/sessions.ts', import.meta.url), 'utf8');
    const healthRouteSource = readFileSync(new URL('../routes/health.ts', import.meta.url), 'utf8');
    const watchTimeRouteSource = readFileSync(new URL('../routes/watch-time.ts', import.meta.url), 'utf8');
    const segmentCacheSource = readFileSync(new URL('../lib/segment-cache.ts', import.meta.url), 'utf8');
    const metricsSource = readFileSync(new URL('../lib/performance-metrics.ts', import.meta.url), 'utf8');
    const playerBuildSource = readFileSync(new URL('../scripts/build-player-page.mjs', import.meta.url), 'utf8');
    const downloadsSource = readFileSync(new URL('../routes/stream/downloads.ts', import.meta.url), 'utf8');
    const downloadQueueSource = readFileSync(new URL('../lib/download-queue.ts', import.meta.url), 'utf8');
    const downloadFilesSource = readFileSync(new URL('../lib/download-files.ts', import.meta.url), 'utf8');
    const downloadWorkerSource = readFileSync(new URL('../download-worker.ts', import.meta.url), 'utf8');
    const downloadStorageSource = readFileSync(new URL('../lib/download-storage.ts', import.meta.url), 'utf8');
    const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    const subtitlesSource = readFileSync(new URL('../routes/stream/subtitles.ts', import.meta.url), 'utf8');
    const hlsSource = readFileSync(new URL('../routes/stream/hls.ts', import.meta.url), 'utf8');
    const hlsManifestSource = readFileSync(new URL('../lib/hls-manifest.ts', import.meta.url), 'utf8');
    const streamAssetsSource = readFileSync(new URL('../routes/stream/assets.ts', import.meta.url), 'utf8');
    const expiringResourceSource = readFileSync(new URL('../lib/expiring-resource.ts', import.meta.url), 'utf8');
    const extractorSource = readFileSync(new URL('../extractors.ts', import.meta.url), 'utf8');
    const ytdlpExtractSource = readFileSync(new URL('../lib/ytdlp-extract.ts', import.meta.url), 'utf8');
    const extractionStrategySource = readFileSync(new URL('../lib/extraction-strategy.ts', import.meta.url), 'utf8');
    const extractionSource = readFileSync(new URL('../routes/stream/extraction.ts', import.meta.url), 'utf8');
    const upstreamParserSource = readFileSync(new URL('../lib/upstream-parser.ts', import.meta.url), 'utf8');
    const ytMetaSource = readFileSync(new URL('../yt-meta.ts', import.meta.url), 'utf8');
    const cookieRouteSource = readFileSync(new URL('../routes/cookies.ts', import.meta.url), 'utf8');
    const ytdlpSource = readFileSync(new URL('../ytdlp.ts', import.meta.url), 'utf8');
    const thumbnailPreviewSource = playerRuntimeSource;
    const playerTemplateSource = readWatchPageSource();
    const loggerSource = readFileSync(new URL('../lib/logger.ts', import.meta.url), 'utf8');
    const todayRouteSource = readFileSync(new URL('../routes/today.ts', import.meta.url), 'utf8');
    const eventsRouteSource = readFileSync(new URL('../routes/events.ts', import.meta.url), 'utf8');
    const todayViewSource = readFileSync(new URL('../views/today.ejs', import.meta.url), 'utf8');
    const taskEventsSource = readFileSync(new URL('../lib/task-events.ts', import.meta.url), 'utf8');
    const subscriptionRouteSource = readFileSync(new URL('../routes/subscriptions.ts', import.meta.url), 'utf8');
    const extractWorkerSource = readFileSync(new URL('../lib/extract.ts', import.meta.url), 'utf8');
    const clusterSource = readFileSync(new URL('../cluster.ts', import.meta.url), 'utf8');
    const workerHeartbeatSource = readFileSync(new URL('../lib/worker-heartbeat.ts', import.meta.url), 'utf8');
    const databaseRepositoriesSource = readFileSync(new URL('../lib/database-repositories.ts', import.meta.url), 'utf8');
    const playerRuntimeRegistrySource = readFileSync(new URL('../public/player-runtime-registry.js', import.meta.url), 'utf8');
    const composeSource = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');
    const nginxComposeSource = readFileSync(new URL('../deploy/nginx-compose.conf', import.meta.url), 'utf8');
    const varnishSource = readFileSync(new URL('../deploy/varnish.vcl', import.meta.url), 'utf8');
    const packageSource = readFileSync(new URL('../package.json', import.meta.url), 'utf8');

    assert.match(dbSource, /export default api;/);
    assert.match(cacheSource, /enableOfflineQueue: false/);
    assert.match(cacheSource, /redis && redis\.status === 'ready'/);
    assert.match(cacheSource, /CACHE_REDIS_URL/);
    assert.match(cacheSource, /setAsync/);
    assert.match(cacheSource, /maxL1Bytes/);
    assert.match(cacheSource, /shared_cache_l1_evictions_total/);
    assert.match(queueSource, /waitUntilReady\(\)/);
    assert.match(queueSource, /BullMQ connection/);
    assert.match(queueSource, /candidateQueue\?\.disconnect\(\)/);
    assert.match(todaySource, /TODAY_COLD_START_BUDGET_MS/);
    assert.match(todaySource, /TODAY_PAGE_SIZE/);
    assert.match(feedRefreshSource, /subscription-feed-refresh:/);
    assert.match(feedRefreshSource, /FEED_REFRESH_CHANNELS_PER_SWEEP/);
    assert.match(feedRefreshSource, /FEED_REFRESH_NOTIFY_CHANNELS/);
    assert.match(feedRefreshSource, /refreshCandidates\.slice\(offset, offset \+ FEED_REFRESH_CHANNELS_PER_BATCH\)/);
    assert.doesNotMatch(feedRefreshSource, /void completion\.then/);
    assert.match(feedRefreshSource, /getStaleRssRefreshCandidatesForUser/);
    assert.match(feedRefreshSource, /getStaleSubscriptionActivityCandidatesForUser/);
    assert.match(feedRefreshSource, /reconcilePublicChannelActivities/);
    assert.match(feedRefreshSource, /enqueueRssRefreshBatch/);
    assert.doesNotMatch(channelActivitySource, /setInterval|setTimeout/);
    assert.doesNotMatch(channelActivitySource, /Authorization|OAuth|API[_-]?KEY/i);
    assert.match(channelActivitySource, /Cookie: ''/);
    assert.match(channelActivitySource, /upsertSubscriptionActivities/);
    assert.match(channelActivitySource, /touchSubscriptionActivitySync/);
    assert.match(activityRouteSource, /getSubscriptionActivityPage/);
    assert.match(activityViewSource, /data-page-refresh-events="\/api\/events\/subscription-feed"/);
    assert.doesNotMatch(activityViewSource, /setInterval|setTimeout|poll|updating/i);
    assert.match(todaySource, /getRssVideosCursorPageForUser/);
    assert.match(todaySource, /getTodayAutoplayNextVideo/);
    assert.match(todaySource, /newestUnseenAfterStart/);
    assert.match(todaySource, /encodeTodayCursor/);
    assert.match(todaySource, /liveStatuses/);
    assert.match(todaySource, /todayPageCacheKey/);
    assert.match(feedRefreshSource, /feedRefreshState/);
    assert.match(feedRefreshSource, /bumpSubscriptionFeedVersion/);
    assert.doesNotMatch(todaySource, /getRssVideosForUser\(userId, todayISO, 30, 5000\)/);
    assert.match(todayRouteSource, /getTodayVideosPage/);
    assert.match(eventsRouteSource, /subscribeTaskEvents/);
    assert.match(eventsRouteSource, /openEventStream/);
    assert.match(eventsRouteSource, /event\.status === 'changed'[\s\S]*stream\.send\('changed'/);
    assert.match(eventsRouteSource, /router\.get\('\/video-status'/);
    assert.match(eventsRouteSource, /startVideoStatusUpdates/);
    assert.doesNotMatch(todayViewSource, /data-page-refresh-on-change="if-empty"/);
    assert.doesNotMatch(todayViewSource, /feed=today|feedSession|feedStart/);
    assert.match(todayViewSource, /watchHref: '\/watch\?v='/);
    assert.doesNotMatch(todayViewSource, /setInterval|pollToday|Check again|Updating|Still checking/i);
    assert.match(appSource, /marker\.dataset\.pageRefreshOnChange === 'if-empty'/);
    assert.match(appSource, /suppressLoadingBar: true/);
    assert.doesNotMatch(appSource, /source\.onerror = cleanup/);
    assert.match(taskEventsSource, /TASK_EVENTS_CHANNEL/);
    assert.match(taskEventsSource, /RETAIN_AND_PUBLISH_SCRIPT/);
    assert.match(taskEventsSource, /redis\.call\('PUBLISH'/);
    assert.match(varnishSource, /api\/events/);
    assert.match(exploreSource, /feedVersion/);
    assert.match(playlistSchedulerSource, /publishTaskEvent/);
    assert.match(downloadWorkerSource, /downloadProgressTopic/);
    assert.doesNotMatch(playerTemplateSource, /scheduleDlPoll|pollDlStatus|_detailsTimer/);
    assert.doesNotMatch(todayRouteSource, /getDurationsAndLiveStatuses/);
    assert.match(rssSource, /cache\.rss\.getAsync/);
    assert.match(rssSource, /db\.getRssCache/);
    assert.match(rssSource, /rss-refresh:/);
    assert.match(rssSource, /RSS_REFRESH_CONCURRENCY/);
    assert.match(rssSource, /enqueueRssRefresh/);
    assert.match(rssSource, /If-None-Match/);
    assert.match(rssSource, /rssDataEqual/);
    assert.match(rssSource, /YOUTUBE_RSS_FEED_CAPACITY = 15/);
    assert.match(rssSource, /rssResponseMatchesChannel\(channelId, responseChannelId\)/);
    assert.match(rssSource, /rssFeedReconciliation\(staleData\)/);
    assert.doesNotMatch(rssSource, /rssRefreshQueue\.sort/);
    assert.match(rssQueueSource, /freshnessJobId/);
    assert.match(rssQueueSource, /jobWaiters/);
    assert.match(rssQueueSource, /\.addBulk\(/);
    assert.match(subscriptionRouteSource, /getSubscriptionSearchPage/);
    assert.match(subscriptionRouteSource, /req\.query\.cursor/);
    assert.doesNotMatch(subscriptionRouteSource, /req\.query\.page/);
    assert.match(sqliteSchemaSource, /CREATE TABLE IF NOT EXISTS rss_videos/);
    assert.match(sqliteSchemaSource, /CREATE TABLE IF NOT EXISTS rss_channel_stats/);
    assert.match(sqliteFeedSource, /deleteMissingRssVideos/);
    assert.match(sqliteFeedSource, /deleteMissingRssActivities/);
    assert.match(pgFeedSource, /DELETE FROM rss_videos/);
    assert.match(pgFeedSource, /DELETE FROM subscription_activities/);
    assert.match(sqliteSchemaSource, /idx_watch_time_user_updated/);
    assert.match(exploreBuildSource, /getExploreRssSnapshotForUser/);
    assert.match(exploreCandidateSource, /getExploreCandidateSignals/);
    assert.match(exploreFeedbackSource, /getExploreUserSignals/);
    assert.doesNotMatch(explorePipelineSource, /db\.getDurations\(/);
    assert.match(exploreBuildSource, /durationSeconds/);
    assert.match(sqliteRecommendationSource, /queryUserSignals/);
    assert.match(sqliteFeedSource, /queryRssVideos/);
    assert.match(sqliteFeedSource, /queryRssVideoPage/);
    assert.match(sqliteFeedSource, /queryRssVideoCursorPage/);
    assert.doesNotMatch(sqliteFeedSource, /function backfillRssVideos/);
    assert.doesNotMatch(sqliteFeedSource, /function backfillRssChannelStats/);
    assert.match(sqliteReadWorkerSource, /operation === 'user-signals'/);
    assert.match(sqliteReadWorkerSource, /operation === 'explore-rss-snapshot'/);
    assert.match(sqliteReadWorkerSource, /querySqliteRssVideosForUser/);
    assert.match(sqliteReadReaderSource, /queryExploreRssSnapshot/);
    assert.match(sqliteReadReaderSource, /SQLITE_EXPLORE_WORKER_MAX_PENDING/);
    assert.match(sqliteReadReaderSource, /sqlite_read_queue_depth/);
    assert.match(sqliteReadReaderSource, /dispatchNext/);
    assert.doesNotMatch(sqliteFeedSource, /workerResult\s*\|\|\s*querySqlite/);
    assert.doesNotMatch(sqliteRecommendationSource, /workerResult\s*\|\|\s*querySqlite/);
    assert.doesNotMatch(explorePipelineSource, /db\.getAllTaggedVideoIds/);
    assert.doesNotMatch(explorePipelineSource, /db\.getDismissedVideoIds/);
    assert.match(exploreSource, /cache\.exploreVideos : cache\.exploreSessionVideos/);
    assert.match(exploreSource, /feedCache\.getAsync/);
    assert.match(exploreCatalogSource, /const subscribedChannels = new Set/);
    assert.match(exploreBuildSource, /getExploreWatchTimes\(userId, 365, EXPLORE_PERSONAL_HISTORY_LIMIT\)/);
    assert.match(exploreFeedbackSource, /channelBehaviors/);
    assert.match(sqliteSchemaSource, /CREATE TABLE IF NOT EXISTS explore_user_channel_rollups/);
    assert.doesNotMatch(sqliteSchemaSource, /trg_explore_impression_insert AFTER INSERT/);
    assert.match(durationSource, /duration-meta:/);
    assert.match(durationSource, /metadataInflight/);
    assert.match(durationSource, /metadataNegativeCache/);
    assert.match(durationSource, /active\.consumers/);
    assert.match(durationSource, /skipStoredLookup/);
    assert.match(durationSource, /publishVideoStatus/);
    assert.match(durationSource, /value\.publishedAt/);
    assert.match(durationSource, /skipStoredLookup \? 'fresh' : 'cached'/);
    assert.match(videoStatusSource, /watchers/);
    assert.match(videoStatusSource, /VIDEO_STATUS_INTERVAL_MS/);
    assert.match(videoStatusSource, /refreshVideoMetadata/);
    assert.match(videoStatusTopicSource, /publishTaskEvent/);
    assert.match(appSource, /visibilitychange/);
    assert.match(appSource, /\.video-time\[data-video-id=/);
    assert.match(appSource, /\.video-badge\.live\[data-video-id\]/);
    assert.doesNotMatch(appSource, /Updating live|Updating upcoming/i);
    assert.match(dashSource, /urlLookup\.getAsync/);
    assert.match(dashSource, /hasCachedPlayback/);
    assert.doesNotMatch(dashSource, /URL missing or expired — rebuild MPD/);
    assert.match(mpdSource, /urlLookup\.setAsync/);
    assert.match(mpdSource, /mpdCache\.setAsync/);
    assert.match(mpdSource, /mapWithConcurrency\(localFormats, 4/);
    assert.match(mpdSource, /recordDownloadedFormatRanges/);
    assert.match(proxySource, /urlLookup\.getAsync/);
    assert.match(hlsSource, /hlsCache\.getAsync/);
    assert.match(subtitlesSource, /vttCache\.getAsync/);
    assert.match(streamSharedSource, /urlLookup = new SharedLRUMap\(2000/);
    assert.match(streamSharedSource, /hlsCache = new SharedLRUMap\(300/);
    assert.match(streamSharedSource, /vttCache = new SharedLRUMap\(100/);
    assert.doesNotMatch(downloadsSource, /urlLookup|hlsCache|vttCache/);
    assert.doesNotMatch(swSource, /cache\.put\(navigationCacheUrl\(url\)/);
    assert.match(swSource, /Authenticated navigation HTML contains user-owned/);
    assert.match(serverSessionSource, /private, no-store/);
    assert.match(playlistSource, /playlistContinuationCacheKey/);
    assert.match(playlistSource, /playlistContinuations\.getAsync/);
    assert.match(playlistSource, /PLAYLIST_CONTINUATION_MAX_TOKEN_LENGTH/);
    assert.match(videoDetailsSource, /detailsComplete/);
    assert.match(videoDetailsSource, /enrichmentAttemptedAt/);
    assert.match(playerVideoContainerSource, /id="player-views"/);
    assert.match(playerVideoContainerSource, /id="player-likes"/);
    assert.match(playerVideoContainerSource, /formatStatCount\(video\.likeCount\)/);
    assert.match(playerVideoContainerSource, /formatStatCount\(video\.subscriberCount\)/);
    assert.match(playerVideoContainerSource, /formatRelativeTime\(video\.publishedAt\)/);
    assert.match(playerVideoContainerSource, /data-date-prefix=/);
    assert.match(playerVideoContainerSource, /data-subscriber-count="<%= video\.subscriberCount %>"/);
    assert.doesNotMatch(playerVideoContainerSource, /Number\(video\.(?:viewCount|likeCount)\)/);
    assert.match(playerVideoContainerSource, /<h1 class="player-title"><%= video\.title \|\| '' %><\/h1>/);
    assert.doesNotMatch(playerVideoContainerSource, /metadata-pending/);
    assert.doesNotMatch(styleSource, /player-title\.metadata-pending/);
    assert.match(styleSource, /\.player-title:empty \{ display: none; \}/);
    assert.doesNotMatch(playerRouteSource, /title: videoId/);
    assert.match(playerRouteSource, /videoTitle\(video\.title, videoId\)/);
    assert.match(playerShellSource, /title: video\.title \|\| ''/);
    assert.match(playerRuntimeSource, /fetch\('\/watch\/identity\?v='/);
    assert.match(playerRuntimeSource, /if \(bootstrap\.title \|\| !bootstrap\.videoId\) return/);
    assert.match(playerRouteSource, /router\.get\('\/identity'/);
    assert.match(playerRuntimeSource, /function setResolvedPlayerTitle\(value\)/);
    assert.match(playerRuntimeSource, /setResolvedPlayerTitle\(currentItem\.title\)/);
    assert.match(playerRuntimeSource, /if \(statsEl && pubDate\)/);
    assert.match(playerRuntimeSource, /ensureStatElement\('player-date'/);
    assert.doesNotMatch(playerRuntimeSource, /statsEl && \(d\.viewCount != null \|\| d\.likeCount != null\)/);
    assert.match(maintenanceSource, /optimizeDatabase/);
    assert.match(downloadStorageSource, /DOWNLOAD_STORAGE_RECONCILE_INITIAL_DELAY_MS/);
    assert.match(swSource, /maybeTrimImageCache/);
    assert.match(swSource, /MAX_SEGMENT_CACHE_BYTES/);
    assert.match(swSource, /my-youtube-runtime-' \+ RUNTIME_ASSET_URLS\.revision/);
    assert.match(swSource, /cacheValidStreamManifest/);
    assert.match(swSource, /validatedCachedStreamManifest/);
    assert.match(swSource, /cacheValidHlsPlaylist/);
    assert.match(swSource, /validatedCachedHlsPlaylist/);
    assert.match(swSource, /my-youtube-offline-v1/);
    assert.match(swSource, /readResponseBufferBounded/);
    assert.doesNotMatch(swSource, /response\.clone\(\)\.arrayBuffer\(\)/);
    assert.match(swSource, /storage\.estimate\(\)/);
    assert.doesNotMatch(swSource, /loadOfflineFormatKeys/);
    assert.match(swSource, /getOfflineFormatMeta/);
    assert.match(swSource, /MAX_OFFLINE_FORMAT_META_CACHE_SIZE/);
    assert.match(swSource, /normalizeOfflineVideoMetadata/);
    assert.match(swSource, /window\.__offlineVideoMetadata/);
    assert.match(idbSource, /download-catalog/);
    assert.match(idbSource, /getDownloadRecords/);
    assert.match(idbSource, /getPreparedDownloadPage/);
    assert.match(idbSource, /getPreparedDownloadRecords/);
    assert.match(pgSource('subscriptions'), /FROM UNNEST\(\$2::text\[\]/);
    assert.match(downloadsSource, /bgDownloadsByVideo/);
    assert.match(downloadsSource, /getVideoDownloads/);
    assert.match(downloadsSource, /const videoMetadata =/);
    assert.match(downloadsSource, /viewCountKnown/);
    assert.match(appSource, /normalizeOfflineVideoMetadata/);
    assert.match(appSource, /IDBHelpers\.upsertDownloadRecords\(\[metadataRecord\]\)/);
    assert.match(downloadsSource, /enqueueDownload/);
    assert.match(downloadsSource, /listDownloadedFormats/);
    assert.match(downloadQueueSource, /new Queue<DownloadJobData>\('downloads'/);
    assert.match(downloadQueueSource, /jobId/);
    assert.match(downloadWorkerSource, /new Worker<DownloadJobData>\('downloads'/);
    assert.match(downloadWorkerSource, /Promise\.allSettled/);
    assert.match(downloadWorkerSource, /fs\.promises\.rename/);
    assert.match(downloadWorkerSource, /semaphore:download-formats/);
    assert.match(downloadWorkerSource, /runtimeConfig\.workers\.downloadFormatGlobalConcurrency/);
    assert.match(downloadWorkerSource, /reserveDownloadStorage/);
    assert.match(downloadWorkerSource, /recordDownloadedFormats/);
    assert.doesNotMatch(downloadWorkerSource, /refreshDownloadedFormatManifest/);
    assert.match(downloadStorageSource, /scheduleStaleDownloadPartCleanup/);
    assert.match(downloadStorageSource, /fs\.promises\.opendir/);
    assert.match(downloadsSource, /reserveLocalDownloadStorage/);
    assert.match(downloadsSource, /assertDownloadFreeSpace/);
    assert.match(downloadsSource, /DOWNLOAD_MAX_FORMAT_BYTES/);
    assert.match(downloadsSource, /DOWNLOAD_MAX_VIDEO_BYTES/);
    assert.match(downloadStorageSource, /DOWNLOAD_STORAGE_MAX_BYTES/);
    assert.match(downloadStorageSource, /DOWNLOAD_MIN_FREE_BYTES/);
    assert.match(downloadStorageSource, /download_storage_rejections_total/);
    assert.match(downloadStorageSource, /\{download-storage\}:leases/);
    assert.match(downloadStorageSource, /snapshot\.freeBytes - minimumFree/);
    assert.doesNotMatch(downloadWorkerSource, /deleteVideoDownloadFiles/);
    assert.match(downloadFilesSource, /mycache-\$\{videoId\}-\$\{formatId\}\.dat/);
    assert.match(downloadFilesSource, /download_manifest_misses_total/);
    assert.match(downloadFilesSource, /recordDownloadedFormats/);
    assert.match(downloadFilesSource, /recordDownloadedFormatRanges/);
    assert.match(nginxComposeSource, /channel\/\[\^\/\]\+\/avatar\|api\/comments\/avatar/);
    assert.match(varnishSource, /X-Varnish-Cache = "avatar"/);
    assert.match(appSource, /offline=1/);
    assert.match(appSource, /MessageChannel/);
    assert.match(appSource, /OFFLINE_PREPARATION_CONCURRENCY = 1/);
    assert.match(appSource, /downloadOfflineFormats/);
    assert.match(appSource, /flushFullChunks/);
    assert.match(appSource, /Make available offline/);
    assert.doesNotMatch(appSource, /localStorage\.setItem\('offline_/);
    assert.doesNotMatch(appSource, /while \(bufferBytes >= CHUNK_SIZE\)/);
    assert.match(loggerSource, /stdoutBlocked/);
    assert.match(loggerSource, /sampledInfo/);
    assert.match(pgSource('watch-history'), /getExploreWatchTimes/);
    assert.match(postgresSchemaSource, /idx_watch_time_video_updated/);
    assert.match(pgConnectionSource, /database_pool_waiting_requests/);
    assert.match(pgConnectionSource, /database_pool_acquire_duration_ms/);
    assert.match(pgSource('recommendations'), /MAX\(updated_at\) AS recent_match/);
    assert.match(pgSource('maintenance'), /claimMaintenanceLease/);
    assert.doesNotMatch(sqliteFeedSource, /deleteStaleRssVideos/);
    assert.doesNotMatch(pgFeedSource, /deleteStaleRssVideos/);
    assert.match(sqliteSchemaSource, /CREATE TABLE IF NOT EXISTS subscription_activities/);
    assert.match(postgresSchemaSource, /CREATE TABLE IF NOT EXISTS subscription_activities/);
    assert.match(maintenanceSource, /pruneInBatches/);
    assert.match(maintenanceSource, /claimMaintenanceLease\('database-prune-v1'/);
    assert.match(playerRouteSource, /runtimeAssetUrl\('player-page\.min\.js'\)/);
    assert.match(playerRouteSource, /const videoP = getCachedVideoDetails\(videoId\)/);
    assert.match(playerRouteSource, /INITIAL_PLAYER_DETAILS_WAIT_MS/);
    assert.match(playerRouteSource, /resolveWithin\(videoP, INITIAL_PLAYER_DETAILS_WAIT_MS\)/);
    assert.match(playerRouteSource, /router\.post\('\/today-next'/);
    assert.match(playerRouteSource, /resolveTodayNextFromFeedEvents/);
    assert.match(playerRouteSource, /subscribeTaskEvents/);
    assert.match(playerRouteSource, /streamContent\('player-shell'/);
    assert.match(serverSource, /createStreamingHtmlMiddleware\(\)/);
    assert.match(streamingHtmlSource, /DEFAULT_PAGE_STREAM_DEADLINE_MS/);
    assert.match(streamingHtmlSource, /page_stream_timeouts_total/);
    assert.match(streamingHtmlSource, /res\.streamError\('This page took too long to load/);
    assert.match(playerRuntimeSource, /boundPlayerLoadTransaction/);
    assert.match(playerRuntimeSource, /Keep the deadline armed through body consumption/);
    assert.match(nativePlayerSource, /_withLoadDeadline/);
    assert.match(nativePlayerSource, /_networkingEngine\.abortAll\(\)/);
    assert.match(playerShellSource, /<template id="player-bootstrap">/);
    assert.match(playerShellSource, /replace\(\/<\/g, '\\\\u003c'\)/);
    assert.doesNotMatch(sharedHeadSource, /native-player-engine\.js/);
    assert.ok(playerPageSource.length > 50_000, 'Expected generated minified player runtime');
    assert.match(playerBuildSource, /native-player-engine\.min\.js/);
    assert.match(segmentCacheSource, /shouldCheckSegment/);
    assert.match(segmentCacheSource, /SEGMENT_CACHE_WRITE_BUDGET_BYTES/);
    assert.match(segmentCacheSource, /SEGMENT_CACHE_COLLECTION_BUDGET_BYTES/);
    assert.match(segmentCacheSource, /joinSegmentFlight/);
    assert.match(segmentCacheSource, /MAX_SEGMENT_FLIGHTS/);
    assert.match(dashSource, /Buffer\.allocUnsafe\(cl\)/);
    assert.doesNotMatch(dashSource, /Buffer\.concat\(chunks\)/);
    assert.match(youtubeSharedSource, /semaphore:youtube-requests/);
    assert.match(youtubeSharedSource, /YT_REQUEST_MAX_QUEUE/);
    assert.match(streamSharedSource, /runtimeConfig\.streaming\.outboundGlobalConcurrency/);
    assert.match(streamSharedSource, /runtimeConfig\.streaming\.originConnections/);
    assert.match(streamSharedSource, /runtimeConfig\.streaming\.extractionMaximumQueue/);
    assert.match(streamSharedSource, /runtimeConfig\.streaming\.extractionQueueTimeoutMs/);
    assert.match(streamSharedSource, /releaseWithResponseBody/);
    assert.match(streamSharedSource, /outbound_media_queue_wait_seconds/);
    assert.doesNotMatch(rssQueueSource, /\.getState\(/);
    assert.match(rssQueueSource, /recentJobResults/);
    assert.match(rssQueueSource, /prepareJobWaiter/);
    assert.match(subtitlesSource, /fetchVttDirect/);
    assert.match(subtitlesSource, /vttInflight/);
    assert.match(subtitlesSource, /getCachedCaptions/);
    assert.match(streamSharedSource, /caption-info-v1/);
    assert.match(extractionSource, /capabilityKey/);
    assert.match(extractionSource, /extractionSatisfies/);
    assert.match(subtitlesSource, /preferCaptions: true/);
    assert.match(subtitlesSource, /forceRefresh \|\| !hasCaptionTracks\(cachedInfo\)/);
    assert.match(expiringResourceSource, /retry exactly once/);
    assert.match(subtitlesSource, /useExpiringResource/);
    assert.match(hlsSource, /fetchExpiringHttpResource/);
    assert.match(proxySource, /fetchExpiringHttpResource/);
    assert.match(streamAssetsSource, /fetchExpiringHttpResource/);
    assert.match(streamAssetsSource, /VOD_STORYBOARD_TTL_MS/);
    assert.match(streamAssetsSource, /urls\.some\(url => !isYouTubeCdnUrl\(url\)\)/);
    assert.match(dashSource, /isExpiredResourceStatus/);
    assert.match(queueSource, /preferCaptions: job\.data\.preferCaptions === true \|\| options\.preferCaptions === true/);
    assert.doesNotMatch(subtitlesSource, /VTT_PREFETCH_LIMIT/);
    assert.match(hlsSource, /readBoundedHlsManifest/);
    assert.match(hlsSource, /appendHlsReloadParams/);
    assert.match(hlsSource, /Only publish segment URLs actually/);
    assert.doesNotMatch(hlsSource, /hls-sequence/);
    assert.match(extractionStrategySource, /Race both generations/);
    assert.match(dashSource, /forceRefresh: true,[\s\S]{0,240}preferRich: true/);
    assert.doesNotMatch(hlsSource, /hlsRewriteCache/);
    assert.match(hlsManifestSource, /kind', 'playlist/);
    assert.match(swSource, /my-youtube-segments-v7/);
    assert.match(swSource, /url\.searchParams\.get\('kind'\) === 'playlist'/);
    assert.match(swSource, /#EXT-X-ENDLIST/);
    assert.match(swSource, /cachedHlsPlaylistResponse/);
    assert.match(streamAssetsSource, /resolveVideoMetadata\(\[videoId\], 1/);
    assert.doesNotMatch(streamAssetsSource, /execFileAsync/);
    assert.match(streamAssetsSource, /isCurrentLive \? await getLiveStoryboardSpec/);
    assert.match(streamAssetsSource, /liveStoryboardInflight/);
    assert.match(extractorSource, /withProcessSlot/);
    assert.match(extractorSource, /withRequestSlot/);
    assert.match(extractorSource, /clientVersionRefreshInflight/);
    assert.match(extractorSource, /parseEmbeddedJsonBuffer/);
    assert.match(ytdlpExtractSource, /parseExtractionJsonBuffer/);
    assert.match(ytdlpExtractSource, /encoding: 'buffer'/);
    assert.match(upstreamParserSource, /const extractionLane/);
    assert.match(ytMetaSource, /parseEmbeddedJsonBuffer/);
    assert.match(thumbnailPreviewSource, /requestStoryboardOnInteraction/);
    assert.match(thumbnailPreviewSource, /storyboardLoadPromise/);
    assert.doesNotMatch(playerTemplateSource, /idleCb\(function \(\) \{ if \(window\._loadStoryboard\)/);
    assert.match(cookieRouteSource, /router\.use\(requireYouTubeCookieOperator\)[\s\S]*router\.post\('\/refresh-auto'/);
    assert.match(cookieRouteSource, /withYtdlpSlot/);
    assert.match(ytdlpSource, /cookie-file-refresh/);
    assert.match(ytdlpSource, /\.tmp-\$\{process\.pid\}-\$\{randomUUID\(\)\}/);
    assert.match(ytdlpSource, /browserDiscoveryInflight/);
    assert.doesNotMatch(ytdlpSource, /readdirSync/);
    assert.match(exploreSource, /expires: freshUntil \+ EXPLORE_STALE_GRACE_MS/);
    assert.match(exploreSource, /renewLock\(lockKey, token, EXPLORE_LOCK_LEASE_MS\)/);
    assert.doesNotMatch(exploreSource, /if \(!token\)[\s\S]{0,700}return buildExploreVideos/);
    assert.match(rssSource, /Math\.pow\(1\.6, attempt\+\+\)/);
    assert.match(watchTimeRouteSource, /await persistWatchTime\(/);
    assert.doesNotMatch(watchTimeRouteSource, /WATCH_TIME_WRITE_DELAY_MS|WATCH_TIME_WRITE_CONCURRENCY|watchTimeWriteChains/);
    assert.match(watchTimeServiceSource, /await db\.setWatchTime\(/);
    assert.match(watchTimeServiceSource, /normalizeWatchTimeRevision/);
    assert.match(playerPageSource, /pagehide/);
    assert.match(metricsSource, /monitorEventLoopDelay/);
    assert.match(metricsSource, /clusterSnapshotInflight/);
    assert.match(metricsSource, /METRICS_SNAPSHOT_TTL_MS/);
    assert.match(metricsSource, /stream_response_first_byte_seconds/);
    assert.match(metricsSource, /stream_response_bytes_total/);
    assert.match(metricsSource, /finalize\('aborted'\)/);
    assert.match(downloadsSource, /await pipeline\(/);
    assert.match(downloadsSource, /DOWNLOAD_PROGRESS_UPDATE_MS/);
    assert.doesNotMatch(downloadsSource, /\.write\(chunk\)/);
    assert.match(downloadsSource, /const lifetimeTimer = setTimeout\(\(\) => controller\.abort\(\), BG_MAX_AGE\)/);
    assert.doesNotMatch(downloadsSource, /setInterval/);
    assert.match(serverSource, /app\.get\('\/metrics'/);
    assert.match(streamingHtmlSource, /X-Accel-Buffering', 'no'/);
    assert.doesNotMatch(youtubeSharedSource, /_ytRequestQueue\.sort/);
    assert.doesNotMatch(streamSharedSource, /ytdlpQueue\.sort/);
    assert.doesNotMatch(extractWorkerSource, /ytdlpQueue\.sort/);
    assert.match(extractWorkerSource, /YTDLP_MAX_QUEUE/);
    assert.match(extractWorkerSource, /YTDLP_QUEUE_TIMEOUT_MS/);
    assert.match(clusterSource, /runMigrationsOnce/);
    assert.match(clusterSource, /SKIP_DATABASE_MIGRATIONS = '1'/);
    assert.match(clusterSource, /CLUSTER_WORKER_SLOT/);
    assert.match(clusterSource, /shuttingDown/);
    assert.match(clusterSource, /type: 'shutdown'/);
    assert.match(serverLifecycleSource, /closeStreamInfrastructure/);
    assert.match(serverLifecycleSource, /closeWorkerHeartbeatClient/);
    assert.match(healthRouteSource, /app\.get\('\/health\/ready'/);
    assert.match(workerHeartbeatSource, /worker-heartbeats:/);
    assert.match(workerHeartbeatSource, /zremrangebyscore/);
    assert.match(databaseRepositoriesSource, /const playbackDatabase = pickRepository/);
    assert.match(databaseRepositoriesSource, /const downloadDatabase = pickRepository/);
    assert.match(playerRuntimeRegistrySource, /function begin\(owner\)/);
    assert.match(playerRuntimeRegistrySource, /scope\.cleanups\.length - 1/);
    assert.match(queueSource, /ownsQueueMetrics/);
    assert.match(queueSource, /watchQueueMetricEvents/);
    assert.match(downloadQueueSource, /watchQueueMetricEvents/);
    assert.match(downloadQueueSource, /QUEUE_METRICS_DEBOUNCE_MS/);
    assert.doesNotMatch(queueSource, /QUEUE_METRICS_INTERVAL_MS/);
    assert.doesNotMatch(downloadQueueSource, /QUEUE_METRICS_INTERVAL_MS/);
    assert.match(downloadWorkerSource, /cancellationSubscriber\.subscribe\(DOWNLOAD_CANCELLATION_CHANNEL\)/);
    assert.match(downloadWorkerSource, /recheckActiveDownloadCancellations/);
    assert.doesNotMatch(downloadWorkerSource, /setInterval\([\s\S]{0,300}cancelKey/);
    assert.match(downloadQueueSource, /redis\.call\('publish', ARGV\[2\], ARGV\[3\]\)/);
    assert.match(serverSessionSource, /Redis session storage is required when CLUSTER_WORKER_COUNT > 1/);
    assert.match(serverLifecycleSource, /scheduleStaleDownloadPartCleanup/);
    assert.match(composeSource, /condition: service_completed_successfully/);
    assert.doesNotMatch(composeSource, /minio\/minio/);
    assert.match(packageSource, /benchmark:backend/);
    assert.match(packageSource, /benchmark:backend:pg/);
    assert.match(playlistSchedulerSource, /runtimeConfig\.workers\.playlistRefreshConcurrency/);
    assert.match(playlistSchedulerSource, /semaphore:playlist-refresh/);
    assert.match(playlistSchedulerSource, /playlist-refresh:\$\{userId\}:\$\{playlistId\}/);
    assert.match(playlistSchedulerSource, /priority: 'background'/);
    assert.match(playlistRouteSource, /enqueuePlaylistRefreshBatch/);
    assert.doesNotMatch(playlistRouteSource, /Promise\.allSettled\(youtubePlaylists/);
    assert.match(pgBenchmarkSource, /CREATE SCHEMA/);
    assert.match(pgBenchmarkSource, /EXPLAIN \(ANALYZE, BUFFERS, FORMAT JSON\)/);
    assert.match(pgBenchmarkSource, /DROP SCHEMA IF EXISTS/);
    assert.match(pgBenchmarkSource, /POSTGRES_EXPLORE_CANDIDATE_SIGNALS_SQL/);
    assert.match(pgQuerySource, /POSTGRES_EXPLORE_USER_SIGNALS_SQL/);
    assert.match(pgQuerySource, /POSTGRES_TODAY_OLDER_CURSOR_SQL/);
    assert.match(pgQuerySource, /POSTGRES_TODAY_NEWER_CURSOR_SQL/);
    assert.match(pgFeedSource, /getRssVideosCursorPageForUser/);
    assert.match(pgFeedSource, /POSTGRES_TODAY_ROWS_SQL/);
  });

  it('releases segment collection reservations for reuse', () => {
    const release = segCache.reserveSegmentCollection(2 * 1024 * 1024);
    assert.strictEqual(typeof release, 'function');
    release();
    const releaseAgain = segCache.reserveSegmentCollection(2 * 1024 * 1024);
    assert.strictEqual(typeof releaseAgain, 'function');
    releaseAgain();
  });

  it('collapses concurrent exact small segment ranges and excludes large ranges', async () => {
    const videoId = 'collapse001';
    const formatId = '137';
    const range = 'bytes=0-1023';
    const leader = segCache.joinSegmentFlight(videoId, formatId, range);
    const follower = segCache.joinSegmentFlight(videoId, formatId, range);
    assert.strictEqual(leader?.leader, true);
    assert.strictEqual(follower?.leader, false);
    const payload = {
      data: Buffer.alloc(1024, 7),
      contentType: 'video/mp4',
      contentLength: 1024,
      contentRange: 'bytes 0-1023/4096',
      status: 206,
    };
    leader.complete(payload);
    assert.strictEqual(await follower.promise, payload);
    assert.strictEqual(segCache.joinSegmentFlight(videoId, formatId, 'bytes=0-3000000'), null);
  });

  it('holds an outbound slot until the response body is cancelled', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.from([1]));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseline = getOutboundMediaState().active;
    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const response = await fetchWithConnTimeout(`http://127.0.0.1:${address.port}/held`, {
        bodyIdleMs: 1000,
      }, 1000);
      assert.strictEqual(getOutboundMediaState().active, baseline + 1);
      await response.body.cancel();
      await new Promise(resolve => setImmediate(resolve));
      assert.strictEqual(getOutboundMediaState().active, baseline);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('aborts an upstream body that stops making progress', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.from([1]));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const response = await fetchWithConnTimeout(`http://127.0.0.1:${address.port}/stall`, {
        bodyIdleMs: 50,
      }, 1000);
      await assert.rejects(response.arrayBuffer());
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  it('identifies upstream HLS failures in master and media responses', async t => {
    const videoId = 'HLSERRTEST1';
    const url = 'https://manifest.googlevideo.com/test-live.m3u8';
    const originalFetch = globalThis.fetch;
    let upstreamFailure;
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      if (String(input) !== url) return originalFetch(input, init);
      if (upstreamFailure instanceof Error) throw upstreamFailure;
      return new Response(null, { status: upstreamFailure });
    });
    hlsCache.set(videoId, { url, headers: {}, expires: Date.now() + 60_000 });
    t.after(() => hlsCache.delete(videoId));
    const routes = new Map();
    mountHlsRoutes({ get: (route, handler) => routes.set(route, handler) });

    async function request(route, failure) {
      upstreamFailure = failure;
      const req = Object.assign(new EventEmitter(), { params: { videoId }, query: { u: url }, headers: {} });
      const headers = new Map();
      const res = Object.assign(new EventEmitter(), {
        status(code) { this.statusCode = code; return this; },
        set(name, value) { headers.set(name.toLowerCase(), value); return this; },
        end() { this.writableFinished = true; return this; },
      });
      await routes.get(route)(req, res);
      return { status: res.statusCode, upstream: headers.get('x-stream-upstream-error') || null };
    }

    for (const route of ['/:videoId/hls.m3u8', '/:videoId/hls-proxy']) {
      assert.deepEqual(await request(route, 502), { status: 502, upstream: '1' });
      assert.deepEqual(await request(route, new Error('upstream-header-timeout')), { status: 502, upstream: '1' });
      assert.deepEqual(await request(route, new Error('unexpected application failure')), { status: 502, upstream: null });
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Storage fallback — local filesystem
// ---------------------------------------------------------------------------

describe('Storage fallback (local filesystem)', () => {
  const testKey = '__resilience_test_file.bin';
  const testData = Buffer.from('Resilience test data');

  before(() => {
    // Ensure no S3
    delete process.env.STORAGE_URL;
  });

  after(async () => {
    await storage.del(testKey);
  });

  it('should not be in S3 mode', () => {
    assert.strictEqual(storage.isS3(), false);
  });

  it('putBuffer and stat should work on local filesystem', async () => {
    await storage.putBuffer(testKey, testData);
    const info = await storage.stat(testKey);
    assert.strictEqual(info.exists, true);
    assert.strictEqual(info.size, testData.length);
  });

  it('getStream should return readable stream for existing file', async () => {
    const stream = await storage.getStream(testKey);
    assert.ok(stream, 'Should return a stream');
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.deepStrictEqual(Buffer.concat(chunks), testData);
  });

  it('getStream should return null for missing file', async () => {
    const stream = await storage.getStream('__nonexistent_resilience_key.bin');
    assert.strictEqual(stream, null);
  });

  it('stat should return { exists: false } for missing file', async () => {
    const info = await storage.stat('__nonexistent_resilience_key.bin');
    assert.strictEqual(info.exists, false);
    assert.strictEqual(info.size, 0);
  });

  it('del should not throw for missing file', async () => {
    await assert.doesNotReject(async () => {
      await storage.del('__nonexistent_resilience_key.bin');
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Segment cache miss
// ---------------------------------------------------------------------------

describe('Segment cache miss (no Redis)', () => {
  before(() => {
    delete process.env.REDIS_URL;
  });

  it('getSegment should return null', async () => {
    const result = await segCache.getSegment('vid123', '140', 'bytes=0-1000');
    assert.strictEqual(result, null);
  });

  it('putSegment should not throw', async () => {
    await assert.doesNotReject(async () => {
      await segCache.putSegment('vid123', '140', 'bytes=0-1000', Buffer.alloc(100), {
        contentType: 'video/mp4',
        contentRange: 'bytes 0-99/1000',
        status: 200,
      });
    });
  });

  it('getSegment should still return null after putSegment (no Redis to store)', async () => {
    const result = await segCache.getSegment('vid123', '140', 'bytes=0-1000');
    assert.strictEqual(result, null);
  });
});

// ---------------------------------------------------------------------------
// 5. Health endpoint with no Redis
// ---------------------------------------------------------------------------

describe('Health endpoint with no Redis', () => {
  const TEST_PORT = 13591;
  let child;

  before(async () => {
    child = fork(path.join(import.meta.dirname, '..', 'server.js'), [], {
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        SESSION_SECRET: 'test-secret-resilience',
        NODE_ENV: 'test',
        REDIS_URL: '', // explicitly no Redis
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server start timeout')), 15000);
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

  it('GET /health should return 200 with redis.status not_configured', async () => {
    const res = await httpGet(TEST_PORT, '/health');
    assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}`);
    const data = JSON.parse(res.body);
    assert.ok(data.redis, 'Health should include redis check');
    assert.strictEqual(data.redis.status, 'not_configured');
  });

  it('GET /health should return database.status ok', async () => {
    const res = await httpGet(TEST_PORT, '/health');
    assert.strictEqual(res.status, 200);
    const data = JSON.parse(res.body);
    assert.ok(data.database, 'Health should include database check');
    assert.strictEqual(data.database.status, 'ok');
  });
});

// ---------------------------------------------------------------------------
// 6. WebSocket fallback
// ---------------------------------------------------------------------------

describe('WebSocket fallback (no server)', () => {
  it('isAvailable() should return false before attach', () => {
    assert.strictEqual(wsStatus.isAvailable(), false);
  });
});

describe('WebSocket status server', () => {
  after(() => {
    wsStatus.closeAll();
  });

  it('sends the current extraction step immediately on connect', async () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await wsStatus.attach(server);
      await publishTaskEvent('extraction-progress:dQw4w9WgXcQ', 'progress', { step: 'building' });
      const { WebSocket } = await import('ws');
      const port = server.address().port;
      const message = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/status?v=dQw4w9WgXcQ`);
        const timer = setTimeout(() => reject(new Error('Timed out waiting for status message')), 3000);
        ws.on('message', (data) => {
          clearTimeout(timer);
          ws.close();
          resolve(JSON.parse(data.toString()));
        });
        ws.on('error', reject);
      });
      assert.deepStrictEqual(message, { step: 'building' });
    } finally {
      wsStatus.closeAll();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('User-visible loading deadlines', () => {
  it('gives navigation, offline playback, comments, and live chat terminal paths', () => {
    const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    assert.match(appSource, /function withUiRequestDeadline\(/);
    assert.match(appSource, /var visiblePlayerDeadline = 0/);
    assert.match(appSource, /Offline playback took too long to start/);
    assert.match(appSource, /Comments took too long to load/);
    assert.match(appSource, /__liveChatRequestTimeoutMs/);
    assert.match(appSource, /Offline downloads took too long to load/);
    assert.match(appSource, /Offline download stopped making progress/);
    assert.match(appSource, /ifAvailable: true/);
    assert.match(appSource, /Subscription refresh took too long/);
    assert.match(appSource, /function authenticationRedirectUrl\(/);
    assert.match(appSource, /window\.location\.assign\(authRedirect\)/);
  });

  it('bounds every spinner-backed import and playlist request', () => {
    const subscriptions = readFileSync(new URL('../views/subscriptions.ejs', import.meta.url), 'utf8');
    const playlists = readFileSync(new URL('../views/playlists.ejs', import.meta.url), 'utf8');
    const playlist = readFileSync(new URL('../views/playlist.ejs', import.meta.url), 'utf8');
    assert.match(subscriptions, /function boundedFetch\(/);
    assert.match(subscriptions, /Reading the cookies file timed out/);
    assert.match(playlists, /function fetchJsonWithDeadline\(/);
    assert.match(playlist, /function fetchJsonWithDeadline\(/);
    assert.match(playlist, /loadMore\.textContent = 'Try again'/);
  });

  it('bounds player bundles, media startup, captions, downloads, and embeds', () => {
    const player = readWatchPageSource();
    const captions = player;
    const embed = readFileSync(new URL('../public/embed-player.js', import.meta.url), 'utf8');
    const embedView = readFileSync(new URL('../views/embed-player.ejs', import.meta.url), 'utf8');
    const playerShell = readFileSync(new URL('../views/player-shell.ejs', import.meta.url), 'utf8');
    const serviceWorker = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
    const runtime = readFileSync(new URL('../public/player-runtime.js', import.meta.url), 'utf8');
    assert.match(player, /function withPlayerRequestDeadline\(/);
    assert.match(player, /video\.autoplay = false/);
    assert.doesNotMatch(player, /video\.autoplay = true/);
    assert.ok(
      player.indexOf("container.classList.add('player-ready')")
        < player.indexOf("requestStartupPlayback('reveal')"),
      'startup playback must wait until the successful load is revealed',
    );
    assert.match(player, /__playerBundleRetryTimeoutMs/);
    assert.match(player, /dlStatusDeadline/);
    assert.match(captions, /Caption request timed out/);
    assert.match(embed, /__embedPlayerTimeoutMs/);
    assert.match(embedView, /playerRuntimeRegistryUrl/);
    assert.match(embedView, /playbackSessionUrl/);
    assert.doesNotMatch(embedView, /setTimeout\(/);
    assert.match(runtime, /new Session\(/);
    assert.match(embed, /window\.PlayerRuntime\.create\(/);
    assert.match(player, /window\.PlayerRuntime(?:\?\.|\.)create\(/);
    assert.doesNotMatch(embed, /new window\.PlaybackSession\(/);
    assert.doesNotMatch(player, /new window\.PlaybackSession\(/);
    assert.match(player, /playbackSession\.bound\([^,]+, 'source-load'\)/);
    assert.doesNotMatch(player, /function guardPlayerRuntime\(/);
    assert.match(serviceWorker, /runtime\.bound\(load, "offline-load"\)/);
  });

  it('removes a streamed Today skeleton before rendering a deadline error', () => {
    const streaming = readFileSync(new URL('../lib/streaming-html.ts', import.meta.url), 'utf8');
    assert.match(streaming, /getElementById\("today-loading"\)/);
    assert.match(streaming, /window\.location\.reload\(\)/);
  });
});

describe('SponsorBlock player integration', () => {
  it('uses a k-anonymous hash prefix without exposing the video ID upstream', () => {
    const videoId = 'dQw4w9WgXcQ';
    const hash = sponsorBlockVideoHash(videoId);
    const url = sponsorBlockRequestUrl(videoId);
    assert.strictEqual(url.hostname, 'sponsor.ajay.app');
    assert.strictEqual(url.pathname, `/api/skipSegments/${hash.slice(0, 4)}`);
    assert.ok(!url.href.includes(videoId));
    assert.match(url.searchParams.get('categories') || '', /"sponsor"/);
    assert.match(url.searchParams.get('categories') || '', /"poi_highlight"/);
    assert.match(url.searchParams.get('actionTypes') || '', /"chapter"/);
  });

  it('selects only the exact hashed video and sanitizes skip segments', () => {
    const videoId = 'dQw4w9WgXcQ';
    const result = normalizeSponsorBlockResponse([
      {
        videoID: 'abcdefghijk',
        hash: sponsorBlockVideoHash('abcdefghijk'),
        segments: [{ segment: [1, 9], category: 'sponsor', UUID: 'wrong-video' }],
      },
      {
        videoID: videoId,
        segments: [
          { segment: [0, 0], category: 'sponsor', actionType: 'full', UUID: 'full-id', description: 'Paid promotion' },
          { segment: [0, 45], category: 'poi_highlight', actionType: 'poi', UUID: 'poi-id' },
          { segment: [20, 30], category: 'intro', actionType: 'skip', UUID: 'intro-id' },
          { segment: [30, 40], category: 'chapter', actionType: 'chapter', UUID: 'chapter-id', description: 'Demo' },
          { segment: [5, 10], category: 'sponsor', UUID: 'sponsor-id' },
          { segment: [5, 10], category: 'sponsor', UUID: 'duplicate' },
          { segment: [40, 35], category: 'sponsor', UUID: 'backwards' },
          { segment: [50, 60], category: 'unknown', UUID: 'unknown' },
          { segment: [70, 80], category: 'sponsor', actionType: 'mute', UUID: 'mute' },
        ],
      },
      {
        videoID: videoId,
        hash: '0'.repeat(64),
        segments: [{ segment: [90, 100], category: 'sponsor', UUID: 'bad-hash' }],
      },
    ], videoId);
    assert.deepStrictEqual(result, [
      { segment: [0, 0], category: 'sponsor', actionType: 'full', UUID: 'full-id', description: 'Paid promotion' },
      { segment: [0, 45], category: 'poi_highlight', actionType: 'poi', UUID: 'poi-id' },
      { segment: [5, 10], category: 'sponsor', actionType: 'skip', UUID: 'sponsor-id' },
      { segment: [20, 30], category: 'intro', actionType: 'skip', UUID: 'intro-id' },
      { segment: [30, 40], category: 'chapter', actionType: 'chapter', UUID: 'chapter-id', description: 'Demo' },
      { segment: [70, 80], category: 'sponsor', actionType: 'mute', UUID: 'mute' },
    ]);
  });

  it('embeds the dedicated player control and SponsorBlock-compatible category behavior', () => {
    const sponsorSource = readFileSync(new URL('../player/watch-page/sponsorblock.js', import.meta.url), 'utf8');
    const timelineSource = readFileSync(new URL('../player/watch-page/timeline.js', import.meta.url), 'utf8');
    assert.match(timelineSource, /sponsorMarkers\.className = 'sponsorblock-markers'/);
    assert.match(sponsorSource, /timelineSegment\.sponsorMarkers\.replaceChildren\(\)/);
    assert.match(sponsorSource, /pieceStart = Math\.max\(start, timelineSegment\.start\)/);
    assert.match(sponsorSource, /timeline\.setOverlayRenderer\(renderMarkers\)/);
    assert.match(sponsorSource, /sponsorblock-control/);
    assert.match(sponsorSource, /controls\.addBeforeCaptions\(control\)/);
    assert.match(sponsorSource, /sponsorblock-manual-skip/);
    assert.match(sponsorSource, /\['disabled', 'show', 'manual', 'auto'\]/);
    assert.match(sponsorSource, /poi_highlight: 'manual'/);
    assert.match(sponsorSource, /chapter: 'show'/);
    assert.match(sponsorSource, /Unskip.*Enter/);
    assert.match(sponsorSource, /Reskip.*Enter/);
    assert.doesNotMatch(sponsorSource, /makeOverflowRow/);
    assert.match(sponsorSource, /withPlayerRequestDeadline/);
    assert.match(sponsorSource, /\/api\/sponsorblock\//);
  });
});

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: 'localhost',
      port,
      path: urlPath,
      method: 'GET',
    }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}
