import type { DatabaseAPI, Subscription } from '../../../types.js';
import type { WindowCountRow } from './pagination.js';
import { normalizeThumbnail } from '../normalize-fields.js';
import { query, runInSavepoint, withTransactionClient } from './connection.js';
import { pageFromWindowRows } from './pagination.js';

function escapeLikePattern(value: unknown) {
  return String(value || '').replace(/[\\%_]/g, '\\$&').toLowerCase();
}

export const subscriptionQueries = {
  async upsertSubscriptions(userId, subs, { fullSync = false } = {}) {
    await withTransactionClient(async client => {
      if (subs.length > 0) {
        const normalized = subs.map(s => ({
          channelId: s.channelId,
          title: s.title || '',
          thumbnail: normalizeThumbnail(s.thumbnail),
          description: s.description || '',
        }));
        await client.query(
          `INSERT INTO subscriptions (user_id, channel_id, title, thumbnail, description, updated_at)
           SELECT $1, input.channel_id, input.title, input.thumbnail, input.description, NOW()
           FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[])
             AS input(channel_id, title, thumbnail, description)
           ON CONFLICT (user_id, channel_id) DO UPDATE SET
             title = EXCLUDED.title, thumbnail = EXCLUDED.thumbnail,
             description = EXCLUDED.description, updated_at = NOW()`,
          [
            userId,
            normalized.map(s => s.channelId),
            normalized.map(s => s.title),
            normalized.map(s => s.thumbnail),
            normalized.map(s => s.description),
          ]
        );
      }
      if (fullSync && subs.length > 0) {
        const keep = subs.map(s => s.channelId);
        await client.query(
          'DELETE FROM subscriptions WHERE user_id = $1 AND channel_id != ALL($2::text[])',
          [userId, keep]
        );
      }
    });
  },

  async getSubscriptions(userId) {
    const { rows } = await query(
      `SELECT s.channel_id AS "channelId", c.handle AS "channelHandle",
         s.title, s.thumbnail, s.description
       FROM subscriptions s LEFT JOIN channels c ON c.channel_id = s.channel_id
       WHERE s.user_id = $1 ORDER BY s.title COLLATE "C"`,
      [userId]
    );
    return rows;
  },

  async searchSubscriptions(userId, searchTerm, limit, offset) {
    const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const boundedOffset = Math.max(0, Number(offset) || 0);
    const pattern = `%${escapeLikePattern(String(searchTerm || '').toLowerCase())}%`;
    const { rows } = await query(
      `SELECT s.channel_id AS "channelId", c.handle AS "channelHandle",
         s.title, s.thumbnail, s.description,
         (COUNT(*) OVER ())::int AS _total
       FROM subscriptions s LEFT JOIN channels c ON c.channel_id = s.channel_id
       WHERE s.user_id = $1 AND lower(s.title) LIKE $2 ESCAPE E'\\\\'
       ORDER BY s.title COLLATE "C", s.channel_id LIMIT $3 OFFSET $4`,
      [userId, pattern, boundedLimit, boundedOffset]
    );
    return pageFromWindowRows<Subscription>(rows as Array<WindowCountRow<Subscription>>, boundedOffset, async () => {
      const result = await query(
        `SELECT COUNT(*)::int AS total FROM subscriptions
         WHERE user_id = $1 AND lower(title) LIKE $2 ESCAPE E'\\\\'`,
        [userId, pattern],
      );
      return Number(result.rows[0]?.total || 0);
    });
  },

  async getSubscriptionsCursorPage(userId, searchTerm, limit, cursor, direction) {
    const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const pattern = `%${escapeLikePattern(String(searchTerm || '').trim().slice(0, 200).toLowerCase())}%`;
    const reverse = direction === 'previous';
    const cursorPredicate = cursor
      ? reverse
        ? `AND (s.title COLLATE "C" < $4 COLLATE "C"
            OR (s.title COLLATE "C" = $4 COLLATE "C" AND s.channel_id < $5))`
        : `AND (s.title COLLATE "C" > $4 COLLATE "C"
            OR (s.title COLLATE "C" = $4 COLLATE "C" AND s.channel_id > $5))`
      : '';
    const order = reverse
      ? 'ORDER BY s.title COLLATE "C" DESC, s.channel_id DESC'
      : 'ORDER BY s.title COLLATE "C", s.channel_id';
    const params: Array<string | number> = [userId, pattern, boundedLimit + 1];
    if (cursor) params.push(cursor.title, cursor.channelId);
    const { rows } = await query(
      `SELECT s.channel_id AS "channelId", c.handle AS "channelHandle",
         s.title, s.thumbnail, s.description
       FROM subscriptions s LEFT JOIN channels c ON c.channel_id = s.channel_id
       WHERE s.user_id = $1 AND lower(s.title) LIKE $2 ESCAPE E'\\\\'
       ${cursorPredicate}
       ${order}
       LIMIT $3`,
      params,
    );
    const hasMore = rows.length > boundedLimit;
    if (hasMore) rows.pop();
    if (reverse) rows.reverse();
    return { items: rows, hasMore };
  },

  async deleteSubscription(userId, channelId) {
    await query('DELETE FROM subscriptions WHERE user_id = $1 AND channel_id = $2', [userId, channelId]);
  },

  async getRecentSubscriptionDates(userId, days) {
    const result = new Map<string, string>();
    const { rows } = await query(
      "SELECT channel_id, updated_at FROM subscriptions WHERE user_id = $1 AND updated_at > NOW() - INTERVAL '1 day' * $2",
      [userId, days]
    );
    for (const row of rows) result.set(row.channel_id, row.updated_at);
    return result;
  },

  async upsertChannel(channelId, title, thumbnail, channelHandle = '', description = '') {
    const normalizedDescription = String(description || '').slice(0, 20_000);
    await runInSavepoint(async () => {
      await query(
      `INSERT INTO channels (channel_id, title, thumbnail, handle, description, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (channel_id) DO UPDATE SET
         title = CASE WHEN EXCLUDED.title != '' THEN EXCLUDED.title ELSE channels.title END,
         thumbnail = CASE WHEN EXCLUDED.thumbnail != '' THEN EXCLUDED.thumbnail ELSE channels.thumbnail END,
         handle = CASE WHEN EXCLUDED.handle != '' THEN EXCLUDED.handle ELSE channels.handle END,
         description = CASE WHEN EXCLUDED.description != '' THEN EXCLUDED.description ELSE channels.description END,
         updated_at = NOW()`,
      [channelId, title || '', normalizeThumbnail(thumbnail), channelHandle || '', normalizedDescription]
      );
      if (normalizedDescription) {
        await query(
          `UPDATE subscriptions SET description = $1, updated_at = NOW()
           WHERE channel_id = $2 AND description IS DISTINCT FROM $1`,
          [normalizedDescription, channelId],
        );
      }
    });
  },

  async getChannel(channelId) {
    const { rows } = await query(
      `SELECT channel_id AS "channelId", handle AS "channelHandle", title, thumbnail, description
       FROM channels WHERE channel_id = $1`,
      [channelId]
    );
    return rows[0] || null;
  },

  async getSubByChannel(channelId) {
    const { rows } = await query(
      'SELECT channel_id AS "channelId", title, thumbnail FROM subscriptions WHERE channel_id = $1 LIMIT 1',
      [channelId]
    );
    return rows[0] || null;
  },
} satisfies Partial<DatabaseAPI>;
