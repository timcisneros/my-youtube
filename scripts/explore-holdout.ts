import db from '../lib/database-provider.js';
import { exploreDatabase } from '../lib/database-repositories.js';
import { buildExploreVideos } from '../youtube/explore/build.js';
import type { ExploreConfig } from '../youtube/explore/config.js';
import type { ExploreDatabase } from '../youtube/explore/types.js';

export const HOLDOUT_COUNT = 10;
export const MIN_WATCHES = 15;

export async function loadExploreHoldout(userId: string) {
  const watches = (await db.getAllWatchTimesForUser(userId))
    .filter(watch => watch.duration > 0 && watch.completion > 0.3)
    .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
  if (watches.length < MIN_WATCHES) return null;
  return { userId, holdout: watches.slice(0, HOLDOUT_COUNT), totalWatches: watches.length };
}

export function buildExploreHoldout(userId: string, heldOutVideoIds: Iterable<string>, config: ExploreConfig) {
  const excluded = [...heldOutVideoIds];
  const database: ExploreDatabase = {
    ...exploreDatabase,
    getExploreRssSnapshotForUser: (id, perChannelLimit, candidateLimit, watchMaxAgeDays, deepCutBefore) =>
      exploreDatabase.getExploreRssSnapshotForUser(id, perChannelLimit, candidateLimit, watchMaxAgeDays, deepCutBefore, excluded),
    getExploreWatchTimes: (id, maxAgeDays, limit) => exploreDatabase.getExploreWatchTimes(id, maxAgeDays, limit, excluded),
  };
  return buildExploreVideos(userId, undefined, config, { database, instrument: false });
}
