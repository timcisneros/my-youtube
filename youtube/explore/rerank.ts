import logger from '../../lib/logger.js';
import { deriveVideoTopics } from '../../lib/video-topics.js';
import { ensureTopicDiversity } from '../explore-metrics.js';
import type { ExploreCandidateProfile, ExploreShortlist } from './candidates.js';
import type { ExploreCatalog } from './catalog.js';
import { DEEP_CUT_MIN_AGE_DAYS } from './config.js';
import type { ExploreHistory } from './history.js';
import type { ExploreScores } from './scoring.js';
import type { ExploreRun } from './types.js';

const EXPLORATION_POOL_START = 30;
const EXPLORATION_POOL_END = 100;

function shuffledCopy<T>(values: readonly T[]) {
  const shuffled = [...values];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

interface RerankInputs {
  userId: string;
  instrument: boolean;
  run: ExploreRun;
  catalog: ExploreCatalog;
  history: ExploreHistory;
  shortlist: ExploreShortlist;
  candidates: ExploreCandidateProfile;
  scores: ExploreScores;
  deepCutSlots: number;
  explorationSlots: number;
}

export function rerankExploreVideos(inputs: RerankInputs) {
  const { userId, instrument, run, catalog, history, shortlist, candidates, scores } = inputs;
  const { config, now } = run;
  const { subscribedChannels, rssPublishMap } = catalog;
  const { channelWatches, totalDecayedWatches } = history;
  const { scoredVideos } = shortlist;
  const { emergingChannels, videoTopics } = candidates;
  const { scored, isColdStart, rssVideoIds } = scores;
  const DEEP_CUT_SLOTS = inputs.deepCutSlots;
  const EXPLORATION_SLOTS = inputs.explorationSlots;

  // Sort by score descending
  scored.sort((a, b) => b.score - a.score);

  // Apply variety penalty — per-channel positional decay (steeper for cold start)
  const channelPosition = new Map<string, number>();
  const VARIETY_DECAY = isColdStart ? [1.0, 0.4, 0.2, 0.1] : [1.0, 0.7, 0.5, 0.3];

  const finalScored = scored.map(entry => {
    const pos = channelPosition.get(entry.video.channelId) || 0;
    channelPosition.set(entry.video.channelId, pos + 1);
    const varietyMultiplier = pos < VARIETY_DECAY.length ? VARIETY_DECAY[pos] : 0.3;
    const finalScore = entry.score + varietyMultiplier * 0.15;
    return { video: entry.video, finalScore };
  });

  // Re-sort with variety included
  finalScored.sort((a, b) => b.finalScore - a.finalScore);

  // Diversity injection — reserve slots for underrepresented subscribed channels
  const DIVERSITY_SLOTS = config.diversitySlots;
  const TOP_COUNT = config.topCount;
  const topN = finalScored.slice(0, TOP_COUNT - DIVERSITY_SLOTS - EXPLORATION_SLOTS);

  // Find subscribed channels not represented in top 54
  const topChannels = new Set(topN.map(e => e.video.channelId));
  const underrepresented = new Set([...subscribedChannels].filter(ch => !topChannels.has(ch)));

  // Pick random unwatched videos from underrepresented channels
  const topVideoIds = new Set(topN.map(e => e.video.videoId));
  const diversityCandidates = scoredVideos.filter(
    v => !topVideoIds.has(v.videoId) && underrepresented.has(v.channelId)
  );
  const shuffled = shuffledCopy(diversityCandidates);
  const pickedChannels = new Set<string>();
  const diversityPicks: typeof topN = [];
  for (const v of shuffled) {
    if (diversityPicks.length >= DIVERSITY_SLOTS) break;
    if (pickedChannels.has(v.channelId)) continue;
    pickedChannels.add(v.channelId);
    v.reason = 'discover';
    diversityPicks.push({ video: v, finalScore: 0 });
  }

  // Splice into every ~10th position
  const merged = [...topN];
  for (let i = 0; i < diversityPicks.length; i++) {
    const pos = Math.min((i + 1) * 10 - 1, merged.length);
    merged.splice(pos, 0, diversityPicks[i]);
  }

  // Deep cut resurfacing — older gems from top-affinity channels
  const deepCutMinAgeMs = DEEP_CUT_MIN_AGE_DAYS * 24 * 60 * 60 * 1000;

  const sortedAffinityChannels = [...channelWatches.entries()]
    .filter(([, _stats]) => totalDecayedWatches > 0)
    .map(([chId, stats]) => ({
      chId,
      rawAffinity: (stats.decayedCount / totalDecayedWatches) * (stats.decayedCompletion / stats.decayedCount),
    }))
    .sort((a, b) => b.rawAffinity - a.rawAffinity)
    .slice(0, 5);

  const topAffinityChannelIds = new Set(sortedAffinityChannels.map(c => c.chId));
  const mergedVideoIds = new Set(merged.map(e => e.video.videoId));

  const deepCutCandidates = scoredVideos.filter(v => {
    if (mergedVideoIds.has(v.videoId)) return false;
    if (!topAffinityChannelIds.has(v.channelId)) return false;
    const pubMs = rssPublishMap.get(v.videoId);
    return pubMs !== undefined && (now - pubMs) >= deepCutMinAgeMs;
  });

  const deepCutShuffled = shuffledCopy(deepCutCandidates);
  const deepCutPicked: typeof topN = [];
  const deepCutChannels = new Set<string>();
  for (const v of deepCutShuffled) {
    if (deepCutPicked.length >= DEEP_CUT_SLOTS) break;
    if (deepCutChannels.has(v.channelId)) continue;
    deepCutChannels.add(v.channelId);
    v.reason = 'deep cut';
    deepCutPicked.push({ video: v, finalScore: 0 });
  }

  for (let i = 0; i < deepCutPicked.length; i++) {
    const pos = Math.min(20 + i * 12, merged.length);
    merged.splice(pos, 0, deepCutPicked[i]);
  }

  // Epsilon-greedy exploration — random mid-tier videos for serendipity
  const explorationPool = finalScored.slice(EXPLORATION_POOL_START, EXPLORATION_POOL_END);
  const mergedIdsAfterDeepCut = new Set(merged.map(e => e.video.videoId));
  const mergedChannelCounts = new Map<string, number>();
  for (const e of merged) {
    mergedChannelCounts.set(e.video.channelId, (mergedChannelCounts.get(e.video.channelId) || 0) + 1);
  }

  const explorationCandidates = explorationPool.filter(e =>
    !mergedIdsAfterDeepCut.has(e.video.videoId) &&
    (mergedChannelCounts.get(e.video.channelId) || 0) < 2
  );
  const explorationShuffled = shuffledCopy(explorationCandidates);
  const explorationPicked: typeof topN = [];
  const explorationChannels = new Set<string>();
  for (const e of explorationShuffled) {
    if (explorationPicked.length >= EXPLORATION_SLOTS) break;
    if (explorationChannels.has(e.video.channelId)) continue;
    explorationChannels.add(e.video.channelId);
    e.video.reason = 'explore';
    explorationPicked.push(e);
  }

  for (let i = 0; i < explorationPicked.length; i++) {
    const pos = Math.min((i + 1) * 10 - 5, merged.length);
    merged.splice(pos, 0, explorationPicked[i]);
  }

  // Emerging creator slots — splice 2 videos from emerging channels at positions ~25 and ~45
  const mergedIdsAfterExploration = new Set(merged.map(e => e.video.videoId));
  const emergingCandidates = scored.filter(e =>
    emergingChannels.has(e.video.channelId) && !mergedIdsAfterExploration.has(e.video.videoId)
  );
  const emergingShuffled = shuffledCopy(emergingCandidates);
  const emergingPicked: typeof merged = [];
  const emergingPickedChannels = new Set<string>();
  for (const e of emergingShuffled) {
    if (emergingPicked.length >= config.emergingSlots) break;
    if (emergingPickedChannels.has(e.video.channelId)) continue;
    emergingPickedChannels.add(e.video.channelId);
    e.video.reason = 'emerging';
    emergingPicked.push({ video: e.video, finalScore: 0 });
  }
  const emergingPositions = [25, 45];
  for (let i = 0; i < emergingPicked.length; i++) {
    const pos = Math.min(emergingPositions[i], merged.length);
    merged.splice(pos, 0, emergingPicked[i]);
  }

  // Filter bubble prevention — top-10 channel cap (max 2 per channel)
  const TOP_SLOT_CAP = 2;
  const TOP_SLOT_COUNT = 10;
  if (merged.length > TOP_SLOT_COUNT) {
    const channelCountInTop = new Map<string, number>();
    const overflow: typeof merged = [];
    for (let i = 0; i < Math.min(TOP_SLOT_COUNT, merged.length); i++) {
      const chId = merged[i].video.channelId;
      const cnt = (channelCountInTop.get(chId) || 0) + 1;
      channelCountInTop.set(chId, cnt);
      if (cnt > TOP_SLOT_CAP) {
        overflow.push(merged[i]);
        merged.splice(i, 1);
        i--;
      }
    }
    // Re-insert overflow after position 10
    for (let i = 0; i < overflow.length; i++) {
      const insertPos = Math.min(TOP_SLOT_COUNT + i, merged.length);
      merged.splice(insertPos, 0, overflow[i]);
    }
  }

  // Topic diversity — MMR re-ranking of top 10 for topic variety
  if (merged.length > 10) {
    const topVideos = merged.slice(0, 10).map(e => e.video);
    for (const video of topVideos) {
      if (rssVideoIds.has(video.videoId)) {
        video.topicKeys = (videoTopics[video.videoId] || [])
          .filter(topic => topic.confidence >= 0.25).map(topic => topic.topicKey);
      }
    }
    const reranked = ensureTopicDiversity(topVideos, 10);
    for (let i = 0; i < reranked.length; i++) {
      merged[i] = { video: reranked[i], finalScore: merged[i].finalScore };
    }
  }

  // Concentration guard — warn if top-3 channels occupy >50% of feed
  {
    const feedChannelCounts = new Map<string, number>();
    const feedLen = Math.min(TOP_COUNT, merged.length);
    for (let i = 0; i < feedLen; i++) {
      const chId = merged[i].video.channelId;
      feedChannelCounts.set(chId, (feedChannelCounts.get(chId) || 0) + 1);
    }
    const sortedCounts = [...feedChannelCounts.values()].sort((a, b) => b - a);
    const top3Sum = (sortedCounts[0] || 0) + (sortedCounts[1] || 0) + (sortedCounts[2] || 0);
    if (instrument && top3Sum > feedLen * 0.5) {
      logger.warn('explore-concentration-warning', {
        userId,
        top3ChannelShare: (top3Sum / feedLen).toFixed(2),
        feedSize: feedLen,
      });
    }
  }

  const finalVideoList = merged.slice(0, TOP_COUNT).map(e => e.video);

  // Topic chips summarize the user's already-personalized result set. They are
  // deliberately not a global/static taxonomy and change as the feed changes.
  const personalizedTopicStats = new Map<string, { title: string; videoIds: Set<string>; score: number }>();
  for (let index = 0; index < finalVideoList.length; index++) {
    const video = finalVideoList[index];
    let topics = videoTopics[video.videoId];
    if (!topics?.length) {
      topics = deriveVideoTopics({ title: video.title });
      if (topics.length) videoTopics[video.videoId] = topics;
    }
    video.topicKeys = [];
    for (const topic of topics || []) {
      if (topic.confidence < 0.25) continue;
      video.topicKeys.push(topic.topicKey);
      const stat = personalizedTopicStats.get(topic.topicKey) || {
        title: topic.title,
        videoIds: new Set<string>(),
        score: 0,
      };
      stat.videoIds.add(video.videoId);
      stat.score += topic.confidence / Math.log2(index + 2);
      personalizedTopicStats.set(topic.topicKey, stat);
    }
  }
  const personalizedTopics = [...personalizedTopicStats]
    .filter(([, stat]) => stat.videoIds.size >= (finalVideoList.length >= 12 ? 2 : 1))
    .sort((a, b) => b[1].score - a[1].score || b[1].videoIds.size - a[1].videoIds.size)
    .slice(0, 12)
    .map(([topicKey, stat]) => ({ topicKey, title: stat.title, videoCount: stat.videoIds.size }));

  return { finalVideoList, personalizedTopics };
}
