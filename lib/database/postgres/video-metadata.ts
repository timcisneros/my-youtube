import type { DatabaseAPI, Download, PlayerBootstrapData, VideoTopic } from '../../../types.js';
import { normalizeYouTubeVideoCategory } from '../../youtube-video-categories.js';
import { watchResumePositionSql } from '../../watch-progress.js';
import { query, withTransactionClient } from './connection.js';

export const videoMetadataQueries = {
  async setDuration(videoId, duration, liveStatus) {
    const status = liveStatus || 'not_live';
    await query(
      `INSERT INTO video_durations (video_id, duration, live_status) VALUES ($1, $2, $3)
       ON CONFLICT (video_id) DO UPDATE SET duration = EXCLUDED.duration, live_status = EXCLUDED.live_status`,
      [videoId, duration, status]
    );
    await query(
      `UPDATE subscription_activities SET
         kind = CASE WHEN $2 IN ('is_live', 'is_upcoming', 'was_live') THEN 'stream' ELSE kind END,
         status = CASE WHEN $2 = 'is_live' THEN 'live'
           WHEN $2 = 'is_upcoming' THEN 'upcoming'
           WHEN $2 = 'was_live' THEN 'ended' ELSE 'published' END,
         updated_at = NOW()
       WHERE video_id = $1`,
      [videoId, status],
    );
  },

  async setVideoMetadata(videoId, duration, liveStatus, viewCount, publishedAt = '', identity) {
    const status = liveStatus || 'not_live';
    const publishedAtMs = Date.parse(String(publishedAt || ''));
    const normalizedPublishedAt = Number.isFinite(publishedAtMs)
      ? new Date(publishedAtMs).toISOString()
      : '';
    const title = String(identity?.title || '').trim().slice(0, 500);
    const channelTitle = String(identity?.channelTitle || '').trim().slice(0, 300);
    const channelId = String(identity?.channelId || '').trim().slice(0, 128);
    const hasCategory = Boolean(identity && (
      Object.prototype.hasOwnProperty.call(identity, 'categoryId')
      || Object.prototype.hasOwnProperty.call(identity, 'categoryTitle')
    ));
    const category = normalizeYouTubeVideoCategory({
      id: identity?.categoryId,
      title: identity?.categoryTitle,
    });
    await query(
      `INSERT INTO video_durations (
         video_id, duration, live_status, view_count, view_count_updated_at,
         published_at, published_at_checked_at,
         title, channel_title, channel_id, identity_checked_at,
         category_id, category_title, category_checked_at
       ) VALUES ($1, $2, $3, $4::bigint, CASE WHEN $4::bigint IS NULL THEN NULL ELSE NOW() END, $5, NOW(), $6, $7, $8,
         CASE WHEN $9::boolean THEN NOW() ELSE NULL END, $10, $11,
         CASE WHEN $12::boolean THEN NOW() ELSE NULL END)
       ON CONFLICT (video_id) DO UPDATE SET
         duration = EXCLUDED.duration,
         live_status = EXCLUDED.live_status,
         view_count = EXCLUDED.view_count,
         view_count_updated_at = CASE WHEN EXCLUDED.view_count IS NULL THEN NULL ELSE NOW() END,
         published_at = CASE WHEN EXCLUDED.published_at != ''
           THEN EXCLUDED.published_at ELSE video_durations.published_at END,
         published_at_checked_at = NOW(),
         title = CASE WHEN EXCLUDED.title != '' THEN EXCLUDED.title ELSE video_durations.title END,
         channel_title = CASE WHEN EXCLUDED.channel_title != ''
           THEN EXCLUDED.channel_title ELSE video_durations.channel_title END,
         channel_id = CASE WHEN EXCLUDED.channel_id != ''
           THEN EXCLUDED.channel_id ELSE video_durations.channel_id END,
         identity_checked_at = COALESCE(EXCLUDED.identity_checked_at, video_durations.identity_checked_at),
         category_id = CASE WHEN EXCLUDED.category_id != ''
           THEN EXCLUDED.category_id ELSE video_durations.category_id END,
         category_title = CASE WHEN EXCLUDED.category_title != ''
           THEN EXCLUDED.category_title ELSE video_durations.category_title END,
         category_checked_at = COALESCE(EXCLUDED.category_checked_at, video_durations.category_checked_at)`,
      [
        videoId, duration, status, viewCount, normalizedPublishedAt,
        title, channelTitle, channelId, Boolean(identity),
        category.categoryId, category.categoryTitle, hasCategory,
      ],
    );
    await query(
      `UPDATE subscription_activities SET
         kind = CASE WHEN $2 IN ('is_live', 'is_upcoming', 'was_live') THEN 'stream' ELSE kind END,
         status = CASE WHEN $2 = 'is_live' THEN 'live'
           WHEN $2 = 'is_upcoming' THEN 'upcoming'
           WHEN $2 = 'was_live' THEN 'ended' ELSE 'published' END,
         updated_at = NOW()
       WHERE video_id = $1`,
      [videoId, status],
    );
  },

  async getDuration(videoId) {
    const { rows } = await query(
      'SELECT duration, live_status FROM video_durations WHERE video_id = $1',
      [videoId]
    );
    return rows[0] ? rows[0].duration : null;
  },

  async getLiveStatus(videoId) {
    const { rows } = await query(
      'SELECT live_status FROM video_durations WHERE video_id = $1',
      [videoId]
    );
    return rows[0] ? (rows[0].live_status || 'not_live') : null;
  },

  async getVideoDisplayMetadata(videoId) {
    const { rows } = await query(
      `SELECT rv.title, rv.channel_id AS "channelId", c.handle AS "channelHandle",
         COALESCE(
           (SELECT NULLIF(title, '') FROM subscriptions
            WHERE channel_id = rv.channel_id ORDER BY updated_at DESC LIMIT 1),
           NULLIF(c.title, ''), ''
         ) AS "channelTitle"
       FROM rss_videos rv
       LEFT JOIN channels c ON c.channel_id = rv.channel_id
       WHERE rv.video_id = $1
       ORDER BY rv.updated_at DESC
       LIMIT 1`,
      [videoId],
    );
    return rows[0] || null;
  },

  async getPlayerBootstrapData(userId, videoId, includeWatchTime) {
    const { rows } = await query(
      `SELECT COALESCE(NULLIF(display.title, ''), NULLIF(duration.title, '')) AS display_title,
         COALESCE(NULLIF(display.channel_id, ''), NULLIF(duration.channel_id, '')) AS display_channel_id,
         COALESCE(NULLIF(display.channel_handle, ''), NULLIF(duration_channel.handle, '')) AS display_channel_handle,
         COALESCE(
           NULLIF(display.channel_title, ''),
           NULLIF(duration.channel_title, ''),
           NULLIF(duration_channel.title, ''),
           ''
         ) AS display_channel_title,
         download.video_id AS download_video_id,
         download.title AS download_title,
         download.channel_title AS download_channel_title,
         download.thumbnail AS download_thumbnail,
         download.status AS download_status,
         download.total_bytes AS download_total_bytes,
         download.downloaded_bytes AS download_downloaded_bytes,
         download.created_at AS download_created_at,
         COALESCE(tag_list.tags, ARRAY[]::text[]) AS tags,
         COALESCE(rating.rating, 0) AS rating,
         CASE WHEN $3::boolean THEN ${watchResumePositionSql('watch')} ELSE NULL END AS last_position,
         CASE WHEN $3::boolean THEN watch.duration ELSE NULL END AS watch_duration,
         COALESCE(history_reset.reset_revision, 0) AS watch_history_reset_revision,
         duration.live_status AS live_status,
         COALESCE(NULLIF(duration.published_at, ''), NULLIF(display.published_at, ''), '') AS published_at,
         COALESCE(duration.category_id, '') AS category_id,
         COALESCE(duration.category_title, '') AS category_title
       FROM (VALUES (1)) AS seed(value)
       LEFT JOIN LATERAL (
         SELECT rv.title, rv.channel_id, rv.published_at, channel.handle AS channel_handle,
           COALESCE(
             (SELECT NULLIF(title, '') FROM subscriptions
              WHERE channel_id = rv.channel_id ORDER BY updated_at DESC LIMIT 1),
             NULLIF(channel.title, ''), ''
           ) AS channel_title
         FROM rss_videos rv
         LEFT JOIN channels channel ON channel.channel_id = rv.channel_id
         WHERE rv.video_id = $2
         ORDER BY rv.updated_at DESC
         LIMIT 1
       ) display ON TRUE
       LEFT JOIN download_owners owner ON owner.user_id = $1 AND owner.video_id = $2
       LEFT JOIN downloads download ON download.video_id = owner.video_id
       LEFT JOIN video_ratings rating ON rating.user_id = $1 AND rating.video_id = $2
       LEFT JOIN watch_time watch ON watch.user_id = $1 AND watch.video_id = $2
       LEFT JOIN watch_history_resets history_reset ON history_reset.user_id = $1
       LEFT JOIN video_durations duration ON duration.video_id = $2
       LEFT JOIN channels duration_channel ON duration_channel.channel_id = duration.channel_id
       LEFT JOIN LATERAL (
         SELECT array_agg(tag ORDER BY created_at) AS tags
         FROM tags WHERE user_id = $1 AND video_id = $2
       ) tag_list ON TRUE`,
      [userId, videoId, includeWatchTime],
    );
    const row = rows[0];
    const display = row.display_title === null
      ? null
      : {
          title: row.display_title,
          channelTitle: row.display_channel_title || '',
          channelId: row.display_channel_id || '',
          channelHandle: row.display_channel_handle || '',
        };
    const download = row.download_video_id && row.download_status
      ? {
          video_id: row.download_video_id,
          title: row.download_title || '',
          channel_title: row.download_channel_title || '',
          thumbnail: row.download_thumbnail || '',
          status: row.download_status as Download['status'],
          total_bytes: Number(row.download_total_bytes) || 0,
          downloaded_bytes: Number(row.download_downloaded_bytes) || 0,
          created_at: row.download_created_at instanceof Date
            ? row.download_created_at.toISOString()
            : String(row.download_created_at || ''),
        }
      : null;
    return {
      display,
      download,
      tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      rating: Number(row.rating) || 0,
      watchTime: includeWatchTime && row.last_position !== null
        ? { last_position: Number(row.last_position) || 0, duration: Number(row.watch_duration) || 0 }
        : null,
      watchHistoryResetRevision: Number(row.watch_history_reset_revision),
      liveStatus: row.live_status || null,
      publishedAt: row.published_at instanceof Date
        ? row.published_at.toISOString()
        : String(row.published_at || ''),
      categoryId: String(row.category_id || ''),
      categoryTitle: String(row.category_title || ''),
    } satisfies PlayerBootstrapData;
  },

  async getDurations(videoIds) {
    if (!videoIds.length) return {};
    const { rows } = await query(
      'SELECT video_id, duration, live_status FROM video_durations WHERE video_id = ANY($1::text[])',
      [videoIds]
    );
    const result = {};
    for (const r of rows) result[r.video_id] = r.duration;
    return result;
  },

  async getLiveStatuses(videoIds) {
    if (!videoIds.length) return {};
    const { rows } = await query(
      'SELECT video_id, live_status FROM video_durations WHERE video_id = ANY($1::text[])',
      [videoIds]
    );
    const result = {};
    for (const r of rows) result[r.video_id] = r.live_status || 'not_live';
    return result;
  },

  async getThumbnailMetadata(videoIds) {
    if (!videoIds.length) return {
      durations: {}, liveStatuses: {}, viewCounts: {}, viewCountUpdatedAt: {},
      publishedAt: {}, publishedAtCheckedAt: {}, titles: {}, channelTitles: {},
      channelIds: {}, identityCheckedAt: {}, categoryIds: {}, categoryTitles: {},
      categoryCheckedAt: {},
    };
    const { rows } = await query(
      `SELECT requested.video_id, metadata.video_id AS metadata_id,
         metadata.duration, metadata.live_status, metadata.view_count,
         metadata.view_count_updated_at,
         COALESCE(NULLIF(metadata.published_at, ''), (
           SELECT MAX(NULLIF(rss.published_at, '')) FROM rss_videos rss
           WHERE rss.video_id = requested.video_id
         ), '') AS published_at,
         metadata.published_at_checked_at,
         metadata.title, metadata.channel_title, metadata.channel_id,
         metadata.identity_checked_at, metadata.category_id, metadata.category_title,
         metadata.category_checked_at
       FROM UNNEST($1::text[]) AS requested(video_id)
       LEFT JOIN video_durations metadata ON metadata.video_id = requested.video_id`,
      [videoIds]
    );
    const durations = {};
    const liveStatuses = {};
    const viewCounts = {};
    const viewCountUpdatedAt = {};
    const publishedAt = {};
    const publishedAtCheckedAt = {};
    const titles = {};
    const channelTitles = {};
    const channelIds = {};
    const identityCheckedAt = {};
    const categoryIds = {};
    const categoryTitles = {};
    const categoryCheckedAt = {};
    for (const r of rows) {
      if (r.metadata_id) {
        durations[r.video_id] = r.duration;
        liveStatuses[r.video_id] = r.live_status || 'not_live';
      }
      if (r.view_count != null) viewCounts[r.video_id] = Number(r.view_count);
      if (r.view_count_updated_at) {
        viewCountUpdatedAt[r.video_id] = r.view_count_updated_at instanceof Date
          ? r.view_count_updated_at.toISOString()
          : String(r.view_count_updated_at);
      }
      if (r.published_at) publishedAt[r.video_id] = String(r.published_at);
      if (r.published_at_checked_at) {
        publishedAtCheckedAt[r.video_id] = r.published_at_checked_at instanceof Date
          ? r.published_at_checked_at.toISOString()
          : String(r.published_at_checked_at);
      }
      if (r.title) titles[r.video_id] = String(r.title);
      if (r.channel_title) channelTitles[r.video_id] = String(r.channel_title);
      if (r.channel_id) channelIds[r.video_id] = String(r.channel_id);
      if (r.identity_checked_at) {
        identityCheckedAt[r.video_id] = r.identity_checked_at instanceof Date
          ? r.identity_checked_at.toISOString()
          : String(r.identity_checked_at);
      }
      if (r.category_id) categoryIds[r.video_id] = String(r.category_id);
      if (r.category_title) categoryTitles[r.video_id] = String(r.category_title);
      if (r.category_checked_at) {
        categoryCheckedAt[r.video_id] = r.category_checked_at instanceof Date
          ? r.category_checked_at.toISOString()
          : String(r.category_checked_at);
      }
    }
    return {
      durations, liveStatuses, viewCounts, viewCountUpdatedAt,
      publishedAt, publishedAtCheckedAt, titles, channelTitles, channelIds,
      identityCheckedAt, categoryIds, categoryTitles, categoryCheckedAt,
    };
  },

  async setVideoTags(videoId, tags) {
    await query('UPDATE video_durations SET tags = $1 WHERE video_id = $2', [JSON.stringify(tags), videoId]);
  },

  async getVideoTags(videoIds) {
    if (!videoIds.length) return {};
    const { rows } = await query(
      "SELECT video_id, tags FROM video_durations WHERE video_id = ANY($1::text[]) AND tags != ''",
      [videoIds]
    );
    const result: Record<string, string[]> = {};
    for (const r of rows) {
      try { result[r.video_id] = JSON.parse(r.tags); } catch { /* skip */ }
    }
    return result;
  },

  async setVideoDescription(videoId, description) {
    await query('UPDATE video_durations SET description = $1 WHERE video_id = $2', [description, videoId]);
  },

  async setVideoTopics(videoId, topics, source, modelVersion) {
    const safeSource = String(source || '').trim().slice(0, 40);
    const safeVersion = String(modelVersion || '').trim().slice(0, 80);
    if (!safeSource || !safeVersion) return;
    const normalized = topics.slice(0, 24)
      .map(topic => ({
        topicKey: String(topic.topicKey || '').trim().slice(0, 120),
        title: String(topic.title || '').trim().slice(0, 120),
        confidence: Math.max(0, Math.min(1, Number(topic.confidence) || 0)),
      }))
      .filter(topic => topic.topicKey && topic.title);
    await withTransactionClient(async client => {
      await client.query('DELETE FROM video_topics WHERE video_id = $1 AND source = $2', [videoId, safeSource]);
      if (normalized.length) {
        await client.query(`INSERT INTO video_topics
          (video_id, topic_key, title, confidence, source, model_version, updated_at)
          SELECT $1, input.topic_key, input.title, input.confidence, $2, $3, NOW()
          FROM UNNEST($4::text[], $5::text[], $6::double precision[])
            AS input(topic_key, title, confidence)
          ON CONFLICT(video_id, topic_key, source) DO UPDATE SET
            title=EXCLUDED.title, confidence=EXCLUDED.confidence,
            model_version=EXCLUDED.model_version, updated_at=NOW()`, [
          videoId,
          safeSource,
          safeVersion,
          normalized.map(topic => topic.topicKey),
          normalized.map(topic => topic.title),
          normalized.map(topic => topic.confidence),
        ]);
      }
    });
  },

  async getVideoTopics(videoIds) {
    if (!videoIds.length) return {};
    const { rows } = await query(`SELECT video_id, topic_key, title, confidence, source, model_version
      FROM video_topics WHERE video_id = ANY($1::text[])
      ORDER BY video_id, confidence DESC, title`, [videoIds]);
    const result: Record<string, VideoTopic[]> = {};
    for (const row of rows) {
      (result[row.video_id] ||= []).push({
        topicKey: row.topic_key,
        title: row.title,
        confidence: Number(row.confidence),
        source: row.source,
        modelVersion: row.model_version,
      });
    }
    return result;
  },

  async getVideoDescriptions(videoIds) {
    if (!videoIds.length) return {};
    const { rows } = await query(
      "SELECT video_id, description FROM video_durations WHERE video_id = ANY($1::text[]) AND description != ''",
      [videoIds]
    );
    const result: Record<string, string> = {};
    for (const r of rows) result[r.video_id] = r.description;
    return result;
  },

  async getVideoMetadata(videoIds) {
    if (!videoIds.length) return {
      durations: {}, liveStatuses: {}, viewCounts: {}, tags: {}, descriptions: {},
      categoryIds: {}, categoryTitles: {}, topics: {},
    };
    const { rows } = await query(
      `SELECT video_id, duration, live_status, view_count, tags, description, category_id, category_title
       FROM video_durations WHERE video_id = ANY($1::text[])`,
      [videoIds]
    );
    const durations: Record<string, number> = {};
    const liveStatuses: Record<string, string> = {};
    const viewCounts: Record<string, number> = {};
    const tags: Record<string, string[]> = {};
    const descriptions: Record<string, string> = {};
    const categoryIds: Record<string, string> = {};
    const categoryTitles: Record<string, string> = {};
    for (const row of rows) {
      durations[row.video_id] = Number(row.duration);
      liveStatuses[row.video_id] = row.live_status || 'not_live';
      if (row.view_count != null) viewCounts[row.video_id] = Number(row.view_count);
      if (row.tags) {
        try { tags[row.video_id] = JSON.parse(row.tags); } catch { /* skip malformed metadata */ }
      }
      if (row.description) descriptions[row.video_id] = row.description;
      if (row.category_id) categoryIds[row.video_id] = row.category_id;
      if (row.category_title) categoryTitles[row.video_id] = row.category_title;
    }
    const topics = await videoMetadataQueries.getVideoTopics(videoIds);
    return { durations, liveStatuses, viewCounts, tags, descriptions, categoryIds, categoryTitles, topics };
  },
} satisfies Partial<DatabaseAPI>;
