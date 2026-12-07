import type { Express } from 'express';
import { applicationDatabase as db } from '../lib/database-repositories.js';
import { normalizeExploreSessionId } from '../lib/explore-session.js';
import { incrementMetric } from '../lib/performance-metrics.js';
import { parsePlayedRanges, playedDuration, WATCH_COMPLETION_THRESHOLD } from '../lib/watch-progress.js';
import { persistWatchTime } from '../lib/watch-time-service.js';

function mountWatchTimeRoutes(app: Express) {
  // Watch time — save/restore position for continue watching
  app.post('/api/watch-time/:videoId', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Not logged in' });
    if (!db) return res.json({ ok: true });
    const { videoId } = req.params;
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });
    const { position, duration, revision } = req.body;
    if (typeof position !== 'number' || typeof duration !== 'number'
      || !Number.isFinite(position) || !Number.isFinite(duration)
      || position < 0 || duration < 0) return res.status(400).json({ error: 'Invalid data' });
    const playedRanges = parsePlayedRanges(req.body.playedRanges);
    if (req.body.playedRanges !== undefined && !playedRanges) return res.status(400).json({ error: 'Invalid played ranges' });
    const storedPosition = !playedRanges && duration > 0 && position >= duration * WATCH_COMPLETION_THRESHOLD ? 0 : position;
    const exploreSessionId = normalizeExploreSessionId(req.body.exploreSessionId);
    const { explorePlayedSeconds } = req.body;
    const legacyPlayedSeconds = Number.isFinite(explorePlayedSeconds) && explorePlayedSeconds > 0
      ? Math.min(duration, explorePlayedSeconds)
      : 0;
    const playedSeconds = playedRanges ? playedDuration(playedRanges, duration) : legacyPlayedSeconds;
    const exploreAttribution = exploreSessionId && playedSeconds > 0
      ? { sessionId: exploreSessionId, playedSeconds, completion: playedSeconds / duration }
      : undefined;
    const checkpoint = await persistWatchTime(
      db,
      req.session.userId,
      videoId,
      storedPosition,
      duration,
      { revision, serverClock: req.body.serverClock === true, playbackStartedAt: req.body.playbackStartedAt },
      exploreAttribution,
      playedRanges,
    );
    incrementMetric('watch_time_writes_total', { result: checkpoint.applied ? 'stored' : 'stale' });
    res.json({ ok: true, ...checkpoint });
  });

  app.post('/api/watch-times', async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: 'Not logged in' });
    if (!db) return res.json({});
    const { ids } = req.body;
    if (!Array.isArray(ids) || !ids.length) return res.json({});
    const videoIds = ids.slice(0, 50).filter(id => /^[A-Za-z0-9_-]{11}$/.test(id));
    if (!videoIds.length) return res.json({});
    const result = await db.getWatchTimes(req.session.userId, videoIds);
    res.json(result);
  });

  app.get('/api/watch-time/:videoId', async (req, res) => {
    if (!req.session.userId) return res.json({ position: 0 });
    if (!db) return res.json({ position: 0 });
    const { videoId } = req.params;
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return res.json({ position: 0 });
    const wt = await db.getWatchTime(req.session.userId, videoId);
    res.json({ position: wt ? wt.last_position : 0, duration: wt ? wt.duration : 0 });
  });
}

export { mountWatchTimeRoutes };
