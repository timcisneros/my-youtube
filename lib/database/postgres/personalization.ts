import type { DatabaseAPI } from '../../../types.js';
import { WATCH_LATER_PLAYLIST_ID } from '../../system-playlists.js';
import { WATCH_TIME_REVISION_SCALE } from '../../watch-time-service.js';
import { query, runInSavepoint } from './connection.js';

export const personalizationQueries = {
  async dismissVideo(userId, videoId, channelId) {
    await query(
      'INSERT INTO dismissals (user_id, video_id, channel_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [userId, videoId, channelId || '']
    );
  },

  async undismissVideo(userId, videoId) {
    await query(
      'DELETE FROM dismissals WHERE user_id = $1 AND video_id = $2',
      [userId, videoId]
    );
  },

  async getDismissedVideoIds(userId) {
    const { rows } = await query(
      'SELECT video_id FROM dismissals WHERE user_id = $1',
      [userId]
    );
    return rows.map(r => r.video_id);
  },

  async getDismissalCountByChannel(userId, channelId) {
    const { rows } = await query(
      "SELECT COUNT(*)::int AS cnt FROM dismissals WHERE user_id = $1 AND channel_id = $2 AND channel_id != ''",
      [userId, channelId]
    );
    return rows[0]?.cnt || 0;
  },

  async boostChannel(userId, channelId) {
    await query('INSERT INTO channel_boosts (user_id, channel_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, channelId]);
  },

  async unboostChannel(userId, channelId) {
    await query('DELETE FROM channel_boosts WHERE user_id = $1 AND channel_id = $2', [userId, channelId]);
  },

  async getBoostedChannelIds(userId) {
    const { rows } = await query('SELECT channel_id FROM channel_boosts WHERE user_id = $1', [userId]);
    return rows.map(r => r.channel_id);
  },

  async muteChannel(userId, channelId) {
    await query('INSERT INTO channel_mutes (user_id, channel_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, channelId]);
  },

  async unmuteChannel(userId, channelId) {
    await query('DELETE FROM channel_mutes WHERE user_id = $1 AND channel_id = $2', [userId, channelId]);
  },

  async getMutedChannelIds(userId) {
    const { rows } = await query('SELECT channel_id FROM channel_mutes WHERE user_id = $1', [userId]);
    return rows.map(r => r.channel_id);
  },

  async rateVideo(userId, videoId, rating) {
    await query(
      `INSERT INTO video_ratings (user_id, video_id, rating)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, video_id) DO UPDATE SET rating = EXCLUDED.rating, created_at = NOW()`,
      [userId, videoId, rating]
    );
  },

  async unrateVideo(userId, videoId) {
    await query('DELETE FROM video_ratings WHERE user_id = $1 AND video_id = $2', [userId, videoId]);
  },

  async getVideoRatings(userId) {
    const { rows } = await query('SELECT video_id, rating FROM video_ratings WHERE user_id = $1', [userId]);
    return rows;
  },

  async getVideoRating(userId, videoId) {
    const { rows } = await query('SELECT rating FROM video_ratings WHERE user_id = $1 AND video_id = $2', [userId, videoId]);
    return rows.length ? rows[0].rating : 0;
  },

  async getCommunityRatings(videoIds, excludeUserId) {
    if (!videoIds.length) return {};
    const { rows } = await query(
      `SELECT video_id,
         SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END)::int AS up,
         SUM(CASE WHEN rating = -1 THEN 1 ELSE 0 END)::int AS down
       FROM video_ratings
       WHERE video_id = ANY($1::text[]) AND user_id != $2
       GROUP BY video_id`,
      [videoIds, excludeUserId]
    );
    const result: Record<string, { up: number; down: number }> = {};
    for (const r of rows) result[r.video_id] = { up: Number(r.up), down: Number(r.down) };
    return result;
  },

  async setTopicFilter(userId, topic, filter) {
    await query(
      `INSERT INTO topic_filters (user_id, topic, filter) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, topic) DO UPDATE SET filter = EXCLUDED.filter`,
      [userId, topic, filter]
    );
  },

  async removeTopicFilter(userId, topic) {
    await query('DELETE FROM topic_filters WHERE user_id = $1 AND topic = $2', [userId, topic]);
  },

  async getTopicFilters(userId) {
    const { rows } = await query('SELECT topic, filter FROM topic_filters WHERE user_id = $1', [userId]);
    return rows;
  },

  async resetRecommendations(userId) {
    await runInSavepoint(async () => {
      await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`watch-history:${userId}`]);
      await query(`INSERT INTO watch_history_resets (user_id, reset_revision) VALUES ($1, $2)
        ON CONFLICT(user_id) DO UPDATE SET reset_revision = GREATEST(watch_history_resets.reset_revision, EXCLUDED.reset_revision)`,
      [userId, Date.now() * WATCH_TIME_REVISION_SCALE]);
      await query('DELETE FROM watch_time WHERE user_id = $1', [userId]);
      await query('DELETE FROM recommendation_impressions WHERE user_id = $1', [userId]);
      await query('DELETE FROM explore_events WHERE user_id = $1', [userId]);
      await query('DELETE FROM explore_sessions WHERE user_id = $1', [userId]);
      await query('DELETE FROM dismissals WHERE user_id = $1', [userId]);
      await query('DELETE FROM channel_boosts WHERE user_id = $1', [userId]);
      await query('DELETE FROM channel_mutes WHERE user_id = $1', [userId]);
      await query('DELETE FROM video_ratings WHERE user_id = $1', [userId]);
      await query('DELETE FROM topic_filters WHERE user_id = $1', [userId]);
      await query('DELETE FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2',
        [userId, WATCH_LATER_PLAYLIST_ID]);
      await query(`UPDATE saved_playlists SET thumbnail_video_id = '', item_count_text = '0 videos', updated_at = NOW()
        WHERE user_id = $1 AND playlist_id = $2`, [userId, WATCH_LATER_PLAYLIST_ID]);
      await query('DELETE FROM tags WHERE user_id = $1', [userId]);
      await query('DELETE FROM explore_user_channel_rollups WHERE user_id = $1', [userId]);
    });
  },
} satisfies Partial<DatabaseAPI>;
