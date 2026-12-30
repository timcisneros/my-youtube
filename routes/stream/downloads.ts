import { operationalEnvironment } from '../../lib/runtime-config.js';
import fs from 'fs';
import { createHash, randomUUID } from 'crypto';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import express from 'express';
import { downloadDatabase as db } from '../../lib/database-repositories.js';
import { incrementMetric, observeMetric, setMetricGauge } from '../../lib/performance-metrics.js';
import {
  fetchWithConnTimeout,
  sanitizeHeaders,
  mpdCache,
  MAX_BG_DOWNLOADS,
  BG_MAX_AGE,
} from './shared.js';
import { getCached } from './extraction.js';
import { createStreamToken } from '../../auth.js';
import { buildMPD } from './mpd.js';
import {
  cancelQueuedDownload,
  downloadProgressTopic,
  enqueueDownload,
  hasDownloadQueue,
} from '../../lib/download-queue.js';
import { publishTaskEvent } from '../../lib/task-events.js';
import { runtimeConfig } from '../../lib/runtime-config.js';
import {
  deleteVideoDownloadFiles,
  downloadedFormatPath,
  listDownloadedFormats,
  recordDownloadedFormats,
  removeDownloadedFormatRecords,
} from '../../lib/download-files.js';
import {
  DOWNLOAD_MAX_FORMAT_BYTES,
  DOWNLOAD_MAX_VIDEO_BYTES,
  DownloadStorageError,
  assertDownloadFreeSpace,
  checkDownloadStorageCapacity,
  estimateDownloadBytes,
  reserveLocalDownloadStorage,
} from '../../lib/download-storage.js';

type BgDownloadEntry = {
  filePath: string;
  bytesDownloaded: number;
  totalSize: number;
  done: boolean;
  startedAt: number;
  abort: (() => void) | null;
  accountedBytes: number;
};

// Preserve direct "videoId:itag" access while maintaining a per-video index
// for status, manifest, deletion, and offline-bundle operations.
const bgDownloads = new Map<string, BgDownloadEntry>();
const bgDownloadsByVideo = new Map<string, Map<string, BgDownloadEntry>>();
const EMPTY_VIDEO_DOWNLOADS: ReadonlyMap<string, BgDownloadEntry> = new Map();
let activeBgDownloads = 0;
const downloadRequirements = new Map<string, Set<string>>();
const downloadStorageReleases = new Map<string, () => Promise<void>>();
const downloadExistingBytes = new Map<string, number>();
const DOWNLOAD_PROGRESS_UPDATE_MS = Math.max(250, Number(operationalEnvironment.DOWNLOAD_PROGRESS_UPDATE_MS) || 1000);
const downloadProgressStates = new Map<string, {
  dirty: boolean;
  timer: NodeJS.Timeout | null;
  write: Promise<void> | null;
}>();

function activeDownloadCount() {
  return activeBgDownloads;
}

function getVideoDownloads(videoId: string): ReadonlyMap<string, BgDownloadEntry> {
  return bgDownloadsByVideo.get(videoId) || EMPTY_VIDEO_DOWNLOADS;
}

function indexBgDownload(videoId: string, formatId: string, entry: BgDownloadEntry) {
  const key = `${videoId}:${formatId}`;
  const previous = bgDownloads.get(key);
  if (previous && !previous.done) activeBgDownloads--;
  bgDownloads.set(key, entry);
  let formats = bgDownloadsByVideo.get(videoId);
  if (!formats) {
    formats = new Map();
    bgDownloadsByVideo.set(videoId, formats);
  }
  formats.set(formatId, entry);
  if (!entry.done) activeBgDownloads++;
}

function unindexBgDownload(videoId: string, formatId: string) {
  const key = `${videoId}:${formatId}`;
  const entry = bgDownloads.get(key);
  if (entry && !entry.done) activeBgDownloads--;
  bgDownloads.delete(key);
  const formats = bgDownloadsByVideo.get(videoId);
  formats?.delete(formatId);
  if (formats?.size === 0) bgDownloadsByVideo.delete(videoId);
}

function hasActiveDownload(videoId: string) {
  for (const entry of getVideoDownloads(videoId).values()) if (!entry.done) return true;
  return false;
}

async function releaseDownloadStorage(videoId: string) {
  const release = downloadStorageReleases.get(videoId);
  downloadExistingBytes.delete(videoId);
  if (!release) return;
  downloadStorageReleases.delete(videoId);
  await release();
}

function updateDownloadMetrics() {
  setMetricGauge('background_downloads_active', activeDownloadCount());
}

function progressState(videoId: string) {
  let state = downloadProgressStates.get(videoId);
  if (!state) {
    state = { dirty: false, timer: null, write: null };
    downloadProgressStates.set(videoId, state);
  }
  return state;
}

function scheduleDownloadProgress(videoId: string) {
  const state = progressState(videoId);
  state.dirty = true;
  if (state.timer !== null || state.write !== null) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    void flushDownloadProgress(videoId).catch((err) => {
      incrementMetric('background_download_progress_writes_total', { result: 'error' });
      console.warn(`[bg-cache] progress update failed for ${videoId}:`, err.message);
    });
  }, DOWNLOAD_PROGRESS_UPDATE_MS);
  state.timer.unref?.();
}

async function flushDownloadProgress(videoId: string, force = false): Promise<void> {
  const state = progressState(videoId);
  if (force) state.dirty = true;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.write !== null) {
    await state.write;
    return flushDownloadProgress(videoId);
  }
  if (!state.dirty) return;

  state.dirty = false;
  const aggregate = aggregateProgress(videoId);
  const write = Promise.resolve()
    .then(() => db.updateDownloadProgress(videoId, aggregate.downloadedBytes, aggregate.totalBytes))
    .then(async () => {
      incrementMetric('background_download_progress_writes_total', { result: 'stored' });
      const percent = aggregate.totalBytes > 0
        ? Math.min(100, Math.round(aggregate.downloadedBytes / aggregate.totalBytes * 100))
        : 0;
      await publishTaskEvent(downloadProgressTopic(videoId), 'progress', {
        status: 'downloading',
        downloadedBytes: aggregate.downloadedBytes,
        totalBytes: aggregate.totalBytes,
        percent,
      });
    });
  state.write = write;
  try {
    await write;
  } finally {
    if (state.write === write) state.write = null;
  }
  if (state.dirty) {
    scheduleDownloadProgress(videoId);
    return;
  }
  if (!hasActiveDownload(videoId)) downloadProgressStates.delete(videoId);
}

function discardDownloadProgress(videoId: string) {
  if (hasActiveDownload(videoId)) return;
  const state = downloadProgressStates.get(videoId);
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.dirty = false;
  if (state.write === null) downloadProgressStates.delete(videoId);
}

function startBgDownload(videoId, itag, url, headers) {
  const key = `${videoId}:${itag}`;
  if (bgDownloads.has(key)) return true;

  // Cap concurrent downloads
  if (activeDownloadCount() >= MAX_BG_DOWNLOADS) return false;

  const finalPath = downloadedFormatPath(videoId, String(itag));
  const temporaryPath = `${finalPath}.part-${process.pid}-${randomUUID()}`;
  const entry = {
    filePath: temporaryPath,
    bytesDownloaded: 0,
    totalSize: 0,
    done: false,
    startedAt: Date.now(),
    abort: null,
    accountedBytes: 0,
  };
  indexBgDownload(videoId, String(itag), entry);
  updateDownloadMetrics();

  const controller = new AbortController();
  entry.abort = () => controller.abort();

  // One event-driven lifetime deadline replaces the old five-minute sweep.
  // The stall deadline below still moves forward only when bytes arrive.
  const lifetimeTimer = setTimeout(() => controller.abort(), BG_MAX_AGE);
  lifetimeTimer.unref?.();

  // Auto-abort if download stalls for 2 minutes (no data received)
  let stallTimer: NodeJS.Timeout | null = null;
  const armStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), 120_000);
    stallTimer.unref?.();
  };
  armStallTimer();

  (async () => {
    try {
      const resp = await fetchWithConnTimeout(url, {
        headers: { ...headers },
        signal: controller.signal,
        outboundPriority: 'background',
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const cl = resp.headers.get('content-length');
      if (cl) {
        const declaredBytes = parseInt(cl, 10);
        if (Number.isFinite(declaredBytes) && declaredBytes > DOWNLOAD_MAX_FORMAT_BYTES) {
          await resp.body?.cancel().catch(() => {});
          throw new DownloadStorageError('format_too_large', 'A selected media format exceeds the configured size limit');
        }
        if (Number.isFinite(declaredBytes) && declaredBytes > 0) entry.totalSize = declaredBytes;
        if (aggregateProgress(videoId).totalBytes > DOWNLOAD_MAX_VIDEO_BYTES) {
          await resp.body?.cancel().catch(() => {});
          throw new DownloadStorageError('video_too_large', 'The selected video exceeds the configured download size limit');
        }
      }
      if (!resp.body) throw new Error('Upstream response had no body');
      let nextDiskCheck = 64 * 1024 * 1024;
      const progress = new Transform({
        transform(chunk, _encoding, callback) {
          armStallTimer();
          entry.bytesDownloaded += chunk.length;
          try {
            if (entry.bytesDownloaded > DOWNLOAD_MAX_FORMAT_BYTES) {
              throw new DownloadStorageError('format_too_large', 'Download stopped at the configured format size limit');
            }
            if (aggregateProgress(videoId).downloadedBytes > DOWNLOAD_MAX_VIDEO_BYTES) {
              throw new DownloadStorageError('video_too_large', 'Download stopped at the configured video size limit');
            }
            scheduleDownloadProgress(videoId);
          } catch (error) {
            callback(error as Error);
            return;
          }
          if (entry.bytesDownloaded >= nextDiskCheck) {
            nextDiskCheck += 64 * 1024 * 1024;
            void assertDownloadFreeSpace().then(
              () => callback(null, chunk),
              error => callback(error as Error),
            );
            return;
          }
          callback(null, chunk);
        },
      });
      // pipeline propagates writable backpressure to the upstream Web stream;
      // a slow disk can no longer grow an unbounded WriteStream buffer.
      await pipeline(
        Readable.fromWeb(resp.body, { highWaterMark: 256 * 1024 }),
        progress,
        fs.createWriteStream(temporaryPath, { highWaterMark: 256 * 1024 }),
        { signal: controller.signal },
      );
      entry.totalSize = Math.max(entry.totalSize, entry.bytesDownloaded);
      const previous = await fs.promises.stat(finalPath).catch(() => null);
      await fs.promises.rename(temporaryPath, finalPath);
      entry.filePath = finalPath;
      await db.adjustDownloadStorageBytes(entry.bytesDownloaded - (previous?.size || 0));
      entry.accountedBytes = entry.bytesDownloaded;
      await recordDownloadedFormats(videoId, [{ formatId: String(itag), size: entry.bytesDownloaded }]);
      entry.done = true;
      activeBgDownloads = Math.max(0, activeBgDownloads - 1);
      updateDownloadMetrics();
      await flushDownloadProgress(videoId, true);
      incrementMetric('background_downloads_total', { result: 'complete' });
      observeMetric('background_download_bytes', entry.bytesDownloaded);
      observeMetric('background_download_duration_seconds', (Date.now() - entry.startedAt) / 1000);
      console.log(`[bg-cache] ${key} complete (${(entry.bytesDownloaded / 1048576).toFixed(1)} MB)`);
      // Check if all formats for this video are done
      if (allFormatsDone(videoId)) {
        await db.completeDownload(videoId);
        await publishTaskEvent(downloadProgressTopic(videoId), 'complete', { status: 'complete', percent: 100 });
        downloadRequirements.delete(videoId);
        await releaseDownloadStorage(videoId);
        buildMPD(videoId).catch(() => {});
      } else if (!hasActiveDownload(videoId)) {
        await releaseDownloadStorage(videoId);
      }
    } catch (err) {
      if (entry.accountedBytes > 0) {
        await removeDownloadedFormatRecords(videoId, [String(itag)]).catch(() => {});
      }
      incrementMetric('background_downloads_total', { result: err.name === 'AbortError' ? 'aborted' : 'error' });
      if (err.name !== 'AbortError') {
        console.error(`[bg-cache] ${key} failed:`, err.message);
        await db.failDownload(videoId);
        await publishTaskEvent(downloadProgressTopic(videoId), 'failed', { status: 'error', percent: 0 });
      }
      cleanupBgDownload(key);
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      clearTimeout(lifetimeTimer);
    }
  })().catch(err => {
    console.error(`[bg-cache] ${key} unhandled error:`, err.message);
    cleanupBgDownload(key);
  });
  return true;
}

function aggregateProgress(videoId) {
  let downloadedBytes = downloadExistingBytes.get(videoId) || 0;
  let totalBytes = downloadedBytes;
  for (const entry of getVideoDownloads(videoId).values()) {
    downloadedBytes += entry.bytesDownloaded;
    totalBytes += entry.totalSize;
  }
  return { downloadedBytes, totalBytes };
}

function allFormatsDone(videoId) {
  const required = downloadRequirements.get(videoId);
  if (required?.size) {
    for (const key of required) {
      const entry = bgDownloads.get(key);
      if (!entry?.done) return false;
    }
    return true;
  }
  for (const entry of getVideoDownloads(videoId).values()) if (!entry.done) return false;
  return true;
}

function cleanupBgDownload(key) {
  const entry = bgDownloads.get(key);
  if (!entry) return;
  if (entry.abort) try { entry.abort(); } catch {}
  // Only delete the file if the download was incomplete
  if (!entry.done) {
    const accountedBytes = entry.accountedBytes;
    entry.accountedBytes = 0;
    void fs.promises.unlink(entry.filePath).then(async () => {
      if (accountedBytes > 0) await db.adjustDownloadStorageBytes(-accountedBytes);
    }).catch(() => {});
  }
  const separator = key.lastIndexOf(':');
  const videoId = separator >= 0 ? key.slice(0, separator) : key;
  const formatId = separator >= 0 ? key.slice(separator + 1) : '';
  unindexBgDownload(videoId, formatId);
  updateDownloadMetrics();
  discardDownloadProgress(videoId);
  if (getVideoDownloads(videoId).size === 0) {
    downloadRequirements.delete(videoId);
  }
  if (!hasActiveDownload(videoId)) {
    void releaseDownloadStorage(videoId).catch(error => {
      console.warn(`[bg-cache] storage reservation release failed for ${videoId}:`, error.message);
    });
  }
}

async function cleanupVideoDownloads(videoId: string) {
  await cancelQueuedDownload(videoId);
  for (const formatId of [...getVideoDownloads(videoId).keys()]) {
    cleanupBgDownload(`${videoId}:${formatId}`);
  }
  const deletedBytes = await deleteVideoDownloadFiles(videoId);
  if (deletedBytes > 0) await db.adjustDownloadStorageBytes(-deletedBytes);
}

function mountDownloadRoutes(router: import('express').Router) {
  // GET /api/stream/:videoId/offline-bundle — returns everything the SW needs for offline playback
  router.get('/:videoId/offline-bundle', async (req, res) => {
    const { videoId } = req.params;
    if (!req.session?.userId) return res.status(401).end();
    const dl = await db.getOwnedDownload(req.session.userId, videoId);
    if (!dl || dl.status !== 'complete') return res.status(404).json({ error: 'Not downloaded' });

    const downloadedFormats = await listDownloadedFormats(videoId);
    const formats: string[] = [];
    const formatSizes: Record<string, number> = {};
    for (const entry of downloadedFormats) {
      formats.push(entry.formatId);
      formatSizes[entry.formatId] = entry.size;
    }
    if (!formats.length) return res.status(409).json({ error: 'Downloaded files are not available yet' });

    // The worker that completed the download cannot invalidate every web
    // worker's L1. Force this request to rebuild from the shared files.
    mpdCache.deleteLocal(videoId);
    const streamToken = createStreamToken(videoId);
    let mpd = '';
    try {
      const result = await buildMPD(videoId, { preferLocal: true });
      if (typeof result === 'string') mpd = result;
    } catch { /* ignore */ }

    const cardMetadata = await Promise.resolve(db.getThumbnailMetadata([videoId]));
    const viewCountKnown = Object.prototype.hasOwnProperty.call(cardMetadata.viewCounts, videoId);
    const videoMetadata = {
      title: cardMetadata.titles[videoId] || dl.title || videoId,
      channelTitle: cardMetadata.channelTitles[videoId] || dl.channel_title || '',
      channelId: cardMetadata.channelIds[videoId] || '',
      durationSeconds: Number(cardMetadata.durations[videoId]) || 0,
      liveStatus: cardMetadata.liveStatuses[videoId] || 'not_live',
      viewCount: viewCountKnown ? Number(cardMetadata.viewCounts[videoId]) : null,
      viewCountKnown,
      publishedAt: cardMetadata.publishedAt[videoId] || '',
      categoryId: cardMetadata.categoryIds[videoId] || '',
      categoryTitle: cardMetadata.categoryTitles[videoId] || '',
    };

    res.json({
      videoId,
      streamToken,
      mpd,
      videoMetadata,
      // Keep these two aliases for a rolling deploy with an older active SW.
      title: videoMetadata.title,
      channelTitle: videoMetadata.channelTitle,
      formats,
      formatSizes
    });
  });


  // POST /api/stream/:videoId/cache — trigger background download of all formats
  router.post('/:videoId/cache', express.json(), async (req, res) => {
    if (!req.session?.userId) return res.status(401).end();
    let pendingStorageRelease: (() => Promise<void>) | null = null;
    try {
      const { videoId } = req.params;
      const info = getCached(videoId, { staleOk: true });
      if (!info) return res.status(404).end();
      // Pick formats with direct HTTP URLs (not HLS manifests) for background download
      const formats = info.formats || [];
      const isDirect = f => f.url && (!f.protocol || f.protocol === 'https' || f.protocol === 'http');
      const videoFmts = formats
        .filter(f => f.vcodec && f.vcodec !== 'none' && isDirect(f))
        .sort((a, b) => (b.height || 0) - (a.height || 0));
      const audioFmt = formats
        .filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none') && isDirect(f))
        .sort((a, b) => (b.abr || 0) - (a.abr || 0))[0] || null;
      const all = audioFmt ? [videoFmts[0], audioFmt].filter(Boolean) : videoFmts.slice(0, 1);
      const meta = req.body && req.body.title ? { title: req.body.title, channelTitle: req.body.channelTitle, thumbnail: req.body.thumbnail } : null;
      const requiredFormats = all.filter(fmt => fmt?.url);
      if (!requiredFormats.length) return res.status(404).json({ error: 'No downloadable formats found' });
      const persistedEntries = await listDownloadedFormats(videoId);
      const persistedFormats = new Set(persistedEntries.map(entry => entry.formatId));
      const existingBytes = persistedEntries
        .filter(entry => requiredFormats.some(fmt => String(fmt.format_id) === entry.formatId)
          && !bgDownloads.has(`${videoId}:${entry.formatId}`))
        .reduce((sum, entry) => sum + entry.size, 0);
      const pendingFormats = requiredFormats.filter(fmt => !persistedFormats.has(String(fmt.format_id))
        && !bgDownloads.has(`${videoId}:${fmt.format_id}`));
      if (!pendingFormats.length) {
        await db.saveDownloadOwner(req.session.userId, videoId);
        return res.status(204).end();
      }
      const queuedFormats = pendingFormats.map(fmt => ({
        formatId: String(fmt.format_id),
        url: fmt.url,
        headers: sanitizeHeaders(fmt.http_headers),
        expectedBytes: Math.max(0, Number(fmt.filesize) || Number(fmt.filesize_approx) || 0),
      }));
      const expectedBytes = estimateDownloadBytes(queuedFormats);
      if (existingBytes + expectedBytes > DOWNLOAD_MAX_VIDEO_BYTES) {
        throw new DownloadStorageError('video_too_large', 'The selected video exceeds the configured download size limit');
      }
      await checkDownloadStorageCapacity(expectedBytes);
      const queueAvailable = hasDownloadQueue();
      if (!queueAvailable) {
        if (runtimeConfig.cluster.workerCount > 1) {
          return res.status(503).json({ error: 'A download worker is required in clustered mode' });
        }
        const availableSlots = Math.max(0, MAX_BG_DOWNLOADS - activeDownloadCount());
        if (pendingFormats.length > availableSlots) {
          res.set('Retry-After', '2');
          return res.status(429).json({ error: 'Download capacity is currently full' });
        }
        pendingStorageRelease = await reserveLocalDownloadStorage(
          `local:${videoId}:${randomUUID()}`,
          expectedBytes,
        );
      }
      // Create/reset the row once before any format can emit progress. This
      // prevents the audio and video pipelines from racing the initial upsert.
      await db.upsertDownload(
        videoId,
        meta?.title || videoId,
        meta?.channelTitle || '',
        meta?.thumbnail || '',
      );
      await db.saveDownloadOwner(req.session.userId, videoId);
      if (queueAvailable) {
        const queued = await enqueueDownload({
          videoId,
          existingBytes,
          // Keep the quota key opaque and fixed-size; Express has already
          // applied the configured trust-proxy policy to req.ip.
          ownerId: createHash('sha256').update(String(req.ip || 'unknown')).digest('hex').slice(0, 24),
          formats: queuedFormats,
        });
        if (!queued) {
          await db.failDownload(videoId);
          await publishTaskEvent(downloadProgressTopic(videoId), 'failed', { status: 'error', percent: 0 });
          res.set('Retry-After', '2');
          return res.status(503).json({ error: 'Download queue capacity is full or unavailable' });
        }
      } else {
        // Single-process development fallback.
        await releaseDownloadStorage(videoId);
        downloadExistingBytes.set(videoId, existingBytes);
        downloadStorageReleases.set(videoId, pendingStorageRelease!);
        pendingStorageRelease = null;
        downloadRequirements.set(videoId, new Set(
          pendingFormats.map(fmt => `${videoId}:${fmt.format_id}`),
        ));
        const startedFormats: string[] = [];
        for (const fmt of pendingFormats) {
          const formatId = String(fmt.format_id);
          if (startBgDownload(videoId, formatId, fmt.url, sanitizeHeaders(fmt.http_headers))) {
            startedFormats.push(formatId);
            continue;
          }
          for (const startedFormat of startedFormats) cleanupBgDownload(`${videoId}:${startedFormat}`);
          await db.failDownload(videoId);
          await publishTaskEvent(downloadProgressTopic(videoId), 'failed', { status: 'error', percent: 0 });
          res.set('Retry-After', '2');
          return res.status(429).json({ error: 'Download capacity is currently full' });
        }
      }
      res.status(202).end();
    } catch (err) {
      if (pendingStorageRelease) await pendingStorageRelease().catch(() => {});
      console.error('[cache trigger] error:', err.message);
      if (!res.headersSent && err instanceof DownloadStorageError) {
        incrementMetric('download_storage_rejections_total', { reason: err.code });
        return res.status(507).json({ error: err.message });
      }
      if (!res.headersSent) res.status(500).end();
    }
  });

}

export {
  bgDownloads,
  cleanupBgDownload,
  cleanupVideoDownloads,
  getVideoDownloads,
  mountDownloadRoutes,
};
