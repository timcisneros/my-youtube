import type Database from 'better-sqlite3';
import { WATCH_LATER_PLAYLIST_ID } from '../system-playlists.js';
import { watchCompletionSql, watchResumePositionSql } from '../watch-progress.js';
import { WATCH_TIME_CLOCK_TOLERANCE_MS, WATCH_TIME_REVISION_SCALE } from '../watch-time-service.js';

function prepareSqliteStatements(db: Database.Database) {
  return {
    add: db.prepare('INSERT OR IGNORE INTO tags (user_id, video_id, tag) VALUES (?, ?, ?)'),
    remove: db.prepare('DELETE FROM tags WHERE user_id = ? AND video_id = ? AND tag = ?'),
    getForVideo: db.prepare('SELECT tag FROM tags WHERE user_id = ? AND video_id = ? ORDER BY created_at'),
    upsertSub: db.prepare(`INSERT INTO subscriptions (user_id, channel_id, title, thumbnail, description, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, channel_id) DO UPDATE SET title=excluded.title, thumbnail=excluded.thumbnail, description=excluded.description, updated_at=datetime('now')`),
    getSubs: db.prepare(`SELECT s.channel_id AS channelId, c.handle AS channelHandle,
      s.title, s.thumbnail, s.description
    FROM subscriptions s LEFT JOIN channels c ON c.channel_id = s.channel_id
    WHERE s.user_id = ? ORDER BY s.title COLLATE NOCASE`),
    countSearchSubs: db.prepare(
      'SELECT COUNT(*) AS total FROM subscriptions WHERE user_id = ? AND instr(lower(title), lower(?)) > 0'
    ),
    searchSubs: db.prepare(`SELECT s.channel_id AS channelId, c.handle AS channelHandle,
      s.title, s.thumbnail, s.description
    FROM subscriptions s LEFT JOIN channels c ON c.channel_id = s.channel_id
    WHERE s.user_id = ? AND instr(lower(s.title), lower(?)) > 0
    ORDER BY s.title COLLATE NOCASE
    LIMIT ? OFFSET ?`),
    subscriptionsCursorFirst: db.prepare(`SELECT s.channel_id AS channelId, c.handle AS channelHandle,
      s.title, s.thumbnail, s.description
    FROM subscriptions s LEFT JOIN channels c ON c.channel_id = s.channel_id
    WHERE s.user_id = ?
    ORDER BY s.title COLLATE NOCASE, s.channel_id LIMIT ?`),
    subscriptionsCursorNext: db.prepare(`SELECT s.channel_id AS channelId, c.handle AS channelHandle,
      s.title, s.thumbnail, s.description
    FROM subscriptions s LEFT JOIN channels c ON c.channel_id = s.channel_id
    WHERE s.user_id = ?
      AND (s.title COLLATE NOCASE > ? COLLATE NOCASE
        OR (s.title COLLATE NOCASE = ? COLLATE NOCASE AND s.channel_id > ?))
    ORDER BY s.title COLLATE NOCASE, s.channel_id LIMIT ?`),
    subscriptionsCursorPrevious: db.prepare(`SELECT s.channel_id AS channelId, c.handle AS channelHandle,
      s.title, s.thumbnail, s.description
    FROM subscriptions s LEFT JOIN channels c ON c.channel_id = s.channel_id
    WHERE s.user_id = ?
      AND (s.title COLLATE NOCASE < ? COLLATE NOCASE
        OR (s.title COLLATE NOCASE = ? COLLATE NOCASE AND s.channel_id < ?))
    ORDER BY s.title COLLATE NOCASE DESC, s.channel_id DESC LIMIT ?`),
    subscriptionSearchCursorFirst: db.prepare(`SELECT s.channel_id AS channelId, c.handle AS channelHandle,
      s.title, s.thumbnail, s.description
    FROM subscription_search search
    JOIN subscriptions s ON s.user_id = search.user_id AND s.channel_id = search.channel_id
    LEFT JOIN channels c ON c.channel_id = s.channel_id
    WHERE subscription_search MATCH ? AND s.user_id = ?
    ORDER BY s.title COLLATE NOCASE, s.channel_id LIMIT ?`),
    subscriptionSearchCursorNext: db.prepare(`SELECT s.channel_id AS channelId, c.handle AS channelHandle,
      s.title, s.thumbnail, s.description
    FROM subscription_search search
    JOIN subscriptions s ON s.user_id = search.user_id AND s.channel_id = search.channel_id
    LEFT JOIN channels c ON c.channel_id = s.channel_id
    WHERE subscription_search MATCH ? AND s.user_id = ?
      AND (s.title COLLATE NOCASE > ? COLLATE NOCASE
        OR (s.title COLLATE NOCASE = ? COLLATE NOCASE AND s.channel_id > ?))
    ORDER BY s.title COLLATE NOCASE, s.channel_id LIMIT ?`),
    subscriptionSearchCursorPrevious: db.prepare(`SELECT s.channel_id AS channelId, c.handle AS channelHandle,
      s.title, s.thumbnail, s.description
    FROM subscription_search search
    JOIN subscriptions s ON s.user_id = search.user_id AND s.channel_id = search.channel_id
    LEFT JOIN channels c ON c.channel_id = s.channel_id
    WHERE subscription_search MATCH ? AND s.user_id = ?
      AND (s.title COLLATE NOCASE < ? COLLATE NOCASE
        OR (s.title COLLATE NOCASE = ? COLLATE NOCASE AND s.channel_id < ?))
    ORDER BY s.title COLLATE NOCASE DESC, s.channel_id DESC LIMIT ?`),
    deleteSub: db.prepare('DELETE FROM subscriptions WHERE user_id = ? AND channel_id = ?'),
    upsertChannel: db.prepare(`INSERT INTO channels (channel_id, title, thumbnail, handle, description, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(channel_id) DO UPDATE SET
      title=CASE WHEN excluded.title != '' THEN excluded.title ELSE channels.title END,
      thumbnail=CASE WHEN excluded.thumbnail != '' THEN excluded.thumbnail ELSE channels.thumbnail END,
      handle=CASE WHEN excluded.handle != '' THEN excluded.handle ELSE channels.handle END,
      description=CASE WHEN excluded.description != '' THEN excluded.description ELSE channels.description END,
      updated_at=datetime('now')`),
    updateSubscriptionChannelDescription: db.prepare(`UPDATE subscriptions SET description = ?, updated_at = datetime('now')
    WHERE channel_id = ? AND ? != '' AND description != ?`),
    getChannel: db.prepare('SELECT channel_id AS channelId, handle AS channelHandle, title, thumbnail, description FROM channels WHERE channel_id = ?'),
    getSubByChannel: db.prepare('SELECT channel_id AS channelId, title, thumbnail FROM subscriptions WHERE channel_id = ? LIMIT 1'),
    getRssCache: db.prepare('SELECT data, fetched_at, etag, last_modified FROM rss_cache WHERE channel_id = ?'),
    upsertRssCache: db.prepare(`INSERT INTO rss_cache (channel_id, data, etag, last_modified, fetched_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(channel_id) DO UPDATE SET data=excluded.data, etag=excluded.etag,
      last_modified=excluded.last_modified, fetched_at=datetime('now')`),
    touchRssCache: db.prepare(`UPDATE rss_cache SET fetched_at=datetime('now'),
    etag=CASE WHEN ? != '' THEN ? ELSE etag END,
    last_modified=CASE WHEN ? != '' THEN ? ELSE last_modified END
    WHERE channel_id = ?`),
    upsertRssVideo: db.prepare(`INSERT INTO rss_videos (
      channel_id, video_id, title, published_at, content_kind, source_url, channel_rank, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(channel_id, video_id) DO UPDATE SET
      title=excluded.title, published_at=excluded.published_at,
      content_kind=excluded.content_kind, source_url=excluded.source_url,
      channel_rank=excluded.channel_rank, updated_at=datetime('now')
    WHERE rss_videos.title != excluded.title
      OR rss_videos.published_at != excluded.published_at
      OR rss_videos.content_kind != excluded.content_kind
      OR rss_videos.source_url != excluded.source_url
      OR rss_videos.channel_rank != excluded.channel_rank`),
    deleteMissingRssVideos: db.prepare(`DELETE FROM rss_videos
    WHERE channel_id = ?
      AND (? = 1 OR published_at >= ?)
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) current
        WHERE current.value = rss_videos.video_id
      )`),
    deleteMissingRssActivities: db.prepare(`DELETE FROM subscription_activities
    WHERE channel_id = ? AND source = 'rss' AND video_id != ''
      AND (? = 1 OR occurred_at >= ?)
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) current
        WHERE current.value = subscription_activities.video_id
      )`),
    rerankRssVideosForChannel: db.prepare(`WITH ranked AS (
      SELECT rowid AS target_rowid,
        ROW_NUMBER() OVER (ORDER BY published_at DESC, video_id) AS next_rank
      FROM rss_videos WHERE channel_id = ?
    )
    UPDATE rss_videos SET channel_rank = (
      SELECT next_rank FROM ranked WHERE target_rowid = rss_videos.rowid
    ) WHERE channel_id = ?`),
    upsertRssChannelStats: db.prepare(`INSERT INTO rss_channel_stats
      (channel_id, video_count, newest_published_at, median_interval_ms, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(channel_id) DO UPDATE SET video_count=excluded.video_count,
      newest_published_at=excluded.newest_published_at,
      median_interval_ms=excluded.median_interval_ms, updated_at=datetime('now')
    WHERE rss_channel_stats.video_count != excluded.video_count
      OR rss_channel_stats.newest_published_at != excluded.newest_published_at
      OR rss_channel_stats.median_interval_ms != excluded.median_interval_ms`),
    getLegacyRssBackfillBatch: db.prepare(`SELECT rc.channel_id, rc.data
    FROM rss_cache rc
    LEFT JOIN rss_channel_stats stats ON stats.channel_id = rc.channel_id
    WHERE stats.channel_id IS NULL OR (
      NOT EXISTS (SELECT 1 FROM rss_videos rv WHERE rv.channel_id = rc.channel_id)
      AND json_valid(rc.data)
      AND json_array_length(json_extract(rc.data, '$.items')) > 0
    )
    ORDER BY rc.channel_id ASC
    LIMIT ?`),
    getAllRssCacheForUser: db.prepare(`SELECT r.channel_id, r.data, s.title AS sub_title
    FROM rss_cache r
    JOIN subscriptions s ON s.channel_id = r.channel_id
    WHERE s.user_id = ?`),
    getStaleRssRefreshCandidates: db.prepare(`SELECT s.channel_id AS channelId, rc.fetched_at AS fetchedAt
    FROM subscriptions s
    LEFT JOIN rss_cache rc ON rc.channel_id = s.channel_id
    WHERE s.user_id = ?
      AND (rc.fetched_at IS NULL OR rc.fetched_at <= datetime(?))
    ORDER BY CASE WHEN rc.fetched_at IS NULL THEN 0 ELSE 1 END,
      rc.fetched_at ASC, s.channel_id ASC
    LIMIT ?`),
    upsertSubscriptionActivity: db.prepare(`INSERT INTO subscription_activities (
      channel_id, activity_id, kind, status, video_id, playlist_id, post_id,
      title, description, thumbnail, canonical_path, occurred_at, source,
      source_updated_at, metadata, content_hash, discovered_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(channel_id, activity_id) DO UPDATE SET
      kind=excluded.kind, status=excluded.status, video_id=excluded.video_id,
      playlist_id=excluded.playlist_id, post_id=excluded.post_id,
      title=excluded.title, description=excluded.description, thumbnail=excluded.thumbnail,
      canonical_path=excluded.canonical_path,
      occurred_at=CASE
        WHEN subscription_activities.occurred_at = '' AND excluded.occurred_at != '' THEN excluded.occurred_at
        ELSE subscription_activities.occurred_at
      END,
      source=excluded.source,
      source_updated_at=CASE WHEN excluded.source_updated_at != '' THEN excluded.source_updated_at ELSE subscription_activities.source_updated_at END,
      metadata=excluded.metadata, content_hash=excluded.content_hash, updated_at=datetime('now')
    WHERE subscription_activities.content_hash != excluded.content_hash`),
    getSubscriptionActivitiesForUser: db.prepare(`SELECT
      activity.activity_id AS activityId, activity.channel_id AS channelId,
      activity.kind, activity.status, activity.video_id AS videoId,
      activity.playlist_id AS playlistId, activity.post_id AS postId,
      activity.title, activity.description, activity.thumbnail,
      activity.canonical_path AS canonicalPath, activity.occurred_at AS occurredAt,
      activity.source, activity.source_updated_at AS sourceUpdatedAt,
      activity.discovered_at AS discoveredAt, activity.updated_at AS updatedAt,
      COALESCE(NULLIF(subscription.title, ''), NULLIF(channel.title, ''), '') AS channelTitle,
      activity.metadata
    FROM subscription_activities activity
    JOIN subscriptions subscription
      ON subscription.channel_id = activity.channel_id AND subscription.user_id = ?
    LEFT JOIN channels channel ON channel.channel_id = activity.channel_id
    WHERE (? = '' OR datetime(COALESCE(NULLIF(activity.occurred_at, ''), activity.discovered_at)) >= datetime(?))
    ORDER BY datetime(COALESCE(NULLIF(activity.occurred_at, ''), activity.discovered_at)) DESC,
      activity.activity_id ASC LIMIT ?`),
    getStaleSubscriptionActivityCandidates: db.prepare(`SELECT
      subscription.channel_id AS channelId, sync.fetched_at AS fetchedAt
    FROM subscriptions subscription
    LEFT JOIN subscription_activity_sync sync ON sync.channel_id = subscription.channel_id
    WHERE subscription.user_id = ?
      AND (sync.fetched_at IS NULL OR sync.fetched_at <= datetime(?))
    ORDER BY CASE WHEN sync.fetched_at IS NULL THEN 0 ELSE 1 END,
      sync.fetched_at ASC, subscription.channel_id ASC LIMIT ?`),
    touchSubscriptionActivitySync: db.prepare(`INSERT INTO subscription_activity_sync(channel_id, fetched_at)
    VALUES (?, datetime('now')) ON CONFLICT(channel_id) DO UPDATE SET fetched_at=datetime('now')`),
    updateVideoActivityStatus: db.prepare(`UPDATE subscription_activities SET
      kind=CASE
        WHEN ? IN ('is_live', 'is_upcoming', 'was_live') THEN 'stream'
        ELSE kind
      END,
      status=CASE
        WHEN ? = 'is_live' THEN 'live'
        WHEN ? = 'is_upcoming' THEN 'upcoming'
        WHEN ? = 'was_live' THEN 'ended'
        ELSE 'published'
      END,
      updated_at=datetime('now')
    WHERE video_id = ?`),
    upsertDownload: db.prepare(`INSERT INTO downloads (video_id, title, channel_title, thumbnail, status, total_bytes, downloaded_bytes)
    VALUES (?, ?, ?, ?, 'downloading', 0, 0)
    ON CONFLICT(video_id) DO UPDATE SET status='downloading', total_bytes=0, downloaded_bytes=0`),
    updateDownloadProgress: db.prepare('UPDATE downloads SET downloaded_bytes = ?, total_bytes = ? WHERE video_id = ?'),
    completeDownload: db.prepare('UPDATE downloads SET status = \'complete\', downloaded_bytes = total_bytes WHERE video_id = ?'),
    failDownload: db.prepare('UPDATE downloads SET status = \'error\' WHERE video_id = ?'),
    deleteDownload: db.prepare('DELETE FROM downloads WHERE video_id = ?'),
    getDownload: db.prepare('SELECT * FROM downloads WHERE video_id = ?'),
    getAllDownloads: db.prepare('SELECT * FROM downloads ORDER BY created_at DESC'),
    getDownloadsPage: db.prepare('SELECT * FROM downloads ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    getDownloadsCursorFirst: db.prepare('SELECT * FROM downloads ORDER BY created_at DESC, video_id ASC LIMIT ?'),
    getDownloadsCursorNext: db.prepare(`SELECT * FROM downloads
    WHERE created_at < ? OR (created_at = ? AND video_id > ?)
    ORDER BY created_at DESC, video_id ASC LIMIT ?`),
    getDownloadsCursorPrevious: db.prepare(`SELECT * FROM downloads
    WHERE created_at > ? OR (created_at = ? AND video_id < ?)
    ORDER BY created_at ASC, video_id DESC LIMIT ?`),
    countDownloads: db.prepare('SELECT COUNT(*) AS total FROM downloads'),
    getDownloadStorageUsage: db.prepare('SELECT stored_bytes, mutation_version FROM download_storage_usage WHERE singleton = 1'),
    adjustDownloadStorageBytes: db.prepare(`UPDATE download_storage_usage
    SET stored_bytes = MAX(0, stored_bytes + ?), mutation_version = mutation_version + 1
    WHERE singleton = 1 RETURNING stored_bytes`),
    reconcileDownloadStorageBytes: db.prepare(`UPDATE download_storage_usage
    SET stored_bytes = MAX(0, ?), mutation_version = mutation_version + 1
    WHERE singleton = 1 AND mutation_version = ?`),
    upsertDuration: db.prepare(`INSERT INTO video_durations (video_id, duration, live_status) VALUES (?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET duration=excluded.duration, live_status=excluded.live_status`),
    upsertVideoMetadata: db.prepare(`INSERT INTO video_durations (
      video_id, duration, live_status, view_count, view_count_updated_at,
      published_at, published_at_checked_at,
      title, channel_title, channel_id, identity_checked_at,
      category_id, category_title, category_checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET
      duration=excluded.duration,
      live_status=excluded.live_status,
      view_count=excluded.view_count,
      view_count_updated_at=excluded.view_count_updated_at,
      published_at=CASE WHEN excluded.published_at != ''
        THEN excluded.published_at ELSE video_durations.published_at END,
      published_at_checked_at=excluded.published_at_checked_at,
      title=CASE WHEN excluded.title != '' THEN excluded.title ELSE video_durations.title END,
      channel_title=CASE WHEN excluded.channel_title != ''
        THEN excluded.channel_title ELSE video_durations.channel_title END,
      channel_id=CASE WHEN excluded.channel_id != ''
        THEN excluded.channel_id ELSE video_durations.channel_id END,
      identity_checked_at=COALESCE(excluded.identity_checked_at, video_durations.identity_checked_at),
      category_id=CASE WHEN excluded.category_id != ''
        THEN excluded.category_id ELSE video_durations.category_id END,
      category_title=CASE WHEN excluded.category_title != ''
        THEN excluded.category_title ELSE video_durations.category_title END,
      category_checked_at=COALESCE(excluded.category_checked_at, video_durations.category_checked_at)`),
    getDuration: db.prepare('SELECT duration, live_status FROM video_durations WHERE video_id = ?'),
    getVideoDisplayMetadata: db.prepare(`SELECT rv.title, rv.channel_id AS channelId,
    c.handle AS channelHandle,
    COALESCE(
      (SELECT NULLIF(title, '') FROM subscriptions
       WHERE channel_id = rv.channel_id ORDER BY updated_at DESC LIMIT 1),
      NULLIF(c.title, ''), ''
    ) AS channelTitle
    FROM rss_videos rv
    LEFT JOIN channels c ON c.channel_id = rv.channel_id
    WHERE rv.video_id = ?
    ORDER BY rv.updated_at DESC
    LIMIT 1`),
    getPlayerBootstrapData: db.prepare(`WITH input(user_id, video_id, include_watch_time) AS (
      VALUES (?, ?, ?)
    ), display AS (
      SELECT rv.title, rv.channel_id AS channel_id, rv.published_at, c.handle AS channel_handle,
        COALESCE(
          (SELECT NULLIF(title, '') FROM subscriptions
           WHERE channel_id = rv.channel_id ORDER BY updated_at DESC LIMIT 1),
          NULLIF(c.title, ''), ''
        ) AS channel_title
      FROM rss_videos rv
      LEFT JOIN channels c ON c.channel_id = rv.channel_id
      JOIN input ON input.video_id = rv.video_id
      ORDER BY rv.updated_at DESC
      LIMIT 1
    )
    SELECT COALESCE(NULLIF(display.title, ''), NULLIF(duration.title, '')) AS display_title,
      COALESCE(NULLIF(display.channel_id, ''), NULLIF(duration.channel_id, '')) AS display_channel_id,
      COALESCE(NULLIF(display.channel_handle, ''), NULLIF(duration_channel.handle, '')) AS display_channel_handle,
      COALESCE(
        NULLIF(display.channel_title, ''),
        NULLIF(duration.channel_title, ''),
        NULLIF(duration_channel.title, ''),
        ''
      ) AS display_channel_title,
      downloads.video_id AS download_video_id,
      downloads.title AS download_title,
      downloads.channel_title AS download_channel_title,
      downloads.thumbnail AS download_thumbnail,
      downloads.status AS download_status,
      downloads.total_bytes AS download_total_bytes,
      downloads.downloaded_bytes AS download_downloaded_bytes,
      downloads.created_at AS download_created_at,
      COALESCE((SELECT json_group_array(tag) FROM tags
        WHERE user_id = input.user_id AND video_id = input.video_id), '[]') AS tags_json,
      COALESCE(rating.rating, 0) AS rating,
      CASE WHEN input.include_watch_time = 1 THEN ${watchResumePositionSql('watch')} ELSE NULL END AS last_position,
      CASE WHEN input.include_watch_time = 1 THEN watch.duration ELSE NULL END AS watch_duration,
      COALESCE(history_reset.reset_revision, 0) AS watch_history_reset_revision,
      duration.live_status AS live_status,
      COALESCE(NULLIF(duration.published_at, ''), NULLIF(display.published_at, ''), '') AS published_at,
      COALESCE(duration.category_id, '') AS category_id,
      COALESCE(duration.category_title, '') AS category_title
    FROM input
    LEFT JOIN display ON 1 = 1
    LEFT JOIN download_owners owner ON owner.user_id = input.user_id AND owner.video_id = input.video_id
    LEFT JOIN downloads ON downloads.video_id = owner.video_id
    LEFT JOIN video_ratings rating
      ON rating.user_id = input.user_id AND rating.video_id = input.video_id
    LEFT JOIN watch_time watch
      ON watch.user_id = input.user_id AND watch.video_id = input.video_id
    LEFT JOIN watch_history_resets history_reset ON history_reset.user_id = input.user_id
    LEFT JOIN video_durations duration ON duration.video_id = input.video_id
    LEFT JOIN channels duration_channel ON duration_channel.channel_id = duration.channel_id`),
    setVideoTags: db.prepare("UPDATE video_durations SET tags = ? WHERE video_id = ?"),
    setVideoDescription: db.prepare("UPDATE video_durations SET description = ? WHERE video_id = ?"),
    deleteVideoTopicsBySource: db.prepare('DELETE FROM video_topics WHERE video_id = ? AND source = ?'),
    upsertVideoTopic: db.prepare(`INSERT INTO video_topics
    (video_id, topic_key, title, confidence, source, model_version, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(video_id, topic_key, source) DO UPDATE SET
      title=excluded.title, confidence=excluded.confidence,
      model_version=excluded.model_version, updated_at=datetime('now')`),
    upsertWatchTime: db.prepare(`INSERT INTO watch_time (
      user_id, video_id, last_position, duration, write_revision, played_ranges, watch_completion, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, video_id) DO UPDATE SET
      last_position=excluded.last_position,
      duration=excluded.duration,
      write_revision=excluded.write_revision,
      played_ranges=CASE WHEN excluded.duration <= 0 THEN NULL ELSE COALESCE(excluded.played_ranges, watch_time.played_ranges) END,
      watch_completion=CASE WHEN excluded.duration <= 0 THEN NULL ELSE COALESCE(excluded.watch_completion, watch_time.watch_completion) END,
      updated_at=datetime('now')
    WHERE excluded.write_revision >= watch_time.write_revision
      OR watch_time.write_revision >
         (ROUND(unixepoch('subsec') * 1000) + ${WATCH_TIME_CLOCK_TOLERANCE_MS} + 1) * ${WATCH_TIME_REVISION_SCALE} - 1`),
    getWatchTime: db.prepare(`SELECT ${watchResumePositionSql()} AS last_position, duration FROM watch_time WHERE user_id = ? AND video_id = ?`),
    getPlayedRanges: db.prepare('SELECT played_ranges, duration, last_position FROM watch_time WHERE user_id = ? AND video_id = ?'),
    updatePlayedRanges: db.prepare('UPDATE watch_time SET played_ranges = ?, watch_completion = ?, last_position = ? WHERE user_id = ? AND video_id = ?'),
    watchHistoryReset: db.prepare('SELECT reset_revision FROM watch_history_resets WHERE user_id = ?'),
    recordWatchHistoryReset: db.prepare(`INSERT INTO watch_history_resets (user_id, reset_revision) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET reset_revision = MAX(watch_history_resets.reset_revision, excluded.reset_revision)`),
    getAllWatchTimesForUser: db.prepare(`SELECT video_id, ${watchResumePositionSql()} AS last_position, duration, updated_at,
    ${watchCompletionSql('')} AS completion FROM watch_time WHERE user_id = ?`),
    getExploreWatchTimes: db.prepare(`SELECT wt.video_id, MAX(${watchResumePositionSql('wt')}) AS last_position, wt.duration, wt.updated_at,
      MAX(${watchCompletionSql('wt')}) AS completion,
      MAX(CASE WHEN s.channel_id IS NOT NULL THEN rv.channel_id END) AS channel_id,
      MAX(CASE WHEN s.channel_id IS NOT NULL THEN rv.title END) AS title,
      MAX(CASE WHEN s.channel_id IS NOT NULL THEN rv.published_at END) AS published_at
    FROM watch_time wt
    LEFT JOIN rss_videos rv ON rv.video_id = wt.video_id
    LEFT JOIN subscriptions s ON s.user_id = wt.user_id AND s.channel_id = rv.channel_id
    WHERE wt.user_id = ? AND wt.updated_at > datetime('now', '-' || ? || ' days')
      AND wt.video_id NOT IN (SELECT value FROM json_each(?))
    GROUP BY wt.video_id, wt.last_position, wt.duration, wt.updated_at
    ORDER BY wt.updated_at DESC LIMIT ?`),
    getAllTaggedVideoIds: db.prepare('SELECT DISTINCT video_id FROM tags WHERE user_id = ?'),
    upsertRelated: db.prepare(`INSERT INTO related_videos (source_video_id, video_id, title, channel_title, channel_id, published_text, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(source_video_id, video_id) DO UPDATE SET title=excluded.title, channel_title=excluded.channel_title, channel_id=excluded.channel_id, published_text=excluded.published_text, updated_at=datetime('now')`),
    pruneRelated: db.prepare(`DELETE FROM related_videos WHERE rowid IN (
    SELECT rowid FROM related_videos
    WHERE updated_at < datetime('now', '-' || ? || ' days')
    ORDER BY updated_at LIMIT ?
  )`),
    dismissVideo: db.prepare('INSERT OR IGNORE INTO dismissals (user_id, video_id, channel_id) VALUES (?, ?, ?)'),
    getDismissalCountByChannel: db.prepare("SELECT COUNT(*) AS cnt FROM dismissals WHERE user_id = ? AND channel_id = ? AND channel_id != ''"),
    undismissVideo: db.prepare('DELETE FROM dismissals WHERE user_id = ? AND video_id = ?'),
    getDismissedVideoIds: db.prepare('SELECT video_id FROM dismissals WHERE user_id = ?'),
    boostChannel: db.prepare('INSERT OR IGNORE INTO channel_boosts (user_id, channel_id) VALUES (?, ?)'),
    unboostChannel: db.prepare('DELETE FROM channel_boosts WHERE user_id = ? AND channel_id = ?'),
    getBoostedChannelIds: db.prepare('SELECT channel_id FROM channel_boosts WHERE user_id = ?'),
    savePlaylist: db.prepare(`INSERT INTO saved_playlists (user_id, playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, playlist_id) DO UPDATE SET playlist_type=excluded.playlist_type, title=excluded.title, channel_title=excluded.channel_title, channel_id=excluded.channel_id, thumbnail_video_id=excluded.thumbnail_video_id, item_count_text=excluded.item_count_text, updated_at=datetime('now')`),
    unsavePlaylist: db.prepare('DELETE FROM saved_playlists WHERE user_id = ? AND playlist_id = ?'),
    deleteLocalPlaylistItems: db.prepare('DELETE FROM local_playlist_items WHERE user_id = ? AND playlist_id = ?'),
    getSavedPlaylists: db.prepare('SELECT playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at FROM saved_playlists WHERE user_id = ? ORDER BY updated_at DESC'),
    getSavedYoutubePlaylistIds: db.prepare("SELECT playlist_id FROM saved_playlists WHERE user_id = ? AND playlist_type = 'youtube' ORDER BY updated_at DESC LIMIT ?"),
    getSavedPlaylistsPage: db.prepare(`SELECT playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at
    FROM saved_playlists WHERE user_id = ? AND playlist_id != '${WATCH_LATER_PLAYLIST_ID}'
    ORDER BY updated_at DESC LIMIT ? OFFSET ?`),
    getSavedPlaylistsCursorFirst: db.prepare(`SELECT playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at FROM saved_playlists
    WHERE user_id = ? AND playlist_id != '${WATCH_LATER_PLAYLIST_ID}'
    ORDER BY updated_at DESC, playlist_id ASC LIMIT ?`),
    getSavedPlaylistsCursorNext: db.prepare(`SELECT playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at FROM saved_playlists
    WHERE user_id = ? AND playlist_id != '${WATCH_LATER_PLAYLIST_ID}'
      AND (updated_at < ? OR (updated_at = ? AND playlist_id > ?))
    ORDER BY updated_at DESC, playlist_id ASC LIMIT ?`),
    getSavedPlaylistsCursorPrevious: db.prepare(`SELECT playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at FROM saved_playlists
    WHERE user_id = ? AND playlist_id != '${WATCH_LATER_PLAYLIST_ID}'
      AND (updated_at > ? OR (updated_at = ? AND playlist_id < ?))
    ORDER BY updated_at ASC, playlist_id DESC LIMIT ?`),
    countSavedPlaylists: db.prepare(`SELECT COUNT(*) AS total FROM saved_playlists
    WHERE user_id = ? AND playlist_id != '${WATCH_LATER_PLAYLIST_ID}'`),
    getSavedPlaylist: db.prepare('SELECT playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at FROM saved_playlists WHERE user_id = ? AND playlist_id = ?'),
    getLocalPlaylistNextPosition: db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS pos FROM local_playlist_items WHERE user_id = ? AND playlist_id = ?'),
    addLocalPlaylistItem: db.prepare(`INSERT INTO local_playlist_items (user_id, playlist_id, video_id, title, channel_title, channel_id, position)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, playlist_id, video_id) DO UPDATE SET title=excluded.title, channel_title=excluded.channel_title, channel_id=excluded.channel_id`),
    insertLocalPlaylistItemAtPosition: db.prepare(`INSERT INTO local_playlist_items
    (user_id, playlist_id, video_id, title, channel_title, channel_id, position)
    VALUES (?, ?, ?, ?, ?, ?, ?)`),
    removeLocalPlaylistItem: db.prepare('DELETE FROM local_playlist_items WHERE user_id = ? AND playlist_id = ? AND video_id = ?'),
    getLocalPlaylistItems: db.prepare('SELECT playlist_id, video_id, title, channel_title, channel_id, position, created_at FROM local_playlist_items WHERE user_id = ? AND playlist_id = ? ORDER BY position ASC, created_at ASC'),
    getLocalPlaylistItemsPage: db.prepare('SELECT playlist_id, video_id, title, channel_title, channel_id, position, created_at FROM local_playlist_items WHERE user_id = ? AND playlist_id = ? ORDER BY position ASC, created_at ASC LIMIT ? OFFSET ?'),
    getLocalPlaylistItemsCursorFirst: db.prepare('SELECT playlist_id, video_id, title, channel_title, channel_id, position, created_at FROM local_playlist_items WHERE user_id = ? AND playlist_id = ? ORDER BY position ASC, created_at ASC, video_id ASC LIMIT ?'),
    getLocalPlaylistItemsCursorNext: db.prepare(`SELECT playlist_id, video_id, title, channel_title, channel_id, position, created_at FROM local_playlist_items
    WHERE user_id = ? AND playlist_id = ? AND (position > ? OR (position = ? AND created_at > ?) OR (position = ? AND created_at = ? AND video_id > ?))
    ORDER BY position ASC, created_at ASC, video_id ASC LIMIT ?`),
    getLocalPlaylistItemsCursorPrevious: db.prepare(`SELECT playlist_id, video_id, title, channel_title, channel_id, position, created_at FROM local_playlist_items
    WHERE user_id = ? AND playlist_id = ? AND (position < ? OR (position = ? AND created_at < ?) OR (position = ? AND created_at = ? AND video_id < ?))
    ORDER BY position DESC, created_at DESC, video_id DESC LIMIT ?`),
    getLocalPlaylistSummary: db.prepare(`SELECT COUNT(*) AS total,
    COALESCE((SELECT video_id FROM local_playlist_items WHERE user_id = ? AND playlist_id = ? ORDER BY position ASC, created_at ASC LIMIT 1), '') AS thumbnail_video_id
    FROM local_playlist_items WHERE user_id = ? AND playlist_id = ?`),
    getLocalPlaylistItem: db.prepare('SELECT video_id, position FROM local_playlist_items WHERE user_id = ? AND playlist_id = ? AND video_id = ?'),
    getAdjacentLocalPlaylistItemUp: db.prepare('SELECT video_id, position FROM local_playlist_items WHERE user_id = ? AND playlist_id = ? AND position < ? ORDER BY position DESC LIMIT 1'),
    getAdjacentLocalPlaylistItemDown: db.prepare('SELECT video_id, position FROM local_playlist_items WHERE user_id = ? AND playlist_id = ? AND position > ? ORDER BY position ASC LIMIT 1'),
    setLocalPlaylistItemPosition: db.prepare('UPDATE local_playlist_items SET position = ? WHERE user_id = ? AND playlist_id = ? AND video_id = ?'),
    muteChannel: db.prepare('INSERT OR IGNORE INTO channel_mutes (user_id, channel_id) VALUES (?, ?)'),
    unmuteChannel: db.prepare('DELETE FROM channel_mutes WHERE user_id = ? AND channel_id = ?'),
    getMutedChannelIds: db.prepare('SELECT channel_id FROM channel_mutes WHERE user_id = ?'),
    logExploreImpression: db.prepare(`INSERT INTO explore_events (user_id, video_id, channel_id, event_type, impression_count, position, created_at)
    VALUES (?, ?, ?, 'impression', 1, ?, datetime('now'))
    ON CONFLICT(user_id, video_id, event_type) DO UPDATE SET impression_count = impression_count + 1, position = excluded.position, created_at = datetime('now')`),
    logRecommendationImpression: db.prepare(`INSERT OR IGNORE INTO recommendation_impressions
    (user_id, request_id, session_id, surface, shelf, topic_key,
     video_id, channel_id, position, visible_ms, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`),
    incrementExploreChannelImpressions: db.prepare(`INSERT INTO explore_channel_rollups(
      channel_id, total_impressions, updated_at
    ) VALUES (?, ?, datetime('now'))
    ON CONFLICT(channel_id) DO UPDATE SET
      total_impressions = total_impressions + excluded.total_impressions,
      updated_at = datetime('now')`),
    incrementExploreUserChannelImpressions: db.prepare(`INSERT INTO explore_user_channel_rollups(
      user_id, channel_id, impressions, updated_at
    ) VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(user_id, channel_id) DO UPDATE SET
      impressions = impressions + excluded.impressions,
      updated_at = datetime('now')`),
    logExploreClick: db.prepare(`INSERT INTO explore_events (user_id, video_id, channel_id, event_type, impression_count, created_at)
    VALUES (?, ?, ?, 'click', 1, datetime('now'))
    ON CONFLICT(user_id, video_id, event_type) DO UPDATE SET created_at = datetime('now')`),
    getExploreEventsForUser: db.prepare('SELECT video_id, channel_id, event_type, impression_count, position, created_at FROM explore_events WHERE user_id = ?'),
    pruneExploreEvents: db.prepare(`DELETE FROM explore_events WHERE rowid IN (
    SELECT rowid FROM explore_events
    WHERE created_at < datetime('now', '-' || ? || ' days')
    ORDER BY created_at LIMIT ?
  )`),
    pruneRecommendationImpressions: db.prepare(`DELETE FROM recommendation_impressions WHERE rowid IN (
    SELECT rowid FROM recommendation_impressions
    WHERE created_at < datetime('now', '-' || ? || ' days')
    ORDER BY created_at LIMIT ?
  )`),
    rateVideo: db.prepare(`INSERT INTO video_ratings (user_id, video_id, rating)
    VALUES (?, ?, ?)
    ON CONFLICT(user_id, video_id) DO UPDATE SET rating=excluded.rating, created_at=datetime('now')`),
    unrateVideo: db.prepare('DELETE FROM video_ratings WHERE user_id = ? AND video_id = ?'),
    getVideoRatings: db.prepare('SELECT video_id, rating FROM video_ratings WHERE user_id = ?'),
    startExploreSession: db.prepare(`INSERT INTO explore_sessions (user_id, session_id, tracks_attribution) VALUES (?, ?, 1)
    ON CONFLICT(user_id, session_id) DO UPDATE SET tracks_attribution = 1 WHERE explore_sessions.tracks_attribution = 0`),
    incrementExploreSessionClicks: db.prepare(`UPDATE explore_sessions
    SET clicks = COALESCE(clicks, 0) + 1, tracks_attribution = 1 WHERE user_id = ? AND session_id = ?`),
    registerExploreSessionVideo: db.prepare(`INSERT INTO explore_session_videos (user_id, session_id, video_id, clicked)
    VALUES (?, ?, ?, 1) ON CONFLICT(user_id, session_id, video_id) DO UPDATE SET clicked = 1`),
    recordExplorePlayback: db.prepare(`INSERT INTO explore_session_videos (user_id, session_id, video_id, played_seconds, played_completion)
    SELECT user_id, session_id, ?, ?, ? FROM explore_sessions WHERE user_id = ? AND session_id = ?
    ON CONFLICT(user_id, session_id, video_id) DO UPDATE SET
      played_seconds = MAX(excluded.played_seconds, explore_session_videos.played_seconds),
      played_completion = MAX(excluded.played_completion, explore_session_videos.played_completion)
    WHERE excluded.played_seconds > explore_session_videos.played_seconds
      OR excluded.played_completion > explore_session_videos.played_completion`),
    getRecentExploreSessions: db.prepare(`WITH recent_sessions AS (
    SELECT user_id, session_id, clicks, started_at FROM explore_sessions
    WHERE user_id = ? AND tracks_attribution = 1 ORDER BY started_at DESC, session_id DESC LIMIT ?
  )
    SELECT session.session_id, session.clicks, session.started_at,
      COALESCE(SUM(video.played_seconds), 0) AS total_watch_seconds,
      COALESCE(MAX(video.played_completion), 0) AS best_completion
    FROM recent_sessions session
    LEFT JOIN explore_session_videos video
      ON video.user_id = session.user_id AND video.session_id = session.session_id AND video.clicked = 1
    GROUP BY session.user_id, session.session_id, session.clicks, session.started_at
    ORDER BY session.started_at DESC, session.session_id DESC`),
    pruneExploreSessions: db.prepare(`DELETE FROM explore_sessions WHERE rowid IN (
    SELECT rowid FROM explore_sessions
    WHERE started_at < datetime('now', '-' || ? || ' days')
    ORDER BY started_at LIMIT ?
  )`),
    claimMaintenanceLease: db.prepare(`INSERT INTO maintenance_leases (name, expires_at)
    VALUES (?, datetime('now', '+' || ? || ' seconds'))
    ON CONFLICT(name) DO UPDATE SET expires_at=excluded.expires_at
    WHERE maintenance_leases.expires_at <= datetime('now')`),
    logExploreBounce: db.prepare(`INSERT INTO explore_events (user_id, video_id, channel_id, event_type, bounce_seconds, created_at)
    VALUES (?, ?, ?, 'bounce', ?, datetime('now'))
    ON CONFLICT(user_id, video_id, event_type) DO UPDATE SET bounce_seconds = excluded.bounce_seconds, created_at = datetime('now')`),
    getExploreBounces: db.prepare("SELECT video_id, channel_id, bounce_seconds FROM explore_events WHERE user_id = ? AND event_type = 'bounce'"),
    logExploreReturn: db.prepare(`INSERT INTO explore_events (user_id, video_id, channel_id, event_type, impression_count, created_at)
    VALUES (?, ?, ?, 'return', 1, datetime('now'))
    ON CONFLICT(user_id, video_id, event_type) DO UPDATE SET impression_count = impression_count + 1, created_at = datetime('now')`),
    getExploreReturnChannels: db.prepare(`SELECT channel_id, SUM(impression_count) AS cnt FROM explore_events
    WHERE user_id = ? AND event_type = 'return' AND created_at > datetime('now', '-1 day')
    GROUP BY channel_id`),
    setTopicFilter: db.prepare(`INSERT INTO topic_filters (user_id, topic, filter) VALUES (?, ?, ?)
    ON CONFLICT(user_id, topic) DO UPDATE SET filter = excluded.filter`),
    removeTopicFilter: db.prepare('DELETE FROM topic_filters WHERE user_id = ? AND topic = ?'),
    getTopicFilters: db.prepare('SELECT topic, filter FROM topic_filters WHERE user_id = ?'),
  };
}

export { prepareSqliteStatements };
