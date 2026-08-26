import { Router } from 'express';
import { fetchSponsorBlockSegments } from '../lib/sponsorblock.js';

const router = Router();
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

router.get('/:videoId', async (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'Not logged in' });
  const { videoId } = req.params;
  if (!VIDEO_ID_RE.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });
  try {
    const segments = await fetchSponsorBlockSegments(videoId);
    res.set({
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.json({ segments });
  } catch (error) {
    console.warn('[sponsorblock] segment lookup failed:', error instanceof Error ? error.message : error);
    res.set('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'SponsorBlock is temporarily unavailable', segments: [] });
  }
});

export default router;
