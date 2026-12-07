import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { personalizationDatabase as db } from '../lib/database-repositories.js';
import { invalidateExploreCache } from '../youtube/explore-cache.js';

const router = Router();

const DISMISS_MUTE_THRESHOLD = 3;

router.post('/', ensureAuth, async (req, res) => {
  const { videoId, channelId } = req.body;
  if (!videoId) return res.status(400).json({ error: 'videoId required' });
  const userId = req.session.userId;
  await db.dismissVideo(userId, videoId, channelId || '');
  let channelMuted = false;
  try {
    if (channelId) {
      const count = await db.getDismissalCountByChannel(userId, channelId);
      if (count >= DISMISS_MUTE_THRESHOLD) {
        await db.muteChannel(userId, channelId);
        await db.unboostChannel(userId, channelId);
        channelMuted = true;
      }
    }
  } finally {
    await invalidateExploreCache(userId);
  }
  res.json({ ok: true, channelMuted });
});

router.delete('/', ensureAuth, async (req, res) => {
  const { videoId } = req.body;
  if (!videoId) return res.status(400).json({ error: 'videoId required' });
  await db.undismissVideo(req.session.userId, videoId);
  await invalidateExploreCache(req.session.userId);
  res.json({ ok: true });
});

export default router;
