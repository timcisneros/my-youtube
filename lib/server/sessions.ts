import type { Express } from 'express';
import session from 'express-session';
import { accountDatabase as db } from '../database-repositories.js';
import fs from 'node:fs';
import path from 'node:path';
import { getRedisClient, initRedis } from '../cache.js';
import { bindCloudflareAccessSession } from '../cloudflare-access.js';
import { incrementMetric, setMetricGauge } from '../performance-metrics.js';
import { projectPath } from '../project-paths.js';
import { runtimeConfig } from '../runtime-config.js';

type SessionBackend = 'memory' | 'redis' | 'sqlite';

async function mountSessions(app: Express, fixtureMode: boolean, cloudflareTunnelProfile: boolean) {
  const dataDir = projectPath('data');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

  // Session store — Redis when REDIS_URL is set, SQLite otherwise. Player fixture
  // mode uses the default in-memory session store so tests remain process-isolated.
  let sessionStore: session.Store | undefined;
  let sqliteSessionDatabase: { close(): Promise<void> } | null = null;
  let backend: SessionBackend = 'memory';
  const sharedRedisReady = !fixtureMode && (runtimeConfig.redis.coordinationUrl || runtimeConfig.redis.cacheUrl)
    ? await initRedis()
    : false;
  const sessionRedis = sharedRedisReady ? getRedisClient() : null;
  if (sessionRedis) {
    try {
      const { createRedisSessionStore } = await import('../redis-session-store.js');
      sessionStore = createRedisSessionStore(sessionRedis);
      backend = 'redis';
      setMetricGauge('session_store_ready', 1, { backend: 'redis' });
      console.log('[session] Using Redis store');
    } catch (err: unknown) {
      incrementMetric('session_store_fallbacks_total', { from: 'redis', to: 'sqlite' });
      console.warn('[session] Redis store failed, falling back to SQLite:', (err as Error).message);
    }
  }
  if (!fixtureMode && !sessionStore) {
    const clusteredWorkers = runtimeConfig.cluster.workerCount;
    if (clusteredWorkers > 1 && !runtimeConfig.session.allowClusteredSqlite) {
      throw new Error(
        'Redis session storage is required when CLUSTER_WORKER_COUNT > 1. ' +
        'Restore REDIS_URL or explicitly set ALLOW_CLUSTERED_SQLITE_SESSIONS=1 for a non-production override.',
      );
    }
    const { SQLiteWorkerSessionStore } = await import('../sqlite-session-store.js');
    const sessionDb = new SQLiteWorkerSessionStore(path.join(dataDir, 'sessions.db'));
    await sessionDb.ready;
    sqliteSessionDatabase = sessionDb;
    sessionStore = sessionDb;
    backend = 'sqlite';
    setMetricGauge('session_store_ready', 1, { backend: 'sqlite' });
  }

  const secure = cloudflareTunnelProfile || runtimeConfig.environment.production;
  app.use(session({
    ...(sessionStore ? { store: sessionStore } : {}),
    ...(secure ? { name: '__Host-my-youtube-session' } : {}),
    secret: runtimeConfig.session.secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 7 * 24 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
    }
  }));
  app.use(bindCloudflareAccessSession());
  app.use(async (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const expected = runtimeConfig.http.publicBaseUrl?.replace(/\/$/, '') || req.protocol + '://' + req.get('host');
      const origin = req.get('Origin');
      const context = req.get('Sec-Fetch-Site');
      if ((origin && origin !== expected) || (context && context !== 'same-origin' && context !== 'none')) {
        return res.status(403).send('This action requires the same site.');
      }
    }
    res.locals.externalAuth = cloudflareTunnelProfile;
    const { userId, accountVersion } = req.session;
    if (!userId || fixtureMode) return next();
    res.set('Cache-Control', 'private, no-store');
    if (cloudflareTunnelProfile) {
      if (req.cloudflareAccess) return next();
      return req.session.regenerate(next);
    }
    const account = await db.getAccountSession(userId);
    if (account && account.version === accountVersion) {
      res.locals.accountName = account.username;
      return next();
    }
    if (userId.startsWith('guest:') && !accountVersion && !account) return next();
    // Old shared cookies, deleted accounts and superseded sessions fail closed.
    return req.session.regenerate(next);
  });
  return {
    backend,
    async close() {
      await sqliteSessionDatabase?.close();
      sqliteSessionDatabase = null;
    },
  };
}

export { mountSessions, type SessionBackend };
