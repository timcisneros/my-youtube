import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import db from '../db.js';
import { cache } from '../youtube/shared.js';
import { formatDuration, getExploreVideos, getThumbnailMetadata } from '../youtube/index.js';
import { startSubscriptionFeedRefreshIfDue } from '../youtube/feed-refresh.js';

const router = Router();

router.get('/', ensureAuth, async (req, res) => {
  // Decode session start from sid query param (return visits) or use current time
  const sidParam = typeof req.query.sid === 'string' ? req.query.sid : '';
  const sessionStartMs = sidParam ? parseInt(sidParam, 36) : Date.now();
  const dataP = Promise.all([
    getExploreVideos(req.session.userId, sessionStartMs),
    startSubscriptionFeedRefreshIfDue(req.session.userId),
  ]);
  await res.flushShell({ activeTab: 'explore' });
  try {
    const [{
      videos,
      newVideoIds,
      boostedChannelIds,
      watchLaterVideoIds,
      mutedChannelIds,
      ratings,
      topicFilters,
      durationSeconds,
      liveStatuses: rankedLiveStatuses,
      viewCounts: rankedViewCounts,
    }, feedRefresh] = await dataP;
    const sessionId = sidParam || Date.now().toString(36);
    void Promise.resolve(db.startExploreSession(req.session.userId, sessionId)).catch(() => {});
    const allIds = videos.map(v => v.videoId);
    let durations: Record<string, string>;
    let liveStatuses: Record<string, string>;
    let viewCounts: Record<string, number>;
    if (durationSeconds && rankedLiveStatuses) {
      durations = {};
      for (const id of allIds) {
        const duration = durationSeconds[id];
        if (duration > 0) durations[id] = formatDuration(duration);
      }
      liveStatuses = rankedLiveStatuses;
      viewCounts = rankedViewCounts || {};
    } else {
      // Compatibility for snapshots produced by an older worker during a
      // rolling deployment. New snapshots already carry render metadata.
      ({ durations, liveStatuses, viewCounts } = await getThumbnailMetadata(allIds));
    }
    const boostedSet = new Set(boostedChannelIds);
    const watchLaterSet = new Set(watchLaterVideoIds);
    const mutedSet = new Set(mutedChannelIds);
    const ratedMap = new Map(ratings.map(r => [r.video_id, r.rating]));
    const newSet = new Set(newVideoIds);
    await res.streamContent('explore', {
      videos, durations, liveStatuses, viewCounts, boostedSet, watchLaterSet, mutedSet, ratedMap,
      newSet, topicFilters, sessionId, refreshing: feedRefresh.status === 'pending',
    });
  } catch (err) {
    console.error('Explore error:', err.message);
    res.streamError('Failed to load videos');
  }
});

router.post('/reset', ensureAuth, async (req, res) => {
  await Promise.resolve(db.resetRecommendations(req.session.userId));
  cache.exploreVideos.delete(req.session.userId);
  res.json({ ok: true });
});

export default router;
