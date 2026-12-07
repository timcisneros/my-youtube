import type { DatabaseAPI } from '../../../types.js';
import { calculateRssChannelStats, rankedRssItems, selectExploreRssCandidates } from '../../explore-rss-snapshot.js';
import { WATCH_LATER_PLAYLIST_ID } from '../../system-playlists.js';
import {
  POSTGRES_TODAY_COUNT_SQL,
  POSTGRES_TODAY_NEWER_CURSOR_SQL,
  POSTGRES_TODAY_OLDER_CURSOR_SQL,
  POSTGRES_TODAY_PAGE_SQL,
  POSTGRES_TODAY_ROWS_SQL,
} from '../../postgres-performance-queries.js';
import { normalizeSubscriptionActivity, subscriptionActivityContentHash } from '../../subscription-activity.js';
import { buildRssFeedReconciliationPlan } from '../../rss-feed-reconciliation.js';
import { watchCompletionSql } from '../../watch-progress.js';
import { query, runInSavepoint } from './connection.js';
import { pageFromWindowRows } from './pagination.js';

export const feedQueries = {
  async getRssCache(channelId) {
    const { rows } = await query(
      'SELECT data, fetched_at, etag, last_modified FROM rss_cache WHERE channel_id = $1',
      [channelId]
    );
    if (!rows[0]) return null;
    try {
      return {
        data: JSON.parse(rows[0].data),
        fetchedAt: rows[0].fetched_at,
        validators: {
          etag: rows[0].etag || '',
          lastModified: rows[0].last_modified || '',
        },
      };
    } catch { return null; }
  },

  async setRssCache(channelId, data, validators = {}, reconciliation?) {
    await runInSavepoint(async () => {
      await query(
        `INSERT INTO rss_cache (channel_id, data, etag, last_modified, fetched_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (channel_id) DO UPDATE SET data = EXCLUDED.data,
           etag = EXCLUDED.etag, last_modified = EXCLUDED.last_modified,
           fetched_at = NOW()`,
        [channelId, JSON.stringify(data), validators.etag || '', validators.lastModified || '']
      );
      const items = rankedRssItems(data);
      if (items.length > 0) {
        await query(
          `INSERT INTO rss_videos (
             channel_id, video_id, title, published_at, content_kind, source_url, channel_rank
           )
           SELECT * FROM UNNEST(
             $1::text[], $2::text[], $3::text[], $4::text[],
             $5::text[], $6::text[], $7::integer[]
           )
           ON CONFLICT (channel_id, video_id) DO UPDATE SET
             title = EXCLUDED.title, published_at = EXCLUDED.published_at,
             content_kind = EXCLUDED.content_kind, source_url = EXCLUDED.source_url,
             channel_rank = EXCLUDED.channel_rank, updated_at = NOW()
           WHERE rss_videos.title IS DISTINCT FROM EXCLUDED.title
             OR rss_videos.published_at IS DISTINCT FROM EXCLUDED.published_at
             OR rss_videos.content_kind IS DISTINCT FROM EXCLUDED.content_kind
             OR rss_videos.source_url IS DISTINCT FROM EXCLUDED.source_url
             OR rss_videos.channel_rank IS DISTINCT FROM EXCLUDED.channel_rank`,
          [
            items.map(() => channelId),
            items.map(item => item.videoId),
            items.map(item => item.title || ''),
            items.map(item => item.publishedAt || ''),
            items.map(item => item.kind || 'video'),
            items.map(item => item.canonicalPath || `/watch?v=${encodeURIComponent(item.videoId)}`),
            items.map((_item, index) => index + 1),
          ]
        );
      }
      const reconciliationPlan = buildRssFeedReconciliationPlan(items, reconciliation);
      if (reconciliationPlan) {
        const reconciliationParams = [
          channelId,
          reconciliationPlan.complete,
          reconciliationPlan.oldestPublishedAt,
          reconciliationPlan.currentVideoIds,
        ];
        await query(
          `DELETE FROM rss_videos
           WHERE channel_id = $1
             AND ($2::boolean OR published_at >= $3)
             AND NOT (video_id = ANY($4::text[]))`,
          reconciliationParams,
        );
        await query(
          `DELETE FROM subscription_activities
           WHERE channel_id = $1 AND source = 'rss' AND video_id != ''
             AND ($2::boolean OR occurred_at >= $3)
             AND NOT (video_id = ANY($4::text[]))`,
          reconciliationParams,
        );
      }
      await query(
        `WITH ranked AS (
           SELECT channel_id, video_id,
             (ROW_NUMBER() OVER (ORDER BY published_at DESC, video_id))::integer AS next_rank
           FROM rss_videos WHERE channel_id = $1
         )
         UPDATE rss_videos target SET channel_rank = ranked.next_rank
         FROM ranked
         WHERE target.channel_id = ranked.channel_id AND target.video_id = ranked.video_id`,
        [channelId],
      );
      await feedQueries.upsertSubscriptionActivities(items.map(item => ({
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
      await query(
        `INSERT INTO rss_channel_stats
           (channel_id, video_count, newest_published_at, median_interval_ms, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (channel_id) DO UPDATE SET video_count = EXCLUDED.video_count,
           newest_published_at = EXCLUDED.newest_published_at,
           median_interval_ms = EXCLUDED.median_interval_ms, updated_at = NOW()
         WHERE rss_channel_stats.video_count IS DISTINCT FROM EXCLUDED.video_count
           OR rss_channel_stats.newest_published_at IS DISTINCT FROM EXCLUDED.newest_published_at
           OR rss_channel_stats.median_interval_ms IS DISTINCT FROM EXCLUDED.median_interval_ms`,
        [stats.channel_id, stats.video_count, stats.newest_published_at, stats.median_interval_ms]
      );
    });
  },

  async touchRssCache(channelId, validators = {}) {
    await query(
      `UPDATE rss_cache SET fetched_at = NOW(),
         etag = CASE WHEN $2 != '' THEN $2 ELSE etag END,
         last_modified = CASE WHEN $3 != '' THEN $3 ELSE last_modified END
       WHERE channel_id = $1`,
      [channelId, validators.etag || '', validators.lastModified || ''],
    );
  },

  async backfillLegacyRssBatch(_limit) {
    // PostgreSQL normalizes legacy RSS rows in its schema migration path.
    return 0;
  },

  async getAllRssCacheForUser(userId) {
    const { rows } = await query(
      `SELECT r.channel_id, r.data, s.title AS sub_title
       FROM rss_cache r
       JOIN subscriptions s ON s.channel_id = r.channel_id
       WHERE s.user_id = $1`,
      [userId]
    );
    return rows;
  },

  async getRssVideosForUser(userId, publishedAfter, perChannelLimit, limit) {
    const { rows } = await query(
      POSTGRES_TODAY_ROWS_SQL,
      [userId, publishedAfter, perChannelLimit, limit]
    );
    return rows;
  },

  async getRssVideosPageForUser(userId, publishedAfter, perChannelLimit, limit, offset) {
    const boundedLimit = Math.min(200, Math.max(1, Number(limit) || 60));
    const boundedOffset = Math.max(0, Number(offset) || 0);
    const params = [userId, publishedAfter, perChannelLimit];
    const { rows } = await query(
      POSTGRES_TODAY_PAGE_SQL,
      [...params, boundedLimit, boundedOffset],
    );
    return pageFromWindowRows(rows, boundedOffset, async () => {
      const count = await query(POSTGRES_TODAY_COUNT_SQL, params);
      return Number(count.rows[0]?.total || 0);
    });
  },

  async getRssVideosCursorPageForUser(userId, publishedAfter, perChannelLimit, limit, cursor, direction) {
    const boundedLimit = Math.min(200, Math.max(1, Number(limit) || 60));
    const isNewer = direction === 'newer';
    const { rows } = await query(
      isNewer ? POSTGRES_TODAY_NEWER_CURSOR_SQL : POSTGRES_TODAY_OLDER_CURSOR_SQL,
      [
        userId,
        publishedAfter,
        perChannelLimit,
        cursor?.publishedAt || null,
        cursor?.videoId || null,
        boundedLimit + 1,
      ],
    );
    const hasMore = rows.length > boundedLimit;
    const items = rows.slice(0, boundedLimit);
    if (isNewer) items.reverse();
    return { items, hasMore };
  },

  async getExploreRssSnapshotForUser(userId, perChannelLimit, candidateLimit, watchMaxAgeDays, deepCutBefore, excludedWatchVideoIds = []) {
    const shortlistLimit = Math.max(candidateLimit, Math.min(10_000, candidateLimit * 2));
    const { rows: snapshots } = await query(
      `SELECT
         COALESCE((
           SELECT jsonb_agg(to_jsonb(candidate_rows))
           FROM (
             SELECT rv.channel_id, rv.video_id, rv.title, rv.published_at, s.title AS sub_title
           FROM rss_videos rv
           JOIN subscriptions s ON s.channel_id = rv.channel_id AND s.user_id = $1
           LEFT JOIN watch_time wt
             ON wt.user_id = $1 AND wt.video_id = rv.video_id
             AND wt.updated_at > NOW() - INTERVAL '1 day' * $4
             AND wt.video_id <> ALL($5::text[])
           WHERE rv.channel_rank <= $2
             AND NOT EXISTS (SELECT 1 FROM tags t WHERE t.user_id = $1 AND t.video_id = rv.video_id)
             AND NOT EXISTS (SELECT 1 FROM dismissals d WHERE d.user_id = $1 AND d.video_id = rv.video_id)
             AND NOT EXISTS (SELECT 1 FROM channel_mutes m WHERE m.user_id = $1 AND m.channel_id = rv.channel_id)
             AND (
               wt.video_id IS NULL OR wt.duration <= 0
               OR ${watchCompletionSql('wt')} < 0.5
               OR (${watchCompletionSql('wt')} >= 0.9 AND (
                 EXISTS (SELECT 1 FROM channel_boosts b WHERE b.user_id = $1 AND b.channel_id = rv.channel_id)
                 OR EXISTS (SELECT 1 FROM local_playlist_items watch_later
                   WHERE watch_later.user_id = $1
                     AND watch_later.playlist_id = '${WATCH_LATER_PLAYLIST_ID}'
                     AND watch_later.channel_id = rv.channel_id)
               ))
             )
             ORDER BY rv.published_at DESC
             LIMIT $3
           ) candidate_rows
         ), '[]'::jsonb) AS videos,
         COALESCE((
           SELECT jsonb_agg(to_jsonb(channel_rows))
           FROM (
             SELECT rcs.channel_id, rcs.video_count,
               rcs.newest_published_at, rcs.median_interval_ms
             FROM rss_channel_stats rcs
             JOIN subscriptions s ON s.channel_id = rcs.channel_id
             WHERE s.user_id = $1
           ) channel_rows
         ), '[]'::jsonb) AS channel_stats`,
      [userId, perChannelLimit, shortlistLimit, watchMaxAgeDays, [...excludedWatchVideoIds]],
    );
    const snapshot = snapshots[0] || {};
    const candidateRows = Array.isArray(snapshot.videos) ? snapshot.videos : [];
    const channelStats = Array.isArray(snapshot.channel_stats) ? snapshot.channel_stats : [];
    const videos = selectExploreRssCandidates(candidateRows, candidateLimit, deepCutBefore);
    return { videos, channelStats };
  },

  async getStaleRssRefreshCandidatesForUser(userId, staleBefore, limit) {
    const { rows } = await query(
      `SELECT s.channel_id AS "channelId", rc.fetched_at AS "fetchedAt"
       FROM subscriptions s
       LEFT JOIN rss_cache rc ON rc.channel_id = s.channel_id
       WHERE s.user_id = $1
         AND (rc.fetched_at IS NULL OR rc.fetched_at <= $2::timestamptz)
       ORDER BY CASE WHEN rc.fetched_at IS NULL THEN 0 ELSE 1 END,
         rc.fetched_at ASC, s.channel_id ASC
       LIMIT $3`,
      [userId, staleBefore, limit]
    );
    return rows;
  },

  async upsertSubscriptionActivities(activities) {
    const normalized = activities
      .map(activity => normalizeSubscriptionActivity(activity))
      .filter(activity => activity.channelId && activity.activityId);
    if (normalized.length === 0) return { changed: 0 };
    const { rowCount } = await query(
      `INSERT INTO subscription_activities (
         channel_id, activity_id, kind, status, video_id, playlist_id, post_id,
         title, description, thumbnail, canonical_path, occurred_at, source,
         source_updated_at, metadata, content_hash, discovered_at, updated_at
       )
       SELECT input.channel_id, input.activity_id, input.kind, input.status,
         input.video_id, input.playlist_id, input.post_id, input.title,
         input.description, input.thumbnail, input.canonical_path,
         input.occurred_at, input.source, input.source_updated_at,
         input.metadata_text::jsonb, input.content_hash, NOW(), NOW()
       FROM UNNEST(
         $1::text[], $2::text[], $3::text[], $4::text[],
         $5::text[], $6::text[], $7::text[], $8::text[],
         $9::text[], $10::text[], $11::text[], $12::text[],
         $13::text[], $14::text[], $15::text[], $16::text[]
       ) AS input(
         channel_id, activity_id, kind, status, video_id, playlist_id, post_id,
         title, description, thumbnail, canonical_path, occurred_at, source,
         source_updated_at, metadata_text, content_hash
       )
       ON CONFLICT (channel_id, activity_id) DO UPDATE SET
         kind = EXCLUDED.kind, status = EXCLUDED.status,
         video_id = EXCLUDED.video_id, playlist_id = EXCLUDED.playlist_id,
         post_id = EXCLUDED.post_id, title = EXCLUDED.title,
         description = EXCLUDED.description, thumbnail = EXCLUDED.thumbnail,
         canonical_path = EXCLUDED.canonical_path,
         occurred_at = CASE
           WHEN subscription_activities.occurred_at = '' AND EXCLUDED.occurred_at != ''
             THEN EXCLUDED.occurred_at
           ELSE subscription_activities.occurred_at
         END,
         source = EXCLUDED.source,
         source_updated_at = CASE WHEN EXCLUDED.source_updated_at != ''
           THEN EXCLUDED.source_updated_at ELSE subscription_activities.source_updated_at END,
         metadata = EXCLUDED.metadata, content_hash = EXCLUDED.content_hash,
         updated_at = NOW()
       WHERE subscription_activities.content_hash IS DISTINCT FROM EXCLUDED.content_hash`,
      [
        normalized.map(activity => activity.channelId),
        normalized.map(activity => activity.activityId),
        normalized.map(activity => activity.kind),
        normalized.map(activity => activity.status),
        normalized.map(activity => activity.videoId || ''),
        normalized.map(activity => activity.playlistId || ''),
        normalized.map(activity => activity.postId || ''),
        normalized.map(activity => activity.title),
        normalized.map(activity => activity.description || ''),
        normalized.map(activity => activity.thumbnail || ''),
        normalized.map(activity => activity.canonicalPath),
        normalized.map(activity => activity.occurredAt || ''),
        normalized.map(activity => activity.source),
        normalized.map(activity => activity.sourceUpdatedAt || ''),
        normalized.map(activity => JSON.stringify(activity.metadata || {})),
        normalized.map(activity => subscriptionActivityContentHash(activity)),
      ],
    );
    return { changed: rowCount || 0 };
  },

  async getSubscriptionActivitiesForUser(userId, publishedAfter, limit) {
    const after = publishedAfter && Number.isFinite(Date.parse(publishedAfter)) ? publishedAfter : null;
    const boundedLimit = Math.min(500, Math.max(1, Number(limit) || 100));
    const { rows } = await query(
      `SELECT activity.activity_id AS "activityId", activity.channel_id AS "channelId",
         activity.kind, activity.status, activity.video_id AS "videoId",
         activity.playlist_id AS "playlistId", activity.post_id AS "postId",
         activity.title, activity.description, activity.thumbnail,
         activity.canonical_path AS "canonicalPath", activity.occurred_at AS "occurredAt",
         activity.source, activity.source_updated_at AS "sourceUpdatedAt",
         activity.discovered_at AS "discoveredAt", activity.updated_at AS "updatedAt",
         COALESCE(NULLIF(subscription.title, ''), NULLIF(channel.title, ''), '') AS "channelTitle",
         activity.metadata
       FROM subscription_activities activity
       JOIN subscriptions subscription
         ON subscription.channel_id = activity.channel_id AND subscription.user_id = $1
       LEFT JOIN channels channel ON channel.channel_id = activity.channel_id
       WHERE ($2::timestamptz IS NULL OR
         COALESCE(NULLIF(activity.occurred_at, '')::timestamptz, activity.discovered_at) >= $2)
       ORDER BY COALESCE(NULLIF(activity.occurred_at, '')::timestamptz, activity.discovered_at) DESC,
         activity.activity_id ASC LIMIT $3`,
      [userId, after, boundedLimit],
    );
    return rows;
  },

  async getStaleSubscriptionActivityCandidatesForUser(userId, staleBefore, limit) {
    const { rows } = await query(
      `SELECT subscription.channel_id AS "channelId", sync.fetched_at AS "fetchedAt"
       FROM subscriptions subscription
       LEFT JOIN subscription_activity_sync sync ON sync.channel_id = subscription.channel_id
       WHERE subscription.user_id = $1
         AND (sync.fetched_at IS NULL OR sync.fetched_at <= $2::timestamptz)
       ORDER BY CASE WHEN sync.fetched_at IS NULL THEN 0 ELSE 1 END,
         sync.fetched_at ASC, subscription.channel_id ASC LIMIT $3`,
      [userId, staleBefore, Math.min(100, Math.max(1, Number(limit) || 10))],
    );
    return rows;
  },

  async touchSubscriptionActivitySync(channelId) {
    await query(
      `INSERT INTO subscription_activity_sync(channel_id, fetched_at) VALUES ($1, NOW())
       ON CONFLICT(channel_id) DO UPDATE SET fetched_at = NOW()`,
      [channelId],
    );
  },
} satisfies Partial<DatabaseAPI>;
