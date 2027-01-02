import type { playbackDatabase } from './database-repositories.js';
import { incrementMetric, observeMetric } from './performance-metrics.js';
import { VIDEO_ID_PATTERN } from './playback-queue.js';

export const predictionSources = ['ranked', 'feed', 'queue', 'touch'] as const;
export type PredictionSource = typeof predictionSources[number];
type Candidate = { videoId: string; channelId: string };

export function predictionCandidates(input: unknown): Candidate[] {
  if (!Array.isArray(input) || input.length > 8) return [];
  const cards = new Map<string, Candidate>();
  for (const item of input) {
    const id = item?.videoId;
    if (typeof id !== 'string' || !VIDEO_ID_PATTERN.test(id)) return [];
    const channel = item.channelId;
    cards.set(id, {
      videoId: id,
      channelId: typeof channel === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(channel) ? channel : '',
    });
  }
  return [...cards.values()];
}

// Only score cards near this viewport. The feed order and the user's history
// are read-only. Prefer an explicit intent to resume over channel affinity.
export async function selectPrediction(db: typeof playbackDatabase, userId: string, cards: Candidate[],
  prepared: (id: string) => boolean = () => false) {
  const ids = cards.map(card => card.videoId);
  const [meta, progress, history] = await Promise.all([
    db.getThumbnailMetadata(ids), db.getWatchTimes(userId, ids), db.getExploreWatchTimes(userId, 90, 32),
  ]);
  const candidates = cards.map(({ videoId, channelId }) => ({
    videoId, channelId: meta.channelIds[videoId] || channelId,
  }));
  const channels = [...new Set(candidates.map(card => card.channelId).filter(Boolean))];
  const signals = await db.getExploreUserSignals(userId, ids, channels, 90);
  const excluded = new Set(signals.dismissedVideoIds);
  for (const row of signals.ratingRows) if (row.rating < 0) excluded.add(row.video_id);
  const affinity = new Map<string, number>();
  for (const row of history) {
    if (row.completion >= 0.9) excluded.add(row.video_id);
    if (row.channel_id && (row.completion >= 0.5 || row.last_position >= 60)) {
      affinity.set(row.channel_id, Math.min(3, (affinity.get(row.channel_id) || 0) + 1));
    }
  }
  let selected = '';
  let best = -Infinity;
  let cached = '';
  let bestCached = -Infinity;
  for (const { videoId, channelId } of candidates) {
    const status = meta.liveStatuses[videoId];
    const watch = progress[videoId];
    if (excluded.has(videoId) || signals.mutedChannelIdRows.includes(channelId)
        || status === 'is_live' || status === 'is_upcoming'
        || (watch?.duration > 0 && watch.last_position >= watch.duration * 0.9)) continue;

    let score = affinity.get(channelId) || 0;
    if (watch?.last_position >= 10) score += 10;
    if (signals.boostedChannelIdRows.includes(channelId)) score += 4;
    if (signals.watchLaterVideoIdRows.includes(videoId)) score += 3;
    const behavior = signals.channelBehaviors[channelId];
    if (behavior?.impressions > 0) {
      score += Math.max(-2, Math.min(2,
        (behavior.clicks + 2 * behavior.returns - 2 * behavior.bounces) / behavior.impressions));
    }
    // Preserve the client's center-first order on ties, including new accounts.
    if (prepared(videoId)) {
      if (score > bestCached) {
        cached = videoId;
        bestCached = score;
      }
    } else if (score > best) {
      selected = videoId;
      best = score;
    }
  }
  return selected || cached;
}

type Prediction = { source: PredictionSource; started: number; timer: NodeJS.Timeout };
const pending = new Map<string, Prediction>();

// Keep only short-lived attribution for admitted work. Never emit session,
// video or channel IDs as metric labels. Each job gets one terminal outcome.
function finish(key: string, result: string) {
  const entry = pending.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(key);
  incrementMetric('playback_prediction_total', { source: entry.source, result });
  return entry;
}

export function trackPrediction(session: string, videoId: string, source: PredictionSource) {
  const key = session + ':' + videoId;
  finish(key, 'unused');
  if (pending.size >= 512) finish(pending.keys().next().value!, 'evicted');
  const timer = setTimeout(() => finish(key, 'unused'), 300_000);
  timer.unref();
  const entry = { source, started: Date.now(), timer };
  pending.set(key, entry);
  return (result: string) => {
    if (result !== 'ready' && pending.get(key) === entry) finish(key, result);
  };
}

export function claimPrediction(session: string, videoId: string, prepared: boolean) {
  const result = prepared ? 'hit' : 'joined';
  const entry = finish(session + ':' + videoId, result);
  if (!entry) return 'none';
  observeMetric('playback_prediction_lead_ms', Date.now() - entry.started, { source: entry.source, result });
  return entry.source;
}
