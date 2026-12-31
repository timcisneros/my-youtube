import 'dotenv/config';

import compression from 'compression';
import express from 'express';
import { isCloudflareTunnelProfile, validateCloudflareTunnelEnvironment } from './lib/cloudflare-access.js';
import logger from './lib/logger.js';
import { sourcePath } from './lib/project-paths.js';
import { formatRelativeTime } from './lib/relative-time.js';
import { runtimeAssetUrl } from './lib/runtime-assets.js';
import { runtimeConfig } from './lib/runtime-config.js';
import { mountFixtureRoutes } from './lib/server/fixture-routes.js';
import { prepareServerDatabase, registerServerShutdown, startServerQueues } from './lib/server/lifecycle.js';
import { mountProductionRoutes } from './lib/server/production-routes.js';
import { mountStaticPublicAssets, mountVersionedPublicAssets } from './lib/server/public-assets.js';
import { mountInstallIcons } from './lib/server/install-icons.js';
import { mountRequestMiddleware } from './lib/server/request-middleware.js';
import { mountSessions } from './lib/server/sessions.js';
import { formatStatCount } from './lib/stat-count.js';
import { createStreamingHtmlMiddleware } from './lib/streaming-html.js';
import { attach } from './lib/ws-status.js';
import { mountHealthRoutes, serveMetrics } from './routes/health.js';
import { renderOffline } from './routes/offline.js';
import { receivePlayerTelemetry } from './routes/player-telemetry.js';
import { mountWatchTimeRoutes } from './routes/watch-time.js';

validateCloudflareTunnelEnvironment();
const app = express();
const cloudflareTunnelProfile = isCloudflareTunnelProfile();
const fixtureMode = runtimeConfig.environment.fixtureMode;

mountRequestMiddleware(app, fixtureMode);
app.set('view engine', 'ejs');
app.set('views', sourcePath('views'));
app.locals.runtimeAssetUrl = runtimeAssetUrl;
app.locals.formatStatCount = formatStatCount;
app.locals.formatRelativeTime = formatRelativeTime;
app.get('/favicon.ico', (_req, res) => res.status(204).end());
app.get('/metrics', serveMetrics);

// Media routes skip compression, JSON parsing, and session storage.
const { default: streamRouter } = await import('./routes/stream/index.js');
// Download management needs a session as well as the media token. Keep
// per-segment traffic outside session middleware.
const libraryStreamPath = /^\/[^/]+\/(?:cache|offline-bundle)\/?$/i;
app.use('/api/stream', (req, res, next) => {
  if (libraryStreamPath.test(req.path)) return next();
  return streamRouter(req, res, next);
});
const { default: shareMediaRouter } = await import('./routes/share-media.js');
app.use('/share', shareMediaRouter);

mountVersionedPublicAssets(app);
app.use(compression({
  level: 6,
  threshold: 1024,
  filter: (req, res) => {
    if (req.path.includes('/api/stream/')) return false;
    return compression.filter(req, res);
  }
}));
app.use(express.json());
app.post('/api/player-events', receivePlayerTelemetry);
mountStaticPublicAssets(app);
mountInstallIcons(app);

const sessions = await mountSessions(app, fixtureMode, cloudflareTunnelProfile);
app.use('/api/stream', (req, res, next) => {
  if (!libraryStreamPath.test(req.path)) return next();
  return streamRouter(req, res, next);
});
app.use(createStreamingHtmlMiddleware());
app.get('/offline', renderOffline);
await prepareServerDatabase(fixtureMode);
if (fixtureMode) mountFixtureRoutes(app);
else await mountProductionRoutes(app);

await startServerQueues();
mountWatchTimeRoutes(app);
mountHealthRoutes(app, sessions.backend);

const port = runtimeConfig.http.port;
const bindAddress = runtimeConfig.http.bindAddress
  || (cloudflareTunnelProfile ? '127.0.0.1' : '0.0.0.0');
const server = app.listen(port, bindAddress, () => logger.info('my-youtube running', {
  port,
  bindAddress,
  deploymentProfile: cloudflareTunnelProfile ? 'cloudflare-tunnel' : 'default',
}));
await attach(server);
registerServerShutdown(server, sessions.close);
