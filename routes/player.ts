import { Router, Request, Response } from 'express';
import { ensureAuth, createStreamToken } from '../auth.js';
import {
  enrichFromNext,
  getPlaylistDetails,
  getSubscriptionFeedRefreshStatus,
  getTodayAutoplayNextVideo,
  getVideoDetails,
  getWatchNextSnapshot,
  sanitizePlaylistId,
  startSubscriptionFeedRefreshIfDue,
  subscriptionFeedRefreshTopic,
} from '../youtube/index.js';
import { buildMPD } from './stream/index.js';
import { mpdCache } from './stream/shared.js';
import db from '../db.js';
import { listDownloadedFormats } from '../lib/download-files.js';
import { runtimeAssetUrl } from '../lib/runtime-assets.js';
import { subscribeTaskEvents } from '../lib/task-events.js';

const router = Router();
const TODAY_AUTOPLAY_EVENT_WAIT_MS = Math.max(1_000,
  Number(process.env.TODAY_AUTOPLAY_EVENT_WAIT_MS) || 5_000);
const INITIAL_PLAYER_DETAILS_WAIT_MS = Math.max(500,
  Number(process.env.INITIAL_PLAYER_DETAILS_WAIT_MS) || 3_000);

type AutoplayNextCandidate = {
  videoId: string;
  title: string;
  channelTitle: string;
  channelId: string;
};

async function resolveRecommendedNextVideo(
  userId: string,
  currentVideoId: string,
): Promise<AutoplayNextCandidate | null> {
  const snapshot = await getWatchNextSnapshot(currentVideoId);
  const candidates = snapshot.relatedVideos.filter(candidate => (
    candidate.videoId !== currentVideoId
    && /^[A-Za-z0-9_-]{11}$/.test(candidate.videoId)
    && candidate.liveStatus === 'not_live'
  ));
  if (candidates.length === 0) return null;

  const videoIds = candidates.map(candidate => candidate.videoId);
  const channelIds = [...new Set(candidates.map(candidate => candidate.channelId).filter(Boolean))];
  const [signals, storedLiveStatuses] = await Promise.all([
    Promise.resolve(db.getExploreUserSignals(userId, videoIds, channelIds, 90)).catch(() => null),
    Promise.resolve(db.getLiveStatuses(videoIds)).catch(() => ({} as Record<string, string>)),
  ]);
  const dismissed = new Set(signals?.dismissedVideoIds || []);
  const muted = new Set(signals?.mutedChannelIdRows || []);
  const disliked = new Set((signals?.ratingRows || [])
    .filter(row => row.rating < 0)
    .map(row => row.video_id));

  const selected = candidates.find(candidate => {
    const storedStatus = storedLiveStatuses[candidate.videoId] || '';
    return !dismissed.has(candidate.videoId)
      && !disliked.has(candidate.videoId)
      && !muted.has(candidate.channelId)
      && storedStatus !== 'is_live'
      && storedStatus !== 'is_upcoming';
  });
  return selected ? {
    videoId: selected.videoId,
    title: selected.title,
    channelTitle: selected.channelTitle,
    channelId: selected.channelId,
  } : null;
}

function playerDrmServers(): Record<string, string> {
  const servers: Record<string, string> = {};
  if (process.env.WIDEVINE_LICENSE_URL) {
    servers['com.widevine.alpha'] = process.env.WIDEVINE_LICENSE_URL;
  }
  return servers;
}

async function resolveTodayNextFromFeedEvents(
  userId: string,
  refreshPending: boolean,
  resolveCandidate: () => Promise<string | null>,
) {
  if (!refreshPending) return resolveCandidate();

  // Subscribe before the first lookup. A batch committed during that lookup
  // queues one more lookup, so correctness does not depend on event timing.
  return new Promise<string | null>((resolve) => {
    let settled = false;
    let querying = false;
    let recheck = false;
    let terminal = false;
    let unsubscribe = () => {};
    const timer = setTimeout(() => finish(null), TODAY_AUTOPLAY_EVENT_WAIT_MS);
    timer.unref?.();

    function finish(videoId: string | null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(videoId);
    }

    async function check() {
      if (settled) return;
      if (querying) {
        recheck = true;
        return;
      }
      querying = true;
      try {
        do {
          recheck = false;
          const videoId = await resolveCandidate();
          if (videoId) {
            finish(videoId);
            return;
          }
        } while (recheck && !settled);
        if (terminal) finish(null);
      } catch {
        finish(null);
      } finally {
        querying = false;
      }
    }

    void (async () => {
      const release = await subscribeTaskEvents(subscriptionFeedRefreshTopic(userId), event => {
        if (event.status === 'changed') void check();
        else if (event.status === 'complete' || event.status === 'failed') {
          terminal = true;
          void check();
        }
      });
      if (settled) {
        release();
        return;
      }
      unsubscribe = release;
      terminal = await getSubscriptionFeedRefreshStatus(userId) === 'idle';
      await check();
    })().catch(() => finish(null));
  });
}

async function getLocalPlaylistDetails(userId: string, playlistId: string, requestedIndex = 1) {
  const saved = await Promise.resolve(db.getSavedPlaylist(userId, playlistId));
  if (!saved || (saved.playlist_type !== 'local' && saved.playlist_type !== 'imported')) return null;
  const limit = 50;
  const startPosition = Math.max(0, requestedIndex - Math.floor(limit / 2) - 1);
  const page = await Promise.resolve(db.getLocalPlaylistItemsCursorPage(
    userId,
    playlistId,
    limit,
    { position: startPosition, createdAt: '9999-12-31T23:59:59.999Z', videoId: 'zzzzzzzzzzzzzzzz' },
    'next',
  ));
  const rows = page.items;
  const items = rows.map(row => ({
    videoId: row.video_id,
    title: row.title || row.video_id,
    channelTitle: row.channel_title || '',
    channelId: row.channel_id || '',
    lengthText: '',
    index: row.position,
    available: true,
    unavailableReason: '',
  }));
  return {
    playlistId,
    title: saved.title,
    channelTitle: '',
    channelId: '',
    itemCountText: saved.item_count_text || '0 videos',
    thumbnailVideoId: items[0]?.videoId || '',
    items,
    nextPageToken: null,
  };
}

type PlaylistSource =
  | Awaited<ReturnType<typeof getPlaylistDetails>>
  | NonNullable<Awaited<ReturnType<typeof getLocalPlaylistDetails>>>;

function buildPlaylistContext(fetchedPlaylist: PlaylistSource | null, videoId: string, requestedPlaylistIndex: number) {
  if (!fetchedPlaylist || fetchedPlaylist.items.length === 0) return null;
  const foundArrayIndex = fetchedPlaylist.items.findIndex((item) => item.videoId === videoId);
  const currentIndex = foundArrayIndex >= 0 ? fetchedPlaylist.items[foundArrayIndex].index : requestedPlaylistIndex;
  const prev = currentIndex > 1
    ? fetchedPlaylist.items.slice(0, foundArrayIndex >= 0 ? foundArrayIndex : 0).reverse().find((item) => item.available && item.videoId) || null
    : null;
  const next = currentIndex > 0 && foundArrayIndex >= 0
    ? fetchedPlaylist.items.slice(foundArrayIndex + 1).find((item) => item.available && item.videoId) || null
    : null;
  const buildPlaylistWatchUrl = (item: { videoId: string; index: number } | null) => item
    ? `/watch?v=${item.videoId}&list=${encodeURIComponent(fetchedPlaylist.playlistId)}&index=${item.index}`
    : '';
  return {
    ...fetchedPlaylist,
    currentIndex,
    prevUrl: buildPlaylistWatchUrl(prev),
    nextUrl: buildPlaylistWatchUrl(next),
  };
}

// Preserve data that is already cached/synchronous without allowing optional
// remote metadata to hold the player document open.
function resolveThisTurn<T>(promise: Promise<T>): Promise<T | null> {
  return Promise.race([
    promise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 0)),
  ]);
}

// The shell and its media preloads are flushed first. While the browser starts
// those downloads, give Watch Next a bounded opportunity to provide the title,
// description, and public channel stats for the initial server-rendered body.
function resolveWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    timer.unref?.();
    promise.then(value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
  });
}

async function getInitialPlayerDetails(videoId: string) {
  const video = await getVideoDetails(videoId);
  const subscriberCountUnresolved = video.subscriberCount == null
    && video.subscriberCountResolved !== true;
  const publishedAtUnresolved = !Number.isFinite(Date.parse(String(video.publishedAt || '')));
  await enrichFromNext(video, {
    // Upgrade an old "complete" cache record immediately. New records can use
    // a fresh shared Watch Next snapshot without bypassing its cache.
    forceRefresh: (subscriberCountUnresolved || publishedAtUnresolved)
      && Boolean(video.enrichmentAttemptedAt),
  });
  return video;
}

router.get('/', ensureAuth, async (req, res) => {
  const videoId = req.query.v as string;
  if (!videoId) return res.redirect('/');
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.status(400).end('Invalid video ID');
  const playlistId = sanitizePlaylistId(req.query.list);
  const requestedPlaylistIndex = Math.max(1, parseInt(String(req.query.index || '0'), 10) || 0);
  const tRaw = String(req.query.t || '0').replace(/s$/, '');
  const startTime = parseInt(tRaw, 10) || 0;

  // Generate stream token early so preload links can include it
  const streamToken = createStreamToken(videoId);

  // Check L1 cache for a valid DASH MPD to inline into the HTML (skip manifest fetch).
  // BaseURL paths stay fully qualified so native and fallback parsers resolve
  // them consistently when the manifest is passed as inline data.
  const cachedMpd = mpdCache.get(videoId);
  const origin = req.protocol + '://' + req.get('host');
  const inlineMPD = (cachedMpd && typeof cachedMpd.data === 'string' && Date.now() < cachedMpd.expires)
    ? cachedMpd.data.replace(/<BaseURL>\//g, `<BaseURL>${origin}/`) : '';
  const inlineVia = (inlineMPD && cachedMpd.meta?.via) ? (cachedMpd.meta.via + '/' + cachedMpd.meta.playback) : '';

  // Kick off MPD build immediately — yt-dlp starts now instead of waiting
  // for the browser to receive HTML and fire a prefetch request
  buildMPD(videoId).catch(() => {});

  const videoP = getInitialPlayerDetails(videoId).catch(() => null);
  const bootstrapP = Promise.resolve(
    db.getPlayerBootstrapData(req.session.userId, videoId, startTime === 0),
  );
  const downloadedFormatsP = listDownloadedFormats(videoId);
  // Local playlists are an inexpensive DB lookup. Remote YouTube playlist
  // context starts in the browser only after the playback provider is ready,
  // so it cannot consume an extraction slot or bandwidth during startup.
  const playlistP = playlistId
    ? getLocalPlaylistDetails(req.session.userId, playlistId, requestedPlaylistIndex).catch(() => null)
    : Promise.resolve(null);

  // Flush shell with the native player + preload in head. Runtime asset hashes
  // are captured at process startup, so the dev command watches generated JS
  // and restarts after rebuilds before it can emit stale immutable cache keys.
  // The browser starts loading these resources while cache/DB metadata resolves.
  // Shaka remains a lazy emergency fallback only.
  await res.flushShell({
    activeTab: null,
    mainClass: 'player-page',
    extraHead: `<link rel="preload" href="/api/stream/${videoId}/poster" as="image" fetchpriority="high">\n` +
      (inlineMPD ? '' : `  <link rel="preload" href="/api/stream/${videoId}/dash.mpd?token=${streamToken}" as="fetch" crossorigin fetchpriority="high">\n`) +
      `  <script src="${runtimeAssetUrl('native-player-engine.min.js')}" defer fetchpriority="high"><\/script>\n` +
      `  <script src="${runtimeAssetUrl('player-telemetry.min.js')}" defer fetchpriority="low"><\/script>\n` +
      `  <script src="${runtimeAssetUrl('player-page.min.js')}" defer fetchpriority="low"><\/script>`
  });

  try {
    const [initialVideo, fetchedPlaylist, bootstrap, downloadedFormats] = await Promise.all([
      resolveWithin(videoP, INITIAL_PLAYER_DETAILS_WAIT_MS),
      resolveThisTurn(playlistP),
      bootstrapP,
      downloadedFormatsP,
    ]);
    let video = initialVideo;
    if (!video || !video.title) {
      if (bootstrap.display) {
        video = {
          videoId,
          title: bootstrap.display.title,
          channelTitle: bootstrap.display.channelTitle,
          channelId: bootstrap.display.channelId,
          channelHandle: bootstrap.display.channelHandle || '',
          description: '', publishedAt: bootstrap.publishedAt, viewCount: null, likeCount: null,
        };
      } else if (bootstrap.download) {
        video = {
          videoId,
          title: bootstrap.download.title,
          channelTitle: bootstrap.download.channel_title,
          description: '', channelId: '', publishedAt: bootstrap.publishedAt, viewCount: null, likeCount: null,
        };
      }
    }
    if (!video) {
      video = {
        videoId,
        title: '',
        channelTitle: '',
        description: '',
        channelId: '',
        publishedAt: bootstrap.publishedAt,
        viewCount: null,
        likeCount: null,
        liveStatus: bootstrap.liveStatus || undefined,
      };
    } else if (!video.title) {
      video = { ...video, title: '' };
    }
    if (!video.publishedAt && bootstrap.publishedAt) {
      video = { ...video, publishedAt: bootstrap.publishedAt };
    }
    if (!video.liveStatus && bootstrap.liveStatus) {
      video = { ...video, liveStatus: bootstrap.liveStatus };
    }
    // The ID is an internal routing key, not user-facing metadata. Older
    // caches may contain it as a title fallback; keep the title pending until
    // playlist context or authoritative details supplies a real value.
    if (video.title === videoId) video = { ...video, title: '' };
    // Pass saved watch position so the player can seek before buffering starts
    const savedPosition = startTime === 0
      ? (bootstrap.watchTime?.last_position || 0)
      : 0;
    // Check if this video has a completed local download — pass the height
    // so the player can pin ABR and serve from disk instead of YouTube.
    // Map YouTube itags to known heights (avoids dependency on formatCache).
    const itagHeight: Record<string, number> = {
      '160': 144, '133': 240, '134': 360, '135': 480, '136': 720,
      '137': 1080, '298': 720, '299': 1080, '264': 1440, '271': 1440,
      '313': 2160, '304': 720, '303': 1080, '308': 1440, '315': 2160,
      '330': 144, '331': 240, '332': 360, '333': 480, '334': 720,
      '335': 1080, '336': 1440, '337': 2160,
      '394': 144, '395': 240, '396': 360, '397': 480, '398': 720,
      '399': 1080, '400': 1440, '401': 2160, '571': 4320,
    };
    let downloadedHeight = 0;
    for (const entry of downloadedFormats) {
      const h = itagHeight[entry.formatId] || 0;
      if (h > downloadedHeight) downloadedHeight = h;
    }
    const playlist = buildPlaylistContext(fetchedPlaylist, videoId, requestedPlaylistIndex);
    await res.streamContent('player-shell', {
      video,
      tags: bootstrap.tags,
      startTime,
      streamToken,
      currentRating: bootstrap.rating,
      savedPosition,
      inlineMPD,
      inlineVia,
      downloadedHeight,
      playerDrmServers: playerDrmServers(),
      playlist,
      requestedPlaylistId: playlistId,
      requestedPlaylistIndex,
    });
  } catch (err) {
    console.error('Player error:', err.message);
    res.streamError('Failed to load video');
  }
});

// Playlist UI and previous/next actions are secondary to playback startup.
router.get('/playlist-context', ensureAuth, async (req, res) => {
  try {
    const videoId = String(req.query.v || '');
    const playlistId = sanitizePlaylistId(req.query.list);
    const requestedPlaylistIndex = Math.max(1, parseInt(String(req.query.index || '0'), 10) || 0);
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !playlistId) {
      return res.status(400).json({ error: 'Invalid video or playlist ID' });
    }
    const fetchedPlaylist = await getLocalPlaylistDetails(
      req.session.userId, playlistId, requestedPlaylistIndex,
    ) || await getPlaylistDetails(playlistId);
    const playlist = buildPlaylistContext(fetchedPlaylist, videoId, requestedPlaylistIndex);
    if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
    return res.json(playlist);
  } catch (err) {
    return res.status(502).json({ error: err instanceof Error ? err.message : 'Playlist unavailable' });
  }
});

// Resolve the small piece of metadata needed to identify the page immediately.
// This is deliberately separate from the heavier details/recommendation request:
// a title must not depend on playback starting, while views, likes, description,
// and autoplay recommendations can remain supplemental.
router.get('/identity', ensureAuth, async (req, res) => {
  try {
    const videoId = req.query.v;
    if (typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return res.status(400).json({ error: 'Invalid video ID' });
    }

    const video = await getVideoDetails(videoId);
    if (!video.title || video.title === videoId) await enrichFromNext(video);
    return res.json({
      title: video.title && video.title !== videoId ? video.title : '',
      channelTitle: video.channelTitle || '',
      channelId: video.channelId || '',
      channelHandle: video.channelHandle || '',
    });
  } catch (err) {
    return res.status(502).json({ error: err instanceof Error ? err.message : 'Video identity unavailable' });
  }
});

// Refresh/fallback endpoint for details that missed the bounded initial-render
// window, and for live metadata that changes while the page remains open.
router.get('/details', ensureAuth, async (req, res) => {
  try {
    const videoId = req.query.v;
    if (typeof videoId !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return res.status(400).json({ error: 'Invalid video ID' });
    }

    // Recommendation and details share the same bounded Watch Next snapshot.
    // Start them together so autoplay-next adds no serial upstream wait.
    const autoplayNextP = resolveRecommendedNextVideo(req.session.userId, videoId)
      .catch(() => null);
    const video = await getVideoDetails(videoId);

    // Enrich with Innertube next data (description, channel, likes, @handles)
    // An earlier identity/background attempt may have cached an incomplete
    // envelope with a retry backoff. The user-visible details request gets one
    // fresh attempt instead of serving that known miss for the next minute.
    const subscriberCountUnresolved = video.subscriberCount == null
      && video.subscriberCountResolved !== true;
    const publishedAtUnresolved = !Number.isFinite(Date.parse(String(video.publishedAt || '')));
    await enrichFromNext(video, {
      forceRefresh: subscriberCountUnresolved || publishedAtUnresolved
        || (video.detailsComplete !== true && Boolean(video.enrichmentAttemptedAt)),
    });

    res.json({ ...video, autoplayNext: await autoplayNextP });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Resolve Today autoplay only when playback advances. The request subscribes
// to the existing feed task while it is active and performs no interval poll.
router.post('/today-next', ensureAuth, async (req, res) => {
  const currentVideoId = String(req.body?.videoId || '');
  const feedSession = String(req.body?.feedSession || '');
  const startedAt = Number(req.body?.startedAt);
  const rawSeen: unknown[] = Array.isArray(req.body?.seen) ? req.body.seen : [];
  const seen = [...new Set<string>(rawSeen
    .map(value => String(value || ''))
    .filter(value => /^[A-Za-z0-9_-]{11}$/.test(value)))]
    .slice(0, 2_000);
  if (!/^[A-Za-z0-9_-]{11}$/.test(currentVideoId)
    || !/^[0-9a-f-]{8,80}$/i.test(feedSession)
    || !Number.isFinite(startedAt)
    || startedAt < Date.now() - 48 * 60 * 60_000
    || startedAt > Date.now() + 5 * 60_000) {
    return res.status(400).json({ error: 'Invalid Today playback context' });
  }

  try {
    const refresh = await startSubscriptionFeedRefreshIfDue(req.session.userId);
    const findCandidate = () => getTodayAutoplayNextVideo(
      req.session.userId,
      currentVideoId,
      seen,
      startedAt,
    );
    const videoId = await resolveTodayNextFromFeedEvents(
      req.session.userId,
      refresh.status === 'pending',
      findCandidate,
    );
    return res.json({ videoId });
  } catch {
    return res.status(503).json({ error: 'Today playback is temporarily unavailable' });
  }
});

// Token refresh — returns a fresh stream token without a full page reload.
// Used by the player engine when a server restart invalidates the old token.
// Session-authed (no stream token needed), lightweight JSON response.
router.get('/token', ensureAuth, (req, res) => {
  const videoId = req.query.v as string;
  if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });
  res.json({ token: createStreamToken(videoId) });
});

// Path-based video URLs → /watch?v=videoId
// Used for legacy /watch/:videoId links and YouTube /live/:videoId share links
// (the latter is mounted at /live in server.ts).
export function redirectPathVideoId(req: Request<{ videoId: string }>, res: Response) {
  const videoId = req.params.videoId;
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.status(400).end();
  const t = parseInt(req.query.t as string, 10) || 0;
  res.redirect('/watch?v=' + videoId + (t ? '&t=' + t : ''));
}

// Legacy path-based URLs: /watch/:videoId → /watch?v=videoId
router.get('/:videoId', redirectPathVideoId);

export default router;
