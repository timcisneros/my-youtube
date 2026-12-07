import type { SyncDatabaseAPI } from '../../../types.js';
import type { SqliteConnection } from './connection.js';

export function createExploreEventQueries({ db, stmts }: SqliteConnection) {
  const logExploreSessionClick = db.transaction((userId: string, videoId: string, channelId: string, sessionId: string) => {
    stmts.logExploreClick.run(userId, videoId, channelId);
    const counter = stmts.incrementExploreSessionClicks.run(userId, sessionId);
    if (counter.changes) stmts.registerExploreSessionVideo.run(userId, sessionId, videoId);
  });

  return {
    startExploreSession(userId, sessionId) {
      stmts.startExploreSession.run(userId, sessionId);
    },

    getRecentExploreSessions(userId, limit) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return stmts.getRecentExploreSessions.all(userId, limit) as any[];
    },

    pruneExploreSessions(maxAgeDays, limit = 1000) {
      return stmts.pruneExploreSessions.run(maxAgeDays, Math.min(10_000, Math.max(1, Number(limit) || 1000))).changes;
    },

    logExploreBounce(userId, videoId, channelId, bounceSeconds) {
      stmts.logExploreBounce.run(userId, videoId, channelId, bounceSeconds);
    },

    getExploreBounces(userId, maxAgeDays = 90) {
      return db.prepare(`SELECT video_id, channel_id, bounce_seconds FROM explore_events
      WHERE user_id = ? AND event_type = 'bounce'
        AND created_at > datetime('now', '-' || ? || ' days')`).all(userId, maxAgeDays) as Array<{
            video_id: string; channel_id: string; bounce_seconds: number;
          }>;
    },

    logExploreReturn(userId, videoId, channelId) {
      stmts.logExploreReturn.run(userId, videoId, channelId);
    },

    getExploreReturnChannels(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = stmts.getExploreReturnChannels.all(userId);
      const result: Record<string, number> = {};
      for (const r of rows) result[r.channel_id] = r.cnt;
      return result;
    },

    logExploreImpressions(userId, videos) {
      const run = db.transaction(() => {
        const channelDeltas = new Map<string, number>();
        for (const v of videos) {
          const requestId = String(v.requestId || `${Date.now()}:${v.videoId}:${v.position}`).slice(0, 120);
          const inserted = stmts.logRecommendationImpression.run(
            userId,
            requestId,
            String(v.sessionId || '').slice(0, 120),
            String(v.surface || 'explore').slice(0, 40),
            String(v.shelf || 'main').slice(0, 80),
            String(v.topicKey || '').slice(0, 120),
            v.videoId,
            v.channelId || '',
            Math.max(0, Math.floor(Number(v.position) || 0)),
            Math.max(0, Math.min(3_600_000, Math.floor(Number(v.visibleMs) || 0))),
          ).changes;
          if (!inserted) continue;
          stmts.logExploreImpression.run(userId, v.videoId, v.channelId, v.position);
          channelDeltas.set(v.channelId, (channelDeltas.get(v.channelId) || 0) + 1);
        }
        for (const [channelId, delta] of channelDeltas) {
          stmts.incrementExploreChannelImpressions.run(channelId, delta);
          stmts.incrementExploreUserChannelImpressions.run(userId, channelId, delta);
        }
      });
      run();
    },

    logExploreClick(userId, videoId, channelId, sessionId) {
      if (sessionId) logExploreSessionClick(userId, videoId, channelId, sessionId);
      else stmts.logExploreClick.run(userId, videoId, channelId);
    },

    getExploreEventsForUser(userId, maxAgeDays = 90) {
      return db.prepare(`SELECT video_id, channel_id, event_type, impression_count, position, created_at
      FROM explore_events
      WHERE user_id = ? AND created_at > datetime('now', '-' || ? || ' days')`).all(userId, maxAgeDays) as Array<{
          video_id: string; channel_id: string; event_type: string; impression_count: number;
          position: number; created_at: string;
        }>;
    },

    pruneExploreEvents(maxAgeDays, limit = 1000) {
      const boundedLimit = Math.min(10_000, Math.max(1, Number(limit) || 1000));
      stmts.pruneRecommendationImpressions.run(maxAgeDays, boundedLimit);
      return stmts.pruneExploreEvents.run(maxAgeDays, boundedLimit).changes;
    },
  } satisfies Partial<SyncDatabaseAPI>;
}
