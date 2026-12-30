import type { Express } from 'express';
import session from 'express-session';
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

  app.use(session({
    ...(sessionStore ? { store: sessionStore } : {}),
    ...(cloudflareTunnelProfile ? { name: '__Host-my-youtube-session', proxy: true } : {}),
    secret: runtimeConfig.session.secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 7 * 24 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: 'lax',
      secure: cloudflareTunnelProfile,
      path: '/',
    }
  }));
  // Never honor a cookie minted by the shared Enter screen.
  app.use((req, _res, next) => {
    if (req.session.userId === 'local') return req.session.regenerate(next);
    next();
  });
  app.use(bindCloudflareAccessSession());

  // Authenticated documents embed user-owned state. Browser and intermediary
  // caches must not retain those responses across an identity transition; the
  // service worker separately persists only sanitized, device-local offline
  // documents.
  app.use((req, res, next) => {
    const acceptsHtml = String(req.headers.accept || '').includes('text/html');
    if (req.session.userId && (req.method === 'GET' || req.method === 'HEAD') && acceptsHtml) {
      res.set('Cache-Control', 'private, no-store');
    }
    next();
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
