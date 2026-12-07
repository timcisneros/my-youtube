/**
 * Duration helpers — fetch, cache, and format video durations.
 */
import { mediaMetadataDatabase as db } from '../lib/database-repositories.js';
import { cache } from './shared.js';
import type { VideoCardMetadata } from '../types.js';

function getCachedDuration(videoId) {
  const cached = cache.videoDetails.get(videoId);
  const extracted = cache.videoDetailsExtraction.get(videoId);
  return (cached && cached.data && cached.data.duration)
    || (extracted && extracted.data && extracted.data.duration)
    || null;
}

function formatDuration(s) {
  s = Math.floor(s);
  var h = Math.floor(s / 3600);
  var m = Math.floor((s % 3600) / 60);
  var sec = s % 60;
  if (h > 0) return h + ':' + (m < 10 ? '0' : '') + m + ':' + (sec < 10 ? '0' : '') + sec;
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}

// Single query returning both formatted durations and live statuses.
async function getThumbnailMetadata(videoIds: string[]): Promise<VideoCardMetadata> {
  const unique = [...new Set(videoIds)];
  const raw = await db.getThumbnailMetadata(unique);
  const durations: Record<string, string> = {};
  for (const id of unique) {
    if (raw.durations[id]) durations[id] = formatDuration(raw.durations[id]);
  }
  return {
    durationSeconds: raw.durations,
    durations,
    liveStatuses: raw.liveStatuses,
    viewCounts: raw.viewCounts,
    publishedAt: raw.publishedAt,
    titles: raw.titles,
    channelTitles: raw.channelTitles,
    channelIds: raw.channelIds,
    categoryIds: raw.categoryIds,
    categoryTitles: raw.categoryTitles,
  };
}

export { formatDuration, getCachedDuration, getThumbnailMetadata };
