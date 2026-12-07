import type { SyncDatabaseAPI } from '../../../types.js';
import type { SqliteConnection } from './connection.js';
import { normalizeTag } from '../normalize-fields.js';

export function createTagQueries({ stmts }: SqliteConnection) {
  return {
    addTag(userId, videoId, rawTag) {
      const tag = normalizeTag(rawTag);
      if (!tag) return { ok: false, error: 'Invalid tag' };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      const existing = stmts.getForVideo.all(userId, videoId) as any[];
      if (existing.length >= 20) return { ok: false, error: 'Max 20 tags per video' };
      stmts.add.run(userId, videoId, tag);
      return { ok: true, tag };
    },

    removeTag(userId, videoId, rawTag) {
      const tag = normalizeTag(rawTag);
      if (!tag) return { ok: false, error: 'Invalid tag' };
      stmts.remove.run(userId, videoId, tag);
      return { ok: true };
    },

    getTags(userId, videoId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getForVideo.all(userId, videoId) as any[]).map((r: any) => r.tag);
    },

    getAllTaggedVideoIds(userId) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- better-sqlite3 returns unknown
      return (stmts.getAllTaggedVideoIds.all(userId) as any[]).map((r: any) => r.video_id);
    },
  } satisfies Partial<SyncDatabaseAPI>;
}
