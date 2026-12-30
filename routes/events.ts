import { operationalEnvironment } from '../lib/runtime-config.js';
import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { openEventStream } from '../lib/sse.js';
import { getLatestTaskEvent, subscribeTaskEvents } from '../lib/task-events.js';
import { playlistRefreshTopic } from '../lib/playlist-refresh-scheduler.js';
import { getPlaylistRefreshTaskState } from '../lib/playlist-refresh-queue.js';
import { downloadProgressTopic } from '../lib/download-queue.js';
import { startVideoDetailsUpdates } from '../lib/video-details-events.js';
import { videoDetailsTopic } from '../lib/video-details-topic.js';
import { startVideoStatusUpdates } from '../lib/video-status-events.js';
import { isTimeSensitiveVideoStatus, videoStatusTopic } from '../lib/video-status-topic.js';
import { downloadDatabase as db } from '../lib/database-repositories.js';
import {
  getSubscriptionFeedRefreshStatus,
  subscriptionFeedRefreshTopic,
} from '../youtube/feed-refresh.js';

const router = Router();
const FEED_EVENT_MAX_AGE_MS = Math.max(30_000,
  Number(operationalEnvironment.FEED_EVENT_MAX_AGE_MS)
  || Number(operationalEnvironment.TODAY_EVENT_MAX_AGE_MS)
  || 10 * 60_000);
const DOWNLOAD_EVENT_MAX_AGE_MS = Math.max(60_000,
  Number(operationalEnvironment.DOWNLOAD_EVENT_MAX_AGE_MS) || 2 * 60 * 60_000);
const VIDEO_DETAILS_EVENT_MAX_AGE_MS = Math.max(60_000,
  Number(operationalEnvironment.VIDEO_DETAILS_EVENT_MAX_AGE_MS)
  || Number(operationalEnvironment.LIVE_DETAILS_EVENT_MAX_AGE_MS)
  || 12 * 60 * 60_000);
const VIDEO_STATUS_EVENT_MAX_AGE_MS = Math.max(60_000,
  Number(operationalEnvironment.VIDEO_STATUS_EVENT_MAX_AGE_MS) || 12 * 60 * 60_000);

router.get('/subscription-feed', ensureAuth, async (req, res) => {
  const stream = openEventStream(req, res, FEED_EVENT_MAX_AGE_MS);
  if (!stream) return;
  const finish = (event: 'ready' | 'failed') => {
    if (stream.closed) return;
    stream.send(event);
    stream.close();
  };
  const topic = subscriptionFeedRefreshTopic(req.session.userId);
  const unsubscribe = await subscribeTaskEvents(topic, event => {
    if (event.status === 'changed') stream.send('changed', event.data);
    else if (event.status === 'complete') finish('ready');
    else if (event.status === 'failed') finish('failed');
  });
  stream.addCleanup(unsubscribe);
  if (stream.closed) return;

  // Subscribe before reading state so a completion between these operations
  // is either observed as an event or reflected by the state read.
  try {
    const status = await getSubscriptionFeedRefreshStatus(req.session.userId);
    if (stream.closed) return;
    if (status === 'pending') stream.send('pending');
    else finish('ready');
  } catch {
    finish('failed');
  }
});

router.get('/playlist-refresh/:taskId', ensureAuth, async (req, res) => {
  const taskId = String(req.params.taskId || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taskId)) {
    return res.status(400).end();
  }
  const stream = openEventStream(req, res, FEED_EVENT_MAX_AGE_MS);
  if (!stream) return;
  const finish = (event: 'ready' | 'failed') => {
    if (stream.closed) return;
    stream.send(event);
    stream.close();
  };
  const topic = playlistRefreshTopic(req.session.userId, taskId);
  const unsubscribe = await subscribeTaskEvents(topic, event => {
    if (event.status === 'complete') finish('ready');
    else if (event.status === 'failed') finish('failed');
  });
  stream.addCleanup(unsubscribe);
  if (stream.closed) return;
  const latest = await getLatestTaskEvent(topic);
  if (stream.closed) return;
  if (latest?.status === 'complete') finish('ready');
  else if (latest?.status === 'failed') finish('failed');
  else {
    const durable = await getPlaylistRefreshTaskState(req.session.userId, taskId);
    if (durable?.status === 'complete') finish('ready');
    else if (durable?.status === 'failed') finish('failed');
    else stream.send('pending');
  }
});

router.get('/download/:videoId', ensureAuth, async (req, res) => {
  const videoId = String(req.params.videoId || '');
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.status(400).end();
  const stream = openEventStream(req, res, DOWNLOAD_EVENT_MAX_AGE_MS);
  if (!stream) return;
  if (!await db.getOwnedDownload(req.session.userId, videoId)) {
    stream.send('none');
    stream.close();
    return;
  }
  const topic = downloadProgressTopic(videoId);
  const sendTaskEvent = (event: { status: string; data?: Record<string, unknown> }) => {
    if (event.status === 'complete') {
      stream.send('complete', event.data);
      stream.close();
    } else if (event.status === 'failed') {
      stream.send('failed', event.data);
      stream.close();
    } else if (event.status === 'progress') {
      stream.send('progress', event.data);
    }
  };
  const unsubscribe = await subscribeTaskEvents(topic, sendTaskEvent);
  stream.addCleanup(unsubscribe);
  if (stream.closed) return;

  const row = await db.getOwnedDownload(req.session.userId, videoId);
  if (stream.closed) return;
  if (row?.status === 'complete') {
    stream.send('complete', { status: 'complete', percent: 100 });
    stream.close();
  } else if (row?.status === 'error') {
    stream.send('failed', { status: 'error', percent: 0 });
    stream.close();
  } else if (row?.status === 'downloading') {
    const downloadedBytes = Number(row.downloaded_bytes) || 0;
    const totalBytes = Number(row.total_bytes) || 0;
    stream.send('progress', {
      status: 'downloading', downloadedBytes, totalBytes,
      percent: totalBytes > 0 ? Math.min(100, Math.round(downloadedBytes / totalBytes * 100)) : 0,
    });
  } else {
    stream.send('none');
    stream.close();
  }
});

router.get('/video-details/:videoId', ensureAuth, async (req, res) => {
  const videoId = String(req.params.videoId || '');
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.status(400).end();
  const stream = openEventStream(req, res, VIDEO_DETAILS_EVENT_MAX_AGE_MS);
  if (!stream) return;
  const topic = videoDetailsTopic(videoId);
  const sendDetails = (event: { status: string; data?: Record<string, unknown> }) => {
    const details = event.data?.details;
    if (event.status === 'details') stream.send('details', details);
    else if (event.status === 'complete') {
      stream.send('details', details);
      stream.close();
    } else if (event.status === 'failed') {
      stream.send('failed');
      stream.close();
    }
  };
  const unsubscribe = await subscribeTaskEvents(topic, sendDetails);
  stream.addCleanup(unsubscribe);
  stream.addCleanup(startVideoDetailsUpdates(videoId));
  if (stream.closed) return;
  const latest = await getLatestTaskEvent(topic);
  if (latest && Date.now() - latest.occurredAt < 2 * 60_000) sendDetails(latest);
  else stream.send('pending');
});

router.get('/video-status', ensureAuth, async (req, res) => {
  const ids = [...new Set(String(req.query.ids || '').split(',')
    .filter(id => /^[A-Za-z0-9_-]{11}$/.test(id)))]
    .slice(0, 20);
  if (ids.length === 0) return res.status(400).end();

  // Resolve the initial state in one bounded query before reserving an SSE
  // connection. Only live/upcoming states start an upstream monitor.
  const stored = await db.getThumbnailMetadata(ids);
  const stream = openEventStream(req, res, VIDEO_STATUS_EVENT_MAX_AGE_MS);
  if (!stream) return;

  const active = new Set(ids);
  const monitorReleases = new Map<string, () => void>();
  let initializing = true;
  const finishIfStable = () => {
    if (!initializing && active.size === 0) stream.close();
  };
  const stopMonitoring = (videoId: string) => {
    const release = monitorReleases.get(videoId);
    if (release) release();
    monitorReleases.delete(videoId);
    active.delete(videoId);
    finishIfStable();
  };
  const ensureMonitoring = (videoId: string) => {
    active.add(videoId);
    if (!monitorReleases.has(videoId)) {
      monitorReleases.set(videoId, startVideoStatusUpdates(videoId));
    }
  };
  const sendMetadata = (videoId: string, value: unknown) => {
    if (!value || typeof value !== 'object') return false;
    const metadata = value as {
      id?: unknown; duration?: unknown; liveStatus?: unknown;
      viewCount?: unknown; viewCountKnown?: unknown; publishedAt?: unknown; title?: unknown;
      channelTitle?: unknown; channelId?: unknown;
      categoryId?: unknown; categoryTitle?: unknown;
    };
    if (metadata.id !== videoId || typeof metadata.liveStatus !== 'string') return false;
    const duration = Number(metadata.duration) || 0;
    const parsedViewCount = metadata.viewCount == null ? NaN : Number(metadata.viewCount);
    const viewCount = Number.isFinite(parsedViewCount) && parsedViewCount >= 0
      ? Math.floor(parsedViewCount)
      : null;
    stream.send('status', {
      id: videoId,
      duration,
      liveStatus: metadata.liveStatus,
      viewCount,
      viewCountKnown: metadata.viewCountKnown !== false,
      publishedAt: typeof metadata.publishedAt === 'string' ? metadata.publishedAt : '',
      title: typeof metadata.title === 'string' ? metadata.title : '',
      channelTitle: typeof metadata.channelTitle === 'string' ? metadata.channelTitle : '',
      channelId: typeof metadata.channelId === 'string' ? metadata.channelId : '',
      categoryId: typeof metadata.categoryId === 'string' ? metadata.categoryId : '',
      categoryTitle: typeof metadata.categoryTitle === 'string' ? metadata.categoryTitle : '',
    });
    if (isTimeSensitiveVideoStatus(metadata.liveStatus)) ensureMonitoring(videoId);
    else stopMonitoring(videoId);
    return true;
  };

  for (const videoId of ids) {
    const unsubscribe = await subscribeTaskEvents(videoStatusTopic(videoId), event => {
      if (event.status === 'status' || event.status === 'complete') {
        sendMetadata(videoId, event.data?.metadata);
      }
    });
    stream.addCleanup(unsubscribe);
  }
  stream.addCleanup(() => {
    for (const release of monitorReleases.values()) release();
    monitorReleases.clear();
  });
  if (stream.closed) return;

  // Subscribe first, then read retained events. A transition between the DB
  // query and this point is therefore observed either live or from retained
  // state, including when another application worker performed the refresh.
  for (const videoId of ids) {
    if (!active.has(videoId)) continue;
    const latest = await getLatestTaskEvent(videoStatusTopic(videoId));
    if (stream.closed) return;
    if (latest && sendMetadata(videoId, latest.data?.metadata)) continue;

    const liveStatus = stored.liveStatuses[videoId] || 'not_live';
    sendMetadata(videoId, {
      id: videoId,
      duration: stored.durations[videoId] || 0,
      liveStatus,
      viewCount: stored.viewCounts[videoId] ?? null,
      viewCountKnown: Boolean(stored.viewCountUpdatedAt[videoId]),
      publishedAt: stored.publishedAt[videoId] || '',
      title: stored.titles[videoId] || '',
      channelTitle: stored.channelTitles[videoId] || '',
      channelId: stored.channelIds[videoId] || '',
      categoryId: stored.categoryIds[videoId] || '',
      categoryTitle: stored.categoryTitles[videoId] || '',
    });
  }
  initializing = false;
  finishIfStable();
});

export default router;
