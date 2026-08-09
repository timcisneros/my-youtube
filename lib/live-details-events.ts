import { getLatestTaskEvent, publishTaskEvent } from './task-events.js';
import { refreshLiveVideoDetails } from '../youtube/video-details.js';

type LiveDetailsEntry = {
  watchers: number;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
};

const LIVE_DETAILS_INTERVAL_MS = Math.max(30_000,
  Number(process.env.LIVE_DETAILS_INTERVAL_MS) || 60_000);
const entries = new Map<string, LiveDetailsEntry>();

function liveDetailsTopic(videoId: string) {
  return `live-details:${videoId}`;
}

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
    const latest = await getLatestTaskEvent(liveDetailsTopic(videoId));
    const age = latest ? Date.now() - latest.occurredAt : Infinity;
    if (latest?.status === 'details' && age < LIVE_DETAILS_INTERVAL_MS) {
      schedule(videoId, entry, LIVE_DETAILS_INTERVAL_MS - age);
      return;
    }
    const details = await refreshLiveVideoDetails(videoId);
    const stillLive = details.liveStatus === 'is_live' || details.liveStatus === 'is_upcoming';
    await publishTaskEvent(liveDetailsTopic(videoId), stillLive ? 'details' : 'complete', {
      details: {
        videoId,
        title: details.title,
        channelTitle: details.channelTitle,
        channelId: details.channelId,
        channelHandle: details.channelHandle,
        description: details.description,
        descriptionLinks: details.descriptionLinks,
        viewCount: details.viewCount,
        likeCount: details.likeCount,
        subscriberCount: details.subscriberCount,
        publishedAt: details.publishedAt,
        liveStatus: details.liveStatus,
      },
    });
    if (stillLive) schedule(videoId, entry, LIVE_DETAILS_INTERVAL_MS);
  } catch {
    // Optional details can fail transiently while playback remains healthy.
    // Keep the demand-driven stream alive and retry at its normal cadence.
    schedule(videoId, entry, LIVE_DETAILS_INTERVAL_MS);
  } finally {
    entry.running = false;
    if (entry.watchers <= 0 && !entry.timer) entries.delete(videoId);
  }
}

function startLiveDetailsUpdates(videoId: string) {
  let entry = entries.get(videoId);
  if (!entry) {
    entry = { watchers: 0, timer: null, running: false };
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

function closeLiveDetailsUpdates() {
  for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
  entries.clear();
}

export {
  closeLiveDetailsUpdates,
  liveDetailsTopic,
  startLiveDetailsUpdates,
};
