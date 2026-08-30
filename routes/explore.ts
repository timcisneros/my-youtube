import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { exploreDatabase as db } from '../lib/database-repositories.js';
import { cache } from '../youtube/shared.js';
import { formatDuration, getExploreVideos, getThumbnailMetadata } from '../youtube/index.js';
import { startSubscriptionFeedRefreshIfDue } from '../youtube/feed-refresh.js';
import type { VideoCardMetadata } from '../types.js';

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
    let cardMetadata: VideoCardMetadata;
    if (durationSeconds && rankedLiveStatuses) {
      const durations: Record<string, string> = {};
      const publishedAt: Record<string, string> = {};
      const titles: Record<string, string> = {};
      const channelTitles: Record<string, string> = {};
      const channelIds: Record<string, string> = {};
      for (const id of allIds) {
        const duration = durationSeconds[id];
        if (duration > 0) durations[id] = formatDuration(duration);
      }
      for (const video of videos) {
        if (video.publishedAt) publishedAt[video.videoId] = video.publishedAt;
        if (video.title) titles[video.videoId] = video.title;
        if (video.channelTitle) channelTitles[video.videoId] = video.channelTitle;
        if (video.channelId) channelIds[video.videoId] = video.channelId;
      }
      cardMetadata = {
        durationSeconds,
        durations,
        liveStatuses: rankedLiveStatuses,
        viewCounts: rankedViewCounts || {},
        publishedAt,
        titles,
        channelTitles,
        channelIds,
      };
    } else {
      // Compatibility for snapshots produced by an older worker during a
      // rolling deployment. New snapshots already carry render metadata.
      cardMetadata = await getThumbnailMetadata(allIds);
    }
    const boostedSet = new Set(boostedChannelIds);
    const watchLaterSet = new Set(watchLaterVideoIds);
    const mutedSet = new Set(mutedChannelIds);
    const ratedMap = new Map(ratings.map(r => [r.video_id, r.rating]));
    const newSet = new Set(newVideoIds);
    await res.streamContent('explore', {
      videos, cardMetadata, boostedSet, watchLaterSet, mutedSet, ratedMap,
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
