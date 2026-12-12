import { Router } from 'express';
import { validateShareVideoToken } from '../auth.js';
import { publisherBroadcast } from '../lib/publisher-live.js';
import { VIDEO_ID_RE } from '../lib/video-sharing.js';
import { isPlayerFixtureVideo, serveFixtureProgressive } from './stream/player-fixture.js';
import { serveProgressiveVideo } from './stream/proxy.js';
import { servePosterImage } from './stream/assets.js';
import { runtimeAssetUrl } from '../lib/runtime-assets.js';

const router = Router();

function authorizedShareRequest(req, res) {
  const { videoId } = req.params;
  if (!VIDEO_ID_RE.test(videoId)) {
    res.status(400).end('Invalid video ID');
    return false;
  }
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!validateShareVideoToken(videoId, token)) {
    res.status(401).end();
    return false;
  }
  if (publisherBroadcast(videoId)) {
    res.status(404).end();
    return false;
  }
  return true;
}

router.get('/:videoId/video.mp4', async (req, res) => {
  const { videoId } = req.params;
  if (!authorizedShareRequest(req, res)) return;

  res.set({
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600, stale-if-error=86400',
    'Content-Disposition': `inline; filename="${videoId}.mp4"`,
    'X-Content-Type-Options': 'nosniff',
  });

  if (isPlayerFixtureVideo(videoId)) {
    if (serveFixtureProgressive(videoId, req, res)) return;
    return res.status(404).end();
  }

  try {
    await serveProgressiveVideo(req, res, {
      strictCompatibility: true,
      publicShare: true,
    });
  } catch (error) {
    if (req.destroyed || res.destroyed) return;
    console.error(`[share-media ${videoId}]`, error instanceof Error ? error.message : error);
    if (!res.headersSent) res.status(502).end('Shared media unavailable');
  }
});

router.get('/:videoId/poster.jpg', async (req, res) => {
  if (!authorizedShareRequest(req, res)) return;
  await servePosterImage(req, res);
});

router.get('/:videoId/player', (req, res) => {
  if (!authorizedShareRequest(req, res)) return;
  const { videoId } = req.params;
  const encodedToken = encodeURIComponent(String(req.query.token));
  res.removeHeader('X-Frame-Options');
  res.set({
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self'; media-src 'self'; frame-ancestors 'self' https://discord.com https://*.discord.com https://discordapp.com https://*.discordapp.com https://twitter.com https://*.twitter.com https://x.com https://*.x.com; base-uri 'none'; form-action 'none'; object-src 'none'",
  });
  return res.render('share-player', {
    videoId,
    videoUrl: `/share/${videoId}/video.mp4?token=${encodedToken}`,
    posterUrl: `/share/${videoId}/poster.jpg?token=${encodedToken}`,
    embedStylesUrl: runtimeAssetUrl('embed-player.css'),
  });
});

export default router;
