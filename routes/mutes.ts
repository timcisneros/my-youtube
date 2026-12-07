import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { personalizationDatabase as db } from '../lib/database-repositories.js';
import { invalidateExploreCache } from '../youtube/explore-cache.js';

const router = Router();

router.post('/', ensureAuth, async (req, res) => {
  const { channelId } = req.body;
  if (!channelId) return res.status(400).json({ error: 'channelId required' });
  const userId = req.session.userId;
  await db.muteChannel(userId, channelId);
  try {
    // Muting and boosting are mutually exclusive — remove boost if present
    await db.unboostChannel(userId, channelId);
  } finally {
    await invalidateExploreCache(userId);
  }
  res.json({ ok: true });
});

router.delete('/', ensureAuth, async (req, res) => {
  const { channelId } = req.body;
  if (!channelId) return res.status(400).json({ error: 'channelId required' });
  await db.unmuteChannel(req.session.userId, channelId);
  await invalidateExploreCache(req.session.userId);
  res.json({ ok: true });
});

export default router;
