import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { personalizationDatabase as db } from '../lib/database-repositories.js';
import { cache } from '../youtube/shared.js';

const router = Router();

router.post('/', ensureAuth, async (req, res) => {
  const { channelId } = req.body;
  if (!channelId) return res.status(400).json({ error: 'channelId required' });
  await db.muteChannel(req.session.userId, channelId);
  // Muting and boosting are mutually exclusive — remove boost if present
  await db.unboostChannel(req.session.userId, channelId);
  cache.exploreVideos.delete(req.session.userId);
  res.json({ ok: true });
});

router.delete('/', ensureAuth, async (req, res) => {
  const { channelId } = req.body;
  if (!channelId) return res.status(400).json({ error: 'channelId required' });
  await db.unmuteChannel(req.session.userId, channelId);
  cache.exploreVideos.delete(req.session.userId);
  res.json({ ok: true });
});

export default router;
