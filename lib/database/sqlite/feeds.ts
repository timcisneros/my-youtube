import type {
  DatabaseAPI,
  SubscriptionActivity,
  SubscriptionActivityInput,
  RSSData,
  RSSFeedReconciliation,
  RSSCacheValidators,
  RSSRefreshCandidate,
} from '../../../types.js';
import type { SqliteConnection } from './connection.js';
import { calculateRssChannelStats, querySqliteExploreRssSnapshot, rankedRssItems } from '../../explore-rss-snapshot.js';
import {
  querySqliteRssVideosCursorPageForUser,
  querySqliteRssVideosForUser,
  querySqliteRssVideosPageForUser,
} from '../../sqlite-rss-videos.js';
import { normalizeSubscriptionActivity, subscriptionActivityContentHash } from '../../subscription-activity.js';
import { buildRssFeedReconciliationPlan } from '../../rss-feed-reconciliation.js';

export function createFeedQueries({ db, stmts, sqliteReadWorker, allowSynchronousHeavyReads }: SqliteConnection) {
  function upsertSubscriptionActivities(
    activities: SubscriptionActivityInput[],
  ) {
    let changed = 0;
    for (const rawActivity of activities) {
      const activity = normalizeSubscriptionActivity(rawActivity);
      if (!activity.channelId || !activity.activityId) continue;
      const result = stmts.upsertSubscriptionActivity.run(
        activity.channelId,
        activity.activityId,
        activity.kind,
        activity.status,
        activity.videoId || '',
        activity.playlistId || '',
        activity.postId || '',
        activity.title,
        activity.description || '',
        activity.thumbnail || '',
        activity.canonicalPath,
        activity.occurredAt || '',
        activity.source,
        activity.sourceUpdatedAt || '',
        JSON.stringify(activity.metadata || {}),
        subscriptionActivityContentHash(activity),
      );
      changed += result.changes;
    }
    return { changed };
  }

  function writeNormalizedRssRows(
    channelId: string,
    data: RSSData,
    reconciliation?: RSSFeedReconciliation,
  ) {
    const items = rankedRssItems(data);
    for (const [index, item] of items.entries()) {
      stmts.upsertRssVideo.run(
        channelId,
        item.videoId,
        item.title || '',
        item.publishedAt || '',
        item.kind || 'video',
        item.canonicalPath || `/watch?v=${encodeURIComponent(item.videoId)}`,
        index + 1,
      );
    }
    const reconciliationPlan = buildRssFeedReconciliationPlan(items, reconciliation);
    if (reconciliationPlan) {
      const currentVideoIds = JSON.stringify(reconciliationPlan.currentVideoIds);
      const complete = reconciliationPlan.complete ? 1 : 0;
      stmts.deleteMissingRssVideos.run(
        channelId, complete, reconciliationPlan.oldestPublishedAt, currentVideoIds,
      );
      stmts.deleteMissingRssActivities.run(
        channelId, complete, reconciliationPlan.oldestPublishedAt, currentVideoIds,
      );
    }
    stmts.rerankRssVideosForChannel.run(channelId, channelId);
    upsertSubscriptionActivities(items.map(item => ({
      activityId: `video:${item.videoId}`,
      channelId,
      kind: item.kind || 'video',
      status: 'published',
      videoId: item.videoId,
      title: item.title || '',
      description: item.description || '',
      thumbnail: item.thumbnail || `/api/stream/${item.videoId}/thumb`,
      canonicalPath: item.canonicalPath || `/watch?v=${encodeURIComponent(item.videoId)}`,
      occurredAt: item.publishedAt || '',
      sourceUpdatedAt: item.updatedAt || '',
      source: 'rss',
    })));
    const stats = calculateRssChannelStats(channelId, data);
    stmts.upsertRssChannelStats.run(
      stats.channel_id, stats.video_count, stats.newest_published_at, stats.median_interval_ms,
    );
  }

  const replaceRssCache = db.transaction((
    channelId: string,
    data: RSSData,
    validators: RSSCacheValidators = {},
    reconciliation?: RSSFeedReconciliation,
  ) => {
    stmts.upsertRssCache.run(
      channelId,
      JSON.stringify(data),
      validators.etag || '',
      validators.lastModified || '',
    );
    writeNormalizedRssRows(channelId, data, reconciliation);
  });
  const replaceSubscriptionActivities = db.transaction(upsertSubscriptionActivities);

  return {
    getRssCache(channelId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const row: any = stmts.getRssCache.get(channelId);
      if (!row) return null;
      try {
        return {
          data: JSON.parse(row.data),
          fetchedAt: row.fetched_at,
          validators: { etag: row.etag || '', lastModified: row.last_modified || '' },
        };
      } catch { return null; }
    },

    setRssCache(channelId, data, validators = {}, reconciliation?) {
      replaceRssCache(channelId, data, validators, reconciliation);
    },

    touchRssCache(channelId, validators = {}) {
      stmts.touchRssCache.run(
        validators.etag || '', validators.etag || '',
        validators.lastModified || '', validators.lastModified || '',
        channelId,
      );
    },

    backfillLegacyRssBatch(limit) {
      const boundedLimit = Math.min(1_000, Math.max(1, Math.floor(Number(limit) || 100)));
      const rows = stmts.getLegacyRssBackfillBatch.all(boundedLimit) as Array<{
        channel_id: string;
        data: string;
      }>;
      const backfill = db.transaction(() => {
        for (const row of rows) {
          try {
            writeNormalizedRssRows(row.channel_id, JSON.parse(row.data));
          } catch {
            // Mark malformed legacy rows as inspected so one bad cache entry
            // cannot stall every later migration batch.
            stmts.upsertRssChannelStats.run(row.channel_id, 0, '', 0);
          }
        }
      });
      backfill();
      return rows.length;
    },

    getAllRssCacheForUser(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return stmts.getAllRssCacheForUser.all(userId) as any[];
    },

    async getRssVideosForUser(userId, publishedAfter, perChannelLimit, limit) {
      const args = { userId, publishedAfter, perChannelLimit, limit };
      if (allowSynchronousHeavyReads) return querySqliteRssVideosForUser(db, args);
      const workerResult = await sqliteReadWorker?.queryRssVideos(args);
      if (workerResult?.status === 'success') return workerResult.value;
      // Do not duplicate a timed-out worker query on Express's event loop. Today
      // catches this signal and retains its stale snapshot instead.
      throw new Error(`sqlite-rss-read-${workerResult?.status || 'disabled'}`);
    },

    async getRssVideosPageForUser(userId, publishedAfter, perChannelLimit, limit, offset) {
      const args = { userId, publishedAfter, perChannelLimit, limit, offset };
      if (allowSynchronousHeavyReads) return querySqliteRssVideosPageForUser(db, args);
      const workerResult = await sqliteReadWorker?.queryRssVideoPage(args);
      if (workerResult?.status === 'success') return workerResult.value;
      throw new Error(`sqlite-rss-page-read-${workerResult?.status || 'disabled'}`);
    },

    async getRssVideosCursorPageForUser(userId, publishedAfter, perChannelLimit, limit, cursor, direction) {
      const args = { userId, publishedAfter, perChannelLimit, limit, cursor, direction };
      if (allowSynchronousHeavyReads) return querySqliteRssVideosCursorPageForUser(db, args);
      const workerResult = await sqliteReadWorker?.queryRssVideoCursorPage(args);
      if (workerResult?.status === 'success') return workerResult.value;
      throw new Error(`sqlite-rss-cursor-page-read-${workerResult?.status || 'disabled'}`);
    },

    async getExploreRssSnapshotForUser(userId, perChannelLimit, candidateLimit, watchMaxAgeDays, deepCutBefore, excludedWatchVideoIds) {
      const args = { userId, perChannelLimit, candidateLimit, watchMaxAgeDays, deepCutBefore, excludedWatchVideoIds };
      if (allowSynchronousHeavyReads) return querySqliteExploreRssSnapshot(db, args);
      const workerResult = await sqliteReadWorker?.queryExploreRssSnapshot(args);
      if (workerResult?.status === 'success') return workerResult.value;
      // Do not replay a timed-out heavy query on the Express event loop.
      throw new Error(`sqlite-explore-rss-snapshot-read-${workerResult?.status || 'disabled'}`);
    },

    getStaleRssRefreshCandidatesForUser(userId, staleBefore, limit) {
      return stmts.getStaleRssRefreshCandidates.all(
        userId, staleBefore, limit
      ) as RSSRefreshCandidate[];
    },

    upsertSubscriptionActivities(activities) {
      return replaceSubscriptionActivities(activities);
    },

    getSubscriptionActivitiesForUser(userId, publishedAfter, limit) {
      const after = publishedAfter && Number.isFinite(Date.parse(publishedAfter)) ? publishedAfter : '';
      const boundedLimit = Math.min(500, Math.max(1, Number(limit) || 100));
      const rows = stmts.getSubscriptionActivitiesForUser.all(
        userId,
        after,
        after,
        boundedLimit,
      ) as Array<Record<string, unknown>>;
      return rows.map(row => {
        let metadata: Record<string, unknown> = {};
        try { metadata = JSON.parse(String(row.metadata || '{}')); } catch { /* malformed legacy metadata */ }
        return { ...row, metadata } as unknown as SubscriptionActivity;
      });
    },

    getStaleSubscriptionActivityCandidatesForUser(userId, staleBefore, limit) {
      return stmts.getStaleSubscriptionActivityCandidates.all(
        userId,
        staleBefore,
        Math.min(100, Math.max(1, Number(limit) || 10)),
      ) as RSSRefreshCandidate[];
    },

    touchSubscriptionActivitySync(channelId) {
      stmts.touchSubscriptionActivitySync.run(channelId);
    },
  } satisfies Partial<DatabaseAPI>;
}
