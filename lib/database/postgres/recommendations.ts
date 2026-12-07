import type { DatabaseAPI } from '../../../types.js';
import { mapExploreUserSignalRows } from '../../explore-user-signals.js';
import {
  POSTGRES_EXPLORE_CANDIDATE_SIGNALS_SQL,
  POSTGRES_EXPLORE_USER_SIGNALS_SQL,
} from '../../postgres-performance-queries.js';
import { watchCompletionSql } from '../../watch-progress.js';
import { query, withTransactionClient } from './connection.js';

export const recommendationQueries = {
  async upsertRelatedVideos(sourceVideoId, videos) {
    if (!videos.length) return;
    await query(
      `INSERT INTO related_videos (source_video_id, video_id, title, channel_title, channel_id, published_text, updated_at)
       SELECT $1, input.video_id, input.title, input.channel_title, input.channel_id, input.published_text, NOW()
       FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
         AS input(video_id, title, channel_title, channel_id, published_text)
       ON CONFLICT (source_video_id, video_id) DO UPDATE SET
         title = EXCLUDED.title, channel_title = EXCLUDED.channel_title,
         channel_id = EXCLUDED.channel_id, published_text = EXCLUDED.published_text, updated_at = NOW()`,
      [
        sourceVideoId,
        videos.map(v => v.videoId),
        videos.map(v => v.title || ''),
        videos.map(v => v.channelTitle || ''),
        videos.map(v => v.channelId || ''),
        videos.map(v => v.publishedText || ''),
      ]
    );
  },

  async getRelatedVideosForSources(sourceVideoIds) {
    if (!sourceVideoIds.length) return [];
    const { rows } = await query(
      'SELECT source_video_id, video_id, title, channel_title, channel_id, published_text FROM related_videos WHERE source_video_id = ANY($1::text[])',
      [sourceVideoIds]
    );
    return rows;
  },

  async pruneRelatedVideos(maxAgeDays, limit = 1000) {
    const boundedLimit = Math.min(10_000, Math.max(1, Number(limit) || 1000));
    const { rowCount } = await query(
      `WITH stale AS (
         SELECT ctid FROM related_videos
         WHERE updated_at < NOW() - INTERVAL '1 day' * $1
         ORDER BY updated_at LIMIT $2
       )
       DELETE FROM related_videos target USING stale WHERE target.ctid = stale.ctid`,
      [maxAgeDays, boundedLimit]
    );
    return rowCount || 0;
  },

  async getVideoPopularity(videoIds) {
    if (!videoIds.length) return {};
    const { rows } = await query(
      `SELECT video_id, COUNT(DISTINCT user_id) AS user_count FROM watch_time
       WHERE video_id = ANY($1::text[]) AND duration > 0
         AND ${watchCompletionSql('')} > 0.3
       GROUP BY video_id`,
      [videoIds]
    );
    const result = {};
    for (const r of rows) result[r.video_id] = Number(r.user_count);
    return result;
  },

  async getRecentVideoPopularity(videoIds, withinHours) {
    if (!videoIds.length) return {};
    const { rows } = await query(
      `SELECT video_id, COUNT(DISTINCT user_id) AS user_count FROM watch_time
       WHERE video_id = ANY($1::text[]) AND duration > 0
         AND ${watchCompletionSql('')} > 0.3
         AND updated_at > NOW() - INTERVAL '1 hour' * $2
       GROUP BY video_id`,
      [videoIds, withinHours]
    );
    const result = {};
    for (const r of rows) result[r.video_id] = Number(r.user_count);
    return result;
  },

  async getChannelSubscriberCounts(channelIds, excludeUserId) {
    if (!channelIds.length) return {};
    const { rows } = await query(
      `SELECT channel_id, COUNT(DISTINCT user_id) AS sub_count FROM subscriptions
       WHERE channel_id = ANY($1::text[]) AND user_id != $2
       GROUP BY channel_id`,
      [channelIds, excludeUserId]
    );
    const result = {};
    for (const r of rows) result[r.channel_id] = Number(r.sub_count);
    return result;
  },

  async getChannelImpressionCounts(channelIds) {
    if (!channelIds.length) return {};
    const { rows } = await query(
      `SELECT channel_id, SUM(impression_count)::int AS total_impressions FROM explore_events
       WHERE channel_id = ANY($1::text[]) AND event_type = 'impression'
       GROUP BY channel_id`,
      [channelIds]
    );
    const result = {};
    for (const r of rows) result[r.channel_id] = Number(r.total_impressions);
    return result;
  },

  async rebuildExploreSignalRollups(maxAgeDays = 90, perUserLimit = 50) {
    const boundedDays = Math.min(365, Math.max(7, Number(maxAgeDays) || 90));
    const boundedPerUser = Math.min(200, Math.max(5, Number(perUserLimit) || 50));
    return withTransactionClient(async client => {
      await client.query('DELETE FROM explore_video_rollups');
      const videos = await client.query(`INSERT INTO explore_video_rollups
          (video_id, engaged_users, rating_up, rating_down, updated_at)
        SELECT ids.video_id,
          COALESCE(w.engaged_users, 0)::int, COALESCE(r.rating_up, 0)::int,
          COALESCE(r.rating_down, 0)::int, NOW()
        FROM (
          SELECT video_id FROM watch_time
          UNION SELECT video_id FROM video_ratings
        ) ids
        LEFT JOIN (
          SELECT video_id, COUNT(DISTINCT user_id)::int AS engaged_users
          FROM watch_time WHERE duration > 0
            AND ${watchCompletionSql('')} > 0.3
          GROUP BY video_id
        ) w ON w.video_id = ids.video_id
        LEFT JOIN (
          SELECT video_id,
            SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END)::int AS rating_up,
            SUM(CASE WHEN rating = -1 THEN 1 ELSE 0 END)::int AS rating_down
          FROM video_ratings GROUP BY video_id
        ) r ON r.video_id = ids.video_id`);

      await client.query('DELETE FROM explore_channel_rollups');
      const channels = await client.query(`INSERT INTO explore_channel_rollups
          (channel_id, subscriber_users, total_impressions, updated_at)
        SELECT ids.channel_id, COALESCE(s.subscriber_users, 0)::int,
          COALESCE(e.total_impressions, 0), NOW()
        FROM (
          SELECT channel_id FROM subscriptions
          UNION SELECT channel_id FROM explore_events WHERE event_type = 'impression'
        ) ids
        LEFT JOIN (
          SELECT channel_id, COUNT(DISTINCT user_id)::int AS subscriber_users
          FROM subscriptions GROUP BY channel_id
        ) s ON s.channel_id = ids.channel_id
        LEFT JOIN (
          SELECT channel_id, SUM(impression_count)::bigint AS total_impressions
          FROM explore_events WHERE event_type = 'impression' GROUP BY channel_id
        ) e ON e.channel_id = ids.channel_id`);

      await client.query('DELETE FROM explore_user_channel_rollups');
      await client.query(`INSERT INTO explore_user_channel_rollups(
          user_id, channel_id, impressions, clicks, bounces, returns, last_return_at, updated_at
        )
        SELECT user_id, channel_id,
          SUM(CASE WHEN event_type = 'impression' THEN impression_count ELSE 0 END)::bigint,
          SUM(CASE WHEN event_type = 'click' THEN 1 ELSE 0 END)::int,
          SUM(CASE WHEN event_type = 'bounce' THEN 1 ELSE 0 END)::int,
          SUM(CASE WHEN event_type = 'return' THEN impression_count ELSE 0 END)::int,
          MAX(CASE WHEN event_type = 'return' THEN created_at ELSE NULL END),
          NOW()
        FROM explore_events
        GROUP BY user_id, channel_id`);

      await client.query('DELETE FROM explore_cowatch_edges');
      const cowatch = await client.query(`WITH recent AS (
          SELECT user_id, video_id, updated_at,
            ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY updated_at DESC, video_id) AS recent_rank
          FROM watch_time
          WHERE updated_at > NOW() - INTERVAL '1 day' * $1
            AND duration > 0 AND ${watchCompletionSql('')} > 0.3
        )
        INSERT INTO explore_cowatch_edges(user_id, source_video_id, video_id, updated_at)
        SELECT source.user_id, source.video_id, related.video_id,
          LEAST(source.updated_at, related.updated_at)
        FROM recent source
        JOIN recent related ON related.user_id = source.user_id AND related.video_id != source.video_id
        WHERE source.recent_rank <= $2 AND related.recent_rank <= $2`, [boundedDays, boundedPerUser]);
      return {
        videos: videos.rowCount || 0,
        channels: channels.rowCount || 0,
        cowatchEdges: cowatch.rowCount || 0,
      };
    });
  },

  async pruneExploreCowatchEdges(maxAgeDays, limit = 1000) {
    const boundedDays = Math.min(365, Math.max(7, Number(maxAgeDays) || 90));
    const boundedLimit = Math.min(10_000, Math.max(1, Number(limit) || 1000));
    const { rowCount } = await query(
      `WITH stale AS (
         SELECT ctid FROM explore_cowatch_edges
         WHERE updated_at < NOW() - INTERVAL '1 day' * $1
         ORDER BY updated_at LIMIT $2
       )
       DELETE FROM explore_cowatch_edges target USING stale WHERE target.ctid = stale.ctid`,
      [boundedDays, boundedLimit],
    );
    return rowCount || 0;
  },

  async getExploreCandidateSignals(metadataVideoIds, richMetadataVideoIds, candidateVideoIds, candidateChannelIds, excludeUserId, recentWithinHours) {
    if (!metadataVideoIds.length && !candidateChannelIds.length) {
      return {
        videoMetadata: {
          durations: {}, liveStatuses: {}, viewCounts: {}, tags: {}, descriptions: {},
          categoryIds: {}, categoryTitles: {}, topics: {},
        },
        videoPopularity: {}, recentVideoPopularity: {}, communityRatings: {},
        channelSubscriberCounts: {}, channelImpressionCounts: {},
      };
    }
    const { rows } = await query(
      POSTGRES_EXPLORE_CANDIDATE_SIGNALS_SQL,
      [
        metadataVideoIds, richMetadataVideoIds, candidateVideoIds,
        candidateChannelIds, excludeUserId, recentWithinHours,
      ]
    );
    const result = {
      videoMetadata: {
        durations: {}, liveStatuses: {}, viewCounts: {}, tags: {}, descriptions: {},
        categoryIds: {}, categoryTitles: {}, topics: {},
      },
      videoPopularity: {}, recentVideoPopularity: {}, communityRatings: {},
      channelSubscriberCounts: {}, channelImpressionCounts: {},
    };
    for (const row of rows) {
      if (row.entity_type === 'channel') {
        if (row.subscriber_count !== null) result.channelSubscriberCounts[row.entity_id] = Number(row.subscriber_count);
        if (row.impression_count !== null) result.channelImpressionCounts[row.entity_id] = Number(row.impression_count);
        continue;
      }
      if (row.duration !== null) result.videoMetadata.durations[row.entity_id] = Number(row.duration);
      if (row.live_status !== null) result.videoMetadata.liveStatuses[row.entity_id] = row.live_status || 'not_live';
      if (row.view_count != null) result.videoMetadata.viewCounts[row.entity_id] = Number(row.view_count);
      if (row.category_id) result.videoMetadata.categoryIds[row.entity_id] = row.category_id;
      if (row.category_title) result.videoMetadata.categoryTitles[row.entity_id] = row.category_title;
      if (row.tags) {
        try { result.videoMetadata.tags[row.entity_id] = JSON.parse(row.tags); } catch { /* skip malformed */ }
      }
      if (row.description) result.videoMetadata.descriptions[row.entity_id] = row.description;
      if (row.popularity !== null) result.videoPopularity[row.entity_id] = Number(row.popularity);
      if (row.recent_popularity !== null) result.recentVideoPopularity[row.entity_id] = Number(row.recent_popularity);
      if (row.rating_up !== null || row.rating_down !== null) {
        result.communityRatings[row.entity_id] = { up: Number(row.rating_up) || 0, down: Number(row.rating_down) || 0 };
      }
    }
    return result;
  },

  async getExploreUserSignals(userId, relevantVideoIds, relevantChannelIds, maxAgeDays = 90) {
    const videoIds = [...new Set(relevantVideoIds)].slice(0, 3_500);
    const channelIds = [...new Set(relevantChannelIds)].slice(0, 2_500);
    const { rows } = await query(
      POSTGRES_EXPLORE_USER_SIGNALS_SQL,
      [videoIds, channelIds, userId, maxAgeDays],
    );
    return mapExploreUserSignalRows(rows);
  },

  async getCoWatchedVideos(videoIds, excludeUserId, limit, maxAgeDays = 90, maxUsers = 500) {
    if (!videoIds.length) return [];
    const boundedDays = Math.min(365, Math.max(7, Number(maxAgeDays) || 90));
    const boundedUsers = Math.min(5000, Math.max(10, Number(maxUsers) || 500));
    const { rows } = await query(
      `WITH co_users AS (
         SELECT user_id, MAX(updated_at) AS recent_match FROM explore_cowatch_edges
         WHERE source_video_id = ANY($1::text[]) AND user_id != $2
           AND updated_at > NOW() - INTERVAL '1 day' * $4
         GROUP BY user_id
         ORDER BY recent_match DESC
         LIMIT $5
       )
       SELECT edge.video_id, COUNT(DISTINCT edge.user_id)::int AS score
       FROM explore_cowatch_edges edge
       INNER JOIN co_users cu ON cu.user_id = edge.user_id
       WHERE edge.source_video_id = ANY($1::text[])
         AND edge.video_id != ALL($1::text[])
         AND edge.updated_at > NOW() - INTERVAL '1 day' * $4
       GROUP BY edge.video_id
       ORDER BY score DESC
       LIMIT $3`,
      [videoIds, excludeUserId, limit, boundedDays, boundedUsers]
    );
    return rows.map(r => ({ video_id: r.video_id, score: Number(r.score) }));
  },
} satisfies Partial<DatabaseAPI>;
