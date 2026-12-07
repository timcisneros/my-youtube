import type { SyncDatabaseAPI } from '../../../types.js';
import type { SqliteConnection } from './connection.js';
import { WATCH_LATER_PLAYLIST_ID } from '../../system-playlists.js';
import { WATCH_TIME_REVISION_SCALE } from '../../watch-time-service.js';

export function createPersonalizationQueries({ db, stmts }: SqliteConnection) {
  return {
    dismissVideo(userId, videoId, channelId) {
      stmts.dismissVideo.run(userId, videoId, channelId || '');
    },

    undismissVideo(userId, videoId) {
      stmts.undismissVideo.run(userId, videoId);
    },

    getDismissedVideoIds(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getDismissedVideoIds.all(userId) as any[]).map((r: any) => r.video_id);
    },

    getDismissalCountByChannel(userId, channelId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getDismissalCountByChannel.get(userId, channelId) as any).cnt;
    },

    boostChannel(userId, channelId) {
      stmts.boostChannel.run(userId, channelId);
    },

    unboostChannel(userId, channelId) {
      stmts.unboostChannel.run(userId, channelId);
    },

    getBoostedChannelIds(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getBoostedChannelIds.all(userId) as any[]).map((r: any) => r.channel_id);
    },

    muteChannel(userId, channelId) {
      stmts.muteChannel.run(userId, channelId);
    },

    unmuteChannel(userId, channelId) {
      stmts.unmuteChannel.run(userId, channelId);
    },

    getMutedChannelIds(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getMutedChannelIds.all(userId) as any[]).map((r: any) => r.channel_id);
    },

    rateVideo(userId, videoId, rating) {
      stmts.rateVideo.run(userId, videoId, rating);
    },

    unrateVideo(userId, videoId) {
      stmts.unrateVideo.run(userId, videoId);
    },

    getVideoRatings(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return stmts.getVideoRatings.all(userId) as any[];
    },

    getVideoRating(userId, videoId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const row = db.prepare('SELECT rating FROM video_ratings WHERE user_id = ? AND video_id = ?').get(userId, videoId) as any;
      return row ? row.rating : 0;
    },

    getCommunityRatings(videoIds, excludeUserId) {
      if (!videoIds.length) return {};
      const placeholders = videoIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(
        `SELECT video_id,
         SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END) AS up,
         SUM(CASE WHEN rating = -1 THEN 1 ELSE 0 END) AS down
       FROM video_ratings
       WHERE video_id IN (${placeholders}) AND user_id != ?
       GROUP BY video_id`
      ).all(...videoIds, excludeUserId);
      const result = {};
      for (const r of rows) result[r.video_id] = { up: r.up, down: r.down };
      return result;
    },

    setTopicFilter(userId, topic, filter) { stmts.setTopicFilter.run(userId, topic, filter); },

    removeTopicFilter(userId, topic) { stmts.removeTopicFilter.run(userId, topic); },

    getTopicFilters(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return stmts.getTopicFilters.all(userId) as any[];
    },

    resetRecommendations(userId) {
      db.transaction(() => {
        stmts.recordWatchHistoryReset.run(userId, Date.now() * WATCH_TIME_REVISION_SCALE);
        db.prepare('DELETE FROM watch_time WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM recommendation_impressions WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM explore_events WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM explore_sessions WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM dismissals WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM channel_boosts WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM channel_mutes WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM video_ratings WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM topic_filters WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM local_playlist_items WHERE user_id = ? AND playlist_id = ?')
          .run(userId, WATCH_LATER_PLAYLIST_ID);
        db.prepare(`UPDATE saved_playlists SET thumbnail_video_id = '', item_count_text = '0 videos', updated_at = datetime('now')
        WHERE user_id = ? AND playlist_id = ?`).run(userId, WATCH_LATER_PLAYLIST_ID);
        db.prepare('DELETE FROM tags WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM explore_user_channel_rollups WHERE user_id = ?').run(userId);
      }).immediate();
    },
  } satisfies Partial<SyncDatabaseAPI>;
}
