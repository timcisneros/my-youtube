import type { DatabaseAPI } from '../../../types.js';
import { normalizeTag } from '../normalize-fields.js';
import { query } from './connection.js';

export const tagQueries = {
  async addTag(userId, videoId, rawTag) {
    const tag = normalizeTag(rawTag);
    if (!tag) return { ok: false, error: 'Invalid tag' };
    const { rows: existing } = await query(
      'SELECT tag FROM tags WHERE user_id = $1 AND video_id = $2',
      [userId, videoId]
    );
    if (existing.length >= 20) return { ok: false, error: 'Max 20 tags per video' };
    await query(
      'INSERT INTO tags (user_id, video_id, tag) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [userId, videoId, tag]
    );
    return { ok: true, tag };
  },

  async removeTag(userId, videoId, rawTag) {
    const tag = normalizeTag(rawTag);
    if (!tag) return { ok: false, error: 'Invalid tag' };
    await query(
      'DELETE FROM tags WHERE user_id = $1 AND video_id = $2 AND tag = $3',
      [userId, videoId, tag]
    );
    return { ok: true };
  },

  async getTags(userId, videoId) {
    const { rows } = await query(
      'SELECT tag FROM tags WHERE user_id = $1 AND video_id = $2 ORDER BY created_at',
      [userId, videoId]
    );
    return rows.map(r => r.tag);
  },

  async getAllTaggedVideoIds(userId) {
    const { rows } = await query(
      'SELECT DISTINCT video_id FROM tags WHERE user_id = $1',
      [userId]
    );
    return rows.map(r => r.video_id);
  },
} satisfies Partial<DatabaseAPI>;
