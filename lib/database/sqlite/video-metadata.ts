import type { Download, PlayerBootstrapData, SyncDatabaseAPI, VideoTopic } from '../../../types.js';
import type { SqliteConnection } from './connection.js';
import { normalizeYouTubeVideoCategory } from '../../youtube-video-categories.js';

export function createVideoMetadataQueries({ db, stmts }: SqliteConnection) {
  const queries = {
    setDuration(videoId, duration, liveStatus) {
      const status = liveStatus || 'not_live';
      stmts.upsertDuration.run(videoId, duration, status);
      stmts.updateVideoActivityStatus.run(status, status, status, status, videoId);
    },

    setVideoMetadata(videoId, duration, liveStatus, viewCount, publishedAt = '', identity) {
      const status = liveStatus || 'not_live';
      const publishedAtMs = Date.parse(String(publishedAt || ''));
      const normalizedPublishedAt = Number.isFinite(publishedAtMs)
        ? new Date(publishedAtMs).toISOString()
        : '';
      const checkedAt = new Date().toISOString();
      const identityCheckedAt = identity ? checkedAt : null;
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
      stmts.upsertVideoMetadata.run(
        videoId, duration, status, viewCount, viewCount == null ? null : checkedAt,
        normalizedPublishedAt, checkedAt,
        title, channelTitle, channelId, identityCheckedAt,
        category.categoryId, category.categoryTitle, hasCategory ? checkedAt : null,
      );
      stmts.updateVideoActivityStatus.run(status, status, status, status, videoId);
    },

    getDuration(videoId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const row: any = stmts.getDuration.get(videoId);
      return row ? row.duration : null;
    },

    getLiveStatus(videoId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const row: any = stmts.getDuration.get(videoId);
      return row ? row.live_status || 'not_live' : null;
    },

    getVideoDisplayMetadata(videoId) {
      return (stmts.getVideoDisplayMetadata.get(videoId) as {
        title: string; channelTitle: string; channelId: string; channelHandle?: string;
      } | undefined) || null;
    },

    getPlayerBootstrapData(userId, videoId, includeWatchTime) {
      const row = stmts.getPlayerBootstrapData.get(userId, videoId, includeWatchTime ? 1 : 0) as {
        display_title: string | null;
        display_channel_id: string | null;
        display_channel_handle: string | null;
        display_channel_title: string | null;
        download_video_id: string | null;
        download_title: string | null;
        download_channel_title: string | null;
        download_thumbnail: string | null;
        download_status: Download['status'] | null;
        download_total_bytes: number | null;
        download_downloaded_bytes: number | null;
        download_created_at: string | null;
        tags_json: string;
        rating: number;
        last_position: number | null;
        watch_duration: number | null;
        watch_history_reset_revision: number;
        live_status: string | null;
        published_at: string | null;
        category_id: string | null;
        category_title: string | null;
      };
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(row.tags_json || '[]');
        if (Array.isArray(parsed)) tags = parsed.filter((tag): tag is string => typeof tag === 'string');
      } catch {
        // A malformed legacy row should not prevent the player from rendering.
      }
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
            status: row.download_status,
            total_bytes: Number(row.download_total_bytes) || 0,
            downloaded_bytes: Number(row.download_downloaded_bytes) || 0,
            created_at: row.download_created_at || '',
          }
        : null;
      return {
        display,
        download,
        tags,
        rating: Number(row.rating) || 0,
        watchTime: includeWatchTime && row.last_position !== null
          ? { last_position: Number(row.last_position) || 0, duration: Number(row.watch_duration) || 0 }
          : null,
        watchHistoryResetRevision: row.watch_history_reset_revision,
        liveStatus: row.live_status || null,
        publishedAt: row.published_at || '',
        categoryId: row.category_id || '',
        categoryTitle: row.category_title || '',
      } satisfies PlayerBootstrapData;
    },

    getDurations(videoIds) {
      if (!videoIds.length) return {};
      const placeholders = videoIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(`SELECT video_id, duration, live_status FROM video_durations WHERE video_id IN (${placeholders})`).all(...videoIds);
      const result = {};
      for (const r of rows) result[r.video_id] = r.duration;
      return result;
    },

    getLiveStatuses(videoIds) {
      if (!videoIds.length) return {};
      const placeholders = videoIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(`SELECT video_id, live_status FROM video_durations WHERE video_id IN (${placeholders})`).all(...videoIds);
      const result = {};
      for (const r of rows) result[r.video_id] = r.live_status || 'not_live';
      return result;
    },

    getThumbnailMetadata(videoIds) {
      if (!videoIds.length) return {
        durations: {}, liveStatuses: {}, viewCounts: {}, viewCountUpdatedAt: {},
        publishedAt: {}, publishedAtCheckedAt: {}, titles: {}, channelTitles: {},
        channelIds: {}, identityCheckedAt: {}, categoryIds: {}, categoryTitles: {},
        categoryCheckedAt: {},
      };
      const requestedValues = videoIds.map(() => '(?)').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(`WITH requested(video_id) AS (VALUES ${requestedValues})
      SELECT requested.video_id, metadata.video_id AS metadata_id,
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
      FROM requested
      LEFT JOIN video_durations metadata ON metadata.video_id = requested.video_id`).all(...videoIds);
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
        if (r.view_count_updated_at) viewCountUpdatedAt[r.video_id] = String(r.view_count_updated_at);
        if (r.published_at) publishedAt[r.video_id] = String(r.published_at);
        if (r.published_at_checked_at) publishedAtCheckedAt[r.video_id] = String(r.published_at_checked_at);
        if (r.title) titles[r.video_id] = String(r.title);
        if (r.channel_title) channelTitles[r.video_id] = String(r.channel_title);
        if (r.channel_id) channelIds[r.video_id] = String(r.channel_id);
        if (r.identity_checked_at) identityCheckedAt[r.video_id] = String(r.identity_checked_at);
        if (r.category_id) categoryIds[r.video_id] = String(r.category_id);
        if (r.category_title) categoryTitles[r.video_id] = String(r.category_title);
        if (r.category_checked_at) categoryCheckedAt[r.video_id] = String(r.category_checked_at);
      }
      return {
        durations, liveStatuses, viewCounts, viewCountUpdatedAt,
        publishedAt, publishedAtCheckedAt, titles, channelTitles, channelIds,
        identityCheckedAt, categoryIds, categoryTitles, categoryCheckedAt,
      };
    },

    setVideoTags(videoId, tags) {
      stmts.setVideoTags.run(JSON.stringify(tags), videoId);
    },

    getVideoTags(videoIds) {
      if (!videoIds.length) return {};
      const placeholders = videoIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(
        `SELECT video_id, tags FROM video_durations WHERE video_id IN (${placeholders}) AND tags != ''`
      ).all(...videoIds);
      const result: Record<string, string[]> = {};
      for (const r of rows) {
        try { result[r.video_id] = JSON.parse(r.tags); } catch { /* skip malformed */ }
      }
      return result;
    },

    setVideoDescription(videoId, description) {
      stmts.setVideoDescription.run(description, videoId);
    },

    setVideoTopics(videoId, topics, source, modelVersion) {
      const safeSource = String(source || '').trim().slice(0, 40);
      const safeVersion = String(modelVersion || '').trim().slice(0, 80);
      if (!safeSource || !safeVersion) return;
      db.transaction(() => {
        stmts.deleteVideoTopicsBySource.run(videoId, safeSource);
        for (const topic of topics.slice(0, 24)) {
          const topicKey = String(topic.topicKey || '').trim().slice(0, 120);
          const title = String(topic.title || '').trim().slice(0, 120);
          const confidence = Math.max(0, Math.min(1, Number(topic.confidence) || 0));
          if (topicKey && title) {
            stmts.upsertVideoTopic.run(videoId, topicKey, title, confidence, safeSource, safeVersion);
          }
        }
      })();
    },

    getVideoTopics(videoIds) {
      if (!videoIds.length) return {};
      const rows = db.prepare(`SELECT topics.video_id, topics.topic_key, topics.title,
      topics.confidence, topics.source, topics.model_version
      FROM json_each(?) ids
      JOIN video_topics topics ON topics.video_id = ids.value
      ORDER BY topics.video_id, topics.confidence DESC, topics.title`).all(JSON.stringify(videoIds)) as Array<{
          video_id: string; topic_key: string; title: string; confidence: number;
          source: string; model_version: string;
        }>;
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

    getVideoDescriptions(videoIds) {
      if (!videoIds.length) return {};
      const placeholders = videoIds.map(() => '?').join(',');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const rows: any[] = db.prepare(
        `SELECT video_id, description FROM video_durations WHERE video_id IN (${placeholders}) AND description != ''`
      ).all(...videoIds);
      const result: Record<string, string> = {};
      for (const r of rows) result[r.video_id] = r.description;
      return result;
    },

    getVideoMetadata(videoIds) {
      if (!videoIds.length) return {
        durations: {}, liveStatuses: {}, viewCounts: {}, tags: {}, descriptions: {},
        categoryIds: {}, categoryTitles: {}, topics: {},
      };
      const placeholders = videoIds.map(() => '?').join(',');
      const rows = db.prepare(
        `SELECT video_id, duration, live_status, view_count, tags, description, category_id, category_title
       FROM video_durations WHERE video_id IN (${placeholders})`
      ).all(...videoIds) as Array<{
        video_id: string;
        duration: number;
        live_status: string;
        view_count: number | null;
        tags: string;
        description: string;
        category_id: string;
        category_title: string;
      }>;
      const durations: Record<string, number> = {};
      const liveStatuses: Record<string, string> = {};
      const viewCounts: Record<string, number> = {};
      const tags: Record<string, string[]> = {};
      const descriptions: Record<string, string> = {};
      const categoryIds: Record<string, string> = {};
      const categoryTitles: Record<string, string> = {};
      for (const row of rows) {
        durations[row.video_id] = row.duration;
        liveStatuses[row.video_id] = row.live_status || 'not_live';
        if (row.view_count != null) viewCounts[row.video_id] = Number(row.view_count);
        if (row.tags) {
          try { tags[row.video_id] = JSON.parse(row.tags); } catch { /* skip malformed metadata */ }
        }
        if (row.description) descriptions[row.video_id] = row.description;
        if (row.category_id) categoryIds[row.video_id] = row.category_id;
        if (row.category_title) categoryTitles[row.video_id] = row.category_title;
      }
      const topics = queries.getVideoTopics(videoIds);
      return { durations, liveStatuses, viewCounts, tags, descriptions, categoryIds, categoryTitles, topics };
    },
  } satisfies Partial<SyncDatabaseAPI>;

  return queries;
}
