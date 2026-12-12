import express from 'express';
import { hasPublisherFeeds } from '../../lib/publisher-live.js';
import { servePublisherLive } from './publisher.js';
import { validateStreamToken } from '../../auth.js';
import { isPlayerFixtureVideo } from './player-fixture.js';
const router = express.Router();

// Batch endpoints (no :videoId param) must be mounted BEFORE the /:videoId
// param validator, otherwise Express matches "durations-live" as a videoId.
import { mountBatchRoutes } from './assets.js';
mountBatchRoutes(router);

// Validate :videoId params across all stream routes
router.param('videoId', (_req, res, next, value) => {
  if (!/^[A-Za-z0-9_-]{11}$/.test(value)) return res.status(400).end('Invalid video ID');
  next();
});

// Stream token auth — validates HMAC-signed token for all routes except
// prefetch, status, poster, and thumb (lightweight/public endpoints)
router.use('/:videoId', (req, res, next) => {
  if (isPlayerFixtureVideo(req.params.videoId)) return next();
  const suffix = req.path.split('/').pop();
  if (suffix === 'prefetch' || suffix === 'status' || suffix === 'poster' || suffix === 'thumb') return next();
  const token = req.query.token;
  if (!token || !validateStreamToken(req.params.videoId, token)) {
    return res.status(401).end();
  }
  next();
});

if (hasPublisherFeeds) router.use('/:videoId', servePublisherLive);

// Import sub-modules and mount routes
import { getCached } from './extraction.js';
import { buildMPD, hasCachedPlayback } from './mpd.js';
import { cleanupVideoDownloads } from './downloads.js';

// Prefetch endpoint — called early by the page to warm caches
// buildMPD deduplicates via mpdInflight, so no concurrency guard needed
router.get('/:videoId/prefetch', async (req, res) => {
  const { videoId } = req.params;
  res.status(204).end();
  if (!getCached(videoId) && !await hasCachedPlayback(videoId)
    && req.app.extractionRateCheck && !await req.app.extractionRateCheck(req.ip, videoId)) return;
  buildMPD(videoId, { priority: 'prefetch' }).catch(err => console.warn(`[prefetch ${videoId}]`, err.message));
});

// Mount all route groups
import { mountStatusRoutes } from './status.js';
import { mountDashRoutes } from './dash-routes.js';
import { mountHlsRoutes } from './hls.js';
import { mountSubtitleRoutes } from './subtitles.js';
import { mountProxyRoutes } from './proxy.js';
import { mountAssetRoutes } from './assets.js';
import { mountDownloadRoutes } from './downloads.js';

mountStatusRoutes(router);
mountDashRoutes(router);
mountHlsRoutes(router);
mountSubtitleRoutes(router);
mountProxyRoutes(router);
mountAssetRoutes(router);
mountDownloadRoutes(router);

export default router;
export { cleanupVideoDownloads, buildMPD };
