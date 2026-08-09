/**
 * Video details — oEmbed fast fetch, yt-dlp full fetch, Innertube enrichment.
 */
import db from '../db.js';
import { cache, withYtSlot, VIDEO_DETAILS_TTL } from './shared.js';
import { readJsonBounded } from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { getWatchNextSnapshot } from './watch-next.js';
import { refreshVideoMetadata } from '../lib/duration-metadata.js';
import { publishVideoStatus } from '../lib/video-status-topic.js';
import { channelHandleFromUrl } from '../lib/channel-handle.js';

const inFlightVideoDetails = new Map<string, ReturnType<typeof fetchInitialVideoDetails>>();
const inFlightEnrichment = new Map<string, Promise<unknown>>();
const videoDetailsSingleFlight = { name: 'video_details', maxEntries: 500 } as const;
const videoEnrichmentSingleFlight = { name: 'video_enrichment', maxEntries: 300 } as const;
const VIDEO_ENRICHMENT_RETRY_MS = Math.max(60_000,
  Number(process.env.VIDEO_ENRICHMENT_RETRY_MS) || 60_000);
const LIVE_VIDEO_DETAILS_TTL_MS = Math.max(30_000,
  Number(process.env.LIVE_VIDEO_DETAILS_TTL_MS) || 2 * 60_000);

// Get video details via oEmbed (fast, ~100ms) — enough to render page instantly
async function getVideoDetails(videoId) {
  const cached = await cache.videoDetails.getAsync(videoId);
  if (cached && Date.now() < cached.expires) return cached.data;
  // Return stale enriched data rather than re-fetching incomplete oEmbed
  if (cached && cached.data.channelId) return cached.data;
  return runBoundedSingleFlight(
    inFlightVideoDetails,
    videoId,
    () => fetchInitialVideoDetails(videoId),
    videoDetailsSingleFlight,
  );
}

// Cache-only lookup for the critical player document. A cold miss must not
// start optional oEmbed traffic alongside the playback extraction.
async function getCachedVideoDetails(videoId) {
  const cached = await cache.videoDetails.getAsync(videoId);
  return cached?.data || null;
}

async function fetchInitialVideoDetails(videoId) {
  let title = '', channelTitle = '', channelId = '';

  // oEmbed — fast, gives title + channel name
  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&format=json`;
    const oembed = await withYtSlot(async () => {
      const oembedCtrl = new AbortController();
      // Start the optional metadata deadline after admission; queue time is
      // bounded separately and must not consume the network response budget.
      const oembedTimer = setTimeout(() => oembedCtrl.abort(), 750);
      try {
        const response = await fetch(oembedUrl, { signal: oembedCtrl.signal, headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': '*', 'Referer': '', 'Cookie': '' } });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return null;
        }
        return await readJsonBounded(response, 256 * 1024, 'oembed-response-too-large');
      } finally {
        clearTimeout(oembedTimer);
      }
    });
    if (oembed) {
      title = oembed.title || '';
      channelTitle = oembed.author_name || '';
    }
  } catch {
    // Metadata is optional on the playback path.
  }

  // Check DB for live status (persisted from previous extractions)
  const liveStatus = await db.getLiveStatus(videoId) || undefined;

  const data = { videoId, title, description: '', channelTitle, channelId, publishedAt: '', viewCount: null, likeCount: null, liveStatus };
  // Short TTL — full details will overwrite when fetched
  await cache.videoDetails.setAsync(videoId, { data, expires: Date.now() + 5 * 60 * 1000 });
  return data;
}

// Populate video details cache from a yt-dlp info object (avoids a second yt-dlp call)
async function cacheVideoDetailsFromInfo(videoId, info) {
  const cached = cache.videoDetails.get(videoId);
  const title = (cached?.data?.title) || info.title || '';
  const channelTitle = (cached?.data?.channelTitle) || info.uploader || '';
  const channelId = info.channel_id || '';
  const channelHandle = channelHandleFromUrl(info.uploader_id)
    || channelHandleFromUrl(info.uploader_url)
    || channelHandleFromUrl(info.channel_url);
  const description = info.description || '';
  const isLive = info.live_status === 'is_live' || info.is_live;
  // For live streams, use release_timestamp (stream start) over timestamp (upload)
  const ts = isLive && info.release_timestamp ? info.release_timestamp : info.timestamp;
  const publishedAt = ts
    ? new Date(ts * 1000).toISOString()
    : info.upload_date
      ? `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}`
      : '';
  // For live streams, use concurrent_view_count (current viewers) over view_count (total lifetime)
  const viewCount = isLive && info.concurrent_view_count != null
    ? String(info.concurrent_view_count)
    : info.view_count != null ? String(info.view_count) : null;
  const likeCount = info.like_count != null ? String(info.like_count) : null;
  const subscriberCount = info.channel_follower_count != null ? String(info.channel_follower_count) : null;

  // Save channel info to DB so the channel page can find it later
  if (channelId && channelTitle) {
    const existing = await db.getChannel(channelId);
    if (!existing || !existing.title) {
      await db.upsertChannel(channelId, channelTitle, existing?.thumbnail || '', channelHandle);
    } else if (channelHandle && existing.channelHandle !== channelHandle) {
      await db.upsertChannel(channelId, channelTitle, existing.thumbnail || '', channelHandle);
    }
  }

  const duration = info.duration || null;
  const liveStatus = info.live_status || (info.is_live ? 'is_live' : 'not_live');
  const persistedDuration = duration != null ? duration : 0;
  const numericViewCount = viewCount === null ? null : Number(viewCount);
  const hasViewCount = numericViewCount !== null && Number.isFinite(numericViewCount) && numericViewCount >= 0;
  if (duration != null || liveStatus !== 'not_live' || hasViewCount || publishedAt) {
    const metadataViewCount = hasViewCount ? Math.floor(numericViewCount) : null;
    void Promise.resolve(db.setVideoMetadata(
      videoId,
      persistedDuration,
      liveStatus,
      metadataViewCount,
      publishedAt,
      { title, channelTitle, channelId },
    ))
      .then(() => publishVideoStatus({
        id: videoId,
        duration: persistedDuration,
        liveStatus,
        viewCount: metadataViewCount,
        publishedAt,
        title,
        channelTitle,
        channelId,
      }))
      .catch(() => {});
  }
  const videoTags = info.tags || info.keywords || [];
  if (Array.isArray(videoTags) && videoTags.length > 0) {
    void Promise.resolve(db.setVideoTags(videoId, videoTags.slice(0, 50))).catch(() => {});
  }
  if (description) {
    void Promise.resolve(db.setVideoDescription(videoId, description.slice(0, 2000))).catch(() => {});
  }
  const data = {
    videoId, title, description, channelTitle, channelId, channelHandle,
    publishedAt, viewCount, likeCount, subscriberCount, duration, liveStatus,
  };
  // Live streams get a short TTL — viewer count changes constantly
  const ttl = isLive ? LIVE_VIDEO_DETAILS_TTL_MS : VIDEO_DETAILS_TTL;
  await cache.videoDetails.setAsync(videoId, { data, expires: Date.now() + ttl });
  return data;
}

function shouldEnrichVideoDetails(videoData, now = Date.now()) {
  const handleResolved = videoData.channelHandleResolved === true
    || Boolean(videoData.channelHandle)
    || !videoData.channelId;
  if (videoData.detailsComplete === true && handleResolved) return false;
  if (videoData.likeCount != null && videoData.viewCount != null
      && videoData.publishedAt && videoData.descriptionLinks && handleResolved) return false;
  const attemptedAt = Number(videoData.enrichmentAttemptedAt) || 0;
  return attemptedAt === 0 || now - attemptedAt >= VIDEO_ENRICHMENT_RETRY_MS;
}

// Enrich video details from Innertube next endpoint:
// - Like count (yt-dlp returns NA for some videos)
// - Description @handle -> channel ID mappings
async function enrichFromNext(videoData) {
  if (!shouldEnrichVideoDetails(videoData)) return;
  const active = inFlightEnrichment.get(videoData.videoId);
  if (active !== undefined) {
    const enriched = await active;
    if (enriched !== undefined && enriched !== null && typeof enriched === 'object' && enriched !== videoData) {
      Object.assign(videoData, enriched);
    }
    return enriched;
  }
  return runBoundedSingleFlight(inFlightEnrichment, videoData.videoId, async () => {
    const completed = await _enrichFromNextInner(videoData);
    const now = Date.now();
    videoData.enrichmentAttemptedAt = now;
    if (completed) videoData.detailsComplete = true;
    const isLive = videoData.liveStatus === 'is_live' || videoData.liveStatus === 'is_upcoming';
    const existing = cache.videoDetails.get(videoData.videoId);
    const expires = completed
      ? now + (isLive ? LIVE_VIDEO_DETAILS_TTL_MS : VIDEO_DETAILS_TTL)
      : Math.max(Number(existing?.expires) || 0, now + VIDEO_ENRICHMENT_RETRY_MS);
    await cache.videoDetails.setAsync(videoData.videoId, { data: videoData, expires });
    return videoData;
  }, videoEnrichmentSingleFlight);
}

async function refreshLiveVideoDetails(videoId: string) {
  const [cachedVideo, snapshot, metadata] = await Promise.all([
    getVideoDetails(videoId),
    getWatchNextSnapshot(videoId),
    refreshVideoMetadata(videoId, { mode: 'lightweight' }),
  ]);
  const video = { ...cachedVideo };
  if (snapshot.title) video.title = snapshot.title;
  if (snapshot.channelTitle) video.channelTitle = snapshot.channelTitle;
  if (snapshot.channelId) video.channelId = snapshot.channelId;
  if (snapshot.channelHandle) video.channelHandle = snapshot.channelHandle;
  if (snapshot.description) video.description = snapshot.description;
  if (snapshot.descriptionLinks.length > 0) video.descriptionLinks = snapshot.descriptionLinks.map(link => ({ ...link }));
  if (snapshot.viewCount != null) video.viewCount = snapshot.viewCount;
  if (snapshot.likeCount != null) video.likeCount = snapshot.likeCount;
  if (snapshot.subscriberCount != null) video.subscriberCount = snapshot.subscriberCount;
  if (snapshot.publishedAt) video.publishedAt = snapshot.publishedAt;
  if (metadata) video.liveStatus = metadata.liveStatus;
  await cache.videoDetails.setAsync(videoId, {
    data: video,
    expires: Date.now() + LIVE_VIDEO_DETAILS_TTL_MS,
  });
  return video;
}
async function _enrichFromNextInner(videoData) {
  try {
    const snapshot = await getWatchNextSnapshot(videoData.videoId);
    if (!videoData.title) videoData.title = snapshot.title;
    if (videoData.likeCount == null) videoData.likeCount = snapshot.likeCount;
    if (videoData.viewCount == null) videoData.viewCount = snapshot.viewCount;
    if (!videoData.publishedAt) videoData.publishedAt = snapshot.publishedAt;
    if (!videoData.description && snapshot.description) videoData.description = snapshot.description;
    if (!videoData.descriptionLinks) videoData.descriptionLinks = snapshot.descriptionLinks.map(link => ({ ...link }));
    if (!videoData.channelId) videoData.channelId = snapshot.channelId;
    if (!videoData.channelHandle) videoData.channelHandle = snapshot.channelHandle;
    videoData.channelHandleResolved = true;
    if (!videoData.channelTitle) videoData.channelTitle = snapshot.channelTitle;
    if (videoData.subscriberCount == null) videoData.subscriberCount = snapshot.subscriberCount;
    if (snapshot.relatedVideos.length > 0) {
      void Promise.resolve(db.upsertRelatedVideos(videoData.videoId, snapshot.relatedVideos)).catch(() => {});
    }
    if (snapshot.channelId && snapshot.channelHandle) {
      void Promise.resolve(db.upsertChannel(
        snapshot.channelId,
        snapshot.channelTitle,
        '',
        snapshot.channelHandle,
      )).catch(() => {});
    }
    return snapshot.detailsFound;
  } catch (err) {
    console.warn('[enrichFromNext] failed for', videoData.videoId, err.message);
    return false;
  }
}

export {
  getVideoDetails,
  getCachedVideoDetails,
  cacheVideoDetailsFromInfo,
  enrichFromNext,
  refreshLiveVideoDetails,
  shouldEnrichVideoDetails,
};
