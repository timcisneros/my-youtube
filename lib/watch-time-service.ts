import type { DatabaseAPI, ExploreWatchAttribution } from '../types.js';
import type { PlayedRanges } from './watch-progress.js';

type WatchTimeDatabase = Pick<DatabaseAPI, 'setWatchTime'>;

const WATCH_TIME_REVISION_SCALE = 1024;
const WATCH_TIME_CLOCK_TOLERANCE_MS = 1000;
const LEGACY_CLOCK_WINDOW_MS = 60_000;

function latestWatchTimeRevision(now = Date.now()) {
  return (now + 1) * WATCH_TIME_REVISION_SCALE - 1;
}

function normalizeWatchTimeRevision(revision: unknown, serverClock: boolean) {
  const now = Date.now();
  const latest = latestWatchTimeRevision(now);
  const oldest = serverClock ? 1 : (now - LEGACY_CLOCK_WINDOW_MS) * WATCH_TIME_REVISION_SCALE;
  // Preserve delayed server-relative reports and recent legacy revisions.
  // Out-of-range device timestamps use the time at the server instead.
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= oldest && revision <= latest
    ? revision
    : latest;
}

async function persistWatchTime(
  db: WatchTimeDatabase,
  userId: string,
  videoId: string,
  position: number,
  duration: number,
  checkpoint: { revision: unknown; serverClock: boolean; playbackStartedAt?: unknown },
  exploreAttribution?: ExploreWatchAttribution,
  playedRanges?: PlayedRanges,
) {
  const revision = normalizeWatchTimeRevision(checkpoint.revision, checkpoint.serverClock);
  const startedAt = checkpoint.playbackStartedAt;
  const historyRevision = checkpoint.serverClock && typeof startedAt === 'number'
    && Number.isSafeInteger(startedAt) && startedAt > 0
    ? Math.min(revision, startedAt * WATCH_TIME_REVISION_SCALE)
    : revision;
  const applied = await db.setWatchTime(
    userId, videoId, position, duration, revision, exploreAttribution, playedRanges, historyRevision,
  );
  return { revision, applied };
}

export { persistWatchTime, WATCH_TIME_CLOCK_TOLERANCE_MS, WATCH_TIME_REVISION_SCALE };
