import type { DatabaseAPI, Download } from '../../../types.js';
import type { WindowCountRow } from './pagination.js';
import { query } from './connection.js';
import { pageFromWindowRows } from './pagination.js';

export const downloadQueries = {
  async upsertDownload(videoId, title, channelTitle, thumbnail) {
    await query(
      `INSERT INTO downloads (video_id, title, channel_title, thumbnail, status, total_bytes, downloaded_bytes)
       VALUES ($1, $2, $3, $4, 'downloading', 0, 0)
       ON CONFLICT (video_id) DO UPDATE SET status = 'downloading', total_bytes = 0, downloaded_bytes = 0`,
      [videoId, title || '', channelTitle || '', thumbnail || '']
    );
  },

  async updateDownloadProgress(videoId, downloadedBytes, totalBytes) {
    await query(
      'UPDATE downloads SET downloaded_bytes = $1, total_bytes = $2 WHERE video_id = $3',
      [downloadedBytes, totalBytes, videoId]
    );
  },

  async completeDownload(videoId) {
    await query(
      "UPDATE downloads SET status = 'complete', downloaded_bytes = total_bytes WHERE video_id = $1",
      [videoId]
    );
  },

  async failDownload(videoId) {
    await query(
      "UPDATE downloads SET status = 'error' WHERE video_id = $1",
      [videoId]
    );
  },

  async deleteDownload(videoId) {
    await query('DELETE FROM downloads WHERE video_id = $1', [videoId]);
  },

  async getOwnedDownload(userId, videoId) {
    return (await query(`SELECT d.* FROM downloads d JOIN download_owners o ON o.video_id = d.video_id
      WHERE o.user_id = $1 AND o.video_id = $2`, [userId, videoId])).rows[0] || null;
  },

  async getDownload(videoId) {
    const { rows } = await query('SELECT * FROM downloads WHERE video_id = $1', [videoId]);
    return rows[0] || null;
  },

  async getAllDownloads() {
    const { rows } = await query('SELECT * FROM downloads ORDER BY created_at DESC');
    return rows;
  },

  async getDownloadsPage(limit, offset) {
    const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 40));
    const boundedOffset = Math.max(0, Number(offset) || 0);
    const { rows } = await query(
      `SELECT downloads.*, (COUNT(*) OVER ())::int AS _total
       FROM downloads ORDER BY created_at DESC, video_id LIMIT $1 OFFSET $2`,
      [boundedLimit, boundedOffset],
    );
    return pageFromWindowRows<Download>(rows as Array<WindowCountRow<Download>>, boundedOffset, async () => {
      const result = await query('SELECT COUNT(*)::int AS total FROM downloads');
      return Number(result.rows[0]?.total || 0);
    });
  },

  async getDownloadsCursorPage(limit, cursor, direction, userId) {
    const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 40));
    const previous = direction === 'previous' && cursor !== null;
    const boundary = !cursor ? '' : previous
      ? 'AND (created_at > $3 OR (created_at = $3 AND video_id < $4))'
      : 'AND (created_at < $3 OR (created_at = $3 AND video_id > $4))';
    const order = previous ? 'created_at ASC, video_id DESC' : 'created_at DESC, video_id ASC';
    const { rows } = await query(`SELECT d.* FROM downloads d WHERE
      ($1::text IS NULL OR EXISTS (SELECT 1 FROM download_owners o WHERE o.user_id = $1 AND o.video_id = d.video_id))
      ${boundary} ORDER BY ${order} LIMIT $2`,
    [userId ?? null, boundedLimit + 1, ...(cursor ? [cursor.timestamp, cursor.id] : [])]);
    const hasMore = rows.length > boundedLimit;
    const items = rows.slice(0, boundedLimit);
    if (previous) items.reverse();
    return { items, hasMore };
  },

  async getDownloadStorageUsage() {
    const { rows } = await query(
      'SELECT stored_bytes, mutation_version FROM download_storage_usage WHERE singleton = 1',
    );
    return {
      storedBytes: Number(rows[0]?.stored_bytes || 0),
      version: Number(rows[0]?.mutation_version || 0),
    };
  },

  async adjustDownloadStorageBytes(deltaBytes) {
    const { rows } = await query(
      `UPDATE download_storage_usage
       SET stored_bytes = GREATEST(0, stored_bytes + $1::bigint),
           mutation_version = mutation_version + 1
       WHERE singleton = 1 RETURNING stored_bytes`,
      [Math.trunc(Number(deltaBytes) || 0)],
    );
    return Number(rows[0]?.stored_bytes || 0);
  },

  async reconcileDownloadStorageBytes(storedBytes, expectedVersion) {
    const { rowCount } = await query(
      `UPDATE download_storage_usage
       SET stored_bytes = $1::bigint, mutation_version = mutation_version + 1
       WHERE singleton = 1 AND mutation_version = $2::bigint`,
      [Math.max(0, Math.trunc(Number(storedBytes) || 0)), Math.max(0, Math.trunc(Number(expectedVersion) || 0))],
    );
    return (rowCount || 0) > 0;
  },
} satisfies Partial<DatabaseAPI>;
