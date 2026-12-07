import { operationalEnvironment } from '../lib/runtime-config.js';
/**
 * Today's videos — aggregates recent videos from all subscribed channels.
 */
import { feedDatabase as db } from '../lib/database-repositories.js';
import { cache, TODAY_TTL } from './shared.js';
import {
  getSubscriptionFeedRefreshStatus,
  getSubscriptionFeedVersion,
  resolveSubscriptionFeedRefreshCompletion,
  startSubscriptionFeedRefreshIfDue,
} from './feed-refresh.js';
import type { CursorDirection, TodayPageCursor } from '../types.js';

const TODAY_COLD_START_BUDGET_MS = 1500;
const TODAY_INCREMENTAL_TTL_MS = Math.min(TODAY_TTL, Math.max(60_000, Number(operationalEnvironment.TODAY_INCREMENTAL_TTL_MS) || 5 * 60_000));
// The Today view should contain a normal busy day's complete feed. The old
// default of 60 made the result look nondeterministic: the exact same refresh
// path was complete on quiet days and silently moved the 61st upload onto a
// continuation on busy days. The database query is already bounded at 200, so
// use that existing safety ceiling as the default as well. Deployments that
// deliberately prefer smaller pages can still opt in with TODAY_PAGE_SIZE.
const TODAY_PAGE_SIZE = Math.min(200, Math.max(20, Number(operationalEnvironment.TODAY_PAGE_SIZE) || 200));
// Today is already bounded by local midnight and cursor pagination. Do not
// apply Explore's per-channel shortlist to this chronological feed: successive
// 15-entry RSS windows can legitimately accumulate more than 30 same-day
// uploads for one channel.
const TODAY_PER_CHANNEL_LIMIT = 2_147_483_647;
const TODAY_AUTOPLAY_SCAN_PAGE_SIZE = 200;
const TODAY_AUTOPLAY_MAX_SCAN = 2_000;

function formatDuration(seconds: number) {
  const value = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const remainder = value % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

interface TodayCursorToken extends TodayPageCursor {
  direction: CursorDirection;
}

function decodeTodayCursor(value: unknown): TodayCursorToken | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return null;
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<TodayCursorToken>;
    if (decoded.direction !== 'older' && decoded.direction !== 'newer') return null;
    if (typeof decoded.publishedAt !== 'string' || decoded.publishedAt.length > 64) return null;
    if (!Number.isFinite(new Date(decoded.publishedAt).getTime())) return null;
    if (typeof decoded.videoId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(decoded.videoId)) return null;
    return {
      publishedAt: decoded.publishedAt,
      videoId: decoded.videoId,
      direction: decoded.direction,
    };
  } catch {
    return null;
  }
}

function encodeTodayCursor(row: TodayPageCursor, direction: CursorDirection): string {
  return Buffer.from(JSON.stringify({
    publishedAt: row.publishedAt,
    videoId: row.videoId,
    direction,
  })).toString('base64url');
}

function todayPageRequestKey(requestedCursor: unknown) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const cursor = decodeTodayCursor(requestedCursor);
  const cursorKey = cursor
    ? `${cursor.direction}:${cursor.publishedAt}:${cursor.videoId}`
    : 'first';
  return `${today.toISOString()}:${TODAY_PAGE_SIZE}:${cursorKey}`;
}

async function getTodayCacheVersion(userId: string) {
  return getSubscriptionFeedVersion(userId);
}

function todayPageCacheKey(userId: string, version: string, requestedCursor: unknown) {
  return `${userId}:${version}:${todayPageRequestKey(requestedCursor)}`;
}

// Read only the requested page and its render metadata. The former 5,000-row
// snapshot made every cache refresh pay for pages the user never visited.
async function readTodayVideosPage(userId: string, requestedCursor: unknown) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayISO = today.toISOString();
  const token = decodeTodayCursor(requestedCursor);
  const direction = token?.direction || 'older';
  const page = await db.getRssVideosCursorPageForUser(
    userId,
    todayISO,
    TODAY_PER_CHANNEL_LIMIT,
    TODAY_PAGE_SIZE,
    token ? { publishedAt: token.publishedAt, videoId: token.videoId } : null,
    direction,
  );
  const durationSeconds: Record<string, number> = {};
  const durations: Record<string, string> = {};
  const liveStatuses: Record<string, string> = {};
  const viewCounts: Record<string, number> = {};
  const publishedAt: Record<string, string> = {};
  const titles: Record<string, string> = {};
  const channelTitles: Record<string, string> = {};
  const channelIds: Record<string, string> = {};
  const categoryIds: Record<string, string> = {};
  const categoryTitles: Record<string, string> = {};
  const videos = page.items.map(row => {
    const duration = Number(row.duration) || 0;
    if (duration > 0) {
      durationSeconds[row.video_id] = duration;
      durations[row.video_id] = formatDuration(duration);
    }
    liveStatuses[row.video_id] = row.live_status || 'not_live';
    if (row.view_count != null) viewCounts[row.video_id] = Number(row.view_count);
    if (row.published_at) publishedAt[row.video_id] = row.published_at;
    if (row.title) titles[row.video_id] = row.title;
    if (row.sub_title) channelTitles[row.video_id] = row.sub_title;
    if (row.channel_id) channelIds[row.video_id] = row.channel_id;
    if (row.category_id) categoryIds[row.video_id] = row.category_id;
    if (row.category_title) categoryTitles[row.video_id] = row.category_title;
    return {
      videoId: row.video_id,
      title: row.title,
      thumbnail: `https://i.ytimg.com/vi/${row.video_id}/mqdefault.jpg`,
      channelTitle: row.sub_title || '',
      channelId: row.channel_id,
      publishedAt: row.published_at,
    };
  });
  const firstRow = page.items[0];
  const lastRow = page.items[page.items.length - 1];
  const prevCursor = firstRow && (
    direction === 'newer' ? page.hasMore : token !== null
  ) ? encodeTodayCursor({ publishedAt: firstRow.published_at, videoId: firstRow.video_id }, 'newer') : null;
  const nextCursor = lastRow && (
    direction === 'older' ? page.hasMore : token !== null
  ) ? encodeTodayCursor({ publishedAt: lastRow.published_at, videoId: lastRow.video_id }, 'older') : null;
  return {
    videos,
    cardMetadata: {
      durationSeconds, durations, liveStatuses, viewCounts, publishedAt,
      titles, channelTitles, channelIds,
      categoryIds, categoryTitles,
    },
    pageSize: TODAY_PAGE_SIZE,
    prevCursor,
    nextCursor,
  };
}

async function publishTodayPage(userId, requestedCursor) {
  const page = await readTodayVideosPage(userId, requestedCursor);
  const version = await getTodayCacheVersion(userId);
  await cache.todayVideos.setAsync(todayPageCacheKey(userId, version, requestedCursor), {
    data: page,
    expires: Date.now() + TODAY_INCREMENTAL_TTL_MS,
  });
  return page;
}

// Today's videos using RSS (no API quota). Feed freshness is independent of
// the small page snapshots, so pagination cannot repeatedly enqueue RSS work.
async function getTodayVideosPage(userId, requestedCursor) {
  const version = await getTodayCacheVersion(userId);
  const cacheKey = todayPageCacheKey(userId, version, requestedCursor);
  const staleLocal = cache.todayVideos.get(cacheKey);
  const shared = await cache.todayVideos.getAsync(cacheKey);
  const cached = shared || staleLocal;
  // An empty snapshot is only evidence that no normalized RSS rows existed
  // when it was built. Feed refreshes publish rows independently, so treating
  // that snapshot as authoritative can hide newly-arrived videos until the
  // page cache expires. Recheck the bounded database page for empty snapshots.
  const cachedHasVideos = cached?.data?.videos?.length > 0;
  if (cachedHasVideos && Date.now() < cached.expires) {
    const refreshStatus = await getSubscriptionFeedRefreshStatus(userId);
    return refreshStatus === 'pending'
      ? { ...cached.data, refreshing: true }
      : cached.data;
  }
  if (cachedHasVideos) {
    publishTodayPage(userId, requestedCursor).catch(err =>
      console.error('Background page refresh failed:', err.message)
    );
    const refreshStart = await startSubscriptionFeedRefreshIfDue(userId);
    return refreshStart.status === 'pending'
      ? { ...cached.data, refreshing: true }
      : cached.data;
  }

  const fromDb = await readTodayVideosPage(userId, requestedCursor);
  if (fromDb.videos.length > 0) {
    await cache.todayVideos.setAsync(cacheKey, {
      data: fromDb,
      expires: Date.now() + TODAY_INCREMENTAL_TTL_MS,
    });
    const refreshStart = await startSubscriptionFeedRefreshIfDue(userId);
    return refreshStart.status === 'pending'
      ? { ...fromDb, refreshing: true }
      : fromDb;
  }

  const refreshStart = await startSubscriptionFeedRefreshIfDue(userId);
  // An empty continuation is a valid end-of-feed result; only a cold first
  // page waits briefly for RSS data to arrive.
  if (decodeTodayCursor(requestedCursor)) {
    return fromDb;
  }
  if (refreshStart.status === 'idle') return fromDb;
  if (refreshStart.completion === null) return { ...fromDb, refreshing: true };
  const refresh = resolveSubscriptionFeedRefreshCompletion(refreshStart.completion);
  const first = await Promise.race([
    refresh.then(async refreshStatus => refreshStatus === 'pending'
      ? { done: false as const, data: null }
      : {
          done: true as const,
          data: refreshStatus === 'refreshed'
            ? await publishTodayPage(userId, requestedCursor)
            : fromDb,
        }
    ).catch(() => ({ done: true as const, data: fromDb })),
    new Promise<{ done: false; data: null }>(resolve => {
      const timer = setTimeout(() => resolve({ done: false, data: null }), TODAY_COLD_START_BUDGET_MS);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]);
  if (first.done) return first.data;
  // Do not present a definitive empty state while the first RSS refresh is
  // still running. The view waits for a one-shot completion event rather than
  // repeatedly polling in the background.
  return { ...fromDb, refreshing: true };
}

async function getTodayVideos(userId) {
  return (await getTodayVideosPage(userId, null)).videos;
}

/**
 * Resolve a Today playback session against the current normalized feed.
 * Continue downward through the page order first. Once that sequence has been
 * consumed, wrap only to uploads published after the session began so an
 * older, initially-visible card cannot send autoplay into a loop.
 */
async function getTodayAutoplayNextVideo(
  userId: string,
  currentVideoId: string,
  seenVideoIds: string[],
  startedAt: number,
): Promise<string | null> {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const seen = new Set(seenVideoIds);
  seen.add(currentVideoId);
  let cursor: TodayPageCursor | null = null;
  let scanned = 0;
  let passedCurrent = false;
  let newestUnseenAfterStart: string | null = null;

  while (scanned < TODAY_AUTOPLAY_MAX_SCAN) {
    const page = await db.getRssVideosCursorPageForUser(
      userId,
      midnight.toISOString(),
      TODAY_PER_CHANNEL_LIMIT,
      Math.min(TODAY_AUTOPLAY_SCAN_PAGE_SIZE, TODAY_AUTOPLAY_MAX_SCAN - scanned),
      cursor,
      'older',
    );
    if (page.items.length === 0) break;

    for (const row of page.items) {
      scanned++;
      if (row.video_id === currentVideoId) {
        passedCurrent = true;
        continue;
      }
      if (seen.has(row.video_id) || row.live_status === 'is_upcoming') continue;
      if (passedCurrent) return row.video_id;
      if (newestUnseenAfterStart === null && Date.parse(row.published_at) > startedAt) {
        newestUnseenAfterStart = row.video_id;
      }
    }

    if (!page.hasMore || scanned >= TODAY_AUTOPLAY_MAX_SCAN) break;
    const last = page.items[page.items.length - 1];
    cursor = { publishedAt: last.published_at, videoId: last.video_id };
  }

  return newestUnseenAfterStart;
}

function paginateTodayVideos(videos, requestedPage, pageSize = TODAY_PAGE_SIZE) {
  const boundedPageSize = Math.min(200, Math.max(1, Number(pageSize) || TODAY_PAGE_SIZE));
  const totalResults = videos.length;
  const totalPages = Math.max(1, Math.ceil(totalResults / boundedPageSize));
  const parsedPage = Math.max(1, Math.floor(Number(requestedPage) || 1));
  const page = Math.min(parsedPage, totalPages);
  const start = (page - 1) * boundedPageSize;
  return {
    videos: videos.slice(start, start + boundedPageSize),
    page,
    pageSize: boundedPageSize,
    totalPages,
    totalResults,
    prevPage: page > 1 ? page - 1 : null,
    nextPage: page < totalPages ? page + 1 : null,
  };
}

export {
  getTodayAutoplayNextVideo,
  getTodayVideos,
  getTodayVideosPage,
  paginateTodayVideos,
  readTodayVideosPage,
  TODAY_PAGE_SIZE,
};
