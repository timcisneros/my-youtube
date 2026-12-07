import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { exploreDatabase as db } from '../lib/database-repositories.js';
import { normalizeExploreSessionId } from '../lib/explore-session.js';

const router = Router();

router.post('/', ensureAuth, async (req, res) => {
  const { videoId, channelId, sessionId } = req.body;
  if (typeof videoId !== 'string' || !videoId) return res.status(400).json({ error: 'videoId required' });
  await db.logExploreClick(req.session.userId, videoId, typeof channelId === 'string' ? channelId : '', normalizeExploreSessionId(sessionId));
  res.json({ ok: true });
});

router.post('/bounce', ensureAuth, async (req, res) => {
  const { videoId, channelId, bounceSeconds } = req.body;
  if (!videoId || typeof bounceSeconds !== 'number') return res.status(400).json({ error: 'videoId and bounceSeconds required' });
  await db.logExploreBounce(req.session.userId, videoId, channelId || '', Math.round(bounceSeconds));
  res.json({ ok: true });
});

router.post('/return', ensureAuth, async (req, res) => {
  const { videoId, channelId } = req.body;
  if (!videoId) return res.status(400).json({ error: 'videoId required' });
  await db.logExploreReturn(req.session.userId, videoId, channelId || '');
  res.json({ ok: true });
});

router.post('/impressions', ensureAuth, async (req, res) => {
  const { impressions } = req.body;
  if (!Array.isArray(impressions) || impressions.length === 0) {
    return res.status(400).json({ error: 'impressions array required' });
  }
  const valid = impressions
    .filter(imp => imp && typeof imp.videoId === 'string')
    .slice(0, 100) // cap per request
    .map(imp => ({
      videoId: imp.videoId.slice(0, 100),
      channelId: String(imp.channelId || '').slice(0, 100),
      position: Math.max(0, Math.min(10_000, Number(imp.position) || 0)),
      requestId: String(imp.requestId || '').slice(0, 120),
      sessionId: String(imp.sessionId || '').slice(0, 120),
      surface: String(imp.surface || 'explore').slice(0, 40),
      shelf: String(imp.shelf || 'main').slice(0, 80),
      topicKey: String(imp.topicKey || '').slice(0, 120),
      visibleMs: Math.max(0, Math.min(3_600_000, Number(imp.visibleMs) || 0)),
    }));
  if (valid.length > 0) {
    await db.logExploreImpressions(req.session.userId, valid);
  }
  res.json({ ok: true });
});

export default router;
