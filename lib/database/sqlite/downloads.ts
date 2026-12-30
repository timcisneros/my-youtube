import type { Download, SyncDatabaseAPI } from '../../../types.js';
import type { SqliteConnection } from './connection.js';

export function createDownloadQueries({ db, stmts }: SqliteConnection) {
  return {
    upsertDownload(videoId, title, channelTitle, thumbnail) {
      stmts.upsertDownload.run(videoId, title || '', channelTitle || '', thumbnail || '');
    },

    updateDownloadProgress(videoId, downloadedBytes, totalBytes) {
      stmts.updateDownloadProgress.run(downloadedBytes, totalBytes, videoId);
    },

    completeDownload(videoId) {
      stmts.completeDownload.run(videoId);
    },

    failDownload(videoId) {
      stmts.failDownload.run(videoId);
    },

    deleteDownload(videoId) {
      stmts.deleteDownload.run(videoId);
    },

    getOwnedDownload(userId, videoId) {
      return db.prepare(`SELECT d.* FROM downloads d JOIN download_owners o ON o.video_id = d.video_id
        WHERE o.user_id = ? AND o.video_id = ?`).get(userId, videoId) as Download || null;
    },

    getDownload(videoId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getDownload.get(videoId) as any) || null;
    },

    getAllDownloads() {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return stmts.getAllDownloads.all() as any[];
    },

    getDownloadsPage(limit, offset) {
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 40));
      const boundedOffset = Math.max(0, Number(offset) || 0);
      const totalResults = Number((stmts.countDownloads.get() as { total: number }).total || 0);
      return { items: stmts.getDownloadsPage.all(boundedLimit, boundedOffset) as Download[], totalResults };
    },

    getDownloadsCursorPage(limit, cursor, direction, userId) {
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 40));
      let rows: Download[];
      if (userId !== undefined) {
        const previous = cursor && direction === 'previous';
        const boundary = !cursor ? '' : previous
          ? 'AND (created_at > ? OR (created_at = ? AND d.video_id < ?))'
          : 'AND (created_at < ? OR (created_at = ? AND d.video_id > ?))';
        const order = previous ? 'created_at ASC, d.video_id DESC' : 'created_at DESC, d.video_id ASC';
        rows = db.prepare(`SELECT d.* FROM downloads d JOIN download_owners o ON o.video_id = d.video_id
          WHERE o.user_id = ? ${boundary} ORDER BY ${order} LIMIT ?`)
          .all(userId, ...(cursor ? [cursor.timestamp, cursor.timestamp, cursor.id] : []), boundedLimit + 1) as Download[];
      } else if (!cursor) rows = stmts.getDownloadsCursorFirst.all(boundedLimit + 1) as Download[];
      else rows = (direction === 'previous'
        ? stmts.getDownloadsCursorPrevious.all(cursor.timestamp, cursor.timestamp, cursor.id, boundedLimit + 1)
        : stmts.getDownloadsCursorNext.all(cursor.timestamp, cursor.timestamp, cursor.id, boundedLimit + 1)) as Download[];
      const hasMore = rows.length > boundedLimit;
      const items = rows.slice(0, boundedLimit);
      if (direction === 'previous' && cursor) items.reverse();
      return { items, hasMore };
    },

    getDownloadStorageUsage() {
      const row = stmts.getDownloadStorageUsage.get() as { stored_bytes?: number; mutation_version?: number } | undefined;
      return { storedBytes: Number(row?.stored_bytes || 0), version: Number(row?.mutation_version || 0) };
    },

    adjustDownloadStorageBytes(deltaBytes) {
      const row = stmts.adjustDownloadStorageBytes.get(Math.trunc(Number(deltaBytes) || 0)) as { stored_bytes?: number } | undefined;
      return Number(row?.stored_bytes || 0);
    },

    reconcileDownloadStorageBytes(storedBytes, expectedVersion) {
      return stmts.reconcileDownloadStorageBytes.run(
        Math.max(0, Math.trunc(Number(storedBytes) || 0)),
        Math.max(0, Math.trunc(Number(expectedVersion) || 0)),
      ).changes > 0;
    },
  } satisfies Partial<SyncDatabaseAPI>;
}
