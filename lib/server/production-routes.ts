import type { Express } from 'express';
import { playbackWorker } from '../playback-worker.js';

async function mountProductionRoutes(app: Express) {
  const [
    { default: authRouter },
    { default: todayRouter },
    { default: activityRouter },
    { default: subscriptionsRouter },
    { default: channelRouter, channelHandleRouter },
    { default: embedRouter, oembedRoute, publicWatchRoute },
    { default: playerRouter, redirectPathVideoId },
    { default: playlistRouter },
    { default: tagsRouter },
    { default: commentsRouter },
    { default: liveChatRouter },
    { default: subscriptionsApiRouter },
    { default: cookiesRouter },
    { default: downloadsRouter },
    { default: exploreRouter },
    { default: dismissalsRouter },
    { default: boostsRouter },
    { default: mutesRouter },
    { default: exploreEventsRouter },
    { default: legacyQueueRouter },
    { default: ratingsRouter },
    { default: topicFiltersRouter },
    { default: eventsRouter },
    { default: sponsorBlockRouter },
  ] = await Promise.all([
    import('../../routes/accounts.js'),
    import('../../routes/today.js'),
    import('../../routes/activity.js'),
    import('../../routes/subscriptions.js'),
    import('../../routes/channel.js'),
    import('../../routes/embed.js'),
    import('../../routes/player.js'),
    import('../../routes/playlists.js'),
    import('../../routes/tags.js'),
    import('../../routes/comments.js'),
    import('../../routes/live-chat.js'),
    import('../../routes/subscriptions-api.js'),
    import('../../routes/cookies.js'),
    import('../../routes/downloads.js'),
    import('../../routes/explore.js'),
    import('../../routes/dismissals.js'),
    import('../../routes/boosts.js'),
    import('../../routes/mutes.js'),
    import('../../routes/explore-events.js'),
    import('../../routes/queue.js'),
    import('../../routes/ratings.js'),
    import('../../routes/topic-filters.js'),
    import('../../routes/events.js'),
    import('../../routes/sponsorblock.js'),
  ]);

  // Mount route modules
  if (playbackWorker) {
    app.get(['/', '/explore', '/activity', '/channel/:id', '/playlist', '/playlists', '/subscriptions'],
      (req, _res, next) => {
        if (req.session?.userId && req.get('Save-Data') !== 'on') {
          void playbackWorker.warmForBrowsing(true).catch(() => {});
        }
        next();
      });
  }
  app.use('/downloads', downloadsRouter);
  app.use('/auth', authRouter);
  app.use('/', todayRouter);
  app.use('/activity', activityRouter);
  app.use('/explore', exploreRouter);
  app.use('/subscriptions', subscriptionsRouter);
  app.use('/', channelHandleRouter);
  app.get('/watch', publicWatchRoute);
  app.get('/oembed', oembedRoute);
  app.use('/embed', embedRouter);
  app.use('/channel', channelRouter);
  app.use('/watch', playerRouter);
  // YouTube /live/:videoId share links → /watch?v=videoId
  app.get('/live/:videoId', redirectPathVideoId);
  app.use('/playlist', playlistRouter);
  app.use('/playlists', playlistRouter);
  app.use('/api/tags', tagsRouter);
  app.use('/api/comments', commentsRouter);
  app.use('/api/live-chat', liveChatRouter);
  app.use('/api/subscriptions', subscriptionsApiRouter);
  app.use('/api/cookies', cookiesRouter);
  app.use('/api/dismissals', dismissalsRouter);
  app.use('/api/boosts', boostsRouter);
  app.use('/api/mutes', mutesRouter);
  app.use('/api/explore-events', exploreEventsRouter);
  app.use('/api/ratings', ratingsRouter);
  app.use('/api/topic-filters', topicFiltersRouter);
  app.use('/api/events', eventsRouter);
  app.use('/api/sponsorblock', sponsorBlockRouter);
  app.use('/queue', legacyQueueRouter);
}

export { mountProductionRoutes };
