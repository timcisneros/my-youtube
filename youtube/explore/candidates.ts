import type { VideoTopic } from '../../types.js';
import { deriveVideoTopics } from '../../lib/video-topics.js';
import type { ExploreCatalog } from './catalog.js';
import {
  EXPLORE_COWATCH_MAX_AGE_DAYS,
  EXPLORE_COWATCH_MAX_USERS,
  EXPLORE_RICH_SCORE_CANDIDATE_LIMIT,
  EXPLORE_RICH_TEXT_CANDIDATE_LIMIT,
  SESSION_DURATION_MIN_SECONDS,
} from './config.js';
import type { ExploreFeedback } from './feedback.js';
import type { ExploreHistory } from './history.js';
import type { ExploreDatabase, ExploreRun } from './types.js';

const TRENDING_WINDOW_HOURS = 24;
const EMERGING_MAX_SUBS = 2;
const EMERGING_MAX_IMPRESSIONS = 10;

export function shortlistExploreVideos(catalog: ExploreCatalog, history: ExploreHistory, feedback: ExploreFeedback) {
  const { allVideos } = catalog;
  const { watchMap, channelWatches, totalDecayedWatches, sessionRelatedIds } = history;
  const {
    rewatchEligibleChannels, taggedSet, dismissedSet, mutedChannelIds,
    boostedChannelIds, watchLaterChannelCount, ratedUpChannels,
  } = feedback;

  // Filter out fully-watched videos (with rewatch allowance for comfort channels)
  const rewatchCandidateIds = new Set<string>();
  const candidates = allVideos.filter(v => {
    const wt = watchMap.get(v.videoId);
    if (!wt) return true; // never watched = candidate
    if (wt.duration <= 0) return true;
    const isFullyWatched = wt.completion >= 0.9;
    if (isFullyWatched) {
      if (rewatchEligibleChannels.has(v.channelId)) {
        rewatchCandidateIds.add(v.videoId);
        return true;
      }
      return false;
    }
    // Partially watched (<50%) = candidate
    return wt.completion < 0.5;
  });

  // Also exclude videos the user tagged or dismissed
  const eligibleVideos = candidates.filter(v => !taggedSet.has(v.videoId) && !dismissedSet.has(v.videoId) && !mutedChannelIds.has(v.channelId));
  const scoredVideos = eligibleVideos.slice(0, EXPLORE_RICH_SCORE_CANDIDATE_LIMIT);

  // Stage one is deliberately metadata-light: it preserves recent coverage,
  // then promotes candidates backed by explicit/session/history intent. The
  // shortlist is built before the database enrichment boundary so large tags
  // and descriptions are never transferred for the unselected tail.
  const richTextCandidateIds = new Set<string>();
  if (scoredVideos.length <= EXPLORE_RICH_TEXT_CANDIDATE_LIMIT) {
    for (const video of scoredVideos) richTextCandidateIds.add(video.videoId);
  } else {
    const seenChannels = new Set<string>();
    const prelim = scoredVideos.map((video, index) => {
      const isChannelHead = !seenChannels.has(video.channelId);
      seenChannels.add(video.channelId);
      const watchStats = channelWatches.get(video.channelId);
      const historyIntent = watchStats && totalDecayedWatches > 0
        ? Math.min(2, watchStats.decayedCount / totalDecayedWatches * 10)
        : 0;
      const explicitIntent = (boostedChannelIds.has(video.channelId) ? 5 : 0)
        + (watchLaterChannelCount.has(video.channelId) ? 4 : 0)
        + (ratedUpChannels.has(video.channelId) ? 3 : 0)
        + (sessionRelatedIds.has(video.videoId) ? 6 : 0);
      const coverage = isChannelHead ? 0.35 : 0;
      const freshness = 1 - index / scoredVideos.length;
      return { videoId: video.videoId, priority: explicitIntent + historyIntent + coverage + freshness };
    });
    prelim.sort((a, b) => b.priority - a.priority);
    for (const entry of prelim.slice(0, EXPLORE_RICH_TEXT_CANDIDATE_LIMIT)) {
      richTextCandidateIds.add(entry.videoId);
    }
  }

  return { scoredVideos, eligibleVideos, richTextCandidateIds, rewatchCandidateIds };
}

export type ExploreShortlist = ReturnType<typeof shortlistExploreVideos>;

interface CandidateInputs {
  userId: string;
  database: ExploreDatabase;
  run: ExploreRun;
  catalog: ExploreCatalog;
  history: ExploreHistory;
  shortlist: ExploreShortlist;
  recentSessions: Awaited<ReturnType<ExploreDatabase['getRecentExploreSessions']>>;
}

export async function loadExploreCandidates(inputs: CandidateInputs) {
  const { userId, database, run, catalog, history, shortlist, recentSessions } = inputs;
  const { now, config, cachedTokens, sessionStartMs, pauseForCpuSlice } = run;
  const { videoChannelMap, videoTitleMap } = catalog;
  const { relatedRows, meaningfulWatches, channelWatches, totalDecayedWatches } = history;
  const { scoredVideos, richTextCandidateIds } = shortlist;

  // Batch-fetch candidate durations for duration preference scoring
  const candidateIds = scoredVideos.map(v => v.videoId);
  const userWatchedIds = meaningfulWatches.slice(0, 50).map(wt => wt.video_id);
  const recentWatchVideoIds = meaningfulWatches.slice(0, 20).map(wt => wt.video_id);
  const metadataQueryIds = [...new Set([...recentWatchVideoIds, ...candidateIds])];
  const richMetadataQueryIds = [...new Set([...recentWatchVideoIds, ...richTextCandidateIds])];
  const allCandidateChannelIds = [...new Set(scoredVideos.map(v => v.channelId))];
  const [candidateSignals, coWatchedRaw, storedVideoTopics] = await Promise.all([
    database.getExploreCandidateSignals(
      metadataQueryIds, richMetadataQueryIds, candidateIds, allCandidateChannelIds,
      userId, TRENDING_WINDOW_HOURS,
    ),
    userWatchedIds.length > 0
      ? database.getCoWatchedVideos(
        userWatchedIds,
        userId,
        100,
        EXPLORE_COWATCH_MAX_AGE_DAYS,
        EXPLORE_COWATCH_MAX_USERS,
      )
      : [],
    database.getVideoTopics(metadataQueryIds),
  ]);
  const {
    videoMetadata,
    videoPopularity,
    recentVideoPopularity,
    communityRatings,
    channelSubscriberCounts: allChannelSubCounts,
    channelImpressionCounts,
  } = candidateSignals;
  const {
    tags: videoTagsMap,
    descriptions: videoDescMap,
    categoryTitles: candidateCategoryTitles,
  } = videoMetadata;

  // Topic identities are many-to-many and provenance-aware. Upstream topics
  // win naturally through confidence; a deterministic content classifier
  // fills old/cache-only rows without conflating them with upload categories.
  const videoTopics: Record<string, VideoTopic[]> = {};
  for (const videoId of metadataQueryIds) {
    const pause = pauseForCpuSlice();
    if (pause !== undefined) await pause;
    const derived = deriveVideoTopics({
      title: videoTitleMap.get(videoId),
      tags: videoTagsMap[videoId],
      description: videoDescMap[videoId],
      uploadCategoryTitle: candidateCategoryTitles[videoId],
    });
    const stored = storedVideoTopics[videoId];
    if (!stored?.length) {
      if (derived.length) videoTopics[videoId] = derived;
      continue;
    }
    const byKey = new Map<string, VideoTopic>();
    for (const topic of stored) {
      const existing = byKey.get(topic.topicKey);
      if (!existing || topic.confidence > existing.confidence) byKey.set(topic.topicKey, topic);
    }
    for (const topic of derived) {
      const existing = byKey.get(topic.topicKey);
      if (!existing || topic.confidence > existing.confidence) byKey.set(topic.topicKey, topic);
    }
    if (byKey.size) videoTopics[videoId] = [...byKey.values()]
      .sort((a, b) => b.confidence - a.confidence || a.title.localeCompare(b.title));
  }

  const topicAffinityWeights = new Map<string, number>();
  for (const watch of meaningfulWatches.slice(0, 20)) {
    const topics = videoTopics[watch.video_id];
    if (!topics?.length || watch.duration <= 0) continue;
    const completion = watch.completion;
    const ageDays = Math.max(0, now - new Date(watch.updated_at).getTime()) / (24 * 60 * 60 * 1000);
    const recency = Math.exp(-ageDays / config.affinityHalfLifeDays);
    for (const topic of topics) {
      topicAffinityWeights.set(
        topic.topicKey,
        (topicAffinityWeights.get(topic.topicKey) || 0) + completion * recency * topic.confidence,
      );
    }
  }
  const maxTopicAffinity = Math.max(0, ...topicAffinityWeights.values());

  // Collaborative filtering — item-item co-watch from other users
  const coWatchScores = new Map<string, number>();
  for (const cw of coWatchedRaw) {
    coWatchScores.set(cw.video_id, cw.score);
  }

  // Cross-channel topic affinity — build from related video graph
  //     For each watched channel, count how many related links point to each other channel.
  //     Normalize per source channel to get a similarity score [0, 1].
  const TOPIC_AFFINITY_CAP = 0.6;
  const channelCoOccurrence = new Map<string, Map<string, number>>();
  const channelRelatedTotal = new Map<string, number>();
  // Build co-occurrence: sourceChannel → relatedChannel → count
  for (const r of relatedRows) {
    const sourceChannel = videoChannelMap.get(r.source_video_id);
    if (!sourceChannel || !r.channel_id) continue;
    if (sourceChannel === r.channel_id) continue; // skip self-references

    let inner = channelCoOccurrence.get(sourceChannel);
    if (!inner) {
      inner = new Map<string, number>();
      channelCoOccurrence.set(sourceChannel, inner);
    }
    inner.set(r.channel_id, (inner.get(r.channel_id) || 0) + 1);
    channelRelatedTotal.set(sourceChannel, (channelRelatedTotal.get(sourceChannel) || 0) + 1);
  }

  // Compute max direct affinity for capping
  let maxDirectAffinity = 0;
  for (const [, stats] of channelWatches) {
    if (totalDecayedWatches > 0) {
      const a = (stats.decayedCount / totalDecayedWatches) * (stats.decayedCompletion / stats.decayedCount);
      if (a > maxDirectAffinity) maxDirectAffinity = a;
    }
  }
  const topicAffinityCeiling = maxDirectAffinity * TOPIC_AFFINITY_CAP;

  // Build transferred affinity map: candidateChannel → topicAffinity
  const topicAffinityMap = new Map<string, number>();
  for (const [sourceChannel, coMap] of channelCoOccurrence) {
    const sourceStats = channelWatches.get(sourceChannel);
    if (!sourceStats || totalDecayedWatches <= 0) continue;
    const sourceAffinity = (sourceStats.decayedCount / totalDecayedWatches)
      * (sourceStats.decayedCompletion / sourceStats.decayedCount);
    const total = channelRelatedTotal.get(sourceChannel) || 1;

    for (const [relatedChannel, coCount] of coMap) {
      const similarity = coCount / total;
      const transferred = sourceAffinity * similarity;
      topicAffinityMap.set(
        relatedChannel,
        Math.min(topicAffinityCeiling, (topicAffinityMap.get(relatedChannel) || 0) + transferred)
      );
    }
  }

  // Cross-user channel quality. One all-candidate query also covers the
  // cold-channel subset, avoiding a duplicate aggregate scan.
  const communitySubCounts = allChannelSubCounts;

  // Creator long-tail — identify emerging channels (low subs + low cross-user impressions)
  const emergingChannels = new Set<string>();
  for (const chId of allCandidateChannelIds) {
    const subs = allChannelSubCounts[chId] || 0;
    const imps = channelImpressionCounts[chId] || 0;
    if (subs <= EMERGING_MAX_SUBS && imps < EMERGING_MAX_IMPRESSIONS) {
      emergingChannels.add(chId);
    }
  }

  // Tag-based topic vectors — fetch tags for recent watches + candidates
  const tagWeights = new Map<string, number>();
  for (const wt of meaningfulWatches.slice(0, 20)) {
    const vtags = videoTagsMap[wt.video_id];
    if (!vtags || wt.duration <= 0) continue;
    const completion = wt.completion;
    for (const t of vtags) {
      const norm = t.toLowerCase();
      tagWeights.set(norm, Math.max(tagWeights.get(norm) || 0, completion));
    }
  }

  // Description-based topic similarity — tokenized description overlap
  const descKeywordWeights = new Map<string, number>();
  for (const wt of meaningfulWatches.slice(0, 20)) {
    const desc = videoDescMap[wt.video_id];
    if (!desc || wt.duration <= 0) continue;
    const completion = wt.completion;
    for (const kw of cachedTokens(desc.slice(0, 500))) {
      descKeywordWeights.set(kw, Math.max(descKeywordWeights.get(kw) || 0, completion));
    }
  }

  // Session duration budget — compute typical session duration from recent sessions
  let typicalSessionDuration = 0;
  if (sessionStartMs) {
    const sessionDurations = recentSessions
      .filter(s => s.total_watch_seconds > SESSION_DURATION_MIN_SECONDS)
      .map(s => s.total_watch_seconds)
      .sort((a, b) => a - b);
    if (sessionDurations.length >= 2) {
      typicalSessionDuration = sessionDurations[Math.floor(sessionDurations.length / 2)];
    }
  }

  return {
    videoMetadata,
    videoTopics,
    topicAffinityWeights,
    maxTopicAffinity,
    coWatchScores,
    topicAffinityMap,
    communitySubCounts,
    emergingChannels,
    tagWeights,
    descKeywordWeights,
    typicalSessionDuration,
    videoPopularity,
    recentVideoPopularity,
    communityRatings,
  };
}

export type ExploreCandidateProfile = Awaited<ReturnType<typeof loadExploreCandidates>>;
