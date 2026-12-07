import 'dotenv/config';

import express from 'express';
import compression from 'compression';
import session from 'express-session';
import path from 'path';
import fs from 'fs';
import { createHash, randomBytes } from 'node:crypto';
import { projectPath, sourcePath } from './lib/project-paths.js';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import {
  initRedis,
  getRedisClient,
  hasRedis,
  getCacheRedisClient,
  hasCacheRedis,
  collectRedisMetrics,
  closeRedis,
} from './lib/cache.js';
import { collectPerformanceMetrics, incrementMetric, observeMetric, performanceMetricsMiddleware, setMetricGauge } from './lib/performance-metrics.js';
import { isMetricsRequestAuthorized } from './lib/metrics-access.js';
import { trustedProxyHops } from './lib/client-ip.js';
import { startDatabaseMaintenance, stopDatabaseMaintenance } from './lib/database-maintenance.js';
import {
  scheduleStaleDownloadPartCleanup,
  scheduleDownloadStorageReconciliation,
  stopDownloadStorageMaintenance,
} from './lib/download-storage.js';
import { runtimeAssetUrl, runtimeAssetVersion } from './lib/runtime-assets.js';
import { formatStatCount } from './lib/stat-count.js';
import { formatRelativeTime } from './lib/relative-time.js';
import { createStreamingHtmlMiddleware } from './lib/streaming-html.js';
import { runtimeConfig } from './lib/runtime-config.js';
import { runWithPlaybackTrace, sanitizePlaybackAttemptId } from './lib/playback-trace.js';
import { requestAdmission } from './lib/request-admission.js';
import { closeWorkerHeartbeatClient, readWorkerHeartbeat } from './lib/worker-heartbeat.js';
import { ensureDownloadStorageIdentity } from './lib/download-files.js';
import { applicationDatabase as db } from './lib/database-repositories.js';
import { persistWatchTime } from './lib/watch-time-service.js';
import { currentServingSchemaVersion } from './lib/database-schema-plan.js';
import {
  bindCloudflareAccessSession,
  createCloudflareAccessBoundary,
  isCloudflareTunnelProfile,
  validateCloudflareTunnelEnvironment,
} from './lib/cloudflare-access.js';

validateCloudflareTunnelEnvironment();
const app = express();
const cloudflareTunnelProfile = isCloudflareTunnelProfile();
const proxyHops = trustedProxyHops();
if (proxyHops > 0) app.set('trust proxy', proxyHops);
const fixtureMode = runtimeConfig.environment.fixtureMode;
app.use(performanceMetricsMiddleware);
// Cloudflare Access is verified before every route, including early-mounted
// media and static routes. Only the signed sharing surface is public.
app.use(createCloudflareAccessBoundary());

// --- Rate limiting (token bucket per IP) ---
// Stream responses carrying media bytes bypass the ordinary request bucket;
// manifests, status channels, metadata, and other control-plane routes do not.
// This keeps segment throughput independent from API abuse protection without
// leaving every /api/stream endpoint unmetered.
function isStreamDataPlanePath(requestPath: string) {
  return /^\/api\/stream\/[A-Za-z0-9_-]{11}\/(?:fmt\/|proxy\/|progressive(?:\.mp4)?$|hls-proxy(?:$|\/)|hls-ts(?:-raw)?\/|hls-key\/|hls-aes\/|tmpl\/|poster$|thumb$|storyboard\/)/.test(requestPath)
    || /^\/share\/[A-Za-z0-9_-]{11}\/video\.mp4$/.test(requestPath);
}

function specializedRatePolicy(requestPath: string) {
  // These high-frequency surfaces are independently bounded so a busy chat
  // cannot consume the control-plane budget used by details, manifests, and
  // player actions. Image traffic gets a larger burst for the initial visible
  // chat window; its upstream fan-out is separately cached and single-flighted.
  if (requestPath.startsWith('/api/comments/avatar/')) {
    return {
      name: 'chat_image',
      burst: runtimeConfig.admission.chatImageBurst,
      perSecond: runtimeConfig.admission.chatImagePerSecond,
    };
  }
  if (requestPath.startsWith('/api/live-chat/')) {
    return {
      name: 'live_chat',
      burst: runtimeConfig.admission.liveChatBurst,
      perSecond: runtimeConfig.admission.liveChatPerSecond,
    };
  }
  if (requestPath === '/api/player-events') {
    return {
      name: 'player_telemetry',
      burst: runtimeConfig.admission.playerTelemetryBurst,
      perSecond: runtimeConfig.admission.playerTelemetryPerSecond,
    };
  }
  return null;
}

const serviceWorkerBootstrapPaths = new Set([
  '/sw.js',
  '/sw-register.js',
  '/offline',
  '/fonts/roboto.css',
  '/fonts/roboto-latin.woff2',
  '/manifest.json',
  '/favicon.svg',
]);

app.use(async (req, res, next) => {
  // Skip static assets and high-volume media bodies. Stream control-plane
  // requests continue through the ordinary bounded token bucket.
  if (req.path.startsWith('/public/') || req.path.startsWith('/vendor/') || req.path.startsWith('/assets/')) return next();
  if (isStreamDataPlanePath(req.path)) return next();
  if (req.path === '/health' || req.path.startsWith('/health/')) return next();
  // Worker installation must be able to load its public shell and precache
  // files even when watch and API requests exhaust the control bucket.
  if ((req.method === 'GET' || req.method === 'HEAD') && serviceWorkerBootstrapPaths.has(req.path)) return next();
  if (fixtureMode && (
    req.path.startsWith('/__player-benchmark')
    || req.path === '/player-abr-controller.js'
    || req.path === '/native-player-engine.js'
    || req.path === '/native-player-engine.min.js'
  )) return next();
  const ip = req.ip || 'unknown';
  const specializedPolicy = specializedRatePolicy(req.path);
  if (specializedPolicy) {
    if (await requestAdmission.consume(
      specializedPolicy.name,
      ip,
      specializedPolicy.burst,
      specializedPolicy.perSecond,
    )) return next();
    incrementMetric('http_rate_limit_rejections_total', { policy: specializedPolicy.name });
    res.set('Retry-After', '1');
    return res.status(429).end('Too Many Requests');
  }
  if (!await requestAdmission.consume(
    'control',
    ip,
    runtimeConfig.admission.controlBurst,
    runtimeConfig.admission.controlPerSecond,
  )) {
    incrementMetric('http_rate_limit_rejections_total', { policy: 'control' });
    res.set('Retry-After', '1');
    return res.status(429).end('Too Many Requests');
  }
  next();
});

// Extraction-specific rate limit — applied within stream routes via middleware export
// Tracks videoIds with in-flight extractions to avoid double-counting when
// prefetch + dash.mpd fire for the same video
app.extractionRateCheck = function(ip, videoId) {
  return requestAdmission.consumeExtraction(ip || 'unknown', videoId || 'unknown');
};

// Bind control-plane work to the browser playback attempt. AsyncLocalStorage
// carries this through manifest construction and in-process extraction without
// adding high-cardinality identifiers to metrics.
app.use((req, _res, next) => {
  const attemptId = sanitizePlaybackAttemptId(req.query.attempt);
  if (!attemptId) return next();
  return runWithPlaybackTrace(attemptId, next);
});

// Request logging (structured in production)
import logger from './lib/logger.js';
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    // Skip noisy health checks and static assets in logs
    if (req.path === '/favicon.ico' || req.path === '/health/live') return;
    if (req.path.startsWith('/public/') || req.path.startsWith('/vendor/') || req.path.startsWith('/fonts/')) return;
    const meta = {
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration: duration + 'ms',
      ip: req.ip,
      playbackAttemptId: /^[A-Za-z0-9_-]{1,64}$/.test(String(req.query.attempt || ''))
        ? String(req.query.attempt) : undefined,
    };
    if (res.statusCode >= 500) {
      logger.error('request failed', meta);
    } else if (res.statusCode >= 400) {
      logger.warn('client error', meta);
    } else if (duration > 5000) {
      logger.warn('slow request', meta);
    }
    // Don't log normal 200s in production (too noisy) — only in dev
    else if (!runtimeConfig.environment.production) {
      logger.debug('request', meta);
    }
  });
  next();
});

// Privacy & security headers — block all external resource loading
app.use((_req, res, next) => {
  const cspNonce = randomBytes(18).toString('base64');
  res.locals.cspNonce = cspNonce;
  res.set({
    'Content-Security-Policy': `default-src 'self'; script-src 'self' 'nonce-${cspNonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; frame-src 'none'; object-src 'none'`,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-DNS-Prefetch-Control': 'off',
    'X-Frame-Options': 'DENY'
  });
  next();
});

app.set('view engine', 'ejs');
app.set('views', sourcePath('views'));
app.locals.runtimeAssetUrl = runtimeAssetUrl;
app.locals.formatStatCount = formatStatCount;
app.locals.formatRelativeTime = formatRelativeTime;

// Avoid 404 noise from browser favicon requests
app.get('/favicon.ico', (_req, res) => res.status(204).end());
app.get('/metrics', async (req, res) => {
  if (!isMetricsRequestAuthorized(req)) return res.status(404).end();
  res.set('Cache-Control', 'no-store');
  await collectRedisMetrics();
  res.type('text/plain; version=0.0.4; charset=utf-8').send(await collectPerformanceMetrics());
});

// Stream routes mounted early — skip compression, session, JSON parsing for max throughput.
// Fixture media is selected inside this same router so tests exercise the
// production authorization, routing, range, and response-header boundaries.
const { default: streamRouter } = await import('./routes/stream/index.js');
app.use('/api/stream', streamRouter);
const { default: shareMediaRouter } = await import('./routes/share-media.js');
app.use('/share', shareMediaRouter);

const publicDirectory = sourcePath('public');
const precompressedPublicAssets = new Set([
  'app.js',
  'live-chat-worker.js',
  'idb-helpers.js',
  'player-runtime-registry.js',
  'playback-session.js',
  'player-runtime.js',
  'player-recovery-coordinator.js',
  'player-abr-controller.js',
  'sw-media-policy.js',
  'native-player-engine.js',
  'native-player-engine.min.js',
  'player-telemetry.js',
  'player-telemetry.min.js',
  'player-page.js',
  'player-page.min.js',
  'style.css',
]);
const availablePrecompressedAssets = new Map<string, Map<string, string>>();
for (const runtimeAsset of precompressedPublicAssets) {
  const variants = new Map<string, string>();
  const sourcePath = path.join(publicDirectory, runtimeAsset);
  const sourceContents = fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath) : null;
  const brotliPath = path.join(publicDirectory, runtimeAsset + '.br');
  const gzipPath = path.join(publicDirectory, runtimeAsset + '.gz');
  const registerVariant = (encoding: 'br' | 'gzip', variantPath: string) => {
    if (!sourceContents || !fs.existsSync(variantPath)) return;
    try {
      const compressed = fs.readFileSync(variantPath);
      const decompressed = encoding === 'br' ? brotliDecompressSync(compressed) : gunzipSync(compressed);
      if (decompressed.equals(sourceContents)) {
        variants.set(encoding, variantPath);
      } else {
        console.warn(`[assets] ignoring stale ${path.basename(variantPath)}; rebuild runtime assets`);
      }
    } catch (error) {
      console.warn(`[assets] ignoring unreadable ${path.basename(variantPath)}:`, (error as Error).message);
    }
  };
  registerVariant('br', brotliPath);
  registerVariant('gzip', gzipPath);
  if (variants.size > 0) availablePrecompressedAssets.set(runtimeAsset, variants);
}

const verifiedAddressedAssets = new Map<string, boolean>();
function verifyAddressedAsset(assetPath: string, requestedVersion: string) {
  const cacheKey = `${assetPath}:${requestedVersion}`;
  const cached = verifiedAddressedAssets.get(cacheKey);
  if (cached !== undefined) return cached;
  let verified = false;
  try {
    const contents = fs.readFileSync(assetPath);
    verified = createHash('sha256').update(contents).digest('hex').slice(0, 16) === requestedVersion;
  } catch {
    verified = false;
  }
  verifiedAddressedAssets.set(cacheKey, verified);
  return verified;
}

function setPublicAssetCacheHeaders(res: express.Response, runtimeAsset: string, requestUrl: string) {
  if (/^\/assets\/[a-f0-9]{16}\//.test(requestUrl)
    || /[?&]v=[A-Za-z0-9_-]+(?:&|$)/.test(requestUrl)) {
    // Versioned runtime URLs are deployment-atomic and safe to reuse across
    // full watch navigations without an extra validation round trip.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (runtimeAsset === 'style.css') {
    res.setHeader('Cache-Control', 'public, max-age=86400');
  } else {
    res.setHeader('Cache-Control', 'no-cache');
  }
}

// Runtime documents reference immutable, content-addressed paths. Retained
// revisions live under public/assets so a browser that loaded the previous
// document can finish loading its matching runtime during a rolling release.
// Validate the base bytes once per process before trusting the build-produced
// compressed siblings.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const match = req.path.match(/^\/assets\/([a-f0-9]{16})\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
  if (!match) return next();
  const [, requestedVersion, runtimeAsset] = match;
  const addressedPath = path.join(publicDirectory, 'assets', requestedVersion, runtimeAsset);
  if (!fs.existsSync(addressedPath) || !fs.statSync(addressedPath).isFile()
    || !verifyAddressedAsset(addressedPath, requestedVersion)) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Runtime-Asset-Generation', 'unavailable');
    return res.status(404).end('Runtime asset generation unavailable');
  }
  const acceptedEncoding = String(req.headers['accept-encoding'] || '');
  const variants = new Map<string, string>();
  if (fs.existsSync(`${addressedPath}.br`)) variants.set('br', `${addressedPath}.br`);
  if (fs.existsSync(`${addressedPath}.gz`)) variants.set('gzip', `${addressedPath}.gz`);
  const encoding = acceptedEncoding.includes('br') && variants.has('br')
    ? 'br'
    : acceptedEncoding.includes('gzip') && variants.has('gzip') ? 'gzip' : '';
  res.type(runtimeAsset);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('X-Runtime-Asset-Generation', requestedVersion);
  if (encoding) {
    res.setHeader('Content-Encoding', encoding);
    res.vary('Accept-Encoding');
  }
  return res.sendFile(encoding ? variants.get(encoding)! : addressedPath, (err) => {
    if (err && !res.headersSent) next(err);
  });
});

// A content-addressed URL must never return bytes from a different generation.
// Besides poisoning an immutable browser cache, doing so can combine an older
// watch document with a newer page adapter or media engine. Redirect stale
// generation URLs to the canonical current asset before either the compressed
// or ordinary static-file path handles the request.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const runtimeAsset = path.posix.basename(req.path);
  if (req.path !== `/${runtimeAsset}` || !precompressedPublicAssets.has(runtimeAsset)) return next();
  const requestedVersion = typeof req.query.v === 'string' ? req.query.v : '';
  if (!requestedVersion) return next();
  const currentVersion = runtimeAssetVersion(runtimeAsset);
  if (requestedVersion === currentVersion) return next();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Runtime-Asset-Generation', 'stale');
  return res.redirect(307, runtimeAssetUrl(runtimeAsset));
});

// Serve build-time Brotli/gzip files without spending event-loop time
// recompressing large player bundles on each worker.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const runtimeAsset = path.posix.basename(req.path);
  if (req.path !== `/${runtimeAsset}` || !precompressedPublicAssets.has(runtimeAsset)) return next();
  const acceptedEncoding = String(req.headers['accept-encoding'] || '');
  const variants = availablePrecompressedAssets.get(runtimeAsset);
  const encoding = acceptedEncoding.includes('br') && variants?.has('br')
    ? 'br'
    : acceptedEncoding.includes('gzip') && variants?.has('gzip') ? 'gzip' : '';
  if (!encoding) return next();
  const selectedPath = variants!.get(encoding)!;
  res.type(runtimeAsset);
  res.setHeader('Content-Encoding', encoding);
  res.vary('Accept-Encoding');
  setPublicAssetCacheHeaders(res, runtimeAsset, req.originalUrl);
  return res.sendFile(selectedPath, (err) => {
    if (err && !res.headersSent) next(err);
  });
});

app.use(compression({
  level: 6,
  threshold: 1024,
  filter: (req, res) => {
    if (req.path.includes('/api/stream/')) return false;
    return compression.filter(req, res);
  }
}));
app.use(express.json());

app.post('/api/player-events', (req, res) => {
  const rawEvents = Array.isArray(req.body?.events) ? req.body.events : [];
  const events = rawEvents.slice(0, 20).map((event) => sanitizePlayerEvent(event)).filter(Boolean);
  if (!events.length) return res.status(400).json({ error: 'events required' });
  const diagnosticEvents = events.filter((event) => PLAYER_DIAGNOSTIC_EVENT_TYPES.has(event!.type));
  for (const event of events) {
    const provider = PLAYER_METRIC_PROVIDERS.has(event!.provider) ? event!.provider : 'other';
    incrementMetric('player_events_total', { type: event!.type, provider });
    if (event!.type === 'first-frame' && event!.videoStartupMs > 0) {
      observeMetric('player_video_startup_ms', event!.videoStartupMs, { provider });
    }
  }
  incrementMetric('player_telemetry_batches_total', {
    diagnostic: diagnosticEvents.length ? 'true' : 'false',
  });
  if (diagnosticEvents.length || Math.random() < PLAYER_EVENT_LOG_SAMPLE_RATE) {
    logger.info('player event batch', {
      count: events.length,
      eventTypes: events.map((event) => event!.type),
      diagnostics: diagnosticEvents.slice(0, 3),
      ip: req.ip,
    });
  }
  res.json({ ok: true });
});

app.use(express.static(publicDirectory, {
  maxAge: '1d',
  setHeaders(res, filePath) {
    const runtimeAsset = path.basename(filePath);
    if (runtimeAsset === 'sw.js'
      || runtimeAsset === 'app.js'
      || runtimeAsset === 'live-chat-worker.js'
      || runtimeAsset === 'native-player-engine.js'
      || runtimeAsset === 'native-player-engine.min.js'
      || runtimeAsset === 'player-telemetry.js'
      || runtimeAsset === 'player-telemetry.min.js'
      || runtimeAsset === 'player-page.js'
      || runtimeAsset === 'player-page.min.js'
      || runtimeAsset === 'embed-player.js'
      || runtimeAsset === 'embed-player.css'
      || runtimeAsset === 'idb-helpers.js'
      || runtimeAsset === 'player-runtime-registry.js'
      || runtimeAsset === 'playback-session.js'
      || runtimeAsset === 'player-runtime.js'
      || runtimeAsset === 'player-recovery-coordinator.js'
      || runtimeAsset === 'player-abr-controller.js'
      || runtimeAsset === 'sw-register.js'
      || runtimeAsset === 'style.css') {
      setPublicAssetCacheHeaders(res, runtimeAsset, res.req?.originalUrl || '');
    }
  },
}));
const dataDir = projectPath('data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

// Session store — Redis when REDIS_URL is set, SQLite otherwise. Player fixture
// mode uses the default in-memory session store so tests remain process-isolated.
let sessionStore;
let sqliteSessionDatabase: { close(): Promise<void> } | null = null;
let sessionBackend: 'memory' | 'redis' | 'sqlite' = 'memory';
const sharedRedisReady = !fixtureMode && (runtimeConfig.redis.coordinationUrl || runtimeConfig.redis.cacheUrl)
  ? await initRedis()
  : false;
if (sharedRedisReady && hasRedis()) {
  try {
    const { RedisStore } = await import('connect-redis');
    const redisClient = getRedisClient();
    sessionStore = new RedisStore({ client: redisClient, prefix: 'sess:' });
    sessionBackend = 'redis';
    setMetricGauge('session_store_ready', 1, { backend: 'redis' });
    console.log('[session] Using Redis store');
  } catch (err: unknown) {
    incrementMetric('session_store_fallbacks_total', { from: 'redis', to: 'sqlite' });
    console.warn('[session] Redis store failed, falling back to SQLite:', (err as Error).message);
  }
}
if (!fixtureMode && !sessionStore) {
  const clusteredWorkers = runtimeConfig.cluster.workerCount;
  if (clusteredWorkers > 1 && !runtimeConfig.session.allowClusteredSqlite) {
    throw new Error(
      'Redis session storage is required when CLUSTER_WORKER_COUNT > 1. ' +
      'Restore REDIS_URL or explicitly set ALLOW_CLUSTERED_SQLITE_SESSIONS=1 for a non-production override.',
    );
  }
  const { SQLiteWorkerSessionStore } = await import('./lib/sqlite-session-store.js');
  const sessionDb = new SQLiteWorkerSessionStore(path.join(dataDir, 'sessions.db'));
  await sessionDb.ready;
  sqliteSessionDatabase = sessionDb;
  sessionStore = sessionDb;
  sessionBackend = 'sqlite';
  setMetricGauge('session_store_ready', 1, { backend: 'sqlite' });
}

app.use(session({
  ...(sessionStore ? { store: sessionStore } : {}),
  ...(cloudflareTunnelProfile ? { name: '__Host-my-youtube-session', proxy: true } : {}),
  secret: runtimeConfig.session.secret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
    secure: cloudflareTunnelProfile,
    path: '/',
  }
}));
app.use(bindCloudflareAccessSession());

// Authenticated documents embed user-owned state. Browser and intermediary
// caches must not retain those responses across an identity transition; the
// service worker separately persists only sanitized, device-local offline
// documents.
app.use((req, res, next) => {
  const acceptsHtml = String(req.headers.accept || '').includes('text/html');
  if (req.session.userId && (req.method === 'GET' || req.method === 'HEAD') && acceptsHtml) {
    res.set('Cache-Control', 'private, no-store');
  }
  next();
});


// Streaming HTML helpers — flush shell (head+nav) before data is ready. Once
// the shell is visible, every response retains a bounded terminal path so a
// stalled data source cannot leave the browser's document request open.
app.use(createStreamingHtmlMiddleware());

// Offline fallback page — no auth needed (SW caches this for offline use)
app.get('/offline', (_req, res) => {
  void res.flushShell({ activeTab: null }).then(() => {
    res.end('<div class="offline-message"><h2>You are offline</h2><p>Connect to the internet to browse videos.</p><p><a href="/downloads">View your downloads</a></p></div></main><script src="/app.js"></script>\n</body>\n</html>');
  });
});

if (db._ready !== undefined) await db._ready;
if (runtimeConfig.environment.production
  && runtimeConfig.database.skipMigrations
  && !await db.hasSchemaMigration(currentServingSchemaVersion)) {
  throw new Error(`Database schema is not ready for this release: ${currentServingSchemaVersion}`);
}
startDatabaseMaintenance(db);
if (!fixtureMode && (runtimeConfig.cluster.workerCount === 1 || runtimeConfig.cluster.workerSlot === 0)) {
  scheduleStaleDownloadPartCleanup();
  scheduleDownloadStorageReconciliation();
}

if (fixtureMode) {
  let playerPerformanceFixture: string | undefined;
  const getPlayerPerformanceFixture = () => {
    playerPerformanceFixture ??= fs.readFileSync(
      sourcePath('tests/fixtures/player-performance.html'),
      'utf8',
    );
    return playerPerformanceFixture;
  };
  app.get('/__player-benchmark/mux-player.js', (_req, res) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Type': 'text/javascript; charset=utf-8',
    });
    res.sendFile(sourcePath('node_modules/@mux/mux-player/dist/mux-player.js'));
  });
  app.get('/__player-benchmark', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    const nonce = String(res.locals.cspNonce || '');
    res.type('html').send(getPlayerPerformanceFixture().replace(
      /<script(?![^>]*\bsrc=)/gi,
      `<script nonce="${nonce}"`,
    ));
  });
  app.get('/auth/login', (_req, res) => res.status(200).send('<!doctype html><title>Fixture Login</title><form method="post" action="/auth/free"></form>'));
  app.post('/auth/free', (req, res) => {
    req.session.userId = 'fixture-user';
    res.redirect('/');
  });
  app.get('/', (_req, res) => res.status(200).send('<!doctype html><title>Fixture Home</title>'));
  app.get('/api/live-chat/PLAYERTEST1/stream', (req, res) => {
    res.status(200).set({
      'Cache-Control': 'no-cache, no-transform',
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const connectionId = `${process.pid}-${Date.now()}`;
    let sequence = 0;
    const publish = () => {
      sequence++;
      const base = (sequence - 1) * 20;
      const messages = Array.from({ length: 20 }, (_, index) => {
        const number = base + index;
        const paid = number % 25 === 0;
        const membership = !paid && number % 40 === 0;
        const message = `Fixture chat message ${number} 👍`;
        return {
          id: `fixture-${connectionId}-${number}`,
          type: paid ? 'paid' : (membership ? 'membership' : 'message'),
          author: `Viewer ${number % 80}`,
          authorChannelId: `UCfixture${number % 80}`,
          authorImage: '',
          authorBadges: number % 10 === 0
            ? [{ label: number % 30 === 0 ? 'Moderator' : 'Member', type: number % 30 === 0 ? 'moderator' : 'member', imageUrl: '' }]
            : [],
          message,
          messageRuns: [{ type: 'text', text: message }],
          amount: paid ? '$5.00' : '',
          timestamp: new Date().toISOString(),
          timestampText: '',
          offsetMs: null,
          colors: paid ? { headerBackground: '#1565c0', bodyBackground: '#e3f2fd' } : {},
        };
      });
      res.write(`event: page\ndata: ${JSON.stringify({
        mode: 'live',
        status: 'active',
        continuation: 'fixture-live',
        sequence,
        timeoutMs: 1000,
        removedIds: [],
        messages,
      })}\n\n`);
      res.flush?.();
    };
    publish();
    const timer = setInterval(publish, 500);
    timer.unref?.();
    req.once('close', () => clearInterval(timer));
  });
  app.get('/watch', (req, res) => {
    const fixtureQuality = String(req.query.fixtureQuality || '');
    const fixtureLiveKey = String(req.query.fixtureLiveKey || 'default').slice(0, 120);
    const nonce = String(res.locals.cspNonce || '');
    const fixtureSource = fixtureQuality === '1080'
      ? `/api/stream/PLAYERTEST1/dash.mpd?fixtureLive=quality1080&fixtureLiveKey=${encodeURIComponent(fixtureLiveKey)}`
      : '/api/stream/PLAYERTEST1/dash.mpd';
    res.status(200).send(`<!doctype html>
<html>
<head><title>Fixture Watch</title><link rel="stylesheet" href="/style.css"><style>.container{max-width:2400px}</style></head>
<body>
<main class="container">
<div id="player-media-row" class="player-media-row chat-visible">
<div id="player-container" class="player-embed"><video id="player" class="player-video"></video></div>
<section id="player-live-chat" class="player-live-chat" data-video-id="PLAYERTEST1" data-mode="live" data-transport="stream">
<div class="player-live-chat-header"><h2>Live chat</h2><span class="player-live-chat-status"></span></div>
<div class="player-live-chat-list"></div>
</section>
</div>
</main>
<script src="/player-abr-controller.js?v=1"></script>
<script src="/native-player-engine.min.js?v=21"></script>
<script src="/player-telemetry.min.js?v=21"></script>
<script src="/app.js?v=21"></script>
<script nonce="${nonce}">
// Static watch-shell contract exercised by the browser guard. Keep it parsed
// but do not execute it; the functional fixture player is initialized below.
if (false) {
var playerDrmServers = {};
player.configure({ drm: { servers: playerDrmServers } });
player.beginSeek();
player.commitSeek();
player.endSeek();
if (player.seekToLiveEdge) player.seekToLiveEdge();
player.getStats ? player.getStats() : null;
typeof stats.atLiveEdge === 'boolean';
stats.liveLatency;
function playerSeekTo(target, opts) {}
window._playerSeekTo = playerSeekTo;
setMediaSessionAction('seekbackward', function () { playerSeekTo(Math.max(0, (engine.recovering ? engine.lastGoodTime : video.currentTime) - 5)); });
setMediaSessionAction('seekforward', function () { playerSeekTo(Math.min(video.duration || Infinity, (engine.recovering ? engine.lastGoodTime : video.currentTime) + 5)); });
setMediaSessionAction('seekto', function (d) { if (d.seekTime != null) playerSeekTo(d.seekTime); });
playerSeekTo(dur * pct);
playerSeekTo(chapters[idx].start_time);
playerSeekTo(parseFloat(link.dataset.time));
if (player.setPlaybackRate) player.setPlaybackRate(rate);
if (player.setPlaybackRate) player.setPlaybackRate(savedSpeed);
player.getPlaybackRate ? player.getPlaybackRate() : video.playbackRate;
localStorage.getItem('player-speed');
var previewSource = 'none';
setPlayerGlobal('_seekPreviewSource', previewSource);
tooltip.dataset.previewSource = previewSource;
function requestIFramePreview(time) {
  return fetch('/api/stream/' + videoId + '/iframe').then(function () {
    return player.getIFramePreview(time).then(function (preview) {
      setPreviewSource(lastIframePreview ? 'iframe' : 'none');
      setPreviewSource('storyboard');
      tooltip.dataset.previewUrl = preview.url || '';
    });
  });
}
function runPlayerCleanupTasks() {}
function stopDetailsRefresh() {
  if (window._detailsSource) window._detailsSource.close();
}
window._cleanupPlayer = function () { stopDetailsRefresh(); };
stopDetailsRefresh();
runPlayerCleanupTasks();
}
var video = document.getElementById('player');
var engine = new PlayerEngine(video, { videoId: 'PLAYERTEST1', streamToken: '' });
var player = engine.getPlayer();
window._player = player;
window._playerEngine = engine;
engine.init()
  .then(function () { return engine.load(${JSON.stringify(fixtureSource)}); })
  .then(function () { return video.play(); })
  .catch(function (error) { console.error('[fixture-watch]', error); });
</script>
</body>
</html>`);
  });
} else {
  const [
    { default: authRouter },
    { default: todayRouter },
    { default: activityRouter },
    { default: subscriptionsRouter },
    { default: channelRouter, channelHandleRouter },
    { default: embedRouter, oembedRoute, publicWatchRoute },
    { default: playerRouter, redirectPathVideoId },
    { default: playlistRouter },
    { default: tagsRouter },
    { default: commentsRouter },
    { default: liveChatRouter },
    { default: subscriptionsApiRouter },
    { default: cookiesRouter },
    { default: downloadsRouter },
    { default: exploreRouter },
    { default: dismissalsRouter },
    { default: boostsRouter },
    { default: mutesRouter },
    { default: exploreEventsRouter },
    { default: legacyQueueRouter },
    { default: ratingsRouter },
    { default: topicFiltersRouter },
    { default: eventsRouter },
    { default: sponsorBlockRouter },
  ] = await Promise.all([
    import('./auth.js'),
    import('./routes/today.js'),
    import('./routes/activity.js'),
    import('./routes/subscriptions.js'),
    import('./routes/channel.js'),
    import('./routes/embed.js'),
    import('./routes/player.js'),
    import('./routes/playlists.js'),
    import('./routes/tags.js'),
    import('./routes/comments.js'),
    import('./routes/live-chat.js'),
    import('./routes/subscriptions-api.js'),
    import('./routes/cookies.js'),
    import('./routes/downloads.js'),
    import('./routes/explore.js'),
    import('./routes/dismissals.js'),
    import('./routes/boosts.js'),
    import('./routes/mutes.js'),
    import('./routes/explore-events.js'),
    import('./routes/queue.js'),
    import('./routes/ratings.js'),
    import('./routes/topic-filters.js'),
    import('./routes/events.js'),
    import('./routes/sponsorblock.js'),
  ]);

  // Mount route modules
  app.use('/downloads', downloadsRouter);
  app.use('/auth', authRouter);
  app.use('/', todayRouter);
  app.use('/activity', activityRouter);
  app.use('/explore', exploreRouter);
  app.use('/subscriptions', subscriptionsRouter);
  app.use('/', channelHandleRouter);
  app.get('/watch', publicWatchRoute);
  app.get('/oembed', oembedRoute);
  app.use('/embed', embedRouter);
  app.use('/channel', channelRouter);
  app.use('/watch', playerRouter);
  // YouTube /live/:videoId share links → /watch?v=videoId
  app.get('/live/:videoId', redirectPathVideoId);
  app.use('/playlist', playlistRouter);
  app.use('/playlists', playlistRouter);
  app.use('/api/tags', tagsRouter);
  app.use('/api/comments', commentsRouter);
  app.use('/api/live-chat', liveChatRouter);
  app.use('/api/subscriptions', subscriptionsApiRouter);
  app.use('/api/cookies', cookiesRouter);
  app.use('/api/dismissals', dismissalsRouter);
  app.use('/api/boosts', boostsRouter);
  app.use('/api/mutes', mutesRouter);
  app.use('/api/explore-events', exploreEventsRouter);
  app.use('/api/ratings', ratingsRouter);
  app.use('/api/topic-filters', topicFiltersRouter);
  app.use('/api/events', eventsRouter);
  app.use('/api/sponsorblock', sponsorBlockRouter);
  app.use('/queue', legacyQueueRouter);
}

// Initialize optional infrastructure before accepting traffic. Each initializer
// has a short readiness deadline and falls back locally, so cold requests never
// inherit a half-connected Redis/BullMQ client.
import { closeQueue, hasQueue, initQueue } from './lib/extraction-queue.js';
import { closeRssRefreshQueue, hasRssRefreshQueue, initRssRefreshQueue } from './lib/rss-refresh-queue.js';
import { closeDownloadQueue, hasDownloadQueue, initDownloadQueue } from './lib/download-queue.js';
import {
  closePlaylistRefreshQueue,
  hasPlaylistRefreshQueue,
  initPlaylistRefreshQueue,
} from './lib/playlist-refresh-queue.js';
await Promise.all([
  initQueue(),
  initRssRefreshQueue(),
  initDownloadQueue(),
  initPlaylistRefreshQueue(),
]);

// Watch time — save/restore position for continue watching
app.post('/api/watch-time/:videoId', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not logged in' });
  if (!db) return res.json({ ok: true });
  const { videoId } = req.params;
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });
  const { position, duration, revision } = req.body;
  if (typeof position !== 'number' || typeof duration !== 'number'
    || !Number.isFinite(position) || !Number.isFinite(duration)
    || position < 0 || duration < 0) return res.status(400).json({ error: 'Invalid data' });
  // Completion changes recommendation eligibility. Every update is committed
  // before acknowledging it; the revision compare in the database prevents a
  // delayed request on another worker from replacing newer state.
  const storedPosition = duration > 0 && (position / duration > 0.9 || duration - position < 30)
    ? 0
    : position;
  const storedRevision = await persistWatchTime(
    db,
    req.session.userId,
    videoId,
    storedPosition,
    duration,
    revision,
  );
  incrementMetric('watch_time_writes_total', { result: 'stored' });
  res.json({ ok: true, revision: storedRevision });
});

app.post('/api/watch-times', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not logged in' });
  if (!db) return res.json({});
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.json({});
  const videoIds = ids.slice(0, 50).filter(id => /^[A-Za-z0-9_-]{11}$/.test(id));
  if (!videoIds.length) return res.json({});
  const result = await db.getWatchTimes(req.session.userId, videoIds);
  res.json(result);
});

app.get('/api/watch-time/:videoId', async (req, res) => {
  if (!req.session.userId) return res.json({ position: 0 });
  if (!db) return res.json({ position: 0 });
  const { videoId } = req.params;
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.json({ position: 0 });
  const wt = await db.getWatchTime(req.session.userId, videoId);
  res.json({ position: wt ? wt.last_position : 0, duration: wt ? wt.duration : 0 });
});

const PLAYER_EVENT_TYPES = new Set([
  'audio-switch', 'capability-skip', 'caption-switch', 'drm-ready', 'fatal-error',
  'first-frame', 'gap-jump', 'load-start', 'loaded', 'manifest-refresh',
  'media-fetch-complete', 'native-unsupported', 'playback-rate-change',
  'playback-started', 'quality-switch', 'rebuffer-end', 'rebuffer-start',
  'recovery', 'request-cancel', 'scheduler-backpressure', 'scheduler-drain',
  'recovery-exhausted', 'source-failover',
  'seek-buffer-ready', 'seek-complete', 'server-down', 'server-up',
  'stall-report', 'startup-buffer-ready', 'startup-buffer-timeout',
  'startup-load-timeout', 'unload-summary', 'video-error',
]);
const PLAYER_DIAGNOSTIC_EVENT_TYPES = new Set([
  'fatal-error', 'native-unsupported', 'recovery', 'recovery-exhausted',
  'server-down', 'source-failover', 'startup-buffer-timeout',
  'startup-load-timeout', 'video-error',
]);
const PLAYER_METRIC_PROVIDERS = new Set(['', 'native-dash', 'native-hls', 'native-url']);
const PLAYER_EVENT_LOG_SAMPLE_RATE = runtimeConfig.telemetry.playerEventLogSampleRate;

function sanitizePlayerEvent(event: unknown) {
  if (!event || typeof event !== 'object') return null;
  const src = event as Record<string, unknown>;
  const videoId = typeof src.videoId === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(src.videoId) ? src.videoId : '';
  const rawType = clampText(src.type, 40);
  if (!rawType) return null;
  const type = PLAYER_EVENT_TYPES.has(rawType) ? rawType : 'other';
  return {
    type,
    videoId,
    attemptId: typeof src.attemptId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(src.attemptId)
      ? src.attemptId : '',
    phase: clampText(src.phase, 40),
    loadGeneration: clampNumber(src.loadGeneration, 0, 10_000),
    sourceGeneration: clampNumber(src.sourceGeneration, 0, 100),
    provider: clampText(src.provider, 40),
    mode: clampText(src.mode, 30),
    fallbackReason: clampText(src.fallbackReason, 120),
    transmuxerProvider: clampText(src.transmuxerProvider, 40),
    transmuxedSegmentCount: clampNumber(src.transmuxedSegmentCount, 0, 10_000),
    lastError: clampText(src.lastError, 120),
    lastHttpStatus: clampNumber(src.lastHttpStatus, 0, 599),
    activeHeight: clampNumber(src.activeHeight, 0, 4320),
    bandwidthEstimate: clampNumber(src.bandwidthEstimate, 0, 1_000_000_000),
    bufferAhead: clampNumber(src.bufferAhead, 0, 600),
    rebufferCount: clampNumber(src.rebufferCount, 0, 10_000),
    rebufferDuration: clampNumber(src.rebufferDuration, 0, 86_400),
    recoveryCount: clampNumber(src.recoveryCount, 0, 10_000),
    recoveryState: clampText(src.recoveryState, 40),
    sourceFailoverAttempts: clampNumber(src.sourceFailoverAttempts, 0, 100),
    providerRepairAttempts: clampNumber(src.providerRepairAttempts, 0, 10_000),
    recoveryExhaustedCount: clampNumber(src.recoveryExhaustedCount, 0, 10_000),
    failedSources: clampText(src.failedSources, 80),
    mediaFetchRetryCount: clampNumber(src.mediaFetchRetryCount, 0, 10_000),
    mediaUrlRefreshCount: clampNumber(src.mediaUrlRefreshCount, 0, 10_000),
    networkTimeoutCount: clampNumber(src.networkTimeoutCount, 0, 10_000),
    lastRecoveryReason: clampText(src.lastRecoveryReason, 120),
    manifestRefreshReason: clampText(src.manifestRefreshReason, 80),
    droppedFrames: clampNumber(src.droppedFrames, 0, 10_000_000),
    totalFrames: clampNumber(src.totalFrames, 0, 10_000_000),
    startupMs: clampNumber(src.startupMs, 0, 300_000),
    firstFrameMs: clampNumber(src.firstFrameMs, 0, 300_000),
    videoStartupMs: clampNumber(src.videoStartupMs, 0, 300_000),
    playToPlayingMs: clampNumber(src.playToPlayingMs, 0, 300_000),
    pageToFirstFrameMs: clampNumber(src.pageToFirstFrameMs, 0, 300_000),
    startupBufferMs: clampNumber(src.startupBufferMs, 0, 300_000),
    seekLatencyMs: clampNumber(src.seekLatencyMs, 0, 300_000),
    at: clampNumber(src.at, 0, 86_400),
    ts: clampNumber(src.ts, 0, Number.MAX_SAFE_INTEGER),
  };
}

function clampText(value: unknown, max: number) {
  if (typeof value !== 'string') return '';
  return value.slice(0, max);
}

function clampNumber(value: unknown, min: number, max: number) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, n));
}

// Health check endpoints
app.get('/health', async (_req, res) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
  const checks: Record<string, any> = {};

  try {
    await db.getDuration('__healthcheck__');
    checks.database = { status: 'ok', backend: runtimeConfig.database.url ? 'postgresql' : 'sqlite' };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
  } catch (err: any) {
    checks.database = { status: 'error', error: err.message };
  }

  // Redis
  if (hasRedis()) {
    try {
      await getRedisClient().ping();
      checks.redis = { status: 'ok' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
    } catch (err: any) {
      checks.redis = { status: 'error', error: err.message };
    }
  } else if (runtimeConfig.redis.coordinationUrl) {
    checks.redis = {
      status: sessionBackend === 'redis' ? 'error' : 'degraded',
      requiredFor: sessionBackend === 'redis' ? ['sessions'] : [],
    };
  } else {
    checks.redis = { status: 'not_configured' };
  }

  if (hasCacheRedis()) {
    try {
      await getCacheRedisClient().ping();
      checks.cacheRedis = { status: 'ok', dedicated: getCacheRedisClient() !== getRedisClient() };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
    } catch (err: any) {
      checks.cacheRedis = { status: 'error', error: err.message };
    }
  } else if (runtimeConfig.redis.cacheUrl) {
    checks.cacheRedis = { status: 'degraded' };
  } else {
    checks.cacheRedis = { status: 'not_configured' };
  }

  // Extraction queue
  const queueConfigured = Boolean(runtimeConfig.redis.queueUrl);
  const [extractionWorkers, downloadWorkers, rssWorkers, playlistWorkers] = queueConfigured
    ? await Promise.all([
      readWorkerHeartbeat('extraction').catch(() => ({ reachable: false, workers: 0, identities: [] })),
      readWorkerHeartbeat('downloads').catch(() => ({ reachable: false, workers: 0, identities: [] })),
      runtimeConfig.workers.rssRefreshEnabled
        ? readWorkerHeartbeat('rss-refresh').catch(() => ({ reachable: false, workers: 0, identities: [] }))
        : Promise.resolve({ reachable: true, workers: 0, identities: [] }),
      runtimeConfig.workers.playlistRefreshEnabled
        ? readWorkerHeartbeat('playlist-refresh').catch(() => ({ reachable: false, workers: 0, identities: [] }))
        : Promise.resolve({ reachable: true, workers: 0, identities: [] }),
    ])
    : [null, null, null, null];
  const webStorageIdentity = await ensureDownloadStorageIdentity().catch(() => '');
  const downloadStorageMatches = Boolean(
    webStorageIdentity
    && downloadWorkers?.identities.includes(webStorageIdentity),
  );
  checks.extractionQueue = {
    status: !queueConfigured ? 'not_configured'
      : hasQueue() && extractionWorkers?.workers ? 'ok' : 'degraded',
    producersReady: hasQueue(),
    consumers: extractionWorkers?.workers || 0,
  };
  checks.rssRefreshQueue = {
    status: !queueConfigured || !runtimeConfig.workers.rssRefreshEnabled ? 'not_configured'
      : hasRssRefreshQueue() && rssWorkers?.workers ? 'ok' : 'degraded',
    producersReady: hasRssRefreshQueue(),
    consumers: rssWorkers?.workers || 0,
  };
  checks.playlistRefreshQueue = {
    status: !queueConfigured || !runtimeConfig.workers.playlistRefreshEnabled ? 'not_configured'
      : hasPlaylistRefreshQueue() && playlistWorkers?.workers ? 'ok' : 'degraded',
    producersReady: hasPlaylistRefreshQueue(),
    consumers: playlistWorkers?.workers || 0,
  };
  checks.downloadQueue = {
    status: !queueConfigured ? 'not_configured'
      : hasDownloadQueue() && downloadWorkers?.workers && downloadStorageMatches ? 'ok' : 'degraded',
    producersReady: hasDownloadQueue(),
    consumers: downloadWorkers?.workers || 0,
    sharedStorage: downloadStorageMatches,
  };
  checks.session = {
    status: sessionBackend !== 'redis' || hasRedis() ? 'ok' : 'error',
    backend: sessionBackend,
  };

  // Memory
  const mem = process.memoryUsage();
  checks.memory = {
    rss: Math.round(mem.rss / 1048576) + 'MB',
    heapUsed: Math.round(mem.heapUsed / 1048576) + 'MB',
    heapTotal: Math.round(mem.heapTotal / 1048576) + 'MB',
  };

  // Uptime
  checks.uptime = Math.round(process.uptime()) + 's';

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- health check aggregates heterogeneous data
  const allOk = Object.values(checks).every((c: any) => !c.status || c.status !== 'error');
  res.status(allOk ? 200 : 503).json(checks);
});

// Liveness probe (for Kubernetes/Docker) — just confirms process is alive
app.get('/health/live', (_req, res) => res.status(200).end('ok'));

// Readiness probe — confirms every dependency required by the selected
// topology. Optional queue/cache failures remain visible as degraded in
// /health without unnecessarily removing a useful single-process instance.
app.get('/health/ready', async (_req, res) => {
  const readiness: Record<string, {
    status: string;
    backend?: string;
    consumers?: number;
    sharedStorage?: boolean;
  }> = {};
  try {
    await db.getDuration('__healthcheck__');
    readiness.database = {
      status: 'ok',
      backend: runtimeConfig.database.url ? 'postgresql' : 'sqlite',
    };
  } catch {
    readiness.database = { status: 'error' };
  }
  readiness.session = {
    status: sessionBackend !== 'redis' || hasRedis() ? 'ok' : 'error',
    backend: sessionBackend,
  };
  const requiredCapabilities = runtimeConfig.workers.requiredCapabilities;
  if (requiredCapabilities.length > 0) {
    const requiredWorkers = await Promise.all(requiredCapabilities.map(async capability => {
      const heartbeat = await readWorkerHeartbeat(capability).catch(() => ({
        reachable: false,
        workers: 0,
        identities: [] as string[],
      }));
      const producerReady = capability === 'extraction' ? hasQueue()
        : capability === 'downloads' ? hasDownloadQueue()
          : capability === 'rss-refresh' ? hasRssRefreshQueue()
            : hasPlaylistRefreshQueue();
      let sharedStorage = true;
      if (capability === 'downloads') {
        const identity = await ensureDownloadStorageIdentity().catch(() => '');
        sharedStorage = Boolean(identity && heartbeat.identities.includes(identity));
      }
      return {
        capability,
        status: producerReady && heartbeat.reachable && heartbeat.workers > 0 && sharedStorage
          ? 'ok'
          : 'error',
        consumers: heartbeat.workers,
        sharedStorage,
      };
    }));
    for (const worker of requiredWorkers) readiness[`worker:${worker.capability}`] = worker;
  }
  const ready = Object.values(readiness).every(check => check.status === 'ok');
  res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks: readiness });
});

const PORT = runtimeConfig.http.port;
const BIND_ADDRESS = runtimeConfig.http.bindAddress
  || (cloudflareTunnelProfile ? '127.0.0.1' : '0.0.0.0');
const server = app.listen(PORT, BIND_ADDRESS, () => logger.info('my-youtube running', {
  port: PORT,
  bindAddress: BIND_ADDRESS,
  deploymentProfile: cloudflareTunnelProfile ? 'cloudflare-tunnel' : 'default',
}));
import { attach, closeAll as closeAllWebSockets } from './lib/ws-status.js';
import { closeTaskEvents } from './lib/task-events.js';
import { closeLiveChatBrokers } from './lib/live-chat-broker.js';
import { closeVideoDetailsUpdates } from './lib/video-details-events.js';
import { closeVideoStatusUpdates } from './lib/video-status-events.js';
await attach(server);

// Graceful shutdown — stop admission, finish in-flight requests, flush durable
// user state, and close every infrastructure owner exactly once.
let shutdownPromise: Promise<void> | null = null;
function gracefulShutdown(signal: string) {
  if (shutdownPromise !== null) return shutdownPromise;
  logger.info('Shutting down gracefully', { signal });
  shutdownPromise = (async () => {
    stopDatabaseMaintenance();
    stopDownloadStorageMaintenance();
    closeAllWebSockets();
    closeVideoDetailsUpdates();
    closeVideoStatusUpdates();
    closeTaskEvents();
    const serverClosed = new Promise<void>((resolve, reject) => {
      // Calling close synchronously stops new admission before any dependency
      // teardown can yield and race with a newly accepted request.
      server.close(error => error ? reject(error) : resolve());
    });
    server.closeIdleConnections?.();
    await Promise.all([
      closeLiveChatBrokers(),
      closeWorkerHeartbeatClient(),
      serverClosed,
    ]);
    const { closeStreamInfrastructure } = await import('./routes/stream/shared.js');
    await Promise.allSettled([
      closeQueue(),
      closeRssRefreshQueue(),
      closeDownloadQueue(),
      closePlaylistRefreshQueue(),
      closeStreamInfrastructure(),
    ]);
    await Promise.allSettled([
      db.close?.(),
      closeRedis(),
    ]);
    await sqliteSessionDatabase?.close();
    sqliteSessionDatabase = null;
    logger.info('All connections closed, exiting');
  })();
  const timeout = setTimeout(() => {
    logger.error('Graceful shutdown deadline exceeded', { signal });
    server.closeAllConnections?.();
    process.exitCode = 1;
    process.exit();
  }, runtimeConfig.lifecycle.shutdownGraceMs);
  timeout.unref();
  void shutdownPromise.then(() => {
    clearTimeout(timeout);
    process.exitCode = 0;
    process.exit();
  }, error => {
    clearTimeout(timeout);
    logger.error('Graceful shutdown failed', {
      signal,
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
    process.exit();
  });
  return shutdownPromise;
}
process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
process.on('message', message => {
  if ((message as { type?: string })?.type === 'shutdown') void gracefulShutdown('cluster-shutdown');
});
