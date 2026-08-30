import { operationalEnvironment } from './runtime-config.js';
import { getLatestTaskEvent } from './task-events.js';
import { refreshVideoMetadata } from './duration-metadata.js';
import { isTimeSensitiveVideoStatus, videoStatusTopic } from './video-status-topic.js';

type VideoStatusEntry = {
  watchers: number;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
};

const VIDEO_STATUS_INTERVAL_MS = Math.max(30_000,
  Number(operationalEnvironment.VIDEO_STATUS_INTERVAL_MS) || 60_000);
const entries = new Map<string, VideoStatusEntry>();

function schedule(videoId: string, entry: VideoStatusEntry, delayMs: number) {
  if (entry.watchers <= 0 || entry.timer) return;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void refresh(videoId, entry);
  }, Math.max(0, delayMs));
  entry.timer.unref?.();
}

async function refresh(videoId: string, entry: VideoStatusEntry) {
  if (entry.watchers <= 0 || entry.running) return;
  entry.running = true;
  try {
    const latest = await getLatestTaskEvent(videoStatusTopic(videoId));
    const age = latest ? Date.now() - latest.occurredAt : Infinity;
    if (latest?.status === 'complete' && age < VIDEO_STATUS_INTERVAL_MS) return;
    if (latest?.status === 'status' && age < VIDEO_STATUS_INTERVAL_MS) {
      schedule(videoId, entry, VIDEO_STATUS_INTERVAL_MS - age);
      return;
    }

    const metadata = await refreshVideoMetadata(videoId, { mode: 'lightweight' });
    if (!metadata || isTimeSensitiveVideoStatus(metadata.liveStatus)) {
      // A transient upstream failure is not a state transition. Keep the
      // demand-driven monitor alive while a visible client still needs it.
      schedule(videoId, entry, VIDEO_STATUS_INTERVAL_MS);
    }
  } catch {
    schedule(videoId, entry, VIDEO_STATUS_INTERVAL_MS);
  } finally {
    entry.running = false;
    if (entry.watchers <= 0 && !entry.timer) entries.delete(videoId);
  }
}

function startVideoStatusUpdates(videoId: string) {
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

function closeVideoStatusUpdates() {
  for (const entry of entries.values()) if (entry.timer) clearTimeout(entry.timer);
  entries.clear();
}

export {
  closeVideoStatusUpdates,
  startVideoStatusUpdates,
};
