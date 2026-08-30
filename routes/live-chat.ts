import { operationalEnvironment } from '../lib/runtime-config.js';
import { Router } from 'express';
import { ensureAuth } from '../auth.js';
import { isTransientUpstreamError } from '../lib/bounded-fetch.js';
import { subscribeLiveChat } from '../lib/live-chat-broker.js';
import { openEventStream } from '../lib/sse.js';
import { getLiveChatPage } from '../youtube/live-chat.js';

const router = Router();
const LIVE_CHAT_STREAM_MAX_AGE_MS = Math.max(60_000,
  Number(operationalEnvironment.LIVE_CHAT_STREAM_MAX_AGE_MS) || 5 * 60_000);

router.get('/:videoId/stream', ensureAuth, async (req, res) => {
  const videoId = req.params.videoId;
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: 'Invalid video ID' });
  }
  const stream = openEventStream(req, res, LIVE_CHAT_STREAM_MAX_AGE_MS);
  if (!stream) return;
  try {
    const unsubscribe = await subscribeLiveChat(videoId, page => {
      if (stream.closed) return;
      stream.send('page', page);
      if (page.status === 'ended') stream.close();
    });
    stream.addCleanup(unsubscribe);
  } catch {
    if (!stream.closed) {
      stream.send('failed');
      stream.close();
    }
  }
});

router.get('/:videoId', ensureAuth, async (req, res) => {
  const videoId = req.params.videoId;
  const continuation = typeof req.query.continuation === 'string' ? req.query.continuation : '';
  const mode = req.query.mode === 'replay' ? 'replay' : 'live';
  const offsetMs = Math.max(0, Math.min(7 * 24 * 60 * 60_000, Number(req.query.offsetMs) || 0));
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: 'Invalid video ID' });
  }
  if (continuation.length > 4_096) {
    return res.status(400).json({ error: 'Invalid live chat continuation' });
  }

  try {
    const page = await getLiveChatPage({ videoId, continuation, mode, offsetMs });
    res.set('Cache-Control', 'private, no-store');
    return res.json(page);
  } catch (error) {
    const temporary = isTransientUpstreamError(error);
    if (temporary) res.set('Retry-After', '2');
    console.error('Live chat error:', error instanceof Error ? error.message : error);
    return res.status(temporary ? 503 : 502).json({
      error: temporary ? 'temporarily_unavailable' : 'unavailable',
    });
  }
});

export default router;
