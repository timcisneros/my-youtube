import { getClientVersion } from '../extractors.js';
import { fetchWithBodyTimeout, readJsonBounded, retryTransientUpstream } from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { acquireLock, hasCacheRedis, hasRedis, releaseLock, renewLock } from '../lib/cache.js';
import { incrementMetric, observeMetric } from '../lib/performance-metrics.js';
import { channelHandleFromEndpoint, normalizeChannelHandle } from '../lib/channel-handle.js';
import { cache, withYtSlot } from './shared.js';

type DescriptionLink = { text: string; channelId: string; channelHandle?: string };
type RelatedVideo = {
  videoId: string;
  title: string;
  channelTitle: string;
  channelId: string;
  publishedText: string;
  liveStatus: 'not_live' | 'is_live' | 'is_upcoming';
};

interface WatchNextSnapshot {
  detailsFound: boolean;
  title: string;
  likeCount: string | null;
  viewCount: string | null;
  publishedAt: string;
  description: string;
  descriptionLinks: DescriptionLink[];
  channelId: string;
  channelHandle: string;
  channelTitle: string;
  subscriberCount: string | null;
  relatedVideos: RelatedVideo[];
  commentContinuation: string | null;
}

const WATCH_NEXT_URL = 'https://www.youtube.com/youtubei/v1/next';
const WATCH_NEXT_TTL_MS = Math.max(30_000, Number(process.env.WATCH_NEXT_TTL_MS) || 60_000);
const WATCH_NEXT_STALE_TTL_MS = Math.max(WATCH_NEXT_TTL_MS,
  Number(process.env.WATCH_NEXT_STALE_TTL_MS) || 30 * 60_000);
const WATCH_NEXT_TIMEOUT_MS = Math.max(6_000, Number(process.env.WATCH_NEXT_TIMEOUT_MS) || 10_000);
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

function relatedVideoLiveStatus(renderer): RelatedVideo['liveStatus'] {
  if (renderer?.upcomingEventData?.startTime) return 'is_upcoming';
  const overlays = Array.isArray(renderer?.thumbnailOverlays) ? renderer.thumbnailOverlays : [];
  const timeStatus = overlays
    .map(overlay => overlay?.thumbnailOverlayTimeStatusRenderer)
    .find(Boolean);
  const style = String(timeStatus?.style || '').toUpperCase();
  const labels = [
    textFromRuns(timeStatus?.text),
    ...(Array.isArray(renderer?.badges)
      ? renderer.badges.map(badge => badge?.metadataBadgeRenderer?.label || badge?.metadataBadgeRenderer?.tooltip || '')
      : []),
  ].join(' ').toUpperCase();
  if (style.includes('UPCOMING') || labels.includes('UPCOMING')) return 'is_upcoming';
  if (style.includes('LIVE') || labels.includes('LIVE NOW')) return 'is_live';
  return 'not_live';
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

function parseWatchNextSnapshot(data): WatchNextSnapshot {
  const snapshot: WatchNextSnapshot = {
    detailsFound: false,
    title: '',
    likeCount: null,
    viewCount: null,
    publishedAt: '',
    description: '',
    descriptionLinks: [],
    channelId: '',
    channelHandle: '',
    channelTitle: '',
    subscriberCount: null,
    relatedVideos: [],
    commentContinuation: initialCommentContinuation(data),
  };
  const contents = data?.contents?.twoColumnWatchNextResults?.results?.results?.contents || [];
  for (const item of contents) {
    const primary = item.videoPrimaryInfoRenderer;
    if (primary) {
      snapshot.detailsFound = true;
      snapshot.title ||= textFromRuns(primary.title);
      const buttons = primary.videoActions?.menuRenderer?.topLevelButtons || [];
      for (const button of buttons) {
        const likeTitle = button.segmentedLikeDislikeButtonViewModel?.likeButtonViewModel
          ?.likeButtonViewModel?.toggleButtonViewModel?.toggleButtonViewModel
          ?.defaultButtonViewModel?.buttonViewModel?.title;
        if (likeTitle != null) {
          snapshot.likeCount = String(likeTitle);
          break;
        }
      }
      const viewText = primary.viewCount?.videoViewCountRenderer?.viewCount?.simpleText || '';
      if (viewText) snapshot.viewCount = viewText.replace(/[^\d]/g, '');
      const dateText = primary.dateText?.simpleText || '';
      if (dateText) {
        const published = new Date(dateText);
        if (!Number.isNaN(published.getTime())) snapshot.publishedAt = published.toISOString();
      }
    }

    const secondary = item.videoSecondaryInfoRenderer;
    if (!secondary) continue;
    snapshot.detailsFound = true;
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
      const match = String(owner.subscriberCountText?.simpleText || '').match(/([\d.]+[KMB]?)/);
      if (match) snapshot.subscriberCount = match[1];
    }
  }

  const related = data?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults?.results || [];
  for (const item of related) {
    const renderer = item.compactVideoRenderer;
    if (!renderer?.videoId) continue;
    const channelId = renderer.longBylineText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId || '';
    if (!channelId) continue;
    snapshot.relatedVideos.push({
      videoId: renderer.videoId,
      title: textFromRuns(renderer.title),
      channelTitle: textFromRuns(renderer.longBylineText),
      channelId,
      publishedText: renderer.publishedTimeText?.simpleText || '',
      liveStatus: relatedVideoLiveStatus(renderer),
    });
    if (snapshot.relatedVideos.length >= 20) break;
  }
  return snapshot;
}

async function cachedWatchNextEntry(videoId: string) {
  return await cache.watchNext.getAsync(videoId) as {
    data: WatchNextSnapshot;
    freshUntil?: number;
    expires: number;
  } | undefined;
}

function freshWatchNext(entry: Awaited<ReturnType<typeof cachedWatchNextEntry>>) {
  if (!entry) return null;
  // `expires` was the fresh deadline before stale-on-error caching was added.
  const freshUntil = Number(entry.freshUntil ?? entry.expires);
  return Date.now() < freshUntil ? entry.data : null;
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
    return parseWatchNextSnapshot(data);
  }), { attempts: 2, baseDelayMs: 200 });
}

async function getWatchNextSnapshot(videoId: string) {
  const initialEntry = await cachedWatchNextEntry(videoId);
  const cached = freshWatchNext(initialEntry);
  if (cached) return cached;
  let staleSnapshot = initialEntry?.data || null;
  return runBoundedSingleFlight(watchNextInflight, videoId, async () => {
    const doubleCheckedEntry = await cachedWatchNextEntry(videoId);
    const doubleChecked = freshWatchNext(doubleCheckedEntry);
    if (doubleChecked) return doubleChecked;
    staleSnapshot = doubleCheckedEntry?.data || staleSnapshot;

    const lockKey = `watch-next:${videoId}`;
    let lockToken: string | null = null;
    let renewTimer: NodeJS.Timeout | null = null;
    if (hasRedis() && hasCacheRedis()) {
      lockToken = await acquireLock(lockKey, WATCH_NEXT_LOCK_LEASE_MS);
      if (!lockToken) {
        // Another worker is already refreshing this video. A complete stale
        // snapshot is preferable to making this request wait and poll Redis.
        if (staleSnapshot) {
          incrementMetric('watch_next_stale_fallbacks_total', { reason: 'refresh_in_progress' });
          return staleSnapshot;
        }
        const waitStartedAt = Date.now();
        const deadline = waitStartedAt + WATCH_NEXT_LOCK_WAIT_MS;
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 250 + Math.random() * 250));
          const sharedEntry = await cachedWatchNextEntry(videoId);
          const shared = freshWatchNext(sharedEntry);
          if (shared) {
            observeMetric('watch_next_lock_wait_seconds', (Date.now() - waitStartedAt) / 1000, { result: 'cache_hit' });
            return shared;
          }
          staleSnapshot = sharedEntry?.data || staleSnapshot;
        }
        incrementMetric('watch_next_coordination_fallbacks_total', { reason: 'wait_timeout' });
      } else if (lockToken !== 'local') {
        renewTimer = setInterval(() => {
          void renewLock(lockKey, lockToken!, WATCH_NEXT_LOCK_LEASE_MS);
        }, Math.floor(WATCH_NEXT_LOCK_LEASE_MS / 3));
        renewTimer.unref?.();
      }
    }

    try {
      if (lockToken) {
        const afterLockEntry = await cachedWatchNextEntry(videoId);
        const afterLock = freshWatchNext(afterLockEntry);
        if (afterLock) return afterLock;
        staleSnapshot = afterLockEntry?.data || staleSnapshot;
      }
      try {
        const snapshot = await fetchWatchNextSnapshot(videoId);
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
  getWatchNextSnapshot,
  parseWatchNextSnapshot,
};
export type { WatchNextSnapshot };
