import type { Express } from 'express';
import { randomBytes } from 'node:crypto';
import { trustedProxyHops } from '../client-ip.js';
import { createCloudflareAccessBoundary } from '../cloudflare-access.js';
import logger from '../logger.js';
import { incrementMetric, performanceMetricsMiddleware } from '../performance-metrics.js';
import { runWithPlaybackTrace, sanitizePlaybackAttemptId } from '../playback-trace.js';
import { requestAdmission } from '../request-admission.js';
import { runtimeConfig } from '../runtime-config.js';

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

const installAndBootstrapPaths = new Set([
  '/sw.js',
  '/sw-register.js',
  '/offline',
  '/fonts/roboto.css',
  '/fonts/roboto-latin.woff2',
  '/manifest.json',
  '/favicon.svg',
  '/favicon-192.png',
  '/install/',
  '/apple-touch-icon.png',
  '/apple-touch-icon-precomposed.png',
  '/install/red/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/icon-monochrome-512.png',
  '/install/red/',
  '/install/tinted/',
  '/install/tinted/manifest.json',
  '/install/tinted/apple-touch-icon.png',
  '/install/tinted/icon-192.png',
  '/install/tinted/icon-512.png',
]);

function mountRequestMiddleware(app: Express, fixtureMode: boolean) {
  const proxyHops = trustedProxyHops();
  if (proxyHops > 0) app.set('trust proxy', proxyHops);
  app.use(performanceMetricsMiddleware);
  // Cloudflare Access is verified before every route, including early-mounted
  // media and static routes. Only the signed sharing surface is public.
  app.use(createCloudflareAccessBoundary());

  app.use(async (req, res, next) => {
    // Skip static assets and high-volume media bodies. Stream control-plane
    // requests continue through the ordinary bounded token bucket.
    if (req.path.startsWith('/public/') || req.path.startsWith('/vendor/') || req.path.startsWith('/assets/')) return next();
    if (isStreamDataPlanePath(req.path)) return next();
    if (req.path === '/health' || req.path.startsWith('/health/')) return next();
    // Keep the worker installable when watch and API requests exhaust the control bucket.
    if ((req.method === 'GET' || req.method === 'HEAD') && installAndBootstrapPaths.has(req.path)) return next();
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
}

export { mountRequestMiddleware };
