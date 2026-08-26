import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { getTodayVideosPage } from '../youtube/index.js';
import { createPlaybackQueue } from '../lib/playback-queue.js';

const router = Router();

router.get('/', ensureAuth, async (req, res) => {
  const dataP = getTodayVideosPage(req.session.userId, req.query.cursor);
  await res.flushShell({ activeTab: 'today', showTodayLoading: true });
  try {
    const page = await dataP;
    // Shared caches may briefly contain the previous page shape during a
    // rolling deployment. Normalize it at the route boundary so every view
    // still receives the single card metadata contract.
    const legacyPage = page as typeof page & {
      durations?: Record<string, string>;
      liveStatuses?: Record<string, string>;
      viewCounts?: Record<string, number>;
    };
    const cardMetadata = page.cardMetadata || {
      durationSeconds: {},
      durations: legacyPage.durations || {},
      liveStatuses: legacyPage.liveStatuses || {},
      viewCounts: legacyPage.viewCounts || {},
      publishedAt: Object.fromEntries(page.videos
        .filter(video => video.publishedAt)
        .map(video => [video.videoId, video.publishedAt])),
      titles: Object.fromEntries(page.videos
        .filter(video => video.title)
        .map(video => [video.videoId, video.title])),
      channelTitles: Object.fromEntries(page.videos
        .filter(video => video.channelTitle)
        .map(video => [video.videoId, video.channelTitle])),
      channelIds: Object.fromEntries(page.videos
        .filter(video => video.channelId)
        .map(video => [video.videoId, video.channelId])),
    };
    req.session.playbackQueue = createPlaybackQueue('today', page.videos.map(video => ({
      videoId: video.videoId,
      title: video.title || cardMetadata.titles[video.videoId] || '',
      channelTitle: video.channelTitle || cardMetadata.channelTitles[video.videoId] || '',
      channelId: video.channelId || cardMetadata.channelIds[video.videoId] || '',
    }))) || undefined;
    await res.streamContent('today', {
      ...page,
      cardMetadata,
    });
  } catch (err) {
    console.error('Today error:', err.message);
    await res.streamContent('today', {
      videos: [],
      cardMetadata: {
        durationSeconds: {}, durations: {}, liveStatuses: {}, viewCounts: {},
        publishedAt: {}, titles: {}, channelTitles: {}, channelIds: {},
      },
      prevCursor: null,
      nextCursor: null,
      error: 'Could not load your subscriptions. Please try again.',
    });
  }
});

export default router;
