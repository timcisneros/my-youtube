import type { DatabaseAPI } from '../../../types.js';
import { personalTables } from '../accounts.js';
import { query, withTransactionClient } from './connection.js';

export const accountQueries = {
  async getAccount(username) {
    return (await query('SELECT * FROM accounts WHERE username = $1', [username])).rows[0] || null;
  },
  async getAccountSession(userId) {
    return (await query('SELECT username, version FROM accounts WHERE user_id = $1', [userId])).rows[0] || null;
  },
  async createAccount(account) {
    return (await query(`INSERT INTO accounts(user_id, username, password_hash, recovery_hash)
      VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [account.user_id, account.username, account.password_hash, account.recovery_hash])).rowCount === 1;
  },
  async updateAccount(account) {
    try {
      return (await query(`UPDATE accounts SET username = $1, password_hash = $2, recovery_hash = $3,
        version = version + 1 WHERE user_id = $4 AND version = $5`,
      [account.username, account.password_hash, account.recovery_hash, account.user_id, account.version])).rowCount === 1;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') return false;
      throw error;
    }
  },
  async deleteAccount(userId, version) {
    return withTransactionClient(async client => {
      if (!(await client.query('DELETE FROM accounts WHERE user_id = $1 AND version = $2', [userId, version])).rowCount) return false;
      for (const table of personalTables) await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
      return true;
    });
  },
  async saveDownloadOwner(userId, videoId) {
    await query(`INSERT INTO download_owners(user_id, video_id)
      SELECT $1, video_id FROM downloads WHERE video_id = $2 ON CONFLICT DO NOTHING`, [userId, videoId]);
  },
  async removeDownloadOwner(userId, videoId) {
    return withTransactionClient(async client => {
      await client.query('SELECT 1 FROM downloads WHERE video_id = $1 FOR UPDATE', [videoId]);
      const result = await client.query('DELETE FROM download_owners WHERE user_id = $1 AND video_id = $2', [userId, videoId]);
      if (!result.rowCount) return 'missing' as const;
      if ((await client.query('SELECT 1 FROM download_owners WHERE video_id = $1 LIMIT 1', [videoId])).rowCount) return 'shared' as const;
      await client.query('DELETE FROM downloads WHERE video_id = $1', [videoId]);
      return 'last' as const;
    });
  },
} satisfies Partial<DatabaseAPI>;
