import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { getSubscriptionActivityPage } from '../youtube/activity.js';
import { getThumbnailMetadata } from '../youtube/index.js';

const router = Router();

router.get('/', ensureAuth, async (req, res) => {
  const page = getSubscriptionActivityPage(req.session.userId);
  await res.flushShell({ activeTab: 'activity' });
  try {
    const data = await page;
    const ids = data.activities
      .filter(activity => activity.videoId
        && ['video', 'short', 'stream', 'premiere'].includes(activity.kind))
      .map(activity => activity.videoId as string);
    const cardMetadata = await getThumbnailMetadata(ids);
    await res.streamContent('activity', { ...data, cardMetadata });
  } catch (error) {
    console.error('Activity error:', (error as Error).message);
    res.streamError('Failed to load subscription activity');
  }
});

export default router;
