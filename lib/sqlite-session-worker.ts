import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';

if (!parentPort) throw new Error('SQLite session worker requires a parent port');

const database = new Database(String(workerData.databasePath));
database.pragma('journal_mode = WAL');
const existingSessionColumns = database.prepare("SELECT name FROM pragma_table_info('sessions')")
  .all() as Array<{ name: string }>;
if (existingSessionColumns.length > 0
  && !existingSessionColumns.some(column => column.name === 'expires_at')) {
  const legacyNames = new Set(existingSessionColumns.map(column => column.name));
  if (!legacyNames.has('sid') || !legacyNames.has('sess') || !legacyNames.has('expire')) {
    throw new Error('Unsupported legacy SQLite session schema');
  }
  database.transaction(() => {
    database.exec(`
      ALTER TABLE sessions RENAME TO sessions_legacy_v1;
      CREATE TABLE sessions (
        sid TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    const legacyRows = database.prepare('SELECT sid, expire, sess FROM sessions_legacy_v1').all() as Array<{
      sid: string;
      expire: string | number;
      sess: string;
    }>;
    const insert = database.prepare('INSERT INTO sessions(sid, expires_at, data) VALUES (?, ?, ?)');
    for (const row of legacyRows) {
      const numericExpiry = typeof row.expire === 'number' ? row.expire : new Date(row.expire).getTime();
      if (Number.isFinite(numericExpiry)) insert.run(row.sid, numericExpiry, row.sess);
    }
    database.exec('DROP TABLE sessions_legacy_v1');
  })();
}
database.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
`);

const statements = {
  get: database.prepare('SELECT data FROM sessions WHERE sid = ? AND expires_at > ?'),
  set: database.prepare(`INSERT INTO sessions(sid, expires_at, data) VALUES (?, ?, ?)
    ON CONFLICT(sid) DO UPDATE SET expires_at = excluded.expires_at, data = excluded.data`),
  destroy: database.prepare('DELETE FROM sessions WHERE sid = ?'),
  clear: database.prepare('DELETE FROM sessions'),
  expired: database.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
  length: database.prepare('SELECT COUNT(*) AS count FROM sessions WHERE expires_at > ?'),
  all: database.prepare('SELECT data FROM sessions WHERE expires_at > ?'),
};

function sessionExpiry(value: Record<string, unknown>) {
  const cookie = value.cookie as { expires?: string | Date; maxAge?: number } | undefined;
  if (cookie?.expires) {
    const expires = new Date(cookie.expires).getTime();
    if (Number.isFinite(expires)) return expires;
  }
  const maxAge = Number(cookie?.maxAge);
  return Date.now() + (Number.isFinite(maxAge) && maxAge > 0 ? maxAge : 24 * 60 * 60_000);
}

function run(method: string, args: unknown[]) {
  const now = Date.now();
  switch (method) {
    case 'get': {
      const row = statements.get.get(String(args[0]), now) as { data?: string } | undefined;
      return row?.data ? JSON.parse(row.data) : null;
    }
    case 'set':
    case 'touch': {
      const sid = String(args[0]);
      const value = args[1] as Record<string, unknown>;
      statements.set.run(sid, sessionExpiry(value), JSON.stringify(value));
      return true;
    }
    case 'destroy':
      statements.destroy.run(String(args[0]));
      return true;
    case 'clear':
      statements.clear.run();
      return true;
    case 'length':
      return Number((statements.length.get(now) as { count?: number })?.count || 0);
    case 'all':
      return (statements.all.all(now) as Array<{ data: string }>).map(row => JSON.parse(row.data));
    case 'prune':
      return statements.expired.run(now).changes;
    case 'close':
      database.close();
      return true;
    default:
      throw new Error(`Unknown session database operation: ${method}`);
  }
}

let operationChain = Promise.resolve();
parentPort.postMessage({ ready: true });
parentPort.on('message', (request: { id: number; method: string; args: unknown[] }) => {
  operationChain = operationChain.then(async () => {
    try {
      parentPort!.postMessage({ id: request.id, result: run(request.method, request.args) });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      parentPort!.postMessage({
        id: request.id,
        error: { message: failure.message, name: failure.name, stack: failure.stack },
      });
    }
  });
});
