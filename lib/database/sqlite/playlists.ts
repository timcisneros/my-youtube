import type { LocalPlaylistItem, SavedPlaylist, SyncDatabaseAPI } from '../../../types.js';
import type { SqliteConnection } from './connection.js';
import { WATCH_LATER_PLAYLIST_ID } from '../../system-playlists.js';

export function createPlaylistQueries({ db, stmts }: SqliteConnection) {
  return {
    savePlaylist(userId, playlistId, title, channelTitle, channelId, thumbnailVideoId, itemCountText, playlistType) {
      stmts.savePlaylist.run(userId, playlistId, playlistType || 'youtube', title || '', channelTitle || '', channelId || '', thumbnailVideoId || '', itemCountText || '');
    },

    unsavePlaylist(userId, playlistId) {
      if (playlistId === WATCH_LATER_PLAYLIST_ID) return;
      const run = db.transaction(() => {
        stmts.unsavePlaylist.run(userId, playlistId);
        stmts.deleteLocalPlaylistItems.run(userId, playlistId);
      });
      run();
    },

    getSavedPlaylists(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return stmts.getSavedPlaylists.all(userId) as any[];
    },

    getSavedYoutubePlaylistIds(userId, limit) {
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 20));
      return (stmts.getSavedYoutubePlaylistIds.all(userId, boundedLimit) as Array<{ playlist_id: string }>)
        .map(row => row.playlist_id);
    },

    getSavedPlaylistsPage(userId, limit, offset) {
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 40));
      const boundedOffset = Math.max(0, Number(offset) || 0);
      const totalResults = Number((stmts.countSavedPlaylists.get(userId) as { total: number }).total || 0);
      return { items: stmts.getSavedPlaylistsPage.all(userId, boundedLimit, boundedOffset) as SavedPlaylist[], totalResults };
    },

    getSavedPlaylistsCursorPage(userId, limit, cursor, direction) {
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 40));
      let rows: SavedPlaylist[];
      if (!cursor) rows = stmts.getSavedPlaylistsCursorFirst.all(userId, boundedLimit + 1) as SavedPlaylist[];
      else rows = (direction === 'previous'
        ? stmts.getSavedPlaylistsCursorPrevious.all(userId, cursor.timestamp, cursor.timestamp, cursor.id, boundedLimit + 1)
        : stmts.getSavedPlaylistsCursorNext.all(userId, cursor.timestamp, cursor.timestamp, cursor.id, boundedLimit + 1)) as SavedPlaylist[];
      const hasMore = rows.length > boundedLimit;
      const items = rows.slice(0, boundedLimit);
      if (direction === 'previous' && cursor) items.reverse();
      return { items, hasMore };
    },

    getSavedPlaylist(userId, playlistId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getSavedPlaylist.get(userId, playlistId) as any) || null;
    },

    isPlaylistSaved(userId, playlistId) {
      return Boolean(stmts.getSavedPlaylist.get(userId, playlistId));
    },

    addLocalPlaylistItem(userId, playlistId, videoId, title, channelTitle, channelId) {
      const row = stmts.getLocalPlaylistNextPosition.get(userId, playlistId) as { pos?: number } | undefined;
      stmts.addLocalPlaylistItem.run(userId, playlistId, videoId, title || '', channelTitle || '', channelId || '', row?.pos || 1);
    },

    replaceLocalPlaylistItems(userId, playlistId, items) {
      const replace = db.transaction(() => {
        stmts.deleteLocalPlaylistItems.run(userId, playlistId);
        const seen = new Set<string>();
        for (const item of items) {
          if (!/^[A-Za-z0-9_-]{11}$/.test(item.videoId) || seen.has(item.videoId)) continue;
          seen.add(item.videoId);
          stmts.insertLocalPlaylistItemAtPosition.run(
            userId, playlistId, item.videoId, item.title || item.videoId,
            item.channelTitle || '', item.channelId || '', seen.size,
          );
        }
      });
      replace();
    },

    removeLocalPlaylistItem(userId, playlistId, videoId) {
      stmts.removeLocalPlaylistItem.run(userId, playlistId, videoId);
    },

    moveLocalPlaylistItem(userId, playlistId, videoId, direction) {
      const run = db.transaction(() => {
        const current = stmts.getLocalPlaylistItem.get(userId, playlistId, videoId) as { video_id: string; position: number } | undefined;
        if (!current) return;
        const adjacent = (direction === 'up'
          ? stmts.getAdjacentLocalPlaylistItemUp.get(userId, playlistId, current.position)
          : stmts.getAdjacentLocalPlaylistItemDown.get(userId, playlistId, current.position)) as { video_id: string; position: number } | undefined;
        if (!adjacent) return;
        stmts.setLocalPlaylistItemPosition.run(adjacent.position, userId, playlistId, current.video_id);
        stmts.setLocalPlaylistItemPosition.run(current.position, userId, playlistId, adjacent.video_id);
      });
      run();
    },

    getLocalPlaylistItems(userId, playlistId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return stmts.getLocalPlaylistItems.all(userId, playlistId) as any[];
    },

    getLocalPlaylistItemsPage(userId, playlistId, limit, offset) {
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 50));
      const boundedOffset = Math.max(0, Number(offset) || 0);
      const summary = stmts.getLocalPlaylistSummary.get(userId, playlistId, userId, playlistId) as { total: number };
      return {
        items: stmts.getLocalPlaylistItemsPage.all(userId, playlistId, boundedLimit, boundedOffset) as LocalPlaylistItem[],
        totalResults: Number(summary?.total || 0),
      };
    },

    getLocalPlaylistItemsCursorPage(userId, playlistId, limit, cursor, direction) {
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 50));
      let rows: LocalPlaylistItem[];
      if (!cursor) rows = stmts.getLocalPlaylistItemsCursorFirst.all(userId, playlistId, boundedLimit + 1) as LocalPlaylistItem[];
      else {
        const args = [
          userId, playlistId,
          cursor.position, cursor.position, cursor.createdAt,
          cursor.position, cursor.createdAt, cursor.videoId,
          boundedLimit + 1,
        ];
        rows = (direction === 'previous'
          ? stmts.getLocalPlaylistItemsCursorPrevious.all(...args)
          : stmts.getLocalPlaylistItemsCursorNext.all(...args)) as LocalPlaylistItem[];
      }
      const hasMore = rows.length > boundedLimit;
      const items = rows.slice(0, boundedLimit);
      if (direction === 'previous' && cursor) items.reverse();
      return { items, hasMore };
    },

    getLocalPlaylistSummary(userId, playlistId) {
      const row = stmts.getLocalPlaylistSummary.get(userId, playlistId, userId, playlistId) as { total: number; thumbnail_video_id: string };
      return { totalResults: Number(row?.total || 0), thumbnailVideoId: row?.thumbnail_video_id || '' };
    },
  } satisfies Partial<SyncDatabaseAPI>;
}
