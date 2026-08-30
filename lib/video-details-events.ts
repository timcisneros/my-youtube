import { operationalEnvironment } from './runtime-config.js';
import { getLatestTaskEvent, publishTaskEvent } from './task-events.js';
import { refreshVideoDetails } from '../youtube/video-details.js';
import { publishVideoDetails, videoDetailsTopic } from './video-details-topic.js';
import { acquireLock, releaseLock, renewLock } from './cache.js';

type LiveDetailsEntry = {
  watchers: number;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  retries: number;
};

const VIDEO_DETAILS_INTERVAL_MS = Math.max(30_000,
  Number(operationalEnvironment.VIDEO_DETAILS_INTERVAL_MS)
  || Number(operationalEnvironment.LIVE_DETAILS_INTERVAL_MS)
  || 60_000);
const INCOMPLETE_DETAILS_MAX_RETRIES = Math.max(1,
  Number(operationalEnvironment.INCOMPLETE_DETAILS_MAX_RETRIES) || 3);
const VIDEO_DETAILS_LEASE_MS = Math.max(30_000, VIDEO_DETAILS_INTERVAL_MS);
const entries = new Map<string, LiveDetailsEntry>();

function schedule(videoId: string, entry: LiveDetailsEntry, delayMs: number) {
  if (entry.watchers <= 0 || entry.timer) return;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void refresh(videoId, entry);
  }, Math.max(0, delayMs));
  entry.timer.unref?.();
}

async function refresh(videoId: string, entry: LiveDetailsEntry) {
  if (entry.watchers <= 0 || entry.running) return;
  entry.running = true;
  try {
    const latest = await getLatestTaskEvent(videoDetailsTopic(videoId));
    const age = latest ? Date.now() - latest.occurredAt : Infinity;
    const latestDetails = latest?.data?.details as { detailsComplete?: boolean; liveStatus?: string } | undefined;
    const latestLive = latestDetails?.liveStatus === 'is_live' || latestDetails?.liveStatus === 'is_upcoming';
    if (latest?.status === 'details' && latestLive
      && latestDetails?.detailsComplete === true && age < VIDEO_DETAILS_INTERVAL_MS) {
      schedule(videoId, entry, VIDEO_DETAILS_INTERVAL_MS - age);
      return;
    }
    const lockKey = `video-details-refresh:${videoId}`;
    const token = await acquireLock(lockKey, VIDEO_DETAILS_LEASE_MS, 'best-effort');
    if (!token) {
      // A different web worker owns this refresh. Its retained task event is
      // the shared result; retry briefly only if that producer disappears.
      schedule(videoId, entry, Math.min(5_000, VIDEO_DETAILS_INTERVAL_MS));
      return;
    }
    const renewTimer = setInterval(() => {
      void renewLock(lockKey, token, VIDEO_DETAILS_LEASE_MS);
    }, Math.max(10_000, Math.floor(VIDEO_DETAILS_LEASE_MS / 3)));
    renewTimer.unref?.();
    try {
      // Re-check after taking ownership: a previous producer may have
      // published between the first retained-event read and lock acquisition.
      const ownedLatest = await getLatestTaskEvent(videoDetailsTopic(videoId));
      const ownedAge = ownedLatest ? Date.now() - ownedLatest.occurredAt : Infinity;
      const ownedDetails = ownedLatest?.data?.details as { detailsComplete?: boolean; liveStatus?: string } | undefined;
      const ownedLive = ownedDetails?.liveStatus === 'is_live' || ownedDetails?.liveStatus === 'is_upcoming';
      if (ownedLatest?.status === 'details' && ownedLive
        && ownedDetails?.detailsComplete === true && ownedAge < VIDEO_DETAILS_INTERVAL_MS) {
        schedule(videoId, entry, VIDEO_DETAILS_INTERVAL_MS - ownedAge);
        return;
      }

      const details = await refreshVideoDetails(videoId);
      const stillLive = details.liveStatus === 'is_live' || details.liveStatus === 'is_upcoming';
      const complete = details.detailsComplete === true;
      await publishVideoDetails(details, !stillLive && complete ? 'complete' : 'details');
      if (stillLive) {
        entry.retries = 0;
        schedule(videoId, entry, VIDEO_DETAILS_INTERVAL_MS);
      } else if (!complete && entry.retries < INCOMPLETE_DETAILS_MAX_RETRIES) {
        const delay = Math.min(15_000, 1_500 * Math.pow(2, entry.retries++));
        schedule(videoId, entry, delay);
      } else if (!complete) {
        await publishTaskEvent(videoDetailsTopic(videoId), 'failed');
      }
    } finally {
      clearInterval(renewTimer);
      await releaseLock(lockKey, token);
    }
  } catch {
    // Retries exist only while a watch page holds this demand-driven stream.
    // They are bounded for VOD and use the normal cadence for known live video.
    if (entry.retries < INCOMPLETE_DETAILS_MAX_RETRIES) {
      const delay = Math.min(15_000, 1_500 * Math.pow(2, entry.retries++));
      schedule(videoId, entry, delay);
    } else {
      await publishTaskEvent(videoDetailsTopic(videoId), 'failed').catch(() => {});
    }
  } finally {
    entry.running = false;
    if (entry.watchers <= 0 && !entry.timer) entries.delete(videoId);
  }
}

function startVideoDetailsUpdates(videoId: string) {
  let entry = entries.get(videoId);
  if (!entry) {
    entry = { watchers: 0, timer: null, running: false, retries: 0 };
    entries.set(videoId, entry);
  }
  entry.watchers++;
  schedule(videoId, entry, 0);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry!.watchers = Math.max(0, entry!.watchers - 1);
    if (entry!.watchers === 0 && entry!.timer) {
      clearTimeout(entry!.timer);
      entry!.timer = null;
    }
    if (entry!.watchers === 0 && !entry!.running) entries.delete(videoId);
  };
}

function closeVideoDetailsUpdates() {
  for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
  entries.clear();
}

export {
  closeVideoDetailsUpdates,
  startVideoDetailsUpdates,
};
