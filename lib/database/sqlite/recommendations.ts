import type { DatabaseAPI } from '../../../types.js';
import type { SqliteConnection } from './connection.js';
import { emptyExploreCandidateSignals, querySqliteExploreCandidateSignals } from '../../explore-candidate-signals.js';
import { emptyExploreUserSignals, querySqliteExploreUserSignals } from '../../explore-user-signals.js';
import { watchCompletionSql } from '../../watch-progress.js';

export function createRecommendationQueries({ db, stmts, sqliteReadWorker, allowSynchronousHeavyReads }: SqliteConnection) {
  return {
    upsertRelatedVideos(sourceVideoId, videos) {
      const run = db.transaction(() => {
        for (const v of videos) {
          stmts.upsertRelated.run(sourceVideoId, v.videoId, v.title, v.channelTitle, v.channelId, v.publishedText);
        }
      });
      run();
    },

    getRelatedVideosForSources(sourceVideoIds) {
      if (!sourceVideoIds.length) return [];
      const placeholders = sourceVideoIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return db.prepare(`SELECT source_video_id, video_id, title, channel_title, channel_id, published_text FROM related_videos WHERE source_video_id IN (${placeholders})`).all(...sourceVideoIds) as any[];
    },

    pruneRelatedVideos(maxAgeDays, limit = 1000) {
      return stmts.pruneRelated.run(maxAgeDays, Math.min(10_000, Math.max(1, Number(limit) || 1000))).changes;
    },

    getVideoPopularity(videoIds) {
      if (!videoIds.length) return {};
      const placeholders = videoIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(
        `SELECT video_id, COUNT(DISTINCT user_id) AS user_count FROM watch_time
       WHERE video_id IN (${placeholders}) AND duration > 0
         AND ${watchCompletionSql('')} > 0.3
       GROUP BY video_id`
      ).all(...videoIds);
      const result = {};
      for (const r of rows) result[r.video_id] = r.user_count;
      return result;
    },

    getRecentVideoPopularity(videoIds, withinHours) {
      if (!videoIds.length) return {};
      const placeholders = videoIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(
        `SELECT video_id, COUNT(DISTINCT user_id) AS user_count FROM watch_time
       WHERE video_id IN (${placeholders}) AND duration > 0
         AND ${watchCompletionSql('')} > 0.3
         AND updated_at > datetime('now', '-' || ? || ' hours')
       GROUP BY video_id`
      ).all(...videoIds, withinHours);
      const result = {};
      for (const r of rows) result[r.video_id] = r.user_count;
      return result;
    },

    getChannelSubscriberCounts(channelIds, excludeUserId) {
      if (!channelIds.length) return {};
      const placeholders = channelIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(
        `SELECT channel_id, COUNT(DISTINCT user_id) AS sub_count FROM subscriptions
       WHERE channel_id IN (${placeholders}) AND user_id != ?
       GROUP BY channel_id`
      ).all(...channelIds, excludeUserId);
      const result = {};
      for (const r of rows) result[r.channel_id] = r.sub_count;
      return result;
    },

    getChannelImpressionCounts(channelIds) {
      if (!channelIds.length) return {};
      const placeholders = channelIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(
        `SELECT channel_id, SUM(impression_count) AS total_impressions FROM explore_events
       WHERE channel_id IN (${placeholders}) AND event_type = 'impression'
       GROUP BY channel_id`
      ).all(...channelIds);
      const result = {};
      for (const r of rows) result[r.channel_id] = r.total_impressions;
      return result;
    },

    rebuildExploreSignalRollups(maxAgeDays = 90, perUserLimit = 50) {
      const boundedDays = Math.min(365, Math.max(7, Number(maxAgeDays) || 90));
      const boundedPerUser = Math.min(200, Math.max(5, Number(perUserLimit) || 50));
      const rebuild = db.transaction(() => {
        db.prepare('DELETE FROM explore_video_rollups').run();
        db.prepare(`INSERT INTO explore_video_rollups
          (video_id, engaged_users, rating_up, rating_down, updated_at)
        SELECT ids.video_id,
          COALESCE(w.engaged_users, 0), COALESCE(r.rating_up, 0), COALESCE(r.rating_down, 0), datetime('now')
        FROM (
          SELECT video_id FROM watch_time
          UNION SELECT video_id FROM video_ratings
        ) ids
        LEFT JOIN (
          SELECT video_id, COUNT(DISTINCT user_id) AS engaged_users
          FROM watch_time WHERE duration > 0
            AND ${watchCompletionSql('')} > 0.3
          GROUP BY video_id
        ) w ON w.video_id = ids.video_id
        LEFT JOIN (
          SELECT video_id,
            SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) AS rating_up,
            SUM(CASE WHEN rating = -1 THEN 1 ELSE 0 END) AS rating_down
          FROM video_ratings GROUP BY video_id
        ) r ON r.video_id = ids.video_id`).run();

        db.prepare('DELETE FROM explore_channel_rollups').run();
        db.prepare(`INSERT INTO explore_channel_rollups
          (channel_id, subscriber_users, total_impressions, updated_at)
        SELECT ids.channel_id, COALESCE(s.subscriber_users, 0), COALESCE(e.total_impressions, 0), datetime('now')
        FROM (
          SELECT channel_id FROM subscriptions
          UNION SELECT channel_id FROM explore_events WHERE event_type = 'impression'
        ) ids
        LEFT JOIN (
          SELECT channel_id, COUNT(DISTINCT user_id) AS subscriber_users
          FROM subscriptions GROUP BY channel_id
        ) s ON s.channel_id = ids.channel_id
        LEFT JOIN (
          SELECT channel_id, SUM(impression_count) AS total_impressions
          FROM explore_events WHERE event_type = 'impression' GROUP BY channel_id
        ) e ON e.channel_id = ids.channel_id`).run();

        db.prepare('DELETE FROM explore_user_channel_rollups').run();
        db.prepare(`INSERT INTO explore_user_channel_rollups(
          user_id, channel_id, impressions, clicks, bounces, returns, last_return_at, updated_at
        )
        SELECT user_id, channel_id,
          SUM(CASE WHEN event_type = 'impression' THEN impression_count ELSE 0 END),
          SUM(CASE WHEN event_type = 'click' THEN 1 ELSE 0 END),
          SUM(CASE WHEN event_type = 'bounce' THEN 1 ELSE 0 END),
          SUM(CASE WHEN event_type = 'return' THEN impression_count ELSE 0 END),
          MAX(CASE WHEN event_type = 'return' THEN created_at ELSE NULL END),
          datetime('now')
        FROM explore_events
        GROUP BY user_id, channel_id`).run();

        db.prepare('DELETE FROM explore_cowatch_edges').run();
        db.prepare(`WITH recent AS (
          SELECT user_id, video_id, updated_at,
            ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY updated_at DESC, video_id) AS recent_rank
          FROM watch_time
          WHERE updated_at > datetime('now', '-' || ? || ' days')
            AND duration > 0
            AND ${watchCompletionSql('')} > 0.3
        )
        INSERT INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
        SELECT source.user_id, source.video_id, related.video_id,
          MIN(source.updated_at, related.updated_at)
        FROM recent source
        JOIN recent related ON related.user_id = source.user_id AND related.video_id != source.video_id
        WHERE source.recent_rank <= ? AND related.recent_rank <= ?`).run(
            boundedDays, boundedPerUser, boundedPerUser,
          );
        const videos = Number((db.prepare('SELECT COUNT(*) AS count FROM explore_video_rollups').get() as { count: number }).count || 0);
        const channels = Number((db.prepare('SELECT COUNT(*) AS count FROM explore_channel_rollups').get() as { count: number }).count || 0);
        const cowatchEdges = Number((db.prepare('SELECT COUNT(*) AS count FROM explore_cowatch_edges').get() as { count: number }).count || 0);
        return { videos, channels, cowatchEdges };
      });
      return rebuild();
    },

    pruneExploreCowatchEdges(maxAgeDays, limit = 1000) {
      const boundedDays = Math.min(365, Math.max(7, Number(maxAgeDays) || 90));
      const boundedLimit = Math.min(10_000, Math.max(1, Number(limit) || 1000));
      return db.prepare(`DELETE FROM explore_cowatch_edges WHERE rowid IN (
      SELECT rowid FROM explore_cowatch_edges
      WHERE updated_at < datetime('now', '-' || ? || ' days')
      ORDER BY updated_at LIMIT ?
    )`).run(boundedDays, boundedLimit).changes;
    },

    async getExploreCandidateSignals(metadataVideoIds, richMetadataVideoIds, candidateVideoIds, candidateChannelIds, excludeUserId, recentWithinHours) {
      const args = {
        metadataVideoIds, richMetadataVideoIds, candidateVideoIds,
        candidateChannelIds, excludeUserId, recentWithinHours,
      };
      if (allowSynchronousHeavyReads) return querySqliteExploreCandidateSignals(db, args);
      const workerResult = await sqliteReadWorker?.queryCandidateSignals(args);
      return workerResult?.status === 'success' ? workerResult.value : emptyExploreCandidateSignals();
    },

    async getExploreUserSignals(userId, relevantVideoIds, relevantChannelIds, maxAgeDays = 90) {
      const args = {
        userId,
        relevantVideoIds: [...new Set(relevantVideoIds)].slice(0, 3_500),
        relevantChannelIds: [...new Set(relevantChannelIds)].slice(0, 2_500),
        maxAgeDays,
      };
      if (allowSynchronousHeavyReads) {
        return querySqliteExploreUserSignals(
          db,
          args.userId,
          args.relevantVideoIds,
          args.relevantChannelIds,
          args.maxAgeDays,
        );
      }
      const workerResult = await sqliteReadWorker?.queryUserSignals(args);
      return workerResult?.status === 'success' ? workerResult.value : emptyExploreUserSignals();
    },

    getCoWatchedVideos(videoIds, excludeUserId, limit, maxAgeDays = 90, maxUsers = 500) {
      if (!videoIds.length) return [];
      const boundedDays = Math.min(365, Math.max(7, Number(maxAgeDays) || 90));
      const boundedUsers = Math.min(5000, Math.max(10, Number(maxUsers) || 500));
      const placeholders = videoIds.map(() => '?').join(',');
      const sourcePlaceholders = placeholders;
      const excludePlaceholders = placeholders;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(
        `WITH co_users AS (
         SELECT user_id, MAX(updated_at) AS recent_match FROM explore_cowatch_edges
         WHERE source_video_id IN (${placeholders}) AND user_id != ?
           AND updated_at > datetime('now', '-' || ? || ' days')
         GROUP BY user_id
         ORDER BY recent_match DESC
         LIMIT ?
       )
       SELECT edge.video_id, COUNT(DISTINCT edge.user_id) AS score
       FROM explore_cowatch_edges edge
       INNER JOIN co_users cu ON cu.user_id = edge.user_id
       WHERE edge.source_video_id IN (${sourcePlaceholders})
         AND edge.video_id NOT IN (${excludePlaceholders})
         AND edge.updated_at > datetime('now', '-' || ? || ' days')
       GROUP BY edge.video_id
       ORDER BY score DESC
       LIMIT ?`
      ).all(
        ...videoIds, excludeUserId, boundedDays, boundedUsers,
        ...videoIds, ...videoIds, boundedDays, limit,
      );
      return rows;
    },
  } satisfies Partial<DatabaseAPI>;
}
