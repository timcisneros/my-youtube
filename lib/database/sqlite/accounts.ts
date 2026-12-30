import type { Account, SyncDatabaseAPI } from '../../../types.js';
import type { SqliteConnection } from './connection.js';
import { personalTables } from '../accounts.js';

export function createAccountQueries({ db }: SqliteConnection) {
  return {
    getAccount(username) {
      return db.prepare('SELECT * FROM accounts WHERE username = ?').get(username) as Account || null;
    },
    getAccountSession(userId) {
      return db.prepare('SELECT username, version FROM accounts WHERE user_id = ?')
        .get(userId) as Pick<Account, 'username' | 'version'> || null;
    },
    createAccount(account) {
      return db.prepare(`INSERT INTO accounts(user_id, username, password_hash, recovery_hash)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`)
        .run(account.user_id, account.username, account.password_hash, account.recovery_hash).changes === 1;
    },
    updateAccount(account) {
      return db.prepare(`UPDATE OR IGNORE accounts SET username = ?, password_hash = ?, recovery_hash = ?,
        version = version + 1 WHERE user_id = ? AND version = ?`)
        .run(account.username, account.password_hash, account.recovery_hash, account.user_id, account.version).changes === 1;
    },
    deleteAccount(userId, version) {
      return db.transaction(() => {
        if (!db.prepare('DELETE FROM accounts WHERE user_id = ? AND version = ?').run(userId, version).changes) return false;
        for (const table of personalTables) db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
        return true;
      }).immediate();
    },
    saveDownloadOwner(userId, videoId) {
      db.prepare(`INSERT OR IGNORE INTO download_owners(user_id, video_id)
        SELECT ?, video_id FROM downloads WHERE video_id = ?`).run(userId, videoId);
    },
    removeDownloadOwner(userId, videoId) {
      return db.transaction(() => {
        const result = db.prepare('DELETE FROM download_owners WHERE user_id = ? AND video_id = ?').run(userId, videoId);
        if (!result.changes) return 'missing' as const;
        if (db.prepare('SELECT 1 FROM download_owners WHERE video_id = ?').get(videoId)) return 'shared' as const;
        db.prepare('DELETE FROM downloads WHERE video_id = ?').run(videoId);
        return 'last' as const;
      }).immediate();
    },
  } satisfies Partial<SyncDatabaseAPI>;
}
