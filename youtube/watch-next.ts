import { operationalEnvironment } from '../lib/runtime-config.js';
import { setTimeout as delay } from 'node:timers/promises';
import { getClientVersion } from '../extractors.js';
import { fetchWithBodyTimeout, readJsonBounded, retryTransientUpstream } from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { acquireLock, hasCacheRedis, hasRedis, releaseLock, renewLock, type LockHandle } from '../lib/cache.js';
import { incrementMetric, observeMetric } from '../lib/performance-metrics.js';
import { channelHandleFromEndpoint, normalizeChannelHandle } from '../lib/channel-handle.js';
import { decodeWatchNextRecommendations, type RelatedVideo } from '../lib/watch-next-recommendations.js';
import { watchPageMarkers, type ChapterMarker } from './chapter-markers.js';
import { cache, withYtSlot } from './shared.js';

type DescriptionLink = { text: string; channelId: string; channelHandle?: string };

interface WatchNextSnapshot {
  detailsFound: boolean;
  primaryFound: boolean;
  secondaryFound: boolean;
  title: string;
  likeCount: string | null;
  viewCount: string | null;
  viewCountKind: 'concurrent' | 'lifetime' | null;
  publishedAt: string;
  description: string;
  descriptionLinks: DescriptionLink[];
  chapters?: ChapterMarker[];
  channelId: string;
  channelHandle: string;
  channelTitle: string;
  channelThumbnail: string;
  subscriberCount: string | null;
  subscriberCountResolved: boolean;
  relatedVideos: RelatedVideo[];
  relatedVideosResolved?: boolean;
  commentContinuation: string | null;
  commentsState: 'available' | 'disabled' | 'unknown';
  liveChatContinuation: string | null;
  liveChatState: 'available' | 'unavailable' | 'unknown';
}

type WatchNextOptions = { forceRefresh?: boolean };

const WATCH_NEXT_URL = 'https://www.youtube.com/youtubei/v1/next';
const WATCH_NEXT_TTL_MS = Math.max(30_000, Number(operationalEnvironment.WATCH_NEXT_TTL_MS) || 60_000);
const WATCH_NEXT_STALE_TTL_MS = Math.max(WATCH_NEXT_TTL_MS,
  Number(operationalEnvironment.WATCH_NEXT_STALE_TTL_MS) || 30 * 60_000);
const WATCH_NEXT_TIMEOUT_MS = Math.max(6_000, Number(operationalEnvironment.WATCH_NEXT_TIMEOUT_MS) || 10_000);
const WATCH_NEXT_LOCK_LEASE_MS = 30_000;
const WATCH_NEXT_LOCK_WAIT_MS = 20_000;
const watchNextInflight = new Map<string, Promise<WatchNextSnapshot>>();
const watchNextSingleFlight = { name: 'watch_next', maxEntries: 300 } as const;

function cleanText(value: string) {
  return value.replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '');
}

function textFromRuns(value) {
  return (value?.runs || []).map((run) => run.text || '').join('') || value?.simpleText || '';
}

function compactCount(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const abbreviated = text.match(/[\d.,]+\s*[KMBT]/i)?.[0]?.replace(/\s+/g, '');
  if (abbreviated) return abbreviated;
  const exact = text.replace(/[^\d]/g, '');
  if (exact) return exact;
  return null;
}

function likeCountFromButton(button): string | null {
  const candidates = [
    button?.segmentedLikeDislikeButtonViewModel?.likeButtonViewModel
      ?.likeButtonViewModel?.toggleButtonViewModel?.toggleButtonViewModel
      ?.defaultButtonViewModel?.buttonViewModel?.title,
    button?.segmentedLikeDislikeButtonRenderer?.likeButton?.toggleButtonRenderer?.defaultText,
    button?.toggleButtonRenderer?.defaultText,
    button?.likeButtonViewModel?.likeButtonViewModel?.toggleButtonViewModel
      ?.toggleButtonViewModel?.defaultButtonViewModel?.buttonViewModel?.title,
  ];
  for (const candidate of candidates) {
    const count = compactCount(typeof candidate === 'object' ? textFromRuns(candidate) : candidate);
    if (count !== null) return count;
  }

  // YouTube moves counts between button view-model fields regularly. Limit
  // this fallback to like-labelled accessibility/title text so dislike counts
  // and unrelated toolbar numbers cannot be selected accidentally.
  const stack: unknown[] = [button];
  let visited = 0;
  while (stack.length && visited++ < 250) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && /(?:like|thumbs up)/i.test(child)) {
        const count = compactCount(child);
        if (count !== null) return count;
      } else if (child && typeof child === 'object' && !/dislike/i.test(key)) {
        stack.push(child);
      }
    }
  }
  return null;
}

function initialCommentContinuation(data): string | null {
  const contents = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
  for (const commentsOnly of [true, false]) {
    for (const item of contents) {
      const section = item.itemSectionRenderer;
      if (!section) continue;
      const id = section.sectionIdentifier || section.targetId || '';
      if (commentsOnly && !id.includes('comment')) continue;
      for (const sub of section.contents || []) {
        const token = sub.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
        if (token) return token;
      }
    }
  }

  for (const panel of data?.engagementPanels || []) {
    const section = panel.engagementPanelSectionListRenderer;
    if (!String(section?.panelIdentifier || '').includes('comment')) continue;
    const token = section.content?.sectionListRenderer?.contents?.[0]
      ?.itemSectionRenderer?.contents?.[0]?.continuationItemRenderer
      ?.continuationEndpoint?.continuationCommand?.token;
    if (token) return token;
  }
  return null;
}

function commentsState(data, continuation: string | null): WatchNextSnapshot['commentsState'] {
  if (continuation) return 'available';
  const contents = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
  const commentSections = contents.filter(item => {
    const section = item?.itemSectionRenderer;
    const id = String(section?.sectionIdentifier || section?.targetId || '');
    return section && id.includes('comment');
  });
  const messages = commentSections.flatMap(item => item.itemSectionRenderer?.contents || [])
    .map(item => textFromRuns(item?.messageRenderer?.text)
      || textFromRuns(item?.itemSectionRenderer?.contents?.[0]?.messageRenderer?.text))
    .filter(Boolean)
    .join(' ');
  return /comments? (?:are )?(?:turned off|disabled|unavailable)/i.test(messages)
    ? 'disabled'
    : 'unknown';
}

function continuationFromLiveChatRenderer(renderer): string | null {
  for (const item of renderer?.continuations || []) {
    const data = item?.invalidationContinuationData
      || item?.timedContinuationData
      || item?.reloadContinuationData
      || item?.liveChatReplayContinuationData;
    if (typeof data?.continuation === 'string' && data.continuation) return data.continuation;
  }
  return null;
}

function initialLiveChatState(data): {
  continuation: string | null;
  state: WatchNextSnapshot['liveChatState'];
} {
  const conversationBar = data?.contents?.twoColumnWatchNextResults?.conversationBar;
  const directRenderer = conversationBar?.liveChatRenderer;
  if (directRenderer) {
    return {
      continuation: continuationFromLiveChatRenderer(directRenderer),
      state: 'available',
    };
  }

  // Some Watch Next layouts move the renderer into an engagement panel. Keep
  // this traversal bounded so upstream layout churn cannot turn parsing into
  // unbounded work on a large response.
  const stack: unknown[] = [...(Array.isArray(data?.engagementPanels) ? data.engagementPanels : [])];
  let visited = 0;
  while (stack.length && visited++ < 1_000) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    const object = value as Record<string, unknown>;
    const renderer = object.liveChatRenderer;
    if (renderer && typeof renderer === 'object') {
      return {
        continuation: continuationFromLiveChatRenderer(renderer),
        state: 'available',
      };
    }
    for (const child of Object.values(object)) {
      if (child && typeof child === 'object') stack.push(child);
    }
  }

  const unavailableText = textFromRuns(conversationBar?.liveChatMessageRenderer?.message)
    || textFromRuns(conversationBar?.messageRenderer?.text);
  return {
    continuation: null,
    state: /chat (?:is |has been )?(?:disabled|unavailable|turned off)/i.test(unavailableText)
      ? 'unavailable'
      : 'unknown',
  };
}

function parseWatchNextSnapshot(data, videoId?: string): WatchNextSnapshot {
  const commentContinuation = initialCommentContinuation(data);
  const liveChat = initialLiveChatState(data);
  const snapshot: WatchNextSnapshot = {
    detailsFound: false,
    primaryFound: false,
    secondaryFound: false,
    title: '',
    likeCount: null,
    viewCount: null,
    viewCountKind: null,
    publishedAt: '',
    description: '',
    descriptionLinks: [],
    channelId: '',
    channelHandle: '',
    channelTitle: '',
    channelThumbnail: '',
    subscriberCount: null,
    subscriberCountResolved: false,
    relatedVideos: [],
    commentContinuation,
    commentsState: commentsState(data, commentContinuation),
    liveChatContinuation: liveChat.continuation,
    liveChatState: liveChat.state,
  };
  if (videoId) {
    const chapters = watchPageMarkers(data, videoId);
    if (chapters.length) snapshot.chapters = chapters;
  }
  const contents = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
  for (const item of contents) {
    const primary = item.videoPrimaryInfoRenderer;
    if (primary) {
      snapshot.detailsFound = true;
      snapshot.primaryFound = true;
      snapshot.title ||= textFromRuns(primary.title);
      const buttons = primary.videoActions?.menuRenderer?.topLevelButtons || [];
      for (const button of buttons) {
        const likeCount = likeCountFromButton(button);
        if (likeCount !== null) {
          snapshot.likeCount = likeCount;
          break;
        }
      }
      const viewRenderer = primary.viewCount?.videoViewCountRenderer;
      const viewText = textFromRuns(viewRenderer?.viewCount)
        || textFromRuns(viewRenderer?.shortViewCount);
      if (viewText) {
        snapshot.viewCount = compactCount(viewText);
        snapshot.viewCountKind = viewRenderer?.isLive === true || /watching/i.test(viewText)
          ? 'concurrent'
          : 'lifetime';
      }
      const dateText = textFromRuns(primary.dateText);
      if (dateText) {
        const published = new Date(dateText);
        if (!Number.isNaN(published.getTime())) snapshot.publishedAt = published.toISOString();
      }
    }

    const secondary = item.videoSecondaryInfoRenderer;
    if (!secondary) continue;
    snapshot.detailsFound = true;
    snapshot.secondaryFound = true;
    const description = secondary.attributedDescription;
    if (description) {
      const rawDescription = description.content || '';
      snapshot.description = cleanText(rawDescription);
      for (const run of description.commandRuns || []) {
        const channelId = run.onTap?.innertubeCommand?.browseEndpoint?.browseId;
        if (!String(channelId || '').startsWith('UC')) continue;
        const text = rawDescription.slice(run.startIndex, run.startIndex + run.length);
        const cleanLinkText = cleanText(text).trim();
        const channelHandle = channelHandleFromEndpoint(run.onTap?.innertubeCommand)
          || normalizeChannelHandle(cleanLinkText);
        snapshot.descriptionLinks.push({
          text: cleanLinkText,
          channelId,
          ...(channelHandle ? { channelHandle } : {}),
        });
      }
    }
    const owner = secondary.owner?.videoOwnerRenderer;
    if (owner) {
      snapshot.channelId = owner.navigationEndpoint?.browseEndpoint?.browseId || '';
      snapshot.channelHandle = channelHandleFromEndpoint(owner.navigationEndpoint);
      snapshot.channelTitle = textFromRuns(owner.title);
      const ownerThumbnails = owner.thumbnail?.thumbnails;
      if (Array.isArray(ownerThumbnails)) {
        snapshot.channelThumbnail = [...ownerThumbnails]
          .reverse()
          .find(thumbnail => typeof thumbnail?.url === 'string' && thumbnail.url)?.url || '';
      }
      snapshot.subscriberCount = compactCount(textFromRuns(owner.subscriberCountText));
      // An owner block is authoritative even when the channel hides its
      // subscriber total. This distinguishes a resolved hidden count from an
      // older/partial cache entry that needs one fresh metadata attempt.
      snapshot.subscriberCountResolved = true;
    }
  }

  const related = data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults?.results;
  snapshot.relatedVideos = decodeWatchNextRecommendations(related).videos;
  snapshot.relatedVideosResolved = Array.isArray(related) && (related.length === 0 || snapshot.relatedVideos.length > 0);
  return snapshot;
}

function mergeWatchNextSnapshots(
  previous: WatchNextSnapshot | null,
  fresh: WatchNextSnapshot,
): WatchNextSnapshot {
  if (!previous) return fresh;
  const merged: WatchNextSnapshot = {
    ...previous,
    detailsFound: previous.detailsFound || fresh.detailsFound,
    primaryFound: previous.primaryFound || fresh.primaryFound,
    secondaryFound: previous.secondaryFound || fresh.secondaryFound,
    descriptionLinks: previous.descriptionLinks.map(link => ({ ...link })),
    relatedVideos: previous.relatedVideos.map(video => ({ ...video })),
  };
  if (fresh.primaryFound) {
    if (fresh.title) merged.title = fresh.title;
    if (fresh.likeCount != null) merged.likeCount = fresh.likeCount;
    if (fresh.viewCount != null) {
      merged.viewCount = fresh.viewCount;
      merged.viewCountKind = fresh.viewCountKind;
    }
    if (fresh.publishedAt) merged.publishedAt = fresh.publishedAt;
  }
  if (fresh.secondaryFound) {
    if (fresh.description) merged.description = fresh.description;
    if (fresh.descriptionLinks.length > 0) {
      merged.descriptionLinks = fresh.descriptionLinks.map(link => ({ ...link }));
    }
    if (fresh.channelId) merged.channelId = fresh.channelId;
    if (fresh.channelHandle) merged.channelHandle = fresh.channelHandle;
    if (fresh.channelTitle) merged.channelTitle = fresh.channelTitle;
    if (fresh.channelThumbnail) merged.channelThumbnail = fresh.channelThumbnail;
    if (fresh.subscriberCountResolved) {
      merged.subscriberCountResolved = true;
      if (fresh.subscriberCount != null) merged.subscriberCount = fresh.subscriberCount;
    }
  }
  if (fresh.chapters?.length) merged.chapters = fresh.chapters;
  if (fresh.relatedVideosResolved) {
    merged.relatedVideosResolved = true;
    merged.relatedVideos = fresh.relatedVideos.map(video => ({ ...video }));
  }
  if (fresh.commentsState !== 'unknown') {
    merged.commentsState = fresh.commentsState;
    merged.commentContinuation = fresh.commentContinuation;
  }
  if (fresh.liveChatState !== 'unknown') {
    merged.liveChatState = fresh.liveChatState;
    merged.liveChatContinuation = fresh.liveChatContinuation;
  }
  return merged;
}

interface WatchNextCacheEntry {
  data: WatchNextSnapshot;
  freshUntil?: number;
  expires: number;
}

async function cachedWatchNextEntry(videoId: string, skipLocal = false) {
  const shared = await cache.watchNext.getAsync(videoId, { skipLocal }) as WatchNextCacheEntry | undefined;
  if (shared || !skipLocal) return shared;
  const local = cache.watchNext.get(videoId) as WatchNextCacheEntry | undefined;
  if (local && Date.now() < local.expires) return local;
}

// The player also requests details, comments and recommendations on startup.
// Reuse their work without starting a new request or waiting for a slow refresh.
async function cachedWatchNextChapters(videoId: string) {
  const entry = await cachedWatchNextEntry(videoId);
  if (entry?.data.chapters?.length && entry.expires > Date.now()) return entry.data.chapters;
  const pending = watchNextInflight.get(videoId) ?? watchNextInflight.get(`refresh:${videoId}`);
  if (pending === undefined) return [];
  const snapshot = await Promise.race([pending.catch(() => null), delay(600, null, { ref: false })]);
  return snapshot?.chapters || [];
}

function watchNextFreshUntil(entry: WatchNextCacheEntry | undefined) {
  // `expires` was the fresh deadline before stale-on-error caching was added.
  return Number(entry?.freshUntil ?? entry?.expires ?? 0);
}

async function fetchWatchNextSnapshot(videoId: string) {
  return retryTransientUpstream(() => withYtSlot(async () => {
    const response = await fetchWithBodyTimeout(WATCH_NEXT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
        'Accept-Language': '*',
        'Referer': '',
        'Cookie': '',
      },
      body: JSON.stringify({
        videoId,
        context: { client: { clientName: 'WEB', clientVersion: getClientVersion(), hl: 'en', gl: 'US' } },
      }),
    }, { headerTimeoutMs: WATCH_NEXT_TIMEOUT_MS, bodyIdleMs: WATCH_NEXT_TIMEOUT_MS });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`YouTube Watch Next returned ${response.status}`);
    }
    const data = await readJsonBounded(response, 4 * 1024 * 1024, 'watch-next-response-too-large');
    return parseWatchNextSnapshot(data, videoId);
  }), { attempts: 2, baseDelayMs: 200 });
}

async function getWatchNextSnapshot(videoId: string, options: WatchNextOptions = {}) {
  const initialEntry = await cachedWatchNextEntry(videoId);
  const refreshAfter = options.forceRefresh ? watchNextFreshUntil(initialEntry) : 0;
  function freshForRequest(entry: WatchNextCacheEntry | undefined) {
    const freshUntil = watchNextFreshUntil(entry);
    return entry && freshUntil > Math.max(Date.now(), refreshAfter) ? entry.data : null;
  }
  const cached = freshForRequest(initialEntry);
  if (cached) return cached;
  const coordinated = hasRedis() && hasCacheRedis();
  // Ordinary readers may immediately take a stale snapshot during contention.
  // A forced refresh must keep waiting for the current producer in that case.
  const flightKey = coordinated && options.forceRefresh ? `refresh:${videoId}` : videoId;
  return runBoundedSingleFlight(watchNextInflight, flightKey, async () => {
    const doubleCheckedEntry = await cachedWatchNextEntry(videoId, hasCacheRedis());
    const doubleChecked = freshForRequest(doubleCheckedEntry);
    if (doubleChecked) return doubleChecked;
    let staleSnapshot = doubleCheckedEntry?.data || initialEntry?.data || null;

    const lockKey = `watch-next:${videoId}`;
    let lockToken: LockHandle | null = null;
    let renewTimer: NodeJS.Timeout | null = null;
    if (coordinated) {
      lockToken = await acquireLock(lockKey, WATCH_NEXT_LOCK_LEASE_MS, 'best-effort');
      if (!lockToken) {
        // Another worker is already refreshing this video. A complete stale
        // snapshot is preferable to making this request wait and poll Redis.
        if (staleSnapshot && !options.forceRefresh) {
          incrementMetric('watch_next_stale_fallbacks_total', { reason: 'refresh_in_progress' });
          return staleSnapshot;
        }
        const waitStartedAt = Date.now();
        const deadline = waitStartedAt + WATCH_NEXT_LOCK_WAIT_MS;
        while (!lockToken && Date.now() < deadline) {
          await delay(Math.min(deadline - Date.now(), 250 + Math.random() * 250));
          const sharedEntry = await cachedWatchNextEntry(videoId, true);
          const shared = freshForRequest(sharedEntry);
          if (shared) {
            observeMetric('watch_next_lock_wait_seconds', (Date.now() - waitStartedAt) / 1000, { result: 'cache_hit' });
            return shared;
          }
          staleSnapshot = sharedEntry?.data || staleSnapshot;
          lockToken = await acquireLock(lockKey, WATCH_NEXT_LOCK_LEASE_MS, 'best-effort');
        }
        if (!lockToken) incrementMetric('watch_next_coordination_fallbacks_total', { reason: 'wait_timeout' });
      }
      if (lockToken?.scope === 'distributed') {
        renewTimer = setInterval(() => {
          void renewLock(lockKey, lockToken!, WATCH_NEXT_LOCK_LEASE_MS);
        }, Math.floor(WATCH_NEXT_LOCK_LEASE_MS / 3));
        renewTimer.unref?.();
      }
    }

    try {
      if (lockToken) {
        const afterLockEntry = await cachedWatchNextEntry(videoId, true);
        const afterLock = freshForRequest(afterLockEntry);
        if (afterLock) return afterLock;
        staleSnapshot = afterLockEntry?.data || staleSnapshot;
      }
      try {
        const freshSnapshot = await fetchWatchNextSnapshot(videoId);
        const snapshot = mergeWatchNextSnapshots(staleSnapshot, freshSnapshot);
        const now = Date.now();
        await cache.watchNext.setAsync(videoId, {
          data: snapshot,
          freshUntil: now + WATCH_NEXT_TTL_MS,
          expires: now + WATCH_NEXT_STALE_TTL_MS,
        });
        return snapshot;
      } catch (error) {
        if (staleSnapshot) {
          incrementMetric('watch_next_stale_fallbacks_total', { reason: 'upstream_error' });
          return staleSnapshot;
        }
        throw error;
      }
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      if (lockToken) await releaseLock(lockKey, lockToken);
    }
  }, watchNextSingleFlight);
}

export {
  cachedWatchNextChapters,
  getWatchNextSnapshot,
  mergeWatchNextSnapshots,
  parseWatchNextSnapshot,
};
