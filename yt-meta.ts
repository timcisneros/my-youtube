// Resilient YouTube metadata fetcher with a 3-strategy fallback chain:
//   1. Internal player API  (~14KB, ~200ms)  — fast, lightweight
//   2. Watch page scrape    (~70KB parsed)    — heavier but reliable
//   3. yt-dlp subprocess    (slowest)         — last resort
//
// Each strategy has a circuit breaker: after consecutive failures it's
// temporarily bypassed so the next strategy handles traffic. When the
// cooldown expires the strategy is retried automatically.
//
// Fully self-hosted. No third-party APIs. No API keys.

import { execFile } from 'child_process';
import { promisify } from 'util';
const execFileAsync = promisify(execFile);
import { YTDLP_BIN, withYtdlpCookieSnapshot, ytdlpArgs } from './ytdlp.js';
import { createCircuitBreaker, getClientVersion, USER_AGENT } from './extractors.js';
import { withYtSlot } from './youtube/shared.js';
import { withYtdlpSlot } from './routes/stream/shared.js';
import { readBodyBounded, readJsonBounded } from './lib/bounded-fetch.js';
import { parseEmbeddedJsonBuffer } from './lib/upstream-parser.js';
import { normalizeYouTubeVideoCategory } from './lib/youtube-video-categories.js';
import { deriveVideoTopics, extractUpstreamVideoTopics } from './lib/video-topics.js';

const breakers = {
  api:    createCircuitBreaker('player-api'),
  scrape: createCircuitBreaker('page-scrape'),
  ytdlp:  createCircuitBreaker('yt-dlp', { threshold: 3, cooldownMs: 10 * 60 * 1000 }),
};

// ---------------------------------------------------------------------------
// Strategy 1: Internal player API
// ---------------------------------------------------------------------------
function deadlineSignal(timeoutMs, parentSignal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return parentSignal ? AbortSignal.any([parentSignal, timeoutSignal]) : timeoutSignal;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

async function fetchViaAPI(videoId, timeoutMs, signal) {
  return withYtSlot(async () => {
    throwIfAborted(signal);
    const resp = await fetch('https://www.youtube.com/youtubei/v1/player', {
      method: 'POST',
      signal: deadlineSignal(timeoutMs, signal),
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({
        videoId,
        context: { client: { clientName: 'WEB', clientVersion: getClientVersion(), hl: 'en' } },
      }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await readJsonBounded(resp, 1024 * 1024, 'video-metadata-response-too-large');
    if (!data.videoDetails) throw new Error('No videoDetails in response');
    return data;
  }, 'background', signal);
}

// ---------------------------------------------------------------------------
// Strategy 2: Watch page scrape
// ---------------------------------------------------------------------------
async function fetchWatchPageData(videoId: string, marker: 'ytInitialPlayerResponse' | 'ytInitialData',
  timeoutMs: number, signal?: AbortSignal) {
  return withYtSlot(async () => {
    throwIfAborted(signal);
    const resp = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
      signal: deadlineSignal(timeoutMs, signal),
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en-US,en;q=0.9', 'Accept': 'text/html' },
      redirect: 'follow',
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${resp.status}`);
    }
    const html = await readBodyBounded(resp, 4 * 1024 * 1024, 'watch-page-too-large');
    return parseEmbeddedJsonBuffer(html, marker);
  }, 'background', signal);
}

async function fetchViaScrape(videoId, timeoutMs, signal) {
  const player = await fetchWatchPageData(videoId, 'ytInitialPlayerResponse', timeoutMs, signal);
  if (!player.videoDetails) throw new Error('No videoDetails in scraped response');
  return player;
}

// ---------------------------------------------------------------------------
// Strategy 3: yt-dlp (single video, subprocess)
// ---------------------------------------------------------------------------
async function fetchViaYtdlp(videoId, timeoutMs, signal) {
  throwIfAborted(signal);
  const { stdout } = await withYtdlpSlot(() => withYtdlpCookieSnapshot(ytdlpArgs(), args =>
    execFileAsync(YTDLP_BIN, [
      ...args,
      '--print', '%(duration)s\t%(live_status)s\t%(view_count)s\t%(concurrent_view_count)s\t%(release_timestamp)s\t%(timestamp)s\t%(upload_date)s\t%(title)j\t%(uploader)j\t%(channel_id)j\t%(categories)j',
      '--', videoId,
    ], { timeout: timeoutMs, signal })), { priority: 'background', signal });
  const parts = stdout.trim().split('\t');
  const duration = parseFloat(parts[0]);
  const liveStatus = parts[1] || 'not_live';
  const viewCount = parts[2] ? Number(parts[2]) : NaN;
  const concurrentViewCount = parts[3] ? Number(parts[3]) : NaN;
  const releaseTimestamp = Number(parts[4]);
  const timestamp = Number(parts[5]);
  const uploadDate = /^\d{8}$/.test(parts[6] || '') ? parts[6] : '';
  const isBroadcast = liveStatus === 'is_live' || liveStatus === 'was_live' || liveStatus === 'post_live';
  const publicationSeconds = isBroadcast && Number.isFinite(releaseTimestamp)
    ? releaseTimestamp
    : Number.isFinite(timestamp)
      ? timestamp
      : Number.isFinite(releaseTimestamp)
        ? releaseTimestamp
        : NaN;
  const publishedAt = Number.isFinite(publicationSeconds) && publicationSeconds > 0
    ? new Date(publicationSeconds * 1000).toISOString()
    : uploadDate
      ? `${uploadDate.slice(0, 4)}-${uploadDate.slice(4, 6)}-${uploadDate.slice(6, 8)}`
      : '';
  const jsonString = (value: string | undefined) => {
    try {
      const parsed = JSON.parse(value || 'null');
      return typeof parsed === 'string' ? parsed : '';
    } catch {
      return '';
    }
  };
  const jsonFirstString = (value: string | undefined) => {
    try {
      const parsed = JSON.parse(value || 'null');
      return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : '';
    } catch {
      return '';
    }
  };
  return {
    lengthSeconds: isNaN(duration) ? '0' : String(Math.floor(duration)),
    isLive: liveStatus === 'is_live' || undefined,
    isUpcoming: liveStatus === 'is_upcoming' || undefined,
    isLiveContent: liveStatus === 'was_live' || liveStatus === 'post_live' || undefined,
    viewCount: Number.isFinite(viewCount) && viewCount >= 0 ? String(viewCount) : undefined,
    concurrentViewCount: Number.isFinite(concurrentViewCount) && concurrentViewCount >= 0
      ? String(concurrentViewCount)
      : undefined,
    publishedAt,
    title: jsonString(parts[7]),
    author: jsonString(parts[8]),
    channelId: jsonString(parts[9]),
    category: jsonFirstString(parts[10]),
  };
}

// ---------------------------------------------------------------------------
// Parse videoDetails into our standard format
// ---------------------------------------------------------------------------
function parseVideoMetadataResponse(videoId, response) {
  const details = response.videoDetails || response;
  const duration = parseInt(details.lengthSeconds, 10) || 0;
  const broadcast = response.microformat?.playerMicroformatRenderer?.liveBroadcastDetails || {};
  const liveRenderer = response.playabilityStatus?.liveStreamability?.liveStreamabilityRenderer;
  const offlineSlate = liveRenderer?.offlineSlate?.liveStreamOfflineSlateRenderer;
  const scheduledSeconds = Number(offlineSlate?.scheduledStartTime);
  const scheduledIsoMs = Date.parse(broadcast.startTimestamp || '');
  const startsInFuture = (Number.isFinite(scheduledSeconds) && scheduledSeconds * 1000 > Date.now())
    || (Number.isFinite(scheduledIsoMs) && scheduledIsoMs > Date.now());
  const hasActiveManifest = Boolean(response.streamingData?.hlsManifestUrl
    || response.streamingData?.dashManifestUrl);
  let liveStatus = 'not_live';
  if (broadcast.isLiveNow === true || details.isLive === true) liveStatus = 'is_live';
  else if (details.isUpcoming === true || startsInFuture
    || (offlineSlate && !broadcast.endTimestamp)) liveStatus = 'is_upcoming';
  else if (details.isLiveContent && !broadcast.endTimestamp
    && (hasActiveManifest || (liveRenderer && !offlineSlate))) liveStatus = 'is_live';
  else if (details.isLiveContent) liveStatus = 'was_live';
  // Lifetime views continuously increase during a broadcast and must never
  // be presented as the number currently watching. If this client response
  // omits the concurrent count, leave it unresolved for Watch Next/yt-dlp.
  const rawViewCount = liveStatus === 'is_live'
    ? details.concurrentViewCount
    : details.viewCount;
  const parsedViewCount = rawViewCount == null ? NaN : Number(rawViewCount);
  const viewCount = Number.isFinite(parsedViewCount) && parsedViewCount >= 0
    ? Math.floor(parsedViewCount)
    : null;
  const microformat = response.microformat?.playerMicroformatRenderer || {};
  const rawPublishedAt = response.publishedAt
    || microformat.publishDate
    || microformat.uploadDate
    || (liveStatus !== 'is_upcoming' ? broadcast.startTimestamp : '');
  const publishedAtMs = Date.parse(String(rawPublishedAt || ''));
  const publishedAt = Number.isFinite(publishedAtMs)
    ? new Date(publishedAtMs).toISOString()
    : '';
  const title = typeof details.title === 'string' ? details.title : '';
  const channelTitle = typeof details.author === 'string'
    ? details.author
    : typeof microformat.ownerChannelName === 'string' ? microformat.ownerChannelName : '';
  const channelId = typeof details.channelId === 'string'
    ? details.channelId
    : typeof microformat.externalChannelId === 'string' ? microformat.externalChannelId : '';
  const category = normalizeYouTubeVideoCategory({
    id: response.snippet?.categoryId || details.categoryId,
    title: microformat.category
      || details.category
      || (Array.isArray(details.categories) ? details.categories[0] : '')
      || response.snippet?.categoryTitle,
  });
  const upstreamTopics = extractUpstreamVideoTopics(
    response.topicDetails || details.topicDetails || response.videoDetails?.topicDetails,
  );
  const derivedTopics = deriveVideoTopics({
    title,
    tags: details.keywords,
    description: details.shortDescription,
    uploadCategoryTitle: category.categoryTitle,
  });
  return {
    id: videoId, duration, liveStatus, viewCount, publishedAt,
    viewCountKind: liveStatus === 'is_live' ? 'concurrent' as const : 'lifetime' as const,
    viewCountKnown: viewCount !== null,
    title, channelTitle, channelId,
    categoryId: category.categoryId,
    categoryTitle: category.categoryTitle,
    topics: [...upstreamTopics, ...derivedTopics],
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// Fetch metadata for a single video. Tries strategies in order,
// skipping any with an open circuit breaker.
async function fetchVideoMeta(videoId, {
  timeoutMs = 6000,
  signal,
  mode = 'full',
}: {
  timeoutMs?: number;
  signal?: AbortSignal;
  mode?: 'full' | 'lightweight';
} = {}) {
  const strategies = [
    { name: 'api',    fn: fetchViaAPI,    breaker: breakers.api,    timeout: timeoutMs },
    { name: 'scrape', fn: fetchViaScrape, breaker: breakers.scrape, timeout: timeoutMs + 2000 },
    { name: 'ytdlp',  fn: fetchViaYtdlp,  breaker: breakers.ytdlp,  timeout: 15000 },
  ].slice(0, mode === 'lightweight' ? 1 : 3);

  for (const s of strategies) {
    throwIfAborted(signal);
    if (s.breaker.isOpen) continue;
    try {
      const details = await s.fn(videoId, s.timeout, signal);
      s.breaker.recordSuccess();
      return parseVideoMetadataResponse(videoId, details);
    } catch {
      throwIfAborted(signal);
      s.breaker.recordFailure();
    }
  }
  return null;
}

export { fetchVideoMeta, fetchWatchPageData, parseVideoMetadataResponse };
