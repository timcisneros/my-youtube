import type { DatabaseAPI, LocalPlaylistItem, SavedPlaylist } from '../../../types.js';
import type { WindowCountRow } from './pagination.js';
import { WATCH_LATER_PLAYLIST_ID } from '../../system-playlists.js';
import { query, withTransactionClient } from './connection.js';
import { pageFromWindowRows } from './pagination.js';

export const playlistQueries = {
  async savePlaylist(userId, playlistId, title, channelTitle, channelId, thumbnailVideoId, itemCountText, playlistType) {
    await query(
      `INSERT INTO saved_playlists (user_id, playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (user_id, playlist_id) DO UPDATE SET
         playlist_type = EXCLUDED.playlist_type,
         title = EXCLUDED.title,
         channel_title = EXCLUDED.channel_title,
         channel_id = EXCLUDED.channel_id,
         thumbnail_video_id = EXCLUDED.thumbnail_video_id,
         item_count_text = EXCLUDED.item_count_text,
         updated_at = NOW()`,
      [userId, playlistId, playlistType || 'youtube', title || '', channelTitle || '', channelId || '', thumbnailVideoId || '', itemCountText || '']
    );
  },

  async unsavePlaylist(userId, playlistId) {
    if (playlistId === WATCH_LATER_PLAYLIST_ID) return;
    await query('DELETE FROM saved_playlists WHERE user_id = $1 AND playlist_id = $2', [userId, playlistId]);
    await query('DELETE FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2', [userId, playlistId]);
  },

  async getSavedPlaylists(userId) {
    const { rows } = await query(
      'SELECT playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at FROM saved_playlists WHERE user_id = $1 ORDER BY updated_at DESC',
      [userId]
    );
    return rows;
  },

  async getSavedYoutubePlaylistIds(userId, limit) {
    const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const { rows } = await query(
      "SELECT playlist_id FROM saved_playlists WHERE user_id = $1 AND playlist_type = 'youtube' ORDER BY updated_at DESC LIMIT $2",
      [userId, boundedLimit],
    );
    return rows.map(row => row.playlist_id);
  },

  async getSavedPlaylistsPage(userId, limit, offset) {
    const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 40));
    const boundedOffset = Math.max(0, Number(offset) || 0);
    const { rows } = await query(
      `SELECT playlist_id, playlist_type, title, channel_title, channel_id,
         thumbnail_video_id, item_count_text, updated_at,
         (COUNT(*) OVER ())::int AS _total
       FROM saved_playlists WHERE user_id = $1 AND playlist_id != $2
       ORDER BY updated_at DESC, playlist_id LIMIT $3 OFFSET $4`,
      [userId, WATCH_LATER_PLAYLIST_ID, boundedLimit, boundedOffset],
    );
    return pageFromWindowRows<SavedPlaylist>(rows as Array<WindowCountRow<SavedPlaylist>>, boundedOffset, async () => {
      const result = await query(
        'SELECT COUNT(*)::int AS total FROM saved_playlists WHERE user_id = $1 AND playlist_id != $2',
        [userId, WATCH_LATER_PLAYLIST_ID],
      );
      return Number(result.rows[0]?.total || 0);
    });
  },

  async getSavedPlaylistsCursorPage(userId, limit, cursor, direction) {
    const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 40));
    const previous = direction === 'previous' && cursor !== null;
    const select = `SELECT playlist_id, playlist_type, title, channel_title, channel_id,
      thumbnail_video_id, item_count_text, updated_at FROM saved_playlists`;
    const { rows } = !cursor
      ? await query(`${select} WHERE user_id = $1 AND playlist_id != $2 ORDER BY updated_at DESC, playlist_id ASC LIMIT $3`,
        [userId, WATCH_LATER_PLAYLIST_ID, boundedLimit + 1])
      : await query(previous
        ? `${select} WHERE user_id = $1 AND playlist_id != $2
             AND (updated_at > $3 OR (updated_at = $3 AND playlist_id < $4))
           ORDER BY updated_at ASC, playlist_id DESC LIMIT $5`
        : `${select} WHERE user_id = $1 AND playlist_id != $2
             AND (updated_at < $3 OR (updated_at = $3 AND playlist_id > $4))
           ORDER BY updated_at DESC, playlist_id ASC LIMIT $5`,
      [userId, WATCH_LATER_PLAYLIST_ID, cursor.timestamp, cursor.id, boundedLimit + 1]);
    const hasMore = rows.length > boundedLimit;
    const items = rows.slice(0, boundedLimit);
    if (previous) items.reverse();
    return { items, hasMore };
  },

  async getSavedPlaylist(userId, playlistId) {
    const { rows } = await query(
      'SELECT playlist_id, playlist_type, title, channel_title, channel_id, thumbnail_video_id, item_count_text, updated_at FROM saved_playlists WHERE user_id = $1 AND playlist_id = $2',
      [userId, playlistId]
    );
    return rows[0] || null;
  },

  async isPlaylistSaved(userId, playlistId) {
    const { rows } = await query('SELECT 1 FROM saved_playlists WHERE user_id = $1 AND playlist_id = $2', [userId, playlistId]);
    return rows.length > 0;
  },

  async addLocalPlaylistItem(userId, playlistId, videoId, title, channelTitle, channelId) {
    await withTransactionClient(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1 || chr(31) || $2, 0))',
        [userId, playlistId],
      );
      const { rows } = await client.query(
        'SELECT COALESCE(MAX(position), 0) + 1 AS pos FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2',
        [userId, playlistId],
      );
      await client.query(
        `INSERT INTO local_playlist_items (user_id, playlist_id, video_id, title, channel_title, channel_id, position)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id, playlist_id, video_id) DO UPDATE SET
           title = EXCLUDED.title,
           channel_title = EXCLUDED.channel_title,
           channel_id = EXCLUDED.channel_id`,
        [userId, playlistId, videoId, title || '', channelTitle || '', channelId || '', rows[0]?.pos || 1],
      );
    });
  },

  async replaceLocalPlaylistItems(userId, playlistId, items) {
    const unique = [...new Map(items
      .filter(item => /^[A-Za-z0-9_-]{11}$/.test(item.videoId))
      .map(item => [item.videoId, item])).values()];
    await withTransactionClient(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1 || chr(31) || $2, 0))',
        [userId, playlistId],
      );
      await client.query(
        'DELETE FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2',
        [userId, playlistId],
      );
      if (unique.length > 0) {
        await client.query(
          `INSERT INTO local_playlist_items
             (user_id, playlist_id, video_id, title, channel_title, channel_id, position)
           SELECT $1, $2, input.video_id, input.title, input.channel_title, input.channel_id, input.position
           FROM UNNEST($3::text[], $4::text[], $5::text[], $6::text[], $7::integer[])
             AS input(video_id, title, channel_title, channel_id, position)`,
          [
            userId, playlistId,
            unique.map(item => item.videoId),
            unique.map(item => item.title || item.videoId),
            unique.map(item => item.channelTitle || ''),
            unique.map(item => item.channelId || ''),
            unique.map((_item, index) => index + 1),
          ],
        );
      }
    });
  },

  async removeLocalPlaylistItem(userId, playlistId, videoId) {
    await query('DELETE FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2 AND video_id = $3', [userId, playlistId, videoId]);
  },

  async moveLocalPlaylistItem(userId, playlistId, videoId, direction) {
    await withTransactionClient(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1 || chr(31) || $2, 0))',
        [userId, playlistId],
      );
      const { rows } = await client.query(
        'SELECT video_id, position FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2 AND video_id = $3',
        [userId, playlistId, videoId],
      );
      const current = rows[0];
      if (current) {
        const adjacentQuery = direction === 'up'
          ? 'SELECT video_id, position FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2 AND position < $3 ORDER BY position DESC LIMIT 1'
          : 'SELECT video_id, position FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2 AND position > $3 ORDER BY position ASC LIMIT 1';
        const adjacentRows = await client.query(adjacentQuery, [userId, playlistId, current.position]);
        const adjacent = adjacentRows.rows[0];
        if (adjacent) {
          await client.query(
            'UPDATE local_playlist_items SET position = $1 WHERE user_id = $2 AND playlist_id = $3 AND video_id = $4',
            [adjacent.position, userId, playlistId, current.video_id],
          );
          await client.query(
            'UPDATE local_playlist_items SET position = $1 WHERE user_id = $2 AND playlist_id = $3 AND video_id = $4',
            [current.position, userId, playlistId, adjacent.video_id],
          );
        }
      }
    });
  },

  async getLocalPlaylistItems(userId, playlistId) {
    const { rows } = await query(
      'SELECT playlist_id, video_id, title, channel_title, channel_id, position, created_at FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2 ORDER BY position ASC, created_at ASC',
      [userId, playlistId]
    );
    return rows;
  },

  async getLocalPlaylistItemsPage(userId, playlistId, limit, offset) {
    const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const boundedOffset = Math.max(0, Number(offset) || 0);
    const { rows } = await query(
      `SELECT playlist_id, video_id, title, channel_title, channel_id, position, created_at,
         (COUNT(*) OVER ())::int AS _total
       FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2
       ORDER BY position ASC, created_at ASC, video_id LIMIT $3 OFFSET $4`,
      [userId, playlistId, boundedLimit, boundedOffset],
    );
    return pageFromWindowRows<LocalPlaylistItem>(rows as Array<WindowCountRow<LocalPlaylistItem>>, boundedOffset, async () => {
      const result = await query(
        'SELECT COUNT(*)::int AS total FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2',
        [userId, playlistId],
      );
      return Number(result.rows[0]?.total || 0);
    });
  },

  async getLocalPlaylistItemsCursorPage(userId, playlistId, limit, cursor, direction) {
    const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const previous = direction === 'previous' && cursor !== null;
    const select = `SELECT playlist_id, video_id, title, channel_title, channel_id, position, created_at
      FROM local_playlist_items`;
    const { rows } = !cursor
      ? await query(`${select} WHERE user_id = $1 AND playlist_id = $2
          ORDER BY position ASC, created_at ASC, video_id ASC LIMIT $3`,
        [userId, playlistId, boundedLimit + 1])
      : await query(previous
        ? `${select} WHERE user_id = $1 AND playlist_id = $2 AND
             (position < $3 OR (position = $3 AND created_at < $4)
              OR (position = $3 AND created_at = $4 AND video_id < $5))
           ORDER BY position DESC, created_at DESC, video_id DESC LIMIT $6`
        : `${select} WHERE user_id = $1 AND playlist_id = $2 AND
             (position > $3 OR (position = $3 AND created_at > $4)
              OR (position = $3 AND created_at = $4 AND video_id > $5))
           ORDER BY position ASC, created_at ASC, video_id ASC LIMIT $6`,
      [userId, playlistId, cursor.position, cursor.createdAt, cursor.videoId, boundedLimit + 1]);
    const hasMore = rows.length > boundedLimit;
    const items = rows.slice(0, boundedLimit);
    if (previous) items.reverse();
    return { items, hasMore };
  },

  async getLocalPlaylistSummary(userId, playlistId) {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS total,
         COALESCE((ARRAY_AGG(video_id ORDER BY position ASC, created_at ASC))[1], '') AS thumbnail_video_id
       FROM local_playlist_items WHERE user_id = $1 AND playlist_id = $2`,
      [userId, playlistId],
    );
    return { totalResults: Number(rows[0]?.total || 0), thumbnailVideoId: rows[0]?.thumbnail_video_id || '' };
  },
} satisfies Partial<DatabaseAPI>;
