import type { DatabaseAPI } from '../../../types.js';
import { WATCH_TIME_CLOCK_TOLERANCE_MS, WATCH_TIME_REVISION_SCALE } from '../../watch-time-service.js';
import { prepareMeasuredWatch, watchCompletionSql, watchResumePositionSql } from '../../watch-progress.js';
import { query, runInSavepoint } from './connection.js';

export const watchHistoryQueries = {
  async setWatchTime(userId, videoId, position, duration, writeRevision = Date.now() * WATCH_TIME_REVISION_SCALE, attribution, playedRanges, historyRevision) {
    const revision = Number.isSafeInteger(writeRevision) && writeRevision >= 0
      ? writeRevision
      : Date.now() * WATCH_TIME_REVISION_SCALE;
    const savePosition = `INSERT INTO watch_time (user_id, video_id, last_position, duration, write_revision, played_ranges, watch_completion, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (user_id, video_id) DO UPDATE SET
         last_position = EXCLUDED.last_position,
         duration = EXCLUDED.duration,
         write_revision = EXCLUDED.write_revision,
         played_ranges = CASE WHEN EXCLUDED.duration <= 0 THEN NULL ELSE COALESCE(EXCLUDED.played_ranges, watch_time.played_ranges) END,
         watch_completion = CASE WHEN EXCLUDED.duration <= 0 THEN NULL ELSE COALESCE(EXCLUDED.watch_completion, watch_time.watch_completion) END,
         updated_at = NOW()
       WHERE EXCLUDED.write_revision >= watch_time.write_revision
         OR watch_time.write_revision >
            (FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint + ${WATCH_TIME_CLOCK_TOLERANCE_MS} + 1)
            * ${WATCH_TIME_REVISION_SCALE} - 1`;
    return runInSavepoint(async () => {
      // Concurrent checkpoints share the user lock. A reset takes it
      // exclusively so the cutoff and history deletion are one operation.
      await query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', [`watch-history:${userId}`]);
      const reset = await query('SELECT 1 FROM watch_history_resets WHERE user_id = $1 AND reset_revision > $2',
        [userId, historyRevision ?? revision]);
      if (reset.rowCount) return false;
      // Lock watch history before the Explore session, in the same order as reset.
      let previous: { played_ranges: string | null; duration: number; last_position: number } | undefined;
      let measured: ReturnType<typeof prepareMeasuredWatch> | undefined;
      if (playedRanges) {
        // Serialize measured checkpoints even when this video's history row does not exist yet.
        await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`watch-progress:${JSON.stringify([userId, videoId])}`]);
        const { rows } = await query('SELECT played_ranges, duration, last_position FROM watch_time WHERE user_id = $1 AND video_id = $2 FOR UPDATE', [userId, videoId]);
        previous = rows[0];
        measured = prepareMeasuredWatch(position, duration, playedRanges, previous?.played_ranges);
      }
      const { rowCount } = await query(savePosition, [
        userId, videoId, measured?.position ?? position, duration, revision, measured?.ranges ?? null, measured?.completion ?? null,
      ]);
      if (!rowCount && playedRanges && previous && previous.duration > 0) {
        const progress = prepareMeasuredWatch(previous.last_position, previous.duration, playedRanges, previous.played_ranges);
        if (progress.ranges !== previous.played_ranges || progress.position !== previous.last_position) {
          await query('UPDATE watch_time SET played_ranges = $3, watch_completion = $4, last_position = $5 WHERE user_id = $1 AND video_id = $2',
            [userId, videoId, progress.ranges, progress.completion, progress.position]);
        }
      }
      if (!attribution) return Boolean(rowCount);
      await query(
        `INSERT INTO explore_session_videos (user_id, session_id, video_id, played_seconds, played_completion)
         SELECT user_id, session_id, $3, $4, $5 FROM explore_sessions
         WHERE user_id = $1 AND session_id = $2
         FOR KEY SHARE
         ON CONFLICT (user_id, session_id, video_id) DO UPDATE SET
           played_seconds = GREATEST(EXCLUDED.played_seconds, explore_session_videos.played_seconds),
           played_completion = GREATEST(EXCLUDED.played_completion, explore_session_videos.played_completion)
         WHERE EXCLUDED.played_seconds > explore_session_videos.played_seconds
           OR EXCLUDED.played_completion > explore_session_videos.played_completion`,
        [userId, attribution.sessionId, videoId, attribution.playedSeconds, attribution.completion],
      );
      return Boolean(rowCount);
    });
  },

  async getWatchTime(userId, videoId) {
    const { rows } = await query(
      `SELECT ${watchResumePositionSql()} AS last_position, duration FROM watch_time WHERE user_id = $1 AND video_id = $2`,
      [userId, videoId]
    );
    return rows[0] || null;
  },

  async getWatchTimes(userId, videoIds) {
    if (!videoIds.length) return {};
    const { rows } = await query(
      `SELECT video_id, ${watchResumePositionSql()} AS last_position, duration FROM watch_time WHERE user_id = $1 AND video_id = ANY($2::text[])`,
      [userId, videoIds]
    );
    const result = {};
    for (const r of rows) result[r.video_id] = { last_position: r.last_position, duration: r.duration };
    return result;
  },

  async getAllWatchTimesForUser(userId) {
    const { rows } = await query(
      `SELECT video_id, ${watchResumePositionSql()} AS last_position, duration, updated_at, ${watchCompletionSql('')} AS completion
       FROM watch_time WHERE user_id = $1`,
      [userId]
    );
    return rows;
  },

  async getExploreWatchTimes(userId, maxAgeDays, limit, excludedWatchVideoIds = []) {
    const { rows } = await query(
      `SELECT wt.video_id, MAX(${watchResumePositionSql('wt')}) AS last_position, wt.duration, wt.updated_at,
         MAX(${watchCompletionSql('wt')}) AS completion,
         MAX(CASE WHEN s.channel_id IS NOT NULL THEN rv.channel_id END) AS channel_id,
         MAX(CASE WHEN s.channel_id IS NOT NULL THEN rv.title END) AS title,
         MAX(CASE WHEN s.channel_id IS NOT NULL THEN rv.published_at END) AS published_at
       FROM watch_time wt
       LEFT JOIN rss_videos rv ON rv.video_id = wt.video_id
       LEFT JOIN subscriptions s ON s.user_id = wt.user_id AND s.channel_id = rv.channel_id
       WHERE wt.user_id = $1 AND wt.updated_at > NOW() - INTERVAL '1 day' * $2
         AND wt.video_id <> ALL($4::text[])
       GROUP BY wt.video_id, wt.last_position, wt.duration, wt.updated_at
       ORDER BY wt.updated_at DESC LIMIT $3`,
      [userId, maxAgeDays, limit, [...excludedWatchVideoIds]]
    );
    return rows;
  },
} satisfies Partial<DatabaseAPI>;
