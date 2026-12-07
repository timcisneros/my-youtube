import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { systemPlaylistDatabase as db } from '../lib/database-repositories.js';
import { invalidateExploreCache } from '../youtube/explore-cache.js';
import {
  WATCH_LATER_PLAYLIST_ID,
  addToWatchLater,
  removeFromWatchLater,
} from '../lib/system-playlists.js';

const router = Router();
router.get('/', ensureAuth, async (_req, res) => {
  res.redirect(308, `/playlist?list=${WATCH_LATER_PLAYLIST_ID}`);
});

router.post('/', ensureAuth, async (req, res) => {
  const { videoId, title, channelTitle, channelId } = req.body;
  if (!videoId) return res.status(400).json({ error: 'videoId required' });
  await addToWatchLater(db, req.session.userId, {
    videoId,
    title: title || videoId,
    channelTitle: channelTitle || '',
    channelId: channelId || '',
  });
  await invalidateExploreCache(req.session.userId);
  res.json({ ok: true });
});

router.delete('/', ensureAuth, async (req, res) => {
  const { videoId } = req.body;
  if (!videoId) return res.status(400).json({ error: 'videoId required' });
  await removeFromWatchLater(db, req.session.userId, videoId);
  await invalidateExploreCache(req.session.userId);
  res.json({ ok: true });
});

export default router;
