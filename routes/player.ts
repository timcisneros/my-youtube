import { operationalEnvironment, runtimeConfig } from '../lib/runtime-config.js';
import { Router, Request, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { ensureAuth, createStreamToken } from '../auth.js';
import { canManageYouTubeCookies } from '../lib/cookie-operator.js';
import {
  enrichFromNext,
  getCachedVideoDetails,
  getPlaylistDetailsAtItem,
  getSubscriptionFeedRefreshStatus,
  getTodayAutoplayNextVideo,
  getVideoDetails,
  getWatchNextSnapshot,
  readTodayVideosPage,
  sanitizePlaylistId,
  startSubscriptionFeedRefreshIfDue,
  subscriptionFeedRefreshTopic,
} from '../youtube/index.js';
import { buildMPD } from './stream/index.js';
import { preparationIdle, prepareFeedVideo } from './stream/mpd.js';
import { EXTRACTION_WAIT_MS } from './stream/extraction.js';
import { extractionInflight, mpdCache } from './stream/shared.js';
import { playbackDatabase as db } from '../lib/database-repositories.js';
import { normalizeExploreSessionId } from '../lib/explore-session.js';
import { listDownloadedFormats } from '../lib/download-files.js';
import { runtimeAssetUrl } from '../lib/runtime-assets.js';
import { runWithPlaybackTrace } from '../lib/playback-trace.js';
import { claimPrediction, predictionCandidates, selectPrediction } from '../lib/playback-prediction.js';
import { requestAdmission } from '../lib/request-admission.js';
import { videoTitle } from '../lib/video-title.js';
import { subscribeTaskEvents } from '../lib/task-events.js';
import {
  VIDEO_ID_PATTERN,
  addPlaybackQueueItem,
  activatePlaylistPlaybackQueue,
  activatePlaybackQueue,
  clearPlaybackQueue,
  createPlaybackQueue,
  extendPlaylistPlaybackQueue,
  filterPlaybackQueueItems,
  removePlaybackQueueItem,
  reorderPlaybackQueueItems,
  setRecommendedQueueNext,
  type PlaybackQueueState,
} from '../lib/playback-queue.js';
import { claimWatchPlayback, updatePlaybackQueueSession } from '../lib/playback-queue-session.js';
import { buildPlaylistContext } from '../lib/playlist-context.js';

const router = Router();
const TODAY_AUTOPLAY_EVENT_WAIT_MS = Math.max(1_000,
  Number(operationalEnvironment.TODAY_AUTOPLAY_EVENT_WAIT_MS) || 5_000);
const INITIAL_PLAYER_DETAILS_WAIT_MS = Math.max(250,
  Number(operationalEnvironment.INITIAL_PLAYER_DETAILS_WAIT_MS) || 750);
const PLAYER_OPTIONAL_DATA_WAIT_MS = Math.max(250,
  Number(operationalEnvironment.PLAYER_OPTIONAL_DATA_WAIT_MS) || 1_000);
// Keep time for manifest construction after the bounded extraction wait.
const PLAYER_MANIFEST_REQUEST_TIMEOUT_MS = EXTRACTION_WAIT_MS + 15_000;

type AutoplayNextCandidate = {
  videoId: string;
  title: string;
  channelTitle: string;
  channelId: string;
};

async function resolveRecommendedNextVideo(
  userId: string,
  currentVideoId: string,
): Promise<AutoplayNextCandidate | null | undefined> {
  const snapshot = await getWatchNextSnapshot(currentVideoId);
  const candidates = snapshot.relatedVideos.filter(candidate => (
    candidate.videoId !== currentVideoId
    && /^[A-Za-z0-9_-]{11}$/.test(candidate.videoId)
    && candidate.liveStatus === 'not_live'
  ));
  if (candidates.length === 0) return snapshot.relatedVideosResolved || snapshot.relatedVideos.length > 0 ? null : undefined;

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
  if (operationalEnvironment.WIDEVINE_LICENSE_URL) {
    servers['com.widevine.alpha'] = operationalEnvironment.WIDEVINE_LICENSE_URL;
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

async function getLocalPlaylistDetails(userId: string, playlistId: string, requestedIndex = 1, after?: number) {
  const saved = await Promise.resolve(db.getSavedPlaylist(userId, playlistId));
  if (!saved || (saved.playlist_type !== 'local' && saved.playlist_type !== 'imported')) return null;
  const limit = 50;
  const startPosition = after ?? Math.max(0, requestedIndex - Math.floor(limit / 2) - 1);
  const page = await Promise.resolve(db.getLocalPlaylistItemsCursorPage(
    userId,
    playlistId,
    limit,
    { position: startPosition, createdAt: '9999-12-31T23:59:59.999Z', videoId: 'zzzzzzzzzzzzzzzz' },
    'next',
  ));
  const rows = page.items;
  const liveStatuses = await Promise.resolve(db.getLiveStatuses(rows.map(row => row.video_id)))
    .catch(() => ({} as Record<string, string>));
  const items = rows.map(row => ({
    videoId: row.video_id,
    title: row.title || row.video_id,
    channelTitle: row.channel_title || '',
    channelId: row.channel_id || '',
    lengthText: '',
    index: row.position,
    liveStatus: liveStatuses[row.video_id] || '',
    available: liveStatuses[row.video_id] !== 'is_upcoming',
    unavailableReason: liveStatuses[row.video_id] === 'is_upcoming' ? 'Upcoming video' : '',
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

// The shell and its media preloads are flushed first. While the browser starts
// those downloads, give the lightweight identity lookup a bounded opportunity
// to provide the title for the initial server-rendered body.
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

function inlineManifest(videoId: string, origin: string) {
  const cached = mpdCache.get(videoId);
  if (typeof cached?.data !== 'string' || !(cached.expires > Date.now())) return null;
  return {
    inlineMPD: cached.data.replace(/<BaseURL>\//g, `<BaseURL>${origin}/`),
    inlineVia: cached.meta?.via ? cached.meta.via + '/' + cached.meta.playback : '',
  };
}

router.get('/', ensureAuth, async (req, res) => {
  const videoId = req.query.v as string;
  if (!videoId) return res.redirect('/');
  if (!VIDEO_ID_PATTERN.test(videoId)) return res.status(400).end('Invalid video ID');
  const playlistId = sanitizePlaylistId(req.query.list);
  const requestedPlaylistIndex = Math.max(1, parseInt(String(req.query.index || '0'), 10) || 0);
  const tRaw = String(req.query.t || '0').replace(/s$/, '');
  const startTime = parseInt(tRaw, 10) || 0;

  // Generate stream token early so preload links can include it
  const streamToken = createStreamToken(videoId);
  const playbackAttemptId = randomBytes(12).toString('hex');
  // Claim the queue before startup work can reorder watch requests. The
  // shell can flush while the session store records this attempt.
  const playbackClaim = claimWatchPlayback(req, playbackAttemptId);
  void playbackClaim.catch(() => {});

  // Check L1 cache for a valid DASH MPD to inline into the HTML (skip manifest fetch).
  // BaseURL paths stay fully qualified so native and fallback parsers resolve
  // them consistently when the manifest is passed as inline data.
  const origin = req.protocol + '://' + req.get('host');
  const manualRetry = Number(req.query.retry) > 0;

  // Kick off MPD build immediately — yt-dlp starts now instead of waiting
  // for the browser to receive HTML and fire a prefetch request
  // Only an existing manifest counts as prepared. A cold build may finish
  // during page rendering and be inlined, but its time still belongs to this tap.
  let startupState = manualRetry ? 'retry' : 'unprepared';
  let startupOrigin = 'unknown';
  const predictionSource = manualRetry ? 'none'
    : claimPrediction(req.sessionID, videoId, mpdCache.get(videoId)?.expires > Date.now());
  if (!manualRetry) runWithPlaybackTrace(playbackAttemptId, () => buildMPD(videoId, {
    onPrepared: () => { startupState = 'prepared'; startupOrigin = 'prepared'; },
    onLookup: origin => { startupOrigin = origin; },
  })).catch(() => {});

  // The watch runtime already fills missing identity data. A cold oEmbed
  // request must not hold the player document open while playback is ready.
  const videoP = getCachedVideoDetails(videoId).catch(() => null);

  // Safari issues a second manifest request when it cannot reuse the HTML
  // preload. On single-slot hosts the eager build above is sufficient.
  const preloadManifest = !manualRetry && runtimeConfig.streaming.extractionConcurrency !== 1
    && !inlineManifest(videoId, origin);
  // Flush shell with the native player + preload in head. Runtime asset hashes
  // are captured at process startup, so the dev command watches generated JS
  // and restarts after rebuilds before it can emit stale immutable cache keys.
  // The browser starts loading these resources while cache/DB metadata resolves.
  // Shaka remains a lazy emergency fallback only.
  await res.flushShell({
    activeTab: null,
    mainClass: 'player-page',
    extraHead: `<link rel="preload" href="/api/stream/${videoId}/poster" as="image" fetchpriority="high">\n` +
      (!preloadManifest ? '' : `  <link rel="preload" href="/api/stream/${videoId}/dash.mpd?token=${streamToken}&attempt=${playbackAttemptId}" as="fetch" crossorigin fetchpriority="high">\n`) +
      `  <script src="${runtimeAssetUrl('player-telemetry.min.js')}" defer fetchpriority="low"><\/script>\n` +
      `  <script src="${runtimeAssetUrl('playback-session.js')}" defer fetchpriority="high"><\/script>\n` +
      `  <script src="${runtimeAssetUrl('player-recovery-coordinator.js')}" defer fetchpriority="high"><\/script>\n` +
      `  <script src="${runtimeAssetUrl('player-abr-controller.js')}" defer fetchpriority="high"><\/script>\n` +
      `  <script src="${runtimeAssetUrl('native-player-engine.min.js')}" defer fetchpriority="high"><\/script>\n` +
      `  <script src="${runtimeAssetUrl('player-runtime.js')}" defer fetchpriority="high"><\/script>\n` +
      `  <script src="${runtimeAssetUrl('player-page.min.js')}" defer fetchpriority="high"><\/script>`
  });

  // Start local, optional page data only after the browser has received the
  // document shell. A busy SQLite/file-system read must never delay navigation
  // commit or make a clicked Today card appear to do nothing.
  const watchTimeServerMs = Date.now();
  const bootstrapP = Promise.resolve(
    db.getPlayerBootstrapData(req.session.userId, videoId, startTime === 0),
  );
  const downloadedFormatsP = listDownloadedFormats(videoId);
  // Remote YouTube playlist context starts in the browser only after the
  // playback provider is ready, so it cannot consume an extraction slot or
  // bandwidth during startup.
  const playlistP = playlistId
    ? getLocalPlaylistDetails(req.session.userId, playlistId, requestedPlaylistIndex).catch(() => null)
    : Promise.resolve(null);
  const todayP = !playlistId && typeof req.query.todayCursor === 'string'
    ? readTodayVideosPage(req.session.userId, req.query.todayCursor)
    : Promise.resolve(null);

  try {
    const [initialVideo, fetchedPlaylist, todayPage, bootstrap, downloadedFormats] = await Promise.all([
      resolveWithin(videoP, INITIAL_PLAYER_DETAILS_WAIT_MS),
      resolveWithin(playlistP, PLAYER_OPTIONAL_DATA_WAIT_MS),
      resolveWithin(todayP, PLAYER_OPTIONAL_DATA_WAIT_MS),
      resolveWithin(bootstrapP, PLAYER_OPTIONAL_DATA_WAIT_MS),
      resolveWithin(downloadedFormatsP, PLAYER_OPTIONAL_DATA_WAIT_MS),
      playbackClaim,
    ]);
    const safeBootstrap = bootstrap || {
      display: null,
      download: null,
      publishedAt: '',
      categoryId: '',
      categoryTitle: '',
      liveStatus: '',
      watchTime: null,
      watchHistoryResetRevision: null,
      tags: [],
      rating: 0,
    };
    const safeDownloadedFormats = safeBootstrap.download ? downloadedFormats || [] : [];
    let video = initialVideo;
    if (!video || !video.title) {
      if (safeBootstrap.display) {
        video = {
          videoId,
          title: safeBootstrap.display.title,
          channelTitle: safeBootstrap.display.channelTitle,
          channelId: safeBootstrap.display.channelId,
          channelHandle: safeBootstrap.display.channelHandle || '',
          description: '', publishedAt: safeBootstrap.publishedAt, viewCount: null, likeCount: null,
          categoryId: safeBootstrap.categoryId, categoryTitle: safeBootstrap.categoryTitle,
        };
      } else if (safeBootstrap.download) {
        video = {
          videoId,
          title: safeBootstrap.download.title,
          channelTitle: safeBootstrap.download.channel_title,
          description: '', channelId: '', publishedAt: safeBootstrap.publishedAt, viewCount: null, likeCount: null,
          categoryId: safeBootstrap.categoryId, categoryTitle: safeBootstrap.categoryTitle,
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
        publishedAt: safeBootstrap.publishedAt,
        viewCount: null,
        likeCount: null,
        categoryId: safeBootstrap.categoryId,
        categoryTitle: safeBootstrap.categoryTitle,
        liveStatus: safeBootstrap.liveStatus || undefined,
      };
    } else if (!video.title) {
      video = { ...video, title: '' };
    }
    if (!video.publishedAt && safeBootstrap.publishedAt) {
      video = { ...video, publishedAt: safeBootstrap.publishedAt };
    }
    if (!video.liveStatus && safeBootstrap.liveStatus) {
      video = { ...video, liveStatus: safeBootstrap.liveStatus };
    }
    if (!video.categoryId && safeBootstrap.categoryId) {
      video = {
        ...video,
        categoryId: safeBootstrap.categoryId,
        categoryTitle: video.categoryTitle || safeBootstrap.categoryTitle,
      };
    }
    // The ID is an internal routing key, not user-facing metadata. Older
    // caches may contain it as a title fallback; keep the title pending until
    // playlist context or authoritative details supplies a real value.
    const title = videoTitle(video.title, videoId) || videoTitle(safeBootstrap.display?.title, videoId)
      || videoTitle(safeBootstrap.download?.title, videoId);
    if (title !== video.title) video = { ...video, title };
    // Pass saved watch position so the player can seek before buffering starts
    const savedPosition = startTime === 0
      ? (safeBootstrap.watchTime?.last_position || 0)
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
    for (const entry of safeDownloadedFormats) {
      const h = itagHeight[entry.formatId] || 0;
      if (h > downloadedHeight) downloadedHeight = h;
    }
    const playlist = buildPlaylistContext(fetchedPlaylist, videoId, requestedPlaylistIndex);
    const todayQueue = createPlaybackQueue('today', todayPage?.videos, videoId);
    const queueForVideo = (state: PlaybackQueueState | null) => {
      const active = playlistId
        ? activatePlaylistPlaybackQueue(state, playlistId, videoId, playlist?.items, video)
        : activatePlaybackQueue(todayQueue?.currentIndex >= 0 ? todayQueue : state, videoId, video);
      return filterKnownUpcomingQueueItems({ ...active, playbackAttemptId }, videoId);
    };
    const playbackQueue = await updatePlaybackQueueSession(req, queueForVideo, playbackAttemptId)
      ?? await queueForVideo(req.session.playbackQueue ?? null);
    // A prefetch or shared-cache hit may have completed during bootstrap.
    // Pick up that generation without waiting for a pending build.
    const ready = !manualRetry ? inlineManifest(videoId, origin) : null;
    await res.streamContent('player-shell', {
      video,
      tags: safeBootstrap.tags,
      startTime,
      streamToken,
      cookieOperator: canManageYouTubeCookies(req),
      playbackAttemptId,
      startupState,
      startupOrigin: downloadedHeight && startupOrigin === 'fresh' ? 'local' : startupOrigin,
      predictionSource,
      manifestRequestTimeoutMs: PLAYER_MANIFEST_REQUEST_TIMEOUT_MS,
      deferQueuePreload: runtimeConfig.streaming.extractionConcurrency === 1,
      exploreSessionId: normalizeExploreSessionId(req.query.exploreSession),
      currentRating: safeBootstrap.rating,
      savedPosition,
      watchTimeServerMs,
      watchHistoryResetRevision: safeBootstrap.watchHistoryResetRevision,
      inlineMPD: ready?.inlineMPD || '',
      inlineVia: ready?.inlineVia || '',
      downloadedHeight,
      playerDrmServers: playerDrmServers(),
      playlist,
      requestedPlaylistId: playlistId,
      requestedPlaylistIndex,
      playbackQueue,
    });
  } catch (err) {
    console.error('Player error:', err.message);
    res.streamError('Failed to load video');
  }
});

async function filterKnownUpcomingQueueItems(state: PlaybackQueueState, currentVideoId: string) {
  const futureVideoIds = state.items.slice(state.currentIndex + 1).map(item => item.videoId);
  if (!futureVideoIds.length) return state;
  const statuses = await Promise.resolve(db.getLiveStatuses(futureVideoIds))
    .catch(() => ({} as Record<string, string>));
  const blocked = futureVideoIds.filter(videoId => statuses[videoId] === 'is_upcoming');
  return blocked.length ? filterPlaybackQueueItems(state, currentVideoId, blocked) : state;
}

// Preparing a card never claims the watch queue or records a view.
router.post('/prepare', ensureAuth, async (req, res) => {
  let videoId = String(req.body?.videoId || '');
  if (!VIDEO_ID_PATTERN.test(videoId)) return res.status(400).end();
  res.set('Cache-Control', 'no-store');
  const source = req.body.source === 'queue' || req.body.source === 'touch'
    || req.body.source === 'ranked' ? req.body.source : 'feed';
  if (source === 'ranked') {
    const cards = predictionCandidates(req.body.candidates);
    if (cards[0]?.videoId !== videoId) return res.status(400).end();
    if (!preparationIdle()) {
      return res.set('X-Playback-Preparation', 'busy').set('Retry-After', '3').status(204).end();
    }
    if (!await requestAdmission.consume('prediction', req.sessionID, 3, 0.25)) {
      return res.set('X-Playback-Preparation', 'limited').status(204).end();
    }
    // Spend the one speculative slot on a choice that still needs work.
    // A previously prepared top-ranked card must not hide the next choice.
    videoId = await selectPrediction(db, req.session.userId, cards,
      id => mpdCache.get(id)?.expires > Date.now()).catch(() => videoId);
    if (!videoId) return res.set('X-Playback-Preparation', 'skipped').status(204).end();
    res.set('X-Playback-Video', videoId);
  }
  const admit = () => req.app.extractionRateCheck?.(req.ip, videoId, true) ?? Promise.resolve(true);
  const decision = await prepareFeedVideo(videoId, admit, source, undefined, req.sessionID);
  res.set('X-Playback-Preparation', decision.state);
  if (decision.retrySeconds) res.set('Retry-After', String(decision.retrySeconds));
  res.status(204).end();
});

router.get('/queue', ensureAuth, async (req, res) => {
  const currentVideoId = String(req.query.v || '');
  if (!VIDEO_ID_PATTERN.test(currentVideoId)) {
    return res.status(400).json({ error: 'Invalid current video ID' });
  }
  const state = activatePlaybackQueue(req.session.playbackQueue, currentVideoId);
  return res.json(await filterKnownUpcomingQueueItems(state, currentVideoId));
});

function queueBelongsToPlayback(state: PlaybackQueueState | null, videoId: string, attemptId: string) {
  if (!state) return !attemptId;
  return state.items[state.currentIndex]?.videoId === videoId
    && (!attemptId || state.playbackAttemptId === attemptId);
}

router.post('/queue', ensureAuth, async (req, res) => {
  const action = String(req.body?.action || '');
  const currentVideoId = String(req.body?.currentVideoId || '');
  const suppliedAttemptId = String(req.body?.playbackAttemptId || '');
  if (!VIDEO_ID_PATTERN.test(currentVideoId)) {
    return res.status(400).json({ error: 'Invalid current video ID' });
  }

  const playlistId = action === 'replace' && req.body?.source === 'playlist'
    ? sanitizePlaylistId(req.body?.playlistId)
    : '';
  const startsQueue = action === 'replace' && !playlistId && !suppliedAttemptId;
  const playbackAttemptId = suppliedAttemptId || (startsQueue ? '' : req.session.playbackQueue?.playbackAttemptId || '');
  const isCurrentPlayback = (state: PlaybackQueueState | null) => startsQueue
    || queueBelongsToPlayback(state, currentVideoId, playbackAttemptId);
  if (!isCurrentPlayback(req.session.playbackQueue ?? null)) {
    return res.status(409).json({ error: 'Playback changed in another player. Reopen this video to edit its queue.' });
  }

  let apply: (state: PlaybackQueueState | null) => PlaybackQueueState | null;
  if (action === 'replace') {
    const source = req.body?.source === 'today' || req.body?.source === 'playlist'
      ? req.body.source
      : 'recommended';
    const replacement = createPlaybackQueue(source, req.body?.items, currentVideoId);
    if (!replacement || replacement.currentIndex < 0) {
      return res.status(400).json({ error: 'Queue must include the current video' });
    }
    apply = state => {
      if (!playlistId) return replacement;
      if (state?.playlistId !== playlistId) return state;
      if (state.playlistEdited) return extendPlaylistPlaybackQueue(state, req.body?.items);
      return activatePlaylistPlaybackQueue(null, playlistId, currentVideoId, req.body?.items, null);
    };
  } else if (action === 'set-next') {
    apply = state => setRecommendedQueueNext(state, currentVideoId, req.body?.item);
  } else if (action === 'add') {
    const videoId = String(req.body?.videoId || '');
    if (!VIDEO_ID_PATTERN.test(videoId)) return res.status(400).json({ error: 'Invalid queue video ID' });
    if (videoId === currentVideoId) return res.status(409).json({ error: 'This video is already playing' });
    const [details, storedStatuses] = await Promise.all([
      resolveWithin(getVideoDetails(videoId), 3_000).catch(() => null),
      Promise.resolve(db.getLiveStatuses([videoId])).catch(() => ({} as Record<string, string>)),
    ]);
    const liveStatus = details?.liveStatus || storedStatuses[videoId] || '';
    const publishedAt = details?.publishedAt || '';
    if (!details && !liveStatus) {
      return res.status(503).json({ error: 'Could not verify that this video has been released' });
    }
    const publishedMs = Date.parse(publishedAt);
    if (liveStatus === 'is_upcoming' || (Number.isFinite(publishedMs) && publishedMs > Date.now() + 5 * 60_000)) {
      return res.status(409).json({ error: 'Upcoming videos cannot be added until they are released' });
    }
    apply = state => addPlaybackQueueItem(state, currentVideoId, {
      videoId,
      title: details?.title || '',
      channelTitle: details?.channelTitle || '',
      channelId: details?.channelId || '',
      liveStatus,
      publishedAt,
    });
  } else if (action === 'reorder') {
    apply = state => reorderPlaybackQueueItems(state, currentVideoId, req.body?.videoIds);
  } else if (action === 'remove') {
    const videoId = String(req.body?.videoId || '');
    if (!VIDEO_ID_PATTERN.test(videoId)) return res.status(400).json({ error: 'Invalid queue video ID' });
    apply = state => removePlaybackQueueItem(state, currentVideoId, videoId);
  } else if (action === 'clear') {
    apply = state => clearPlaybackQueue(state, currentVideoId);
  } else {
    return res.status(400).json({ error: 'Invalid queue action' });
  }

  const playbackQueue = await updatePlaybackQueueSession(req, state => {
    if (!isCurrentPlayback(state)) return state;
    const updated = apply(state);
    if (!updated || updated === state) return updated;
    const attemptId = state?.items[state.currentIndex]?.videoId === currentVideoId
      ? state.playbackAttemptId : undefined;
    return filterKnownUpcomingQueueItems({ ...updated, playbackAttemptId: attemptId }, currentVideoId);
  });
  if (!isCurrentPlayback(playbackQueue)) {
    return res.status(409).json({ error: 'Playback changed in another player. Reopen this video to edit its queue.' });
  }
  return res.json(playbackQueue);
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
    const after = Number(req.query.after);
    const afterIndex = Number.isSafeInteger(after) && after > 0 && after <= 100_000 ? after : undefined;
    const local = await getLocalPlaylistDetails(req.session.userId, playlistId, requestedPlaylistIndex);
    const fetched = local || await getPlaylistDetailsAtItem(
      playlistId, videoId, requestedPlaylistIndex, { priority: 'background', afterIndex },
    );
    if (local) {
      const cutoff = afterIndex ?? local.items.find(item => item.videoId === videoId)?.index;
      if (cutoff && !local.items.some(item => item.available && item.videoId && item.index > cutoff)) {
        const lastIndex = local.items.reduce((last, item) => Math.max(last, item.index), 0);
        const extra = await getLocalPlaylistDetails(
          req.session.userId, playlistId, requestedPlaylistIndex, Math.max(cutoff, lastIndex),
        );
        const seen = new Set(local.items.map(item => item.videoId).filter(Boolean));
        local.items.push(...(extra?.items || []).filter(item => !item.videoId || !seen.has(item.videoId)));
      }
    }
    const playlist = buildPlaylistContext(fetched, videoId, requestedPlaylistIndex);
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
    if (!videoTitle(video.title, videoId)) await enrichFromNext(video);
    return res.json({
      title: videoTitle(video.title, videoId),
      channelTitle: video.channelTitle || '',
      channelId: video.channelId || '',
      channelHandle: video.channelHandle || '',
      categoryId: video.categoryId || '',
      categoryTitle: video.categoryTitle || '',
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

    // On small hosts parsing recommendations competes with the in-flight
    // player request. Wait only for work already running for this video.
    const startup = runtimeConfig.streaming.extractionConcurrency === 1 && extractionInflight.get(videoId);
    if (startup) await resolveWithin(startup, 5_000);
    if (res.destroyed) return;

    // Recommendation and details share the same bounded Watch Next snapshot.
    // Start them together so autoplay-next adds no serial upstream wait.
    const recommendNext = () => resolveRecommendedNextVideo(req.session.userId, videoId).catch(() => undefined);
    const autoplayNextP = recommendNext();
    const video = await getVideoDetails(videoId);

    // Enrich with Innertube next data (description, channel, likes, @handles)
    // An earlier identity/background attempt may have cached an incomplete
    // envelope with a retry backoff. The user-visible details request gets one
    // fresh attempt instead of serving that known miss for the next minute.
    const subscriberCountUnresolved = video.subscriberCount == null
      && video.subscriberCountResolved !== true;
    const channelIdentityUnresolved = !video.channelId || !video.channelTitle;
    const publishedAtUnresolved = !Number.isFinite(Date.parse(String(video.publishedAt || '')));
    const forceRefresh = channelIdentityUnresolved || subscriberCountUnresolved || publishedAtUnresolved
      || (video.detailsComplete !== true && Boolean(video.enrichmentAttemptedAt));
    await enrichFromNext(video, { forceRefresh });

    res.json({ ...video, autoplayNext: await (forceRefresh ? recommendNext() : autoplayNextP) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Resolve Today autoplay only when playback advances. The request subscribes
// to the existing feed task while it is active and performs no interval poll.
router.post('/today-next', ensureAuth, async (req, res) => {
  const currentVideoId = String(req.body?.videoId || '');
  const playbackAttemptId = String(req.body?.playbackAttemptId || req.session.playbackQueue?.playbackAttemptId || '');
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
    if (videoId && VIDEO_ID_PATTERN.test(videoId)) {
      const queue = await updatePlaybackQueueSession(req, state => queueBelongsToPlayback(state, currentVideoId, playbackAttemptId)
        ? setRecommendedQueueNext(state, currentVideoId, { videoId })
        : state);
      if (!queueBelongsToPlayback(queue, currentVideoId, playbackAttemptId)) return res.json({ videoId: null });
    }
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
// (the latter is mounted at /live alongside the watch routes).
export function redirectPathVideoId(req: Request<{ videoId: string }>, res: Response) {
  const videoId = req.params.videoId;
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.status(400).end();
  const t = parseInt(req.query.t as string, 10) || 0;
  const playlistId = sanitizePlaylistId(req.query.list);
  const playlistIndex = Math.max(1, parseInt(String(req.query.index || '0'), 10) || 0);
  const params = new URLSearchParams({ v: videoId });
  if (playlistId) {
    params.set('list', playlistId);
    params.set('index', String(playlistIndex));
  }
  if (t) params.set('t', String(t));
  res.redirect('/watch?' + params.toString());
}

// Legacy path-based URLs: /watch/:videoId → /watch?v=videoId
router.get('/:videoId', redirectPathVideoId);

export default router;
