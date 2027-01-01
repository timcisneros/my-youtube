import { operationalEnvironment } from '../../lib/runtime-config.js';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import express from 'express';
import type { Request, Response } from 'express';
import { getCachedDuration, getCachedVideoDetails } from '../../youtube/index.js';
import { getWatchChapters } from '../../youtube/chapters.js';
import { withYtSlot } from '../../youtube/shared.js';
import { resolveVideoMetadata } from '../../lib/duration-metadata.js';
import { acquireStatusConnection } from '../../lib/status-connection-limiter.js';
import { isYouTubeCdnUrl, fetchLiveStoryboardSpec } from '../../extractors.js';
import { mediaMetadataDatabase as db } from '../../lib/database-repositories.js';
import {
  PROXY_HEADERS,
  isClientGone,
  fetchWithConnTimeout,
  formatCache,
  storyboardUrlCache,
  liveStoryboardCache,
  streamRequestSignal,
  withYtdlpSlot,
  dedup,
} from './shared.js';
import { getCached, extractFormats, waitForPlaybackDetails } from './extraction.js';
import { isPlayerFixtureVideo } from './player-fixture.js';
import { fetchExpiringHttpResource } from '../../lib/expiring-resource.js';

type LiveStoryboardSpec = {
  urlTemplate: string;
  thumbW: number;
  thumbH: number;
  cols: number;
  rows: number;
  createdAt?: number;
  expires?: number;
};
type VodStoryboard = {
  urls: string[];
  cols: number;
  rows: number;
  thumbW: number;
  thumbH: number;
  interval: number;
  totalFrames: number;
};
type StoryboardLocator = { url: string };
const liveStoryboardInflight = new Map<string, Promise<LiveStoryboardSpec | null>>();
const LIVE_STORYBOARD_TTL_MS = 30 * 60 * 1000;
const LIVE_STORYBOARD_NEGATIVE_TTL_MS = 5 * 60 * 1000;
const VOD_STORYBOARD_TTL_MS = 30 * 60 * 1000;
const DURATION_STATUS_MAX_AGE_MS = Math.max(5_000, Number(operationalEnvironment.DURATION_STATUS_MAX_AGE_MS) || 30_000);

// Cached wrapper around extractors.fetchLiveStoryboardSpec
async function getLiveStoryboardSpec(videoId, forceRefresh = false): Promise<LiveStoryboardSpec | null> {
  if (forceRefresh) await liveStoryboardCache.deleteAsync(videoId);
  const cached = forceRefresh ? null : await liveStoryboardCache.getAsync(videoId);
  if (cached && Date.now() < cached.expires) return cached.miss ? null : cached;
  return dedup(liveStoryboardInflight, `${forceRefresh ? 'refresh:' : ''}${videoId}`, async () => {
    try {
      const raw = await fetchLiveStoryboardSpec(videoId, {
        withRequestSlot: task => withYtSlot(task, 'background'),
        withProcessSlot: task => withYtdlpSlot(task, { priority: 'background' }),
      });
      const now = Date.now();
      if (!raw) {
        await liveStoryboardCache.setAsync(videoId, {
          miss: true,
          createdAt: now,
          expires: now + LIVE_STORYBOARD_NEGATIVE_TTL_MS,
        });
        return null;
      }
      const spec: LiveStoryboardSpec = { ...raw, createdAt: now, expires: now + LIVE_STORYBOARD_TTL_MS };
      await liveStoryboardCache.setAsync(videoId, spec);
      return spec;
    } catch {
      const now = Date.now();
      await liveStoryboardCache.setAsync(videoId, {
        miss: true,
        createdAt: now,
        expires: now + Math.min(60_000, LIVE_STORYBOARD_NEGATIVE_TTL_MS),
      }).catch(() => {});
      return null;
    }
  }, { name: 'stream_storyboards', maxEntries: 64 });
}

async function resolveVodStoryboard(videoId, forceRefresh = false): Promise<VodStoryboard | null> {
  if (forceRefresh) storyboardUrlCache.delete(videoId);
  const cached = forceRefresh ? null : storyboardUrlCache.get(videoId);
  if (cached && Date.now() < cached.expires) return cached.data as VodStoryboard;

  const info = await extractFormats(videoId, { priority: 'background', forceRefresh });
  const formats = (info.formats || []).filter(format => (
    format.protocol === 'mhtml' && format.fragments && format.fragments.length > 0
  ));
  if (!formats.length) return null;
  const storyboard = formats.reduce((a, b) => ((a.height || 0) > (b.height || 0) ? a : b));
  const cols = storyboard.columns || 10;
  const rows = storyboard.rows || 10;
  const framesPerSheet = cols * rows;
  const urls = storyboard.fragments.map(fragment => String(fragment.url || fragment.path || ''));
  // Storyboard metadata is cached extraction output, not a trusted proxy
  // destination. Reject the generation as a whole so an invalid/missing URL
  // cannot shift sheet indexes or become an SSRF primitive.
  if (!urls.length || urls.some(url => !isYouTubeCdnUrl(url))) return null;
  const fragmentDuration = storyboard.fragments[0]?.duration;
  const totalFrames = fragmentDuration
    ? Math.ceil((info.duration || 0) / (fragmentDuration / framesPerSheet))
    : urls.length * framesPerSheet;
  const data = {
    urls,
    cols,
    rows,
    thumbW: storyboard.width || 160,
    thumbH: storyboard.height || 90,
    interval: fragmentDuration
      ? fragmentDuration / framesPerSheet
      : info.duration ? info.duration / totalFrames : 2,
    totalFrames,
  };
  storyboardUrlCache.set(videoId, {
    data,
    createdAt: Date.now(),
    expires: Date.now() + VOD_STORYBOARD_TTL_MS,
  });
  return data;
}

// Parse chapter timestamps from video description text
function parseDescriptionChapters(description, duration) {
  const lines = description.split('\n');
  const entries = [];
  // Match patterns like "0:00 Intro", "1:23:45 - Finale", "(0:00) Intro"
  const re = /(?:^|\()\s*(\d{1,2}:(?:\d{2}:)?\d{2})\s*\)?\s*[-\u2013\u2014]?\s*(.+)/;

  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const parts = m[1].split(':').map(Number);
    let seconds;
    if (parts.length === 3) seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
    else seconds = parts[0] * 60 + parts[1];
    const title = m[2].trim();
    if (title) entries.push({ start_time: seconds, title });
  }

  if (entries.length < 2) return [];

  // Sort by start_time and compute end_time
  entries.sort((a, b) => a.start_time - b.start_time);
  for (let i = 0; i < entries.length; i++) {
    entries[i].end_time = i + 1 < entries.length
      ? entries[i + 1].start_time
      : (duration || entries[i].start_time);
  }

  return entries;
}

async function servePosterImage(req: Request, res: Response) {
  try {
    const videoId = String(req.params.videoId);
    if (isPlayerFixtureVideo(videoId)) {
      const fixturePoster = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      res.set({
        'Content-Type': 'image/png',
        'Content-Length': String(fixturePoster.length),
        'Cache-Control': 'public, max-age=86400',
      });
      return res.send(fixturePoster);
    }
    // hq720.jpg is 1280x720, always available, fills widescreen — single fetch
    const upstream = await fetchWithConnTimeout(`https://i.ytimg.com/vi/${videoId}/hq720.jpg`, {
      headers: PROXY_HEADERS,
      bodyIdleMs: 8000,
      outboundPriority: 'background',
      signal: streamRequestSignal(req, res),
    }, 8000);
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      if (!res.headersSent) res.status(upstream.status).end();
      return;
    }

    res.status(upstream.status);
    const contentType = upstream.headers.get('content-type');
    if (contentType) res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=86400, stale-if-error=604800');

    const nodeStream = Readable.fromWeb(upstream.body);
    await pipeline(nodeStream, res);
  } catch (err: unknown) {
    if (isClientGone(err)) return;
    console.error('Poster proxy error:', (err as Error).message);
    if (!res.headersSent) res.status(502).json({ error: 'Poster failed' });
  }
}

function mountAssetRoutes(router) {
  // GET /api/stream/:videoId/poster
  // Uses a deterministic local image in fixture mode and YouTube otherwise.
  router.get('/:videoId/poster', servePosterImage);

  router.get('/:videoId/duration', async (req, res) => {
    const { videoId } = req.params;
    // Check memory caches first
    const info = getCached(videoId, { staleOk: true });
    if (info && info.duration) {
      res.set('Cache-Control', 'public, max-age=86400');
      return res.json({ duration: info.duration });
    }
    const dur = getCachedDuration(videoId);
    if (dur) {
      res.set('Cache-Control', 'public, max-age=86400');
      return res.json({ duration: dur });
    }
    // Check DB
    const dbDur = await db.getDuration(videoId);
    if (dbDur) {
      res.set('Cache-Control', 'public, max-age=86400');
      return res.json({ duration: dbDur });
    }
    // Use the same bounded, abortable, cross-worker-deduplicated resolver as
    // the duration SSE endpoint. This compatibility route must not bypass the
    // shared YouTube and yt-dlp limits.
    try {
      const metadata = await resolveVideoMetadata([videoId], 1, {
        signal: streamRequestSignal(req, res),
      });
      const d = metadata.get(videoId)?.duration || null;
      res.set('Cache-Control', 'public, max-age=86400');
      res.json({ duration: d });
    } catch (err) {
      if (isClientGone(err)) return;
      if (!res.headersSent) res.json({ duration: null });
    }
  });

  // GET /api/stream/:videoId/thumb — lightweight thumbnail proxy for grid views (320x180)
  router.get('/:videoId/thumb', async (req, res) => {
    try {
      const { videoId } = req.params;
      const upstream = await fetchWithConnTimeout(`https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`, {
        headers: PROXY_HEADERS,
        bodyIdleMs: 8000,
        outboundPriority: 'background',
        signal: streamRequestSignal(req, res),
      }, 8000);
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        if (!res.headersSent) res.status(upstream.status).end();
        return;
      }
      const ct = upstream.headers.get('content-type');
      if (ct) res.set('Content-Type', ct);
      res.set('Cache-Control', 'public, max-age=86400');
      const nodeStream = Readable.fromWeb(upstream.body);
      await pipeline(nodeStream, res);
    } catch (err) {
      if (isClientGone(err)) return;
      if (!res.headersSent) res.status(502).end();
    }
  });

  // GET /api/stream/:videoId/storyboard
  // Returns YouTube storyboard metadata (sprite sheet URLs + layout info)
  router.get('/:videoId/storyboard', async (req, res) => {
    try {
      const videoId = String(req.params.videoId);
      if (isPlayerFixtureVideo(videoId)) return res.status(204).end();
      const vodStoryboard = await resolveVodStoryboard(videoId);
      if (vodStoryboard) {
        return res.json({
          sheets: vodStoryboard.urls.map((_url, i) => `/api/stream/${videoId}/storyboard/${i}`),
          cols: vodStoryboard.cols,
          rows: vodStoryboard.rows,
          thumbW: vodStoryboard.thumbW,
          thumbH: vodStoryboard.thumbH,
          interval: vodStoryboard.interval,
          totalFrames: vodStoryboard.totalFrames,
        });
      }

      // The expensive live fallback is only valid for an active livestream.
      // A VOD without storyboard frames should remain a cheap 404.
      const info = getCached(videoId, { staleOk: true }) || await extractFormats(videoId);
      const isCurrentLive = info.live_status === 'is_live' || info.is_live === true;
      const liveSpec = isCurrentLive ? await getLiveStoryboardSpec(videoId) : null;
      if (liveSpec) {
        return res.json({
          live: true,
          urlTemplate: `/api/stream/${videoId}/storyboard/live/`,
          cols: liveSpec.cols,
          rows: liveSpec.rows,
          thumbW: liveSpec.thumbW,
          thumbH: liveSpec.thumbH,
          interval: 2,
        });
      }

      res.status(404).json({ error: 'No storyboard available' });
    } catch (err) {
      console.error('Storyboard metadata error:', err.message);
      res.status(404).json({ error: 'No storyboard available' });
    }
  });

  // GET /api/stream/:videoId/chapters
  // Reading chapters must never start another media extraction. Fast playback
  // can intentionally skip the watch page that holds the automatic markers.
  router.get('/:videoId/chapters', async (req, res) => {
    const { videoId } = req.params;
    if (isPlayerFixtureVideo(videoId)) return res.json([]);
    res.set('Cache-Control', 'private, no-store');
    try {
      await waitForPlaybackDetails(videoId);
      const info = (await formatCache.getAsync(videoId))?.data;
      if (info?.chapters?.length) return res.json(info.chapters);
      if (info?.is_live || info?.live_status === 'is_live') return res.json([]);
      const details = await getCachedVideoDetails(videoId);
      const duration = info?.duration || details?.duration;
      const chapters = parseDescriptionChapters(info?.description || details?.description || '', duration);
      if (chapters.length) return res.json(chapters);
      const markers = await getWatchChapters(videoId, duration);
      // A concurrent refresh may have supplied the structured list meanwhile.
      const latest = formatCache.get(videoId)?.data?.chapters;
      res.json(latest?.length ? latest : markers);
    } catch (err) {
      const latest = formatCache.get(videoId)?.data?.chapters;
      if (latest?.length) return res.json(latest);
      res.status(503).json([]);
    }
  });

  // GET /api/stream/:videoId/storyboard/live/:seq — proxy a live storyboard sheet
  router.get('/:videoId/storyboard/live/:seq', async (req, res) => {
    try {
      const { videoId, seq } = req.params;
      const seqNum = parseInt(seq, 10);
      if (isNaN(seqNum) || seqNum < 0) return res.status(400).end();
      const resolved = await fetchExpiringHttpResource<StoryboardLocator>({
        resolve: async ({ forceRefresh }) => {
          const spec = await getLiveStoryboardSpec(videoId, forceRefresh);
          if (!spec) return null;
          const url = spec.urlTemplate.replace('M$M', 'M' + seqNum);
          return isYouTubeCdnUrl(url) ? { url } : null;
        },
        use: resource => fetchWithConnTimeout(resource.url, {
          headers: PROXY_HEADERS,
          bodyIdleMs: 8000,
          outboundPriority: 'background',
          signal: streamRequestSignal(req, res),
        }, 8000),
        invalidate: async () => { await liveStoryboardCache.deleteAsync(videoId); },
      });
      const upstream = resolved.value;
      if (!upstream) return res.status(404).json({ error: 'No live storyboard' });
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        return res.status(upstream.status).end();
      }
      const ct = upstream.headers.get('content-type');
      if (ct) res.set('Content-Type', ct);
      res.set('Cache-Control', 'public, max-age=300');
      const nodeStream = Readable.fromWeb(upstream.body);
      await pipeline(nodeStream, res);
    } catch (err) {
      if (isClientGone(err)) return;
      if (!res.headersSent) res.status(502).end();
    }
  });

  // GET /api/stream/:videoId/storyboard/:index — proxy a sprite sheet image
  router.get('/:videoId/storyboard/:index', async (req, res) => {
    try {
      const { videoId, index } = req.params;
      const idx = parseInt(index, 10);

      const resolved = await fetchExpiringHttpResource<StoryboardLocator>({
        resolve: async ({ forceRefresh }) => {
          const storyboard = await resolveVodStoryboard(videoId, forceRefresh);
          return storyboard && idx >= 0 && idx < storyboard.urls.length
            ? { url: storyboard.urls[idx] }
            : null;
        },
        use: resource => fetchWithConnTimeout(resource.url, {
          headers: PROXY_HEADERS,
          bodyIdleMs: 8000,
          outboundPriority: 'background',
          signal: streamRequestSignal(req, res),
        }, 8000),
        invalidate: () => { storyboardUrlCache.delete(videoId); },
      });
      const upstream = resolved.value;
      if (!upstream) return res.status(404).json({ error: 'Sheet not found' });
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        return res.status(upstream.status).end();
      }

      const ct = upstream.headers.get('content-type');
      if (ct) res.set('Content-Type', ct);
      res.set('Cache-Control', 'public, max-age=86400');

      const nodeStream = Readable.fromWeb(upstream.body);
      await pipeline(nodeStream, res);
    } catch (err) {
      if (isClientGone(err)) return;
      console.error('Storyboard proxy error:', err.message);
      if (!res.headersSent) res.status(502).json({ error: 'Storyboard proxy failed' });
    }
  });
}

// Batch endpoints without :videoId — must be mounted before the /:videoId param
// validator in index.ts, otherwise Express matches "durations-live" as a videoId.
function mountBatchRoutes(router) {
  // POST /api/stream/durations — batch duration lookup (cache + DB only, no yt-dlp)
  router.post('/durations', express.json(), async (req, res) => {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.json({});
    const validIds = ids.filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)).slice(0, 50);

    // Check memory caches first
    const result = {};
    const remaining = [];
    for (const videoId of validIds) {
      const info = getCached(videoId, { staleOk: true });
      if (info && info.duration) { result[videoId] = info.duration; continue; }
      const dur = getCachedDuration(videoId);
      if (dur) { result[videoId] = dur; continue; }
      remaining.push(videoId);
    }

    // Check DB for anything not in memory
    if (remaining.length > 0) {
      const dbDurations = await db.getDurations(remaining);
      Object.assign(result, dbDurations);
    }

    res.set('Cache-Control', 'public, max-age=300');
    res.json(result);
  });

  // One-shot SSE endpoint for the visible-card metadata envelope. It closes
  // after cached values and any bounded stale or explicitly-needed identity
  // enrichment are sent.
  router.get('/durations-live', async (req, res) => {
    const raw = (req.query.ids || '').toString();
    const ids = raw.split(',').filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)).slice(0, 20);
    if (!ids.length) return res.status(400).end();
    const requestedSet = new Set(ids);
    const identityIds = new Set(String(req.query.identity || '').split(',')
      .filter(id => requestedSet.has(id)));

    // Do the bounded database lookup before reserving a long-lived connection.
    // Fully cached batches can complete immediately without consuming SSE
    // capacity while upstream metadata work is protected by the shared lease.
    const stored = await db.getThumbnailMetadata(ids);
    const dbDurations = stored.durations;
    const dbStatuses = stored.liveStatuses;
    const dbViewCounts = stored.viewCounts;
    const viewCountUpdatedAt = stored.viewCountUpdatedAt;
    const dbPublishedAt = stored.publishedAt;
    const publishedAtCheckedAt = stored.publishedAtCheckedAt;
    const dbTitles = stored.titles;
    const dbChannelTitles = stored.channelTitles;
    const dbChannelIds = stored.channelIds;
    const identityCheckedAt = stored.identityCheckedAt;
    const dbCategoryIds = stored.categoryIds;
    const dbCategoryTitles = stored.categoryTitles;
    const categoryCheckedAt = stored.categoryCheckedAt;
    const viewCountMaxAgeMs = Math.max(60_000,
      Number(operationalEnvironment.THUMBNAIL_VIEW_COUNT_TTL_MS) || 6 * 60 * 60_000);
    const publicationRetryMs = Math.max(60 * 60_000,
      Number(operationalEnvironment.THUMBNAIL_PUBLICATION_RETRY_MS) || 24 * 60 * 60_000);
    const identityRetryMs = Math.max(60 * 60_000,
      Number(operationalEnvironment.THUMBNAIL_IDENTITY_RETRY_MS) || 24 * 60 * 60_000);
    const categoryRetryMs = Math.max(60 * 60_000,
      Number(operationalEnvironment.THUMBNAIL_CATEGORY_RETRY_MS) || 7 * 24 * 60 * 60_000);
    const refreshIds = ids.filter(id => {
      if (dbDurations[id] === undefined) return true;
      const viewUpdatedAt = Date.parse(viewCountUpdatedAt[id] || '');
      if (!Number.isFinite(viewUpdatedAt) || Date.now() - viewUpdatedAt >= viewCountMaxAgeMs) {
        return true;
      }
      if (!dbPublishedAt[id]) {
        const publicationCheckedAt = Date.parse(publishedAtCheckedAt[id] || '');
        if (!Number.isFinite(publicationCheckedAt)
          || Date.now() - publicationCheckedAt >= publicationRetryMs) return true;
      }
      if (identityIds.has(id) && (!dbTitles[id] || !dbChannelTitles[id])) {
        const checkedAt = Date.parse(identityCheckedAt[id] || '');
        if (!Number.isFinite(checkedAt) || Date.now() - checkedAt >= identityRetryMs) return true;
      }
      if (!dbCategoryIds[id]) {
        const checkedAt = Date.parse(categoryCheckedAt[id] || '');
        if (!Number.isFinite(checkedAt) || Date.now() - checkedAt >= categoryRetryMs) return true;
      }
      return false;
    });
    const releaseConnection = refreshIds.length > 0
      ? acquireStatusConnection(req.ip, 'duration_sse')
      : () => {};
    if (!releaseConnection) {
      res.set('Retry-After', '5');
      return res.status(429).end();
    }

    let closed = false;
    const controller = new AbortController();
    let maxAgeTimer: NodeJS.Timeout | null = null;
    let cleanedUp = false;
    const cleanupConnection = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      closed = true;
      if (maxAgeTimer) clearTimeout(maxAgeTimer);
      if (!controller.signal.aborted) controller.abort(new Error('duration metadata client disconnected'));
      releaseConnection();
    };
    req.once('aborted', cleanupConnection);
    res.once('close', cleanupConnection);
    res.once('finish', cleanupConnection);

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'  // disable nginx buffering
    });
    res.flushHeaders();

    const writeEvent = (body: string) => {
      if (res.writableEnded || res.destroyed) return false;
      const accepted = res.write(body);
      if (typeof res.flush === 'function') res.flush();
      if (!accepted) res.end();
      return accepted;
    };

    // Immediately send durations already in DB.
    for (const id of ids) {
      if (dbDurations[id] !== undefined || dbPublishedAt[id] || dbTitles[id] || dbChannelTitles[id]) {
        const msg: {
          id: string; duration: number; live_status?: string; view_count?: number;
          view_count_known?: boolean; published_at?: string; title?: string;
          channel_title?: string; channel_id?: string;
          category_id?: string; category_title?: string;
        } = {
          id,
          duration: dbDurations[id] || 0,
        };
        if (dbStatuses[id] && dbStatuses[id] !== 'not_live') msg.live_status = dbStatuses[id];
        if (dbViewCounts[id] !== undefined) msg.view_count = dbViewCounts[id];
        if (viewCountUpdatedAt[id]) msg.view_count_known = true;
        if (dbPublishedAt[id]) msg.published_at = dbPublishedAt[id];
        if (dbTitles[id]) msg.title = dbTitles[id];
        if (dbChannelTitles[id]) msg.channel_title = dbChannelTitles[id];
        if (dbChannelIds[id]) msg.channel_id = dbChannelIds[id];
        if (dbCategoryIds[id]) msg.category_id = dbCategoryIds[id];
        if (dbCategoryTitles[id]) msg.category_title = dbCategoryTitles[id];
        if (!writeEvent(`data: ${JSON.stringify(msg)}\n\n`)) return;
      }
    }

    if (!refreshIds.length) {
      writeEvent('event: done\ndata: {}\n\n');
      return res.end();
    }

    maxAgeTimer = setTimeout(() => {
      if (!controller.signal.aborted) controller.abort(new Error('duration metadata deadline exceeded'));
      if (!res.writableEnded) {
        res.write('event: done\ndata: {}\n\n');
        res.end();
      }
    }, DURATION_STATUS_MAX_AGE_MS);
    maxAgeTimer.unref?.();

    void (async () => {
      try {
        // YouTube and yt-dlp admission queues already prioritize playback over
        // this background metadata work, so no polling loop is needed here.
        const results = await resolveVideoMetadata(refreshIds, 3, {
          signal: controller.signal,
          mode: 'lightweight',
          // The route already performed one batch lookup for every id. Avoid
          // turning the missing subset back into one query per badge.
          skipStoredLookup: true,
        });
        for (const id of refreshIds) {
          if (closed) return;
          const meta = results.get(id);
          if (meta) {
            const msg: {
              id: string; duration: number; live_status?: string; view_count?: number;
              view_count_known: boolean; published_at?: string; title?: string;
              channel_title?: string; channel_id?: string;
              category_id?: string; category_title?: string;
            } = {
              id,
              duration: meta.duration,
              view_count_known: true,
            };
            if (meta.liveStatus !== 'not_live') msg.live_status = meta.liveStatus;
            if (meta.viewCount !== null) msg.view_count = meta.viewCount;
            if (meta.publishedAt) msg.published_at = meta.publishedAt;
            if (meta.title) msg.title = meta.title;
            if (meta.channelTitle) msg.channel_title = meta.channelTitle;
            if (meta.channelId) msg.channel_id = meta.channelId;
            if (meta.categoryId) msg.category_id = meta.categoryId;
            if (meta.categoryTitle) msg.category_title = meta.categoryTitle;
            if (!writeEvent(`data: ${JSON.stringify(msg)}\n\n`)) return;
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        console.error('[durations-live] error:', err.message);
      }
      if (!closed) {
        writeEvent('event: done\ndata: {}\n\n');
        res.end();
      }
    })();
  });
}

export { mountAssetRoutes, mountBatchRoutes, servePosterImage };
