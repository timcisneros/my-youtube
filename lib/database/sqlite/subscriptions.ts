import type { SyncDatabaseAPI, Subscription } from '../../../types.js';
import type { SqliteConnection } from './connection.js';
import { normalizeThumbnail } from '../normalize-fields.js';

export function createSubscriptionQueries({ db, stmts }: SqliteConnection) {
  function subscriptionFtsQuery(raw: string) {
    const terms = String(raw || '').normalize('NFKC').match(/[\p{L}\p{N}_]+/gu) || [];
    return terms.slice(0, 12).map(term => `"${term.replace(/"/g, '""')}"*`).join(' AND ');
  }

  return {
    upsertSubscriptions(userId, subs, { fullSync = false } = {}) {
      const run = db.transaction(() => {
        for (const s of subs) {
          stmts.upsertSub.run(userId, s.channelId, s.title || '', normalizeThumbnail(s.thumbnail), s.description || '');
        }
        // When fullSync is true, remove subscriptions not in the fresh list
        if (fullSync && subs.length > 0) {
          const keep = new Set(subs.map(s => s.channelId));
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
          const existing: any[] = stmts.getSubs.all(userId);
          for (const row of existing) {
            if (!keep.has(row.channelId)) {
              stmts.deleteSub.run(userId, row.channelId);
            }
          }
        }
      });
      run();
    },

    getSubscriptions(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return stmts.getSubs.all(userId) as any[];
    },

    searchSubscriptions(userId, query, limit, offset) {
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 20));
      const boundedOffset = Math.max(0, Number(offset) || 0);
      const totalResults = Number(
        (stmts.countSearchSubs.get(userId, query) as { total: number }).total || 0
      );
      const items = stmts.searchSubs.all(
        userId, query, boundedLimit, boundedOffset
      ) as Subscription[];
      return { items, totalResults };
    },

    getSubscriptionsCursorPage(userId, query, limit, cursor, direction) {
      const boundedLimit = Math.min(100, Math.max(1, Number(limit) || 20));
      const requestedLimit = boundedLimit + 1;
      const normalizedQuery = String(query || '').trim().slice(0, 200);
      const ftsQuery = subscriptionFtsQuery(normalizedQuery);
      let rows: Subscription[];
      if (normalizedQuery && !ftsQuery) return { items: [], hasMore: false };
      if (ftsQuery) {
        if (!cursor) rows = stmts.subscriptionSearchCursorFirst.all(ftsQuery, userId, requestedLimit) as Subscription[];
        else if (direction === 'previous') {
          rows = stmts.subscriptionSearchCursorPrevious.all(
            ftsQuery, userId, cursor.title, cursor.title, cursor.channelId, requestedLimit,
          ) as Subscription[];
        } else {
          rows = stmts.subscriptionSearchCursorNext.all(
            ftsQuery, userId, cursor.title, cursor.title, cursor.channelId, requestedLimit,
          ) as Subscription[];
        }
      } else if (!cursor) {
        rows = stmts.subscriptionsCursorFirst.all(userId, requestedLimit) as Subscription[];
      } else if (direction === 'previous') {
        rows = stmts.subscriptionsCursorPrevious.all(
          userId, cursor.title, cursor.title, cursor.channelId, requestedLimit,
        ) as Subscription[];
      } else {
        rows = stmts.subscriptionsCursorNext.all(
          userId, cursor.title, cursor.title, cursor.channelId, requestedLimit,
        ) as Subscription[];
      }
      const hasMore = rows.length > boundedLimit;
      if (hasMore) rows.pop();
      if (direction === 'previous') rows.reverse();
      return { items: rows, hasMore };
    },

    deleteSubscription(userId, channelId) {
      stmts.deleteSub.run(userId, channelId);
    },

    getRecentSubscriptionDates(userId, days) {
      const result = new Map<string, string>();
      const rows = db.prepare(`SELECT channel_id, updated_at FROM subscriptions
      WHERE user_id = ? AND updated_at > datetime('now', '-' || ? || ' days')`).all(userId, days) as Array<{
          channel_id: string;
          updated_at: string;
        }>;
      for (const row of rows) result.set(row.channel_id, row.updated_at);
      return result;
    },

    upsertChannel(channelId, title, thumbnail, channelHandle = '', description = '') {
      const normalizedDescription = String(description || '').slice(0, 20_000);
      stmts.upsertChannel.run(
        channelId,
        title || '',
        normalizeThumbnail(thumbnail),
        channelHandle || '',
        normalizedDescription,
      );
      if (normalizedDescription) {
        stmts.updateSubscriptionChannelDescription.run(
          normalizedDescription,
          channelId,
          normalizedDescription,
          normalizedDescription,
        );
      }
    },

    getChannel(channelId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getChannel.get(channelId) as any) || null;
    },

    getSubByChannel(channelId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getSubByChannel.get(channelId) as any) || null;
    },
  } satisfies Partial<SyncDatabaseAPI>;
}
