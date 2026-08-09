import { Router } from 'express';
import { validateShareVideoToken } from '../auth.js';
import { VIDEO_ID_RE } from '../lib/video-sharing.js';
import { isPlayerFixtureVideo, serveFixtureProgressive } from './stream/player-fixture.js';
import { serveProgressiveVideo } from './stream/proxy.js';

const router = Router();

router.get('/:videoId/video.mp4', async (req, res) => {
  const { videoId } = req.params;
  if (!VIDEO_ID_RE.test(videoId)) return res.status(400).end('Invalid video ID');
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!validateShareVideoToken(videoId, token)) return res.status(401).end();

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

export default router;
