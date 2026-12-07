import type { ExploreConfig } from './config.js';
import type { ExploreDatabase, ExploreVideo, ExploreWatchTimes } from './types.js';

const DORMANCY_FLOOR = 0.6;

export function indexExploreCatalog(
  rssSnapshot: Awaited<ReturnType<ExploreDatabase['getExploreRssSnapshotForUser']>>,
  watchTimes: ExploreWatchTimes,
  config: ExploreConfig,
  now: number,
) {
  const rows = rssSnapshot.videos;
  // The database returns a stratified, eligibility-aware shortlist plus
  // compact channel cadence summaries. This keeps SQLite event-loop work and
  // PostgreSQL result transfer bounded before the rich ranker runs.
  const allVideos: ExploreVideo[] = [];
  const videoChannelMap = new Map<string, string>();
  const rssPublishMap = new Map<string, number>();
  const channelVideoCount = new Map<string, number>();
  const videoTitleMap = new Map<string, string>();
  const subscribedChannels = new Set<string>();
  const channelMedianInterval = new Map<string, number>();
  const channelDormancyMultiplier = new Map<string, number>();

  for (const stat of rssSnapshot.channelStats) {
    const channelId = stat.channel_id;
    subscribedChannels.add(channelId);
    channelVideoCount.set(channelId, Number(stat.video_count) || 0);
    const medianInterval = Number(stat.median_interval_ms) || 0;
    if (medianInterval > 0) channelMedianInterval.set(channelId, medianInterval);
    const newestPub = new Date(stat.newest_published_at).getTime();
    if (!Number.isFinite(newestPub)) continue;
    const daysSinceLastUpload = (now - newestPub) / (1000 * 60 * 60 * 24);
    if (daysSinceLastUpload > config.dormancyThresholdDays) {
      const fraction = Math.min(1, (daysSinceLastUpload - config.dormancyThresholdDays) / 120);
      channelDormancyMultiplier.set(channelId, 1 - fraction * (1 - DORMANCY_FLOOR));
    }
  }

  for (const row of rows) {
    const channelId = row.channel_id;
    subscribedChannels.add(channelId);
    allVideos.push({
      videoId: row.video_id,
      title: row.title,
      thumbnail: `https://i.ytimg.com/vi/${row.video_id}/mqdefault.jpg`,
      channelTitle: row.sub_title || '',
      channelId,
      publishedAt: row.published_at,
    });
    videoChannelMap.set(row.video_id, channelId);
    videoTitleMap.set(row.video_id, row.title || '');
    if (row.published_at) {
      const pubMs = new Date(row.published_at).getTime();
      if (!isNaN(pubMs)) rssPublishMap.set(row.video_id, pubMs);
    }
  }

  // Watch rows are enriched with their subscribed RSS channel/title so older
  // history still contributes to affinity without keeping every feed row.
  for (const wt of watchTimes) {
    if (!wt.channel_id) continue;
    if (!videoChannelMap.has(wt.video_id)) videoChannelMap.set(wt.video_id, wt.channel_id);
    if (wt.title && !videoTitleMap.has(wt.video_id)) videoTitleMap.set(wt.video_id, wt.title);
    if (wt.published_at && !rssPublishMap.has(wt.video_id)) {
      const publishedMs = new Date(wt.published_at).getTime();
      if (Number.isFinite(publishedMs)) rssPublishMap.set(wt.video_id, publishedMs);
    }
  }

  return {
    allVideos,
    videoChannelMap,
    videoTitleMap,
    rssPublishMap,
    subscribedChannels,
    channelVideoCount,
    channelMedianInterval,
    channelDormancyMultiplier,
  };
}

export type ExploreCatalog = ReturnType<typeof indexExploreCatalog>;
