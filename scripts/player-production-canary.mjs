import { chromium, devices } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const HELP = `Usage:
  PLAYER_CANARY_BASE_URL=https://staging.example.com \\
  PLAYER_CANARY_VIDEO_IDS=vod:BaW_jenozKc,live:VIDEO_ID,restricted:VIDEO_ID \\
  pnpm run canary:player

The canary creates a fresh browser context for every sample, signs in through
/auth/free unless PLAYER_CANARY_COOKIE or PLAYER_CANARY_STORAGE_STATE is set,
and fails when configured latency or reliability budgets are exceeded.

Optional environment:
  PLAYER_CANARY_SAMPLES=2
  PLAYER_CANARY_PAIRED=1 (30+ distinct VODs, immediate cold tap and repeat per video)
  PLAYER_CANARY_TAP=1 (use a phone viewport and real tap, no autoplay override)
  PLAYER_CANARY_OBSERVE_MS=3000
  PLAYER_CANARY_SPACING_MS=12000
  PLAYER_CANARY_MIN_HEIGHT=0
  PLAYER_CANARY_MAX_REBUFFERS=0
  PLAYER_CANARY_MAX_RETRIES=2
  PLAYER_CANARY_MAX_RSS_MIB=0 (requires metrics when set)
  PLAYER_CANARY_TIMEOUT_MS=90000
  PLAYER_CANARY_DOCUMENT_P95_MS=2500
  PLAYER_CANARY_MANIFEST_P95_MS=15000
  PLAYER_CANARY_MEDIA_FIRST_BYTE_P95_MS=20000
  PLAYER_CANARY_FIRST_FRAME_P95_MS=25000
  PLAYER_CANARY_EXTRACTION_QUEUE_P95_MS=5000
  PLAYER_CANARY_MAX_FAILURE_RATE=0
  PLAYER_CANARY_MAX_FALLBACK_RATE=0.05
  PLAYER_CANARY_REQUIRE_CATEGORIES=1
  PLAYER_CANARY_REQUIRE_METRICS=1
  PLAYER_CANARY_METRICS_TOKEN=...
  PLAYER_CANARY_COOKIE='connect.sid=...'
  PLAYER_CANARY_STORAGE_STATE=/secure/path/storage-state.json
  PLAYER_CANARY_OUTPUT=tmp/player-canary/latest.json
`;

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  process.stdout.write(HELP);
  process.exit(0);
}

function finiteNumber(name, fallback, minimum = 0, maximum = Number.POSITIVE_INFINITY) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function parseVideoSpecs(raw) {
  const allowedCategories = new Set(['vod', 'live', 'restricted']);
  return String(raw || '').split(',').map(value => value.trim()).filter(Boolean).map((entry) => {
    const separator = entry.indexOf(':');
    const category = separator === -1 ? 'vod' : entry.slice(0, separator).trim().toLowerCase();
    const videoId = separator === -1 ? entry : entry.slice(separator + 1).trim();
    if (!allowedCategories.has(category)) {
      throw new Error(`Unknown player canary category "${category}"; use vod, live, or restricted`);
    }
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      throw new Error(`Invalid player canary video ID: ${videoId}`);
    }
    return { category, videoId };
  });
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return Number(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)].toFixed(2));
}

function summarize(values) {
  const finite = values.filter(Number.isFinite);
  return {
    count: finite.length,
    meanMs: finite.length ? Number((finite.reduce((a, b) => a + b, 0) / finite.length).toFixed(2)) : null,
    p50Ms: percentile(finite, 0.5),
    p95Ms: percentile(finite, 0.95),
    maxMs: finite.length ? Number(Math.max(...finite).toFixed(2)) : null,
  };
}

function parsePrometheus(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]?Inf|NaN)$/);
    if (!match) continue;
    const labels = {};
    const rawLabels = match[2] || '';
    const labelPattern = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"])*)"/g;
    let labelMatch;
    while ((labelMatch = labelPattern.exec(rawLabels))) {
      labels[labelMatch[1]] = labelMatch[2].replace(/\\([\\"n])/g, (_whole, value) => value === 'n' ? '\n' : value);
    }
    rows.push({ name: match[1], labels, value: Number(match[3]) });
  }
  return rows;
}

function sumMetric(rows, name, labelFilter = {}) {
  return rows.filter(row => row.name === name && Object.entries(labelFilter).every(
    ([key, value]) => row.labels[key] === value,
  )).reduce((sum, row) => sum + (Number.isFinite(row.value) ? row.value : 0), 0);
}

function counterDelta(before, after) {
  if (!Number.isFinite(after)) return 0;
  if (!Number.isFinite(before) || after < before) return Math.max(0, after);
  return after - before;
}

function histogramDelta(beforeRows, afterRows, name) {
  if (!beforeRows || !afterRows) return null;
  const count = counterDelta(sumMetric(beforeRows, `${name}_count`), sumMetric(afterRows, `${name}_count`));
  const sum = counterDelta(sumMetric(beforeRows, `${name}_sum`), sumMetric(afterRows, `${name}_sum`));
  const bounds = new Set(
    afterRows.filter(row => row.name === `${name}_bucket`).map(row => row.labels.le),
  );
  const buckets = [...bounds].map((bound) => ({
    bound,
    value: counterDelta(
      sumMetric(beforeRows, `${name}_bucket`, { le: bound }),
      sumMetric(afterRows, `${name}_bucket`, { le: bound }),
    ),
  })).sort((left, right) => {
    if (left.bound === '+Inf') return 1;
    if (right.bound === '+Inf') return -1;
    return Number(left.bound) - Number(right.bound);
  });
  const percentileBucket = (fraction) => {
    const target = count * fraction;
    const bound = count > 0 ? buckets.find(bucket => bucket.value >= target)?.bound || null : null;
    return bound === '+Inf' ? '+Inf' : (bound === null ? null : Number(bound));
  };
  return {
    count,
    average: count > 0 ? Number((sum / count).toFixed(4)) : null,
    p50Bucket: percentileBucket(0.5),
    p95Bucket: percentileBucket(0.95),
  };
}

async function readMetrics(baseUrl, token) {
  if (!token) return null;
  const response = await fetch(new URL('/metrics', baseUrl), {
    headers: { 'X-Metrics-Token': token },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Metrics endpoint returned HTTP ${response.status}`);
  return parsePrometheus(await response.text());
}

function parseCookieHeader(header) {
  return String(header || '').split(';').map(value => value.trim()).filter(Boolean).map((entry) => {
    const separator = entry.indexOf('=');
    if (separator < 1) throw new Error('PLAYER_CANARY_COOKIE must contain name=value pairs');
    return { name: entry.slice(0, separator), value: entry.slice(separator + 1) };
  });
}

const baseUrlValue = String(process.env.PLAYER_CANARY_BASE_URL || '').trim();
if (!baseUrlValue) throw new Error('Set PLAYER_CANARY_BASE_URL to an isolated staging deployment');
const baseUrl = new URL(baseUrlValue);
if (!/^https?:$/.test(baseUrl.protocol)) throw new Error('PLAYER_CANARY_BASE_URL must use HTTP or HTTPS');
const videoSpecs = parseVideoSpecs(process.env.PLAYER_CANARY_VIDEO_IDS);
if (!videoSpecs.length) throw new Error('Set PLAYER_CANARY_VIDEO_IDS to at least one representative video');

const samplesPerVideo = Math.floor(finiteNumber('PLAYER_CANARY_SAMPLES', 2, 1, 100));
const timeoutMs = finiteNumber('PLAYER_CANARY_TIMEOUT_MS', 90_000, 5_000, 300_000);
const paired = process.env.PLAYER_CANARY_PAIRED === '1';
const tapMode = paired || process.env.PLAYER_CANARY_TAP === '1';
if (paired && (samplesPerVideo !== 2 || videoSpecs.length < 30 || videoSpecs.some(v => v.category !== 'vod')
  || new Set(videoSpecs.map(v => v.videoId)).size !== videoSpecs.length)) {
  throw new Error('Paired runs require two samples each of at least 30 distinct VODs');
}
const observeMs = finiteNumber('PLAYER_CANARY_OBSERVE_MS', tapMode ? 3000 : 0, 0, 120000);
const spacingMs = finiteNumber('PLAYER_CANARY_SPACING_MS', tapMode ? 12000 : 0, 0, 300000);
const budgets = {
  minHeight: finiteNumber('PLAYER_CANARY_MIN_HEIGHT', 0),
  maxRebuffers: finiteNumber('PLAYER_CANARY_MAX_REBUFFERS', tapMode ? 0 : Infinity),
  maxRetries: finiteNumber('PLAYER_CANARY_MAX_RETRIES', tapMode ? 2 : Infinity),
  maxRssMiB: finiteNumber('PLAYER_CANARY_MAX_RSS_MIB', 0),
  documentP95Ms: finiteNumber('PLAYER_CANARY_DOCUMENT_P95_MS', 2_500, 1),
  manifestP95Ms: finiteNumber('PLAYER_CANARY_MANIFEST_P95_MS', 15_000, 1),
  mediaFirstByteP95Ms: finiteNumber('PLAYER_CANARY_MEDIA_FIRST_BYTE_P95_MS', 20_000, 1),
  firstFrameP95Ms: finiteNumber('PLAYER_CANARY_FIRST_FRAME_P95_MS', 25_000, 1),
  extractionQueueP95Ms: finiteNumber('PLAYER_CANARY_EXTRACTION_QUEUE_P95_MS', 5_000, 1),
  maxFailureRate: finiteNumber('PLAYER_CANARY_MAX_FAILURE_RATE', 0, 0, 1),
  maxFallbackRate: finiteNumber('PLAYER_CANARY_MAX_FALLBACK_RATE', 0.05, 0, 1),
};
const requireCategories = process.env.PLAYER_CANARY_REQUIRE_CATEGORIES === '1';
const requireMetrics = process.env.PLAYER_CANARY_REQUIRE_METRICS === '1';
const outputPath = path.resolve(process.env.PLAYER_CANARY_OUTPUT || 'tmp/player-canary/latest.json');
const storageState = String(process.env.PLAYER_CANARY_STORAGE_STATE || '').trim() || undefined;
const cookieHeader = String(process.env.PLAYER_CANARY_COOKIE || '').trim();
const metricsToken = String(process.env.PLAYER_CANARY_METRICS_TOKEN || '').trim();
const executablePath = process.env.PLAYER_CANARY_CHROMIUM_EXECUTABLE
  || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  || undefined;
const presentCategories = new Set(videoSpecs.map(spec => spec.category));
const missingCategories = ['vod', 'live', 'restricted'].filter(category => !presentCategories.has(category));

async function authenticate(context) {
  if (storageState) return;
  if (cookieHeader) {
    await context.addCookies(parseCookieHeader(cookieHeader).map(cookie => ({ ...cookie, url: baseUrl.origin })));
    return;
  }
  const response = await context.request.post(new URL('/auth/free', baseUrl).href, {
    maxRedirects: 0, headers: { Origin: baseUrl.origin, Referer: new URL('/auth/login', baseUrl).href },
  });
  if (response.status() < 300 || response.status() >= 400) {
    throw new Error(`/auth/free returned HTTP ${response.status()}; provide PLAYER_CANARY_COOKIE or PLAYER_CANARY_STORAGE_STATE`);
  }
}

function isManifestPath(pathname) {
  return /\/api\/stream\/[A-Za-z0-9_-]{11}\/(?:dash\.mpd|hls\.m3u8)$/.test(pathname);
}

function isMediaPath(pathname) {
  return /\/api\/stream\/[A-Za-z0-9_-]{11}\/(?:fmt\/|hls-proxy(?:\/|$)|hls-ts\/|progressive(?:\.mp4)?$|proxy\/)/.test(pathname);
}

async function runSample(browser, spec, sampleNumber) {
  const context = await browser.newContext({
    ...(tapMode ? devices['iPhone 13'] : {}),
    ...(storageState ? { storageState } : {}),
    serviceWorkers: 'block',
  });
  const result = {
    ...spec,
    sample: sampleNumber,
    startupState: 'unknown',
    success: false,
    fallback: false,
    documentResponseMs: null,
    domContentLoadedMs: null,
    manifestReadyMs: null,
    inlineManifestReadyMs: null,
    mediaFirstByteMs: null,
    firstFrameMs: null,
    inlineManifest: false,
    provider: '',
    mode: '',
    fallbackReason: '',
    lastError: '',
    fatalError: '',
    streamErrors: [],
    browserErrors: [],
  };
  let guest = false;
  try {
    await authenticate(context);
    guest = !cookieHeader && !storageState;
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    if (tapMode) {
      // A test must not create a real iPhone measurement or update watch time.
      await page.addInitScript(disablePredictions => {
        Object.defineProperty(navigator, 'standalone', { value: true });
        const synthetic = url => {
          const pathname = new URL(url, location.href).pathname;
          return /^\/api\/(?:player-events|watch-time\/)/.test(pathname)
            || (disablePredictions && pathname === '/watch/prepare');
        };
        const beacon = navigator.sendBeacon.bind(navigator);
        navigator.sendBeacon = (url, data) => synthetic(url) || beacon(url, data);
        const send = window.fetch.bind(window);
        window.fetch = (url, init) => synthetic(url?.url || url)
          ? Promise.resolve(Response.json({ ok: true })) : send(url, init);
      }, paired);
      const feed = await page.goto(new URL('/playlists', baseUrl).href);
      if (!feed?.ok() || new URL(page.url()).pathname !== '/playlists') throw new Error('Guest playlist unavailable');
      await page.evaluate(id => {
        if (id === 'PLAYERTEST1' && document.getElementById('canary-card')) return;
        const card = document.createElement('a');
        card.id = 'canary-card';
        card.href = '/watch?v=' + id;
        card.className = 'video-card';
        card.dataset.videoId = id;
        card.innerHTML = '<span class="video-title-name">Sample</span><span class="video-duration" data-live-status="not_live"></span>';
        document.querySelector('main').prepend(card);
      }, spec.videoId);
    }
    const startedAt = performance.now();
    page.on('pageerror', error => result.browserErrors.push(String(error.message || error).slice(0, 300)));
    page.on('requestfailed', (request) => {
      let pathname = '';
      try { pathname = new URL(request.url()).pathname; } catch {}
      if (pathname.startsWith('/api/stream/')) {
        result.streamErrors.push(`${pathname}: ${request.failure()?.errorText || 'request failed'}`.slice(0, 300));
      }
    });
    page.on('response', (response) => {
      let pathname = '';
      try { pathname = new URL(response.url()).pathname; } catch {}
      const elapsed = Number((performance.now() - startedAt).toFixed(2));
      if (tapMode && pathname === '/watch') result.documentResponseMs = elapsed;
      if (result.manifestReadyMs === null && isManifestPath(pathname)) result.manifestReadyMs = elapsed;
      if (result.mediaFirstByteMs === null && isMediaPath(pathname)) result.mediaFirstByteMs = elapsed;
      if (pathname.startsWith('/api/stream/') && response.status() >= 400) {
        result.streamErrors.push(`${pathname}: HTTP ${response.status()}`);
      }
    });

    if (tapMode) {
      await page.locator('#canary-card').tap();
      await page.waitForURL(url => url.pathname === '/watch' && url.searchParams.get('v') === spec.videoId);
    } else {
      const navigationResponse = await page.goto(
        new URL(`/watch?v=${encodeURIComponent(spec.videoId)}`, baseUrl).href,
        { waitUntil: 'domcontentloaded', timeout: timeoutMs },
      );
      if (!navigationResponse?.ok()) throw new Error(`Watch document returned HTTP ${navigationResponse?.status() || 0}`);
    }
    if (new URL(page.url()).pathname === '/auth/login') {
      throw new Error('Canary authentication did not create a watch-page session');
    }
    await page.locator('video').waitFor({ state: 'attached', timeout: timeoutMs });
    if (!tapMode) await page.evaluate(() => {
      const video = document.querySelector('video');
      if (video) video.play().catch(() => {});
    });
    await page.waitForFunction(tap => {
      const engine = window._playerEngine;
      const telemetryFrame = Number(engine?._telemetry?.firstFrameAt) || 0;
      const video = document.querySelector('video');
      return telemetryFrame > 0 || (tap ? Boolean(document.querySelector('.player-start-play'))
        : Boolean(video && video.readyState >= 2 && video.currentTime > 0));
    }, tapMode, { timeout: timeoutMs });

    const initialTime = await page.evaluate(() => document.querySelector('video')?.currentTime);
    const initial = await page.evaluate(() => ({
      firstHeight: document.querySelector('video')?.videoHeight || 0,
      blocked: Boolean(document.querySelector('.player-start-play')),
    }));
    Object.assign(result, initial);
    if (observeMs) await page.waitForTimeout(observeMs);
    const browserState = await page.evaluate(({ tap, responseMs }) => {
      const navigation = performance.getEntriesByType('navigation')[0];
      const engine = window._playerEngine;
      let stats = {};
      try {
        const player = engine?.getPlayer ? engine.getPlayer() : window._player;
        stats = player?.getStats ? player.getStats() || {} : {};
      } catch {}
      const telemetryFrame = Number(engine?._telemetry?.firstFrameAt) || 0;
      const active = stats.activeVariant || {};
      const video = document.querySelector('video');
      const lead = tap ? engine?.tapLeadMs : 0;
      const inlineManifestReadyMs = Number(window.__inlineMPDConsumedAt) || null;
      return {
        documentResponseMs: tap ? responseMs : Number(navigation?.responseStart) || 0,
        domContentLoadedMs: tap ? null : Number(navigation?.domContentLoadedEventEnd) || 0,
        firstFrameMs: tap ? (telemetryFrame && Number.isFinite(lead) ? Math.round(telemetryFrame + lead) : null)
          : telemetryFrame || performance.now(),
        startupState: engine?.startupState || 'unknown',
        startupBufferMs: engine?._telemetry?.bufferDuration ?? null,
        currentTime: video?.currentTime,
        ended: video?.ended,
        blocked: Boolean(document.querySelector('.player-start-play')),
        inlineManifest: Boolean(window.__inlineMPD || inlineManifestReadyMs !== null),
        inlineManifestReadyMs: inlineManifestReadyMs !== null && Number.isFinite(lead)
          ? Math.max(0, Math.round(inlineManifestReadyMs + lead)) : null,
        provider: String(stats.provider || engine?._providerName || window._playerProvider || ''),
        mode: String(stats.mode || ''),
        fallbackReason: String(stats.fallbackReason || engine?._fallbackReason || ''),
        lastError: String(stats.lastError || ''),
        fatalError: String(stats.fatalError || ''),
        activeHeight: Number(video?.videoHeight || active.height) || 0,
        rebufferCount: Number(stats.rebufferCount) || 0,
        mediaFetchRetryCount: Number(stats.mediaFetchRetryCount) || 0,
      };
    }, { tap: tapMode, responseMs: result.documentResponseMs });
    Object.assign(result, browserState);
    if (tapMode && !result.firstFrameMs) throw new Error(result.blocked ? 'Autoplay blocked' : 'Missing tap timing');
    if (observeMs && !result.ended && !(result.currentTime > initialTime)) throw new Error('No playback progress');
    if (result.inlineManifest && result.manifestReadyMs === null) {
      result.manifestReadyMs = result.inlineManifestReadyMs ?? (tapMode ? result.documentResponseMs : 0);
    }
    result.fallback = Boolean(
      result.fallbackReason
      || result.provider === 'native-terminal'
      || (result.provider && !['native-dash', 'native-hls', 'native-url'].includes(result.provider)),
    );
    if (result.fatalError) throw new Error(result.fatalError);
    result.success = true;
  } catch (error) {
    result.error = String(error?.message || error).slice(0, 500);
  } finally {
    if (tapMode) {
      const page = context.pages()[0];
      if (page) Object.assign(result, await page.evaluate(() => ({
        startupOrigin: window.__playerBootstrap?.startupOrigin || 'unknown',
        startupState: window.__playerBootstrap?.startupState || 'unknown',
        predictionSource: window.__playerBootstrap?.predictionSource || 'none',
      })).catch(() => ({})));
    }
    if (guest) await context.request.post(new URL('/auth/logout', baseUrl).href, {
      headers: { Origin: baseUrl.origin }, maxRedirects: 0, timeout: 5000,
    }).catch(() => {});
    await context.close().catch(() => {});
  }
  return result;
}

let browser;
const results = [];
let metricsBefore = null;
let metricsAfter = null;
const rssSamples = [];
function sampleMemory(rows) {
  const rss = rows?.find(row => row.name === 'process_resident_memory_bytes')?.value;
  if (Number.isFinite(rss)) rssSamples.push(Math.round(rss / 1048576));
}
try {
  metricsBefore = await readMetrics(baseUrl, metricsToken);
  sampleMemory(metricsBefore);
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: tapMode ? [] : ['--autoplay-policy=no-user-gesture-required'],
  });
  let nextPairAt = 0;
  videos: for (const spec of videoSpecs) {
    for (let sample = 1; sample <= samplesPerVideo; sample++) {
      if (results.length && spacingMs && (!paired || sample === 1)) await new Promise(resolve => setTimeout(resolve, spacingMs));
      if (paired && sample === 1) {
        const remaining = nextPairAt - performance.now();
        if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
        nextPairAt = performance.now() + 15_000;
      }
      const result = await runSample(browser, spec, sample);
      results.push(result);
      if (tapMode && metricsToken) sampleMemory(await readMetrics(baseUrl, metricsToken));
      process.stdout.write(`${result.success ? 'PASS' : 'FAIL'} ${spec.category}:${spec.videoId} sample=${sample}`
        + ` origin=${result.startupOrigin || result.startupState} firstFrame=${result.firstFrameMs ?? '-'}ms provider=${result.provider || '-'}\n`);
      if (paired && (result.streamErrors.some(error => error.includes('HTTP 429'))
        || (results.length >= 4 && results.slice(-4).every(r => !r.success)))) {
        process.stderr.write('Stopping paired samples after throttling or repeated failures.\n');
        break videos;
      }
    }
  }
} finally {
  await browser?.close();
  if (metricsToken) {
    await new Promise(resolve => setTimeout(resolve, 1_100));
    metricsAfter = await readMetrics(baseUrl, metricsToken).catch((error) => {
      process.stderr.write(`Could not collect final metrics snapshot: ${error.message}\n`);
      return null;
    });
    sampleMemory(metricsAfter);
  }
}

function groupStarts(results, key, states) {
  return Object.fromEntries([...states, 'unknown'].map(state => {
    const group = results.filter(r => state === 'unknown' ? !states.includes(r[key]) : r[key] === state);
    const under = group.filter(r => r.success && r.firstFrameMs > 0 && r.firstFrameMs < 2000).length;
    return [state, {
      attempts: group.length, failures: group.filter(r => !r.success).length,
      withinTwoSeconds: group.filter(r => r.success && r.firstFrameMs > 0 && r.firstFrameMs <= 2000).length,
      underTwoSeconds: under, underTwoPercent: group.length ? Number((under * 100 / group.length).toFixed(1)) : null,
      firstFrame: summarize(group.filter(r => r.success).map(r => r.firstFrameMs)),
      startupBuffer: summarize(group.map(r => r.startupBufferMs)),
      retries: group.reduce((n,r) => n + (r.mediaFetchRetryCount || 0), 0),
      rebuffers: group.reduce((n,r) => n + (r.rebufferCount || 0), 0),
      blocked: group.filter(r => r.blocked).length, fallbacks: group.filter(r => r.fallback).length,
      initialHeights: group.map(r => r.firstHeight ?? null),
      heights: group.map(r => r.activeHeight ?? null),
    }];
  }));
}

const summary = {
  tapMode, paired, observeMs, spacingMs,
  maxSampledRssMiB: rssSamples.length ? Math.max(...rssSamples) : null,
  byPreparation: groupStarts(results, 'startupState', ['unprepared', 'prepared']),
  byOrigin: groupStarts(results, 'startupOrigin', ['fresh', 'joined', 'formats', 'local', 'prepared']),
  matchedPairs: videoSpecs.filter(spec => results.some(r => r.videoId === spec.videoId
    && r.sample === 1 && r.startupOrigin === 'fresh' && r.success)
    && results.some(r => r.videoId === spec.videoId && r.sample === 2 && r.startupOrigin === 'prepared' && r.success)).length,
  documentResponse: summarize(results.map(result => result.documentResponseMs)),
  domContentLoaded: summarize(results.map(result => result.domContentLoadedMs)),
  manifestReady: summarize(results.map(result => result.manifestReadyMs)),
  mediaFirstByte: summarize(results.map(result => result.mediaFirstByteMs)),
  firstFrame: summarize(results.map(result => result.firstFrameMs)),
  failureRate: Number((results.filter(result => !result.success).length / results.length).toFixed(4)),
  fallbackRate: Number((results.filter(result => result.fallback).length / results.length).toFixed(4)),
};
const serverMetrics = Object.fromEntries([
  'extraction_request_duration_seconds',
  'extraction_queue_wait_seconds',
  'manifest_build_duration_seconds',
  'manifest_probe_duration_seconds',
  'stream_response_first_byte_seconds',
  'player_video_startup_ms',
].map(name => [name, histogramDelta(metricsBefore, metricsAfter, name)]));
const failures = [];
if (paired && summary.matchedPairs < 30) failures.push('pairedCoverage');
if (results.some(r => r.success && r.activeHeight < budgets.minHeight)) failures.push('quality');
if (results.some(r => r.rebufferCount > budgets.maxRebuffers)) failures.push('rebuffer');
if (results.some(r => r.mediaFetchRetryCount > budgets.maxRetries)) failures.push('retries');
if (budgets.maxRssMiB && (!rssSamples.length || summary.maxSampledRssMiB > budgets.maxRssMiB)) failures.push('memory');
if (summary.documentResponse.p95Ms === null || summary.documentResponse.p95Ms > budgets.documentP95Ms) failures.push('documentResponse');
if (summary.manifestReady.p95Ms === null || summary.manifestReady.p95Ms > budgets.manifestP95Ms) failures.push('manifestReady');
if (summary.mediaFirstByte.p95Ms === null || summary.mediaFirstByte.p95Ms > budgets.mediaFirstByteP95Ms) failures.push('mediaFirstByte');
if (summary.firstFrame.p95Ms === null || summary.firstFrame.p95Ms > budgets.firstFrameP95Ms) failures.push('firstFrame');
if (summary.failureRate > budgets.maxFailureRate) failures.push('failureRate');
if (summary.fallbackRate > budgets.maxFallbackRate) failures.push('fallbackRate');
if (requireCategories && missingCategories.length) failures.push(`coverage:${missingCategories.join(',')}`);
const extractionQueueP95 = serverMetrics.extraction_queue_wait_seconds?.p95Bucket;
if (extractionQueueP95 !== null && extractionQueueP95 !== undefined
  && (extractionQueueP95 === '+Inf' || extractionQueueP95 * 1_000 > budgets.extractionQueueP95Ms)) {
  failures.push('extractionQueueWait');
}
if (requireMetrics && !(metricsBefore && metricsAfter)) failures.push('serverMetrics');

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  baseUrl: baseUrl.origin,
  cacheScope: 'fresh-browser-context; use a fresh isolated staging deployment for server-cold measurements',
  coverage: {
    configuredCategories: [...presentCategories],
    missingCategories,
    samplesPerVideo,
  },
  budgets,
  summary,
  serverMetrics,
  serverMetricsAvailable: Boolean(metricsBefore && metricsAfter),
  failures,
  pass: failures.length === 0,
  results,
};
mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ ...summary, failures, outputPath }, null, 2)}\n`);
if (failures.length) process.exitCode = 1;
