import { prepareVisibleFeed } from './feed-preparation.js';
import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { exploreDatabase as db } from '../lib/database-repositories.js';
import { normalizeExploreSessionId } from '../lib/explore-session.js';
import { invalidateExploreCache } from '../youtube/explore-cache.js';
import { formatDuration, getExploreVideos, getThumbnailMetadata } from '../youtube/index.js';
import { startSubscriptionFeedRefreshIfDue } from '../youtube/feed-refresh.js';
import type { VideoCardMetadata } from '../types.js';
import {
  getYouTubeVideoCategory,
  normalizeYouTubeCategoryId,
} from '../lib/youtube-video-categories.js';
import { normalizeTopicKey } from '../lib/video-topics.js';
import { randomUUID } from 'node:crypto';

const router = Router();

router.get('/', ensureAuth, async (req, res) => {
  // Decode session start from sid query param (return visits) or use current time
  const sidParam = normalizeExploreSessionId(req.query.sid);
  const priorStart = parseInt(sidParam, 36);
  const sessionStartMs = Number.isSafeInteger(priorStart) ? priorStart : Date.now();
  const selectedTopicKey = normalizeTopicKey(req.query.topic);
  const selectedCategoryId = normalizeYouTubeCategoryId(req.query.uploadCategory || req.query.category);
  const selectedCategory = getYouTubeVideoCategory(selectedCategoryId);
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
      categoryIds: rankedCategoryIds,
      categoryTitles: rankedCategoryTitles,
      videoTopics,
      personalizedTopics,
    }, feedRefresh] = await dataP;
    let resolvedCategoryIds = rankedCategoryIds || {};
    let resolvedCategoryTitles = rankedCategoryTitles || {};
    if (selectedCategoryId) {
      const storedCategories = await getThumbnailMetadata(videos.map(video => video.videoId));
      resolvedCategoryIds = { ...resolvedCategoryIds, ...storedCategories.categoryIds };
      resolvedCategoryTitles = { ...resolvedCategoryTitles, ...storedCategories.categoryTitles };
    }
    const displayedVideos = videos.filter(video => {
      if (selectedCategoryId && resolvedCategoryIds[video.videoId] !== selectedCategoryId) return false;
      if (selectedTopicKey && !(videoTopics?.[video.videoId] || [])
        .some(topic => topic.topicKey === selectedTopicKey)) return false;
      return true;
    });
    const sessionId = Number.isSafeInteger(priorStart) ? sidParam : `${sessionStartMs.toString(36)}-${randomUUID()}`;
    const recommendationRequestId = randomUUID();
    const allIds = displayedVideos.map(v => v.videoId);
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
      for (const video of displayedVideos) {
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
        categoryIds: resolvedCategoryIds,
        categoryTitles: resolvedCategoryTitles,
      };
    } else {
      // Compatibility for snapshots produced by an older worker during a
      // rolling deployment. New snapshots already carry render metadata.
      cardMetadata = await getThumbnailMetadata(allIds);
    }
    prepareVisibleFeed(req, displayedVideos, cardMetadata.liveStatuses);
    const boostedSet = new Set(boostedChannelIds);
    const watchLaterSet = new Set(watchLaterVideoIds);
    const mutedSet = new Set(mutedChannelIds);
    const ratedMap = new Map(ratings.map(r => [r.video_id, r.rating]));
    const newSet = new Set(newVideoIds);
    await db.startExploreSession(req.session.userId, sessionId).catch(() => {});
    await res.streamContent('explore', {
      videos: displayedVideos, cardMetadata, boostedSet, watchLaterSet, mutedSet, ratedMap,
      newSet, topicFilters, sessionId, recommendationRequestId,
      refreshing: feedRefresh.status === 'pending',
      personalizedTopics: personalizedTopics || [],
      selectedTopicKey,
      selectedCategoryId,
      selectedCategoryTitle: selectedCategory?.title || '',
    });
  } catch (err) {
    console.error('Explore error:', err.message);
    res.streamError('Failed to load videos');
  }
});

router.post('/reset', ensureAuth, async (req, res) => {
  await Promise.resolve(db.resetRecommendations(req.session.userId));
  await invalidateExploreCache(req.session.userId);
  res.json({ ok: true });
});

export default router;
