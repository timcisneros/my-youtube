import type { Request } from 'express';
import { playbackDatabase } from '../lib/database-repositories.js';
import { predictionCandidates, selectPrediction } from '../lib/playback-prediction.js';
import { requestAdmission } from '../lib/request-admission.js';
import { incrementMetric } from '../lib/performance-metrics.js';
import { preparationIdle, prepareFeedVideo } from './stream/mpd.js';
import { mpdCache } from './stream/shared.js';

type Card = { videoId: string; channelId?: string };

// Only call from an authenticated feed, after all visibility filters have
// run. Navigation links explicitly opt in. Ignore background refreshes,
// speculative browser fetches, and embeds.
export function feedNavigation(get: (name: string) => string | undefined) {
  if (/^on$/i.test(get('Save-Data') || '') || /^(slow-2g|2g|3g)$/i.test(get('ECT') || '')
    || get('Sec-Purpose') || get('Purpose')) return false;
  const site = get('Sec-Fetch-Site');
  return (site === 'same-origin' || site === 'none')
    && (get('Sec-Fetch-Dest') === 'document' || get('X-Playback-Feed') === 'visible');
}

export function prepareVisibleFeed(req: Request, videos: Card[], statuses: Record<string, string>) {
  if (!statuses || !videos?.length || !req.session?.userId || !feedNavigation(name => req.get(name)) || !preparationIdle()) return;
  const cards = predictionCandidates(videos.slice(0, 4).filter(v =>
    statuses[v.videoId] === 'not_live' || statuses[v.videoId] === 'was_live'));
  if (!cards.length) return;
  const { sessionID, ip, app } = req;
  const userId = req.session.userId;
  const started = performance.now();
  // Share the viewport's ranking and extraction budgets. A slow ranking
  // must never displace the card the viewer has since pressed.
  async function start() {
    if (!await requestAdmission.consume('prediction', sessionID, 3, 0.25)) return;
    const cached = (id: string) => mpdCache.get(id)?.expires > Date.now();
    const id = await selectPrediction(playbackDatabase, userId, cards, cached);
    if (!id || cached(id) || !preparationIdle() || performance.now() - started > 750 || req.aborted) return;
    const admit = () => app.extractionRateCheck?.(ip, id, true) ?? Promise.resolve(false);
    const result = await prepareFeedVideo(id, admit, 'ranked', undefined, sessionID);
    incrementMetric('playback_feed_navigation_total', { state: result.state });
  }
  void start().catch(() => incrementMetric('playback_feed_navigation_total', { state: 'error' }));
}
