import { operationalEnvironment } from '../lib/runtime-config.js';
/**
 * Video details — oEmbed fast fetch, yt-dlp full fetch, Innertube enrichment.
 */
import { mediaMetadataDatabase as db } from '../lib/database-repositories.js';
import { cache, withYtSlot, VIDEO_DETAILS_TTL } from './shared.js';
import { readJsonBounded } from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { getWatchNextSnapshot } from './watch-next.js';
import { refreshVideoMetadata } from '../lib/duration-metadata.js';
import { publishVideoStatus } from '../lib/video-status-topic.js';
import { publishVideoDetails } from '../lib/video-details-topic.js';
import { channelHandleFromUrl } from '../lib/channel-handle.js';
import { normalizeYouTubeVideoCategory } from '../lib/youtube-video-categories.js';
import {
  DERIVED_TOPIC_MODEL_VERSION,
  UPSTREAM_TOPIC_MODEL_VERSION,
  deriveVideoTopics,
  extractUpstreamVideoTopics,
} from '../lib/video-topics.js';
import { videoTitle } from '../lib/video-title.js';

const inFlightVideoDetails = new Map<string, ReturnType<typeof fetchInitialVideoDetails>>();
const inFlightEnrichment = new Map<string, Promise<unknown>>();
const videoDetailsSingleFlight = { name: 'video_details', maxEntries: 500 } as const;
const videoEnrichmentSingleFlight = { name: 'video_enrichment', maxEntries: 300 } as const;
const VIDEO_ENRICHMENT_RETRY_MS = Math.max(60_000,
  Number(operationalEnvironment.VIDEO_ENRICHMENT_RETRY_MS) || 60_000);
const LIVE_VIDEO_DETAILS_TTL_MS = Math.max(30_000,
  Number(operationalEnvironment.LIVE_VIDEO_DETAILS_TTL_MS) || 2 * 60_000);

function mergeVideoDetailSources(primary, extraction) {
  if (primary) primary = { ...primary, title: videoTitle(primary.title, primary.videoId) };
  if (extraction) extraction = { ...extraction, title: videoTitle(extraction.title, extraction.videoId) };
  if (!primary) return extraction ? { ...extraction } : null;
  if (!extraction) return { ...primary };
  const merged = { ...extraction, ...primary };
  const textFields = [
    'title', 'description', 'channelTitle', 'channelId', 'channelHandle', 'publishedAt',
    'categoryId', 'categoryTitle',
  ];
  for (const field of textFields) {
    if (!primary[field] && extraction[field]) merged[field] = extraction[field];
  }
  const nullableFields = ['viewCount', 'likeCount', 'subscriberCount', 'duration'];
  for (const field of nullableFields) {
    if (primary[field] == null && extraction[field] != null) merged[field] = extraction[field];
  }
  merged.subscriberCountResolved = primary.subscriberCountResolved === true
    || extraction.subscriberCountResolved === true
    || merged.subscriberCount != null;
  if (!Array.isArray(primary.descriptionLinks) && Array.isArray(extraction.descriptionLinks)) {
    merged.descriptionLinks = extraction.descriptionLinks;
  }
  if ((!Array.isArray(primary.topics) || primary.topics.length === 0) && Array.isArray(extraction.topics)) {
    merged.topics = extraction.topics.map(topic => ({ ...topic }));
  }
  // The extraction result owns playability/live state and is refreshed with
  // the stream. A stale oEmbed/Watch Next status must not turn a live video
  // back into a VOD in the aggregate envelope.
  if (extraction.liveStatus) merged.liveStatus = extraction.liveStatus;
  if (merged.liveStatus === 'is_live') {
    if (primary.viewCountKind === 'concurrent' && primary.viewCount != null) {
      merged.viewCount = primary.viewCount;
      merged.viewCountKind = 'concurrent';
    } else if (extraction.viewCount != null) {
      // Legacy extraction envelopes predate viewCountKind, but their live
      // value has always come from yt-dlp's concurrent_view_count field.
      merged.viewCount = extraction.viewCount;
      merged.viewCountKind = 'concurrent';
    } else {
      merged.viewCount = null;
      merged.viewCountKind = 'concurrent';
    }
  }
  return merged;
}

async function cachedVideoDetailSources(videoId) {
  const [primary, extraction] = await Promise.all([
    cache.videoDetails.getAsync(videoId),
    cache.videoDetailsExtraction.getAsync(videoId),
  ]);
  return { primary, extraction, data: mergeVideoDetailSources(primary?.data, extraction?.data) };
}

// Get video details via oEmbed (fast, ~100ms) — enough to render page instantly
async function getVideoDetails(videoId) {
  const cached = await cachedVideoDetailSources(videoId);
  if (cached.primary && Date.now() < cached.primary.expires) return cached.data;
  // Return stale enriched data rather than re-fetching incomplete oEmbed
  if (cached.primary?.data?.channelId) return cached.data;
  if (cached.extraction && Date.now() < cached.extraction.expires && cached.data?.title) return cached.data;
  const initial = await runBoundedSingleFlight(
    inFlightVideoDetails,
    videoId,
    () => fetchInitialVideoDetails(videoId),
    videoDetailsSingleFlight,
  );
  return mergeVideoDetailSources(initial, cached.extraction?.data);
}

// Cache-only lookup for the critical player document. A cold miss must not
// start optional oEmbed traffic alongside the playback extraction.
async function getCachedVideoDetails(videoId) {
  return (await cachedVideoDetailSources(videoId)).data;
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
      title = videoTitle(oembed.title, videoId);
      channelTitle = oembed.author_name || '';
    }
  } catch {
    // Metadata is optional on the playback path.
  }

  // Check DB for live status (persisted from previous extractions)
  const liveStatus = await db.getLiveStatus(videoId) || undefined;

  const data = {
    videoId, title, description: '', channelTitle, channelId, publishedAt: '',
    viewCount: null, likeCount: null, liveStatus, categoryId: '', categoryTitle: '',
  };
  // Short TTL — full details will overwrite when fetched
  await cache.videoDetails.setAsync(videoId, { data, expires: Date.now() + 5 * 60 * 1000 });
  return data;
}

// Populate video details cache from a yt-dlp info object (avoids a second yt-dlp call)
async function cacheVideoDetailsFromInfo(videoId, info) {
  const primary = await cache.videoDetails.getAsync(videoId);
  const title = videoTitle(info.title, videoId) || videoTitle(primary?.data?.title, videoId);
  const channelTitle = info.uploader || primary?.data?.channelTitle || '';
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
  const viewCount = isLive
    ? info.concurrent_view_count != null ? String(info.concurrent_view_count) : null
    : info.view_count != null ? String(info.view_count) : null;
  const likeCount = info.like_count != null ? String(info.like_count) : null;
  const subscriberCount = info.channel_follower_count != null ? String(info.channel_follower_count) : null;
  const categoryInputPresent = Object.prototype.hasOwnProperty.call(info, 'category_id')
    || Object.prototype.hasOwnProperty.call(info, 'category')
    || Object.prototype.hasOwnProperty.call(info, 'categories');
  const category = normalizeYouTubeVideoCategory({
    id: info.category_id,
    title: info.category || (Array.isArray(info.categories) ? info.categories[0] : ''),
  });
  const upstreamTopics = extractUpstreamVideoTopics({
    topicCategories: info.topic_categories || info.topicCategories,
    relevantTopicIds: info.topic_ids || info.relevantTopicIds,
    topicDetails: info.topicDetails,
  });
  const derivedTopics = deriveVideoTopics({
    title,
    tags: info.tags || info.keywords,
    description,
    uploadCategoryTitle: category.categoryTitle,
  });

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
  if (duration != null || liveStatus !== 'not_live' || hasViewCount || publishedAt || categoryInputPresent) {
    const metadataViewCount = hasViewCount ? Math.floor(numericViewCount) : null;
    void Promise.resolve(db.setVideoMetadata(
      videoId,
      persistedDuration,
      liveStatus,
      metadataViewCount,
      publishedAt,
      {
        title, channelTitle, channelId,
        ...(categoryInputPresent ? {
          categoryId: category.categoryId,
          categoryTitle: category.categoryTitle,
        } : {}),
      },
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
        categoryId: category.categoryId,
        categoryTitle: category.categoryTitle,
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
  if (upstreamTopics.length) {
    void Promise.resolve(db.setVideoTopics(
      videoId,
      upstreamTopics,
      'youtube',
      UPSTREAM_TOPIC_MODEL_VERSION,
    )).catch(() => {});
  }
  if (derivedTopics.length) {
    void Promise.resolve(db.setVideoTopics(
      videoId,
      derivedTopics,
      'derived',
      DERIVED_TOPIC_MODEL_VERSION,
    )).catch(() => {});
  }
  const data = {
    videoId, title, description, channelTitle, channelId, channelHandle,
    publishedAt, viewCount, likeCount, subscriberCount,
    viewCountKind: isLive ? 'concurrent' : 'lifetime',
    subscriberCountResolved: subscriberCount != null,
    duration, liveStatus,
    categoryId: category.categoryId,
    categoryTitle: category.categoryTitle,
    topics: [...upstreamTopics, ...derivedTopics],
  };
  // Live streams get a short TTL — viewer count changes constantly
  const ttl = isLive ? LIVE_VIDEO_DETAILS_TTL_MS : VIDEO_DETAILS_TTL;
  await cache.videoDetailsExtraction.setAsync(videoId, { data, expires: Date.now() + ttl });
  const merged = mergeVideoDetailSources(primary?.data, data);
  void publishVideoDetails(merged).catch(() => {});
  return merged;
}

function shouldEnrichVideoDetails(videoData, now = Date.now()) {
  const channelIdentityResolved = Boolean(videoData.channelId);
  const handleResolved = videoData.channelHandleResolved === true
    || Boolean(videoData.channelHandle);
  const subscriberCountResolved = videoData.subscriberCountResolved === true
    || videoData.subscriberCount != null;
  const publishedAtResolved = Number.isFinite(Date.parse(String(videoData.publishedAt || '')));
  const titleResolved = videoData.title === undefined || videoTitle(videoData.title, videoData.videoId);
  if (videoData.detailsComplete === true && titleResolved && channelIdentityResolved && handleResolved
    && subscriberCountResolved && publishedAtResolved) return false;
  const attemptedAt = Number(videoData.enrichmentAttemptedAt) || 0;
  return attemptedAt === 0 || now - attemptedAt >= VIDEO_ENRICHMENT_RETRY_MS;
}

// Enrich video details from Innertube next endpoint:
// - Like count (yt-dlp returns NA for some videos)
// - Description @handle -> channel ID mappings
async function enrichFromNext(videoData, options: { forceRefresh?: boolean } = {}) {
  if (!options.forceRefresh && !shouldEnrichVideoDetails(videoData)) return;
  const active = inFlightEnrichment.get(videoData.videoId);
  if (active !== undefined) {
    const enriched = await active;
    if (enriched !== undefined && enriched !== null && typeof enriched === 'object' && enriched !== videoData) {
      Object.assign(videoData, enriched);
    }
    return enriched;
  }
  return runBoundedSingleFlight(inFlightEnrichment, videoData.videoId, async () => {
    const completed = await _enrichFromNextInner(videoData, options.forceRefresh === true);
    const now = Date.now();
    videoData.enrichmentAttemptedAt = now;
    if (completed) videoData.detailsComplete = true;
    const isLive = videoData.liveStatus === 'is_live' || videoData.liveStatus === 'is_upcoming';
    const existing = cache.videoDetails.get(videoData.videoId);
    const expires = completed
      ? now + (isLive ? LIVE_VIDEO_DETAILS_TTL_MS : VIDEO_DETAILS_TTL)
      : Math.max(Number(existing?.expires) || 0, now + VIDEO_ENRICHMENT_RETRY_MS);
    await cache.videoDetails.setAsync(videoData.videoId, { data: videoData, expires });
    void publishVideoDetails(videoData, completed && !isLive ? 'complete' : 'details').catch(() => {});
    return videoData;
  }, videoEnrichmentSingleFlight);
}

async function refreshVideoDetails(videoId: string) {
  const cachedVideo = await getVideoDetails(videoId);
  const wasLive = cachedVideo.liveStatus === 'is_live' || cachedVideo.liveStatus === 'is_upcoming';
  const [snapshot, metadata] = await Promise.all([
    getWatchNextSnapshot(videoId, { forceRefresh: true }),
    wasLive ? refreshVideoMetadata(videoId, { mode: 'lightweight' }) : Promise.resolve(null),
  ]);
  const video = mergeRefreshedVideoDetails(cachedVideo, snapshot, metadata);
  const isLive = video.liveStatus === 'is_live' || video.liveStatus === 'is_upcoming';
  await cache.videoDetails.setAsync(videoId, {
    data: video,
    expires: Date.now() + (isLive ? LIVE_VIDEO_DETAILS_TTL_MS : VIDEO_DETAILS_TTL),
  });
  return video;
}

function mergeRefreshedVideoDetails(cachedVideo, snapshot, metadata) {
  const video = { ...cachedVideo };
  const wasLive = cachedVideo.liveStatus === 'is_live' || cachedVideo.liveStatus === 'is_upcoming';
  if (snapshot.primaryFound) {
    video.title = videoTitle(snapshot.title, video.videoId) || videoTitle(video.title, video.videoId);
    if (snapshot.viewCount != null) {
      video.viewCount = snapshot.viewCount;
      video.viewCountKind = snapshot.viewCountKind || (wasLive ? 'concurrent' : 'lifetime');
    }
    if (snapshot.likeCount != null) video.likeCount = snapshot.likeCount;
    if (snapshot.publishedAt) video.publishedAt = snapshot.publishedAt;
  }
  if (snapshot.secondaryFound) {
    if (snapshot.channelTitle) video.channelTitle = snapshot.channelTitle;
    if (snapshot.channelId) video.channelId = snapshot.channelId;
    if (snapshot.channelHandle) video.channelHandle = snapshot.channelHandle;
    if (snapshot.description) video.description = snapshot.description;
    if (snapshot.descriptionLinks.length > 0) {
      video.descriptionLinks = snapshot.descriptionLinks.map(link => ({ ...link }));
    }
    if (snapshot.subscriberCount != null) video.subscriberCount = snapshot.subscriberCount;
    if (snapshot.subscriberCountResolved) video.subscriberCountResolved = true;
  }
  video.detailsComplete = snapshot.primaryFound && snapshot.secondaryFound;
  video.enrichmentAttemptedAt = Date.now();
  if (metadata) {
    if (metadata.liveStatus) video.liveStatus = metadata.liveStatus;
    // The lightweight player metadata selects concurrent_view_count for an
    // active broadcast. Watch Next commonly exposes the lifetime view total,
    // which must never be labelled as the number currently watching.
    if (metadata.viewCount != null) {
      video.viewCount = String(metadata.viewCount);
      video.viewCountKind = metadata.viewCountKind
        || (metadata.liveStatus === 'is_live' ? 'concurrent' : 'lifetime');
    } else if (metadata.liveStatus === 'is_live' && snapshot.viewCountKind !== 'concurrent') {
      // An absent concurrent count is authoritative: do not retain or relabel
      // a lifetime total from a stale Watch Next/cached envelope.
      video.viewCount = null;
      video.viewCountKind = 'concurrent';
    }
    if (!video.publishedAt && metadata.publishedAt) video.publishedAt = metadata.publishedAt;
    if (!video.title && metadata.title) video.title = videoTitle(metadata.title, video.videoId);
    if (!video.channelTitle && metadata.channelTitle) video.channelTitle = metadata.channelTitle;
    if (!video.channelId && metadata.channelId) video.channelId = metadata.channelId;
    if (!video.categoryId && metadata.categoryId) video.categoryId = metadata.categoryId;
    if (!video.categoryTitle && metadata.categoryTitle) video.categoryTitle = metadata.categoryTitle;
  }
  return video;
}
async function _enrichFromNextInner(videoData, forceRefresh = false) {
  try {
    const snapshot = await getWatchNextSnapshot(videoData.videoId, { forceRefresh });
    videoData.title = videoTitle(videoData.title, videoData.videoId) || videoTitle(snapshot.title, videoData.videoId);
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
    if (snapshot.subscriberCountResolved) videoData.subscriberCountResolved = true;
    if (snapshot.relatedVideos.length > 0) {
      void Promise.resolve(db.upsertRelatedVideos(videoData.videoId, snapshot.relatedVideos)).catch(() => {});
    }
    if (snapshot.channelId && snapshot.channelTitle) {
      // The Watch Next owner block already contains the avatar alongside the
      // subscriber count. Commit it before the details response reaches the
      // browser so the immediately-following local avatar request cannot race
      // a stale or sparse channel cache record.
      await db.upsertChannel(
        snapshot.channelId,
        snapshot.channelTitle,
        snapshot.channelThumbnail,
        snapshot.channelHandle,
      );
    }
    return snapshot.primaryFound && snapshot.secondaryFound;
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
  mergeVideoDetailSources,
  mergeRefreshedVideoDetails,
  refreshVideoDetails,
  shouldEnrichVideoDetails,
};
