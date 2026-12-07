import type { ExploreWatchAttribution, SyncDatabaseAPI } from '../../../types.js';
import type { PlayedRanges } from '../../watch-progress.js';
import type { SqliteConnection } from './connection.js';
import { WATCH_TIME_REVISION_SCALE } from '../../watch-time-service.js';
import { prepareMeasuredWatch, watchResumePositionSql } from '../../watch-progress.js';

export function createWatchHistoryQueries({ db, stmts }: SqliteConnection) {
  const saveWatchProgress = db.transaction((
    userId: string, videoId: string, position: number, duration: number, revision: number,
    attribution?: ExploreWatchAttribution, playedRanges?: PlayedRanges, historyRevision = revision,
  ) => {
    const reset = stmts.watchHistoryReset.get(userId) as { reset_revision: number } | undefined;
    if (reset && historyRevision < reset.reset_revision) return false;
    const previous = playedRanges
      ? stmts.getPlayedRanges.get(userId, videoId) as {
        played_ranges: string | null; duration: number; last_position: number;
      } | undefined
      : undefined;
    const measured = playedRanges && prepareMeasuredWatch(position, duration, playedRanges, previous?.played_ranges);
    const { changes } = stmts.upsertWatchTime.run(
      userId, videoId, measured?.position ?? position, duration, revision, measured?.ranges ?? null, measured?.completion ?? null,
    );
    if (!changes && playedRanges && previous && previous.duration > 0) {
      const progress = prepareMeasuredWatch(previous.last_position, previous.duration, playedRanges, previous.played_ranges);
      if (progress.ranges !== previous.played_ranges || progress.position !== previous.last_position) {
        stmts.updatePlayedRanges.run(progress.ranges, progress.completion, progress.position, userId, videoId);
      }
    }
    if (attribution) stmts.recordExplorePlayback.run(videoId, attribution.playedSeconds, attribution.completion, userId, attribution.sessionId);
    return changes > 0;
  });

  return {
    setWatchTime(userId, videoId, position, duration, writeRevision = Date.now() * WATCH_TIME_REVISION_SCALE, attribution, playedRanges, historyRevision) {
      const revision = Number.isSafeInteger(writeRevision) && writeRevision >= 0
        ? writeRevision
        : Date.now() * WATCH_TIME_REVISION_SCALE;
      return saveWatchProgress.immediate(userId, videoId, position, duration, revision, attribution, playedRanges, historyRevision);
    },

    getWatchTime(userId, videoId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getWatchTime.get(userId, videoId) as any) || null;
    },

    getWatchTimes(userId, videoIds) {
      if (!videoIds.length) return {};
      const placeholders = videoIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(`SELECT video_id, ${watchResumePositionSql()} AS last_position, duration FROM watch_time WHERE user_id = ? AND video_id IN (${placeholders})`).all(userId, ...videoIds);
      const result = {};
      for (const r of rows) result[r.video_id] = { last_position: r.last_position, duration: r.duration };
      return result;
    },

    getAllWatchTimesForUser(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return stmts.getAllWatchTimesForUser.all(userId) as any[];
    },

    getExploreWatchTimes(userId, maxAgeDays, limit, excludedWatchVideoIds = []) {
      return stmts.getExploreWatchTimes.all(userId, maxAgeDays, JSON.stringify(excludedWatchVideoIds), limit) as Array<{
        video_id: string; last_position: number; duration: number; completion: number; updated_at: string;
        channel_id: string | null; title: string | null; published_at: string | null;
      }>;
    },
  } satisfies Partial<SyncDatabaseAPI>;
}
