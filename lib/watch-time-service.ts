import type { DatabaseAPI } from '../types.js';

type WatchTimeDatabase = Pick<DatabaseAPI, 'setWatchTime'>;

const WATCH_TIME_REVISION_SCALE = 1024;
let lastServerRevision = 0;

/**
 * Browser revisions preserve event order across clustered workers. Older
 * clients receive a monotonic server revision at admission time; the database
 * remains the final compare-and-set authority in both cases.
 */
function normalizeWatchTimeRevision(value: unknown) {
  const supplied = Number(value);
  if (Number.isSafeInteger(supplied) && supplied > 0) return supplied;
  const candidate = Date.now() * WATCH_TIME_REVISION_SCALE;
  lastServerRevision = Math.max(lastServerRevision + 1, candidate);
  return lastServerRevision;
}

async function persistWatchTime(
  db: WatchTimeDatabase,
  userId: string,
  videoId: string,
  position: number,
  duration: number,
  revision: unknown,
) {
  const writeRevision = normalizeWatchTimeRevision(revision);
  await db.setWatchTime(userId, videoId, position, duration, writeRevision);
  return writeRevision;
}

export { normalizeWatchTimeRevision, persistWatchTime, WATCH_TIME_REVISION_SCALE };
