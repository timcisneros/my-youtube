import type { DatabaseAPI } from '../../../types.js';
import { query, withTransactionClient } from './connection.js';

export const exploreEventQueries = {
  async startExploreSession(userId, sessionId) {
    await query(
      `INSERT INTO explore_sessions (user_id, session_id, tracks_attribution) VALUES ($1, $2, TRUE)
       ON CONFLICT (user_id, session_id) DO UPDATE SET tracks_attribution = TRUE WHERE NOT explore_sessions.tracks_attribution`,
      [userId, sessionId]
    );
  },

  async getRecentExploreSessions(userId, limit) {
    const { rows } = await query(
      `WITH recent_sessions AS (
         SELECT user_id, session_id, clicks, started_at FROM explore_sessions
         WHERE user_id = $1 AND tracks_attribution ORDER BY started_at DESC, session_id DESC LIMIT $2
       )
       SELECT session.session_id, session.clicks, session.started_at,
         COALESCE(SUM(video.played_seconds), 0) AS total_watch_seconds,
         COALESCE(MAX(video.played_completion), 0) AS best_completion
       FROM recent_sessions session
       LEFT JOIN explore_session_videos video
         ON video.user_id = session.user_id AND video.session_id = session.session_id AND video.clicked
       GROUP BY session.user_id, session.session_id, session.clicks, session.started_at
       ORDER BY session.started_at DESC, session.session_id DESC`,
      [userId, limit],
    );
    return rows;
  },

  async pruneExploreSessions(maxAgeDays, limit = 1000) {
    const boundedLimit = Math.min(10_000, Math.max(1, Number(limit) || 1000));
    const { rowCount } = await query(
      `WITH stale AS (
         SELECT ctid FROM explore_sessions
         WHERE started_at < NOW() - INTERVAL '1 day' * $1
         ORDER BY started_at LIMIT $2
       )
       DELETE FROM explore_sessions target USING stale WHERE target.ctid = stale.ctid`,
      [maxAgeDays, boundedLimit]
    );
    return rowCount || 0;
  },

  async logExploreBounce(userId, videoId, channelId, bounceSeconds) {
    await query(
      `INSERT INTO explore_events (user_id, video_id, channel_id, event_type, bounce_seconds, created_at)
       VALUES ($1, $2, $3, 'bounce', $4, NOW())
       ON CONFLICT (user_id, video_id, event_type) DO UPDATE SET bounce_seconds = EXCLUDED.bounce_seconds, created_at = NOW()`,
      [userId, videoId, channelId, bounceSeconds]
    );
  },

  async getExploreBounces(userId, maxAgeDays = 90) {
    const { rows } = await query(
      `SELECT video_id, channel_id, bounce_seconds FROM explore_events
       WHERE user_id = $1 AND event_type = 'bounce'
         AND created_at > NOW() - INTERVAL '1 day' * $2`,
      [userId, maxAgeDays]
    );
    return rows;
  },

  async logExploreReturn(userId, videoId, channelId) {
    await query(
      `INSERT INTO explore_events (user_id, video_id, channel_id, event_type, impression_count, created_at)
       VALUES ($1, $2, $3, 'return', 1, NOW())
       ON CONFLICT (user_id, video_id, event_type) DO UPDATE SET impression_count = explore_events.impression_count + 1, created_at = NOW()`,
      [userId, videoId, channelId]
    );
  },

  async getExploreReturnChannels(userId) {
    const { rows } = await query(
      `SELECT channel_id, SUM(impression_count)::int AS cnt FROM explore_events
       WHERE user_id = $1 AND event_type = 'return' AND created_at > NOW() - INTERVAL '1 day'
       GROUP BY channel_id`,
      [userId]
    );
    const result: Record<string, number> = {};
    for (const r of rows) result[r.channel_id] = Number(r.cnt);
    return result;
  },

  async logExploreImpressions(userId, videos) {
    if (!videos.length) return;
    await withTransactionClient(async client => {
      const exposure = await client.query<{ video_id: string; channel_id: string; position: number }>(
        `WITH input AS (
           SELECT DISTINCT ON (request_id, surface, shelf, video_id) *
           FROM UNNEST(
             $2::text[], $3::text[], $4::text[], $5::text[], $6::text[],
             $7::text[], $8::text[], $9::int[], $10::int[]
           ) WITH ORDINALITY AS item(request_id, session_id, surface, shelf, topic_key,
             video_id, channel_id, position, visible_ms, input_order)
           ORDER BY request_id, surface, shelf, video_id, input_order
         ), inserted AS (
           INSERT INTO recommendation_impressions
             (user_id, request_id, session_id, surface, shelf, topic_key,
              video_id, channel_id, position, visible_ms, created_at)
           SELECT $1, request_id, session_id, surface, shelf, topic_key,
             video_id, channel_id, position, visible_ms, NOW()
           FROM input
           ORDER BY request_id, surface, shelf, video_id
           ON CONFLICT(user_id, request_id, surface, shelf, video_id) DO NOTHING
           RETURNING request_id, surface, shelf, video_id
         )
         SELECT input.video_id, input.channel_id, input.position
         FROM input JOIN inserted USING (request_id, surface, shelf, video_id)
         ORDER BY input.input_order`, [
          userId,
          videos.map(v => String(v.requestId || `${Date.now()}:${v.videoId}:${v.position}`).slice(0, 120)),
          videos.map(v => String(v.sessionId || '').slice(0, 120)),
          videos.map(v => String(v.surface || 'explore').slice(0, 40)),
          videos.map(v => String(v.shelf || 'main').slice(0, 80)),
          videos.map(v => String(v.topicKey || '').slice(0, 120)),
          videos.map(v => v.videoId),
          videos.map(v => v.channelId || ''),
          videos.map(v => Math.max(0, Math.floor(Number(v.position) || 0))),
          videos.map(v => Math.max(0, Math.min(3_600_000, Math.floor(Number(v.visibleMs) || 0)))),
        ],
      );
      if (!exposure.rows.length) {
        return;
      }
      // Preserve the first accepted channel and last accepted position, as
      // SQLite does when it applies impressions one at a time.
      const videoDeltas = new Map<string, { channelId: string; position: number; count: number }>();
      const channelDeltas = new Map<string, number>();
      for (const video of exposure.rows) {
        const delta = videoDeltas.get(video.video_id);
        if (delta) {
          delta.position = video.position;
          delta.count++;
        } else {
          videoDeltas.set(video.video_id, { channelId: video.channel_id, position: video.position, count: 1 });
        }
        channelDeltas.set(video.channel_id, (channelDeltas.get(video.channel_id) || 0) + 1);
      }
      const videoIds = [...videoDeltas.keys()];
      const perVideo = [...videoDeltas.values()];
      const channelIds = [...channelDeltas.keys()];
      const deltas = channelIds.map(channelId => channelDeltas.get(channelId) || 0);
      await client.query(
        `INSERT INTO explore_events (user_id, video_id, channel_id, event_type, impression_count, position, created_at)
         SELECT $1, input.video_id, input.channel_id, 'impression', input.delta, input.position, NOW()
         FROM UNNEST($2::text[], $3::text[], $4::int[], $5::int[]) AS input(video_id, channel_id, position, delta)
         ORDER BY input.video_id
         ON CONFLICT (user_id, video_id, event_type) DO UPDATE SET
           impression_count = explore_events.impression_count + EXCLUDED.impression_count,
           position = EXCLUDED.position,
           created_at = NOW()`,
        [
          userId,
          videoIds,
          perVideo.map(video => video.channelId),
          perVideo.map(video => video.position),
          perVideo.map(video => video.count),
        ],
      );
      await client.query(
        `INSERT INTO explore_channel_rollups(channel_id, total_impressions, updated_at)
         SELECT input.channel_id, input.delta, NOW()
         FROM UNNEST($1::text[], $2::bigint[]) AS input(channel_id, delta)
         ORDER BY input.channel_id
         ON CONFLICT(channel_id) DO UPDATE SET
           total_impressions = explore_channel_rollups.total_impressions + EXCLUDED.total_impressions,
           updated_at = NOW()`,
        [channelIds, deltas],
      );
      await client.query(
        `INSERT INTO explore_user_channel_rollups(user_id, channel_id, impressions, updated_at)
         SELECT $1, input.channel_id, input.delta, NOW()
         FROM UNNEST($2::text[], $3::bigint[]) AS input(channel_id, delta)
         ORDER BY input.channel_id
         ON CONFLICT(user_id, channel_id) DO UPDATE SET
           impressions = explore_user_channel_rollups.impressions + EXCLUDED.impressions,
           updated_at = NOW()`,
        [userId, channelIds, deltas],
      );
    });
  },

  async logExploreClick(userId, videoId, channelId, sessionId) {
    const recordClick = `INSERT INTO explore_events (user_id, video_id, channel_id, event_type, impression_count, created_at)
       VALUES ($1, $2, $3, 'click', 1, NOW())
       ON CONFLICT (user_id, video_id, event_type) DO UPDATE SET created_at = NOW()`;
    if (!sessionId) {
      await query(recordClick, [userId, videoId, channelId]);
      return;
    }
    await query(
      `WITH recorded_click AS (${recordClick} RETURNING user_id),
       updated_session AS (
         UPDATE explore_sessions SET clicks = COALESCE(clicks, 0) + 1, tracks_attribution = TRUE
         WHERE user_id = (SELECT user_id FROM recorded_click) AND session_id = $4 RETURNING user_id, session_id
       )
       INSERT INTO explore_session_videos (user_id, session_id, video_id, clicked)
       SELECT user_id, session_id, $2, TRUE FROM updated_session
       ON CONFLICT (user_id, session_id, video_id) DO UPDATE SET clicked = TRUE`,
      [userId, videoId, channelId, sessionId],
    );
  },

  async getExploreEventsForUser(userId, maxAgeDays = 90) {
    const { rows } = await query(
      `SELECT video_id, channel_id, event_type, impression_count, position, created_at
       FROM explore_events
       WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 day' * $2`,
      [userId, maxAgeDays]
    );
    return rows;
  },

  async pruneExploreEvents(maxAgeDays, limit = 1000) {
    const boundedLimit = Math.min(10_000, Math.max(1, Number(limit) || 1000));
    await query(
      `WITH stale AS (
         SELECT ctid FROM recommendation_impressions
         WHERE created_at < NOW() - INTERVAL '1 day' * $1
         ORDER BY created_at LIMIT $2
       )
       DELETE FROM recommendation_impressions target USING stale WHERE target.ctid = stale.ctid`,
      [maxAgeDays, boundedLimit]
    );
    const { rowCount } = await query(
      `WITH stale AS (
         SELECT ctid FROM explore_events
         WHERE created_at < NOW() - INTERVAL '1 day' * $1
         ORDER BY created_at LIMIT $2
       )
       DELETE FROM explore_events target USING stale WHERE target.ctid = stale.ctid`,
      [maxAgeDays, boundedLimit]
    );
    return rowCount || 0;
  },
} satisfies Partial<DatabaseAPI>;
