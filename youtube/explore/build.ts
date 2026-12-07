import logger from '../../lib/logger.js';
import { observeMetric, setMetricGauge } from '../../lib/performance-metrics.js';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { computeExploreMetrics, tokenize } from '../explore-metrics.js';
import { loadExploreCandidates, shortlistExploreVideos } from './candidates.js';
import { indexExploreCatalog } from './catalog.js';
import {
  DEEP_CUT_MIN_AGE_DAYS,
  DEFAULT_EXPLORE_CONFIG,
  EXPLORE_PERSONAL_HISTORY_LIMIT,
  EXPLORE_RICH_SCORE_CANDIDATE_LIMIT,
  NEW_SUB_RAMP_DAYS,
  type ExploreConfig,
} from './config.js';
import { loadExploreFeedback } from './feedback.js';
import { buildExploreHistory } from './history.js';
import { rerankExploreVideos } from './rerank.js';
import { scoreExploreCandidates } from './scoring.js';
import type { ExploreDatabase, ExploreResult, ExploreRun } from './types.js';

const EXPLORE_CPU_SLICE_MS = 20;

interface ExploreBuildOptions {
  database?: ExploreDatabase;
  instrument?: boolean;
}

let defaultDatabasePromise: Promise<ExploreDatabase> | null = null;

function getDefaultDatabase(): Promise<ExploreDatabase> {
  if (defaultDatabasePromise === null) {
    defaultDatabasePromise = import('../../lib/database-repositories.js')
      .then(module => module.exploreDatabase);
  }
  return defaultDatabasePromise;
}

export async function buildExploreVideos(
  userId: string,
  sessionStartMs?: number,
  config: ExploreConfig = DEFAULT_EXPLORE_CONFIG,
  options: ExploreBuildOptions = {},
): Promise<ExploreResult> {
  const database = options.database || await getDefaultDatabase();
  const instrument = options.instrument !== false;

  // Performance instrumentation — t0: start after cache miss
  const t0 = performance.now();
  const now = Date.now();
  let cpuDeadline = t0 + EXPLORE_CPU_SLICE_MS;
  // The same history and candidate text feeds several independent signals.
  // Tokenizing once keeps those signals identical while avoiding repeated
  // lowercase/regex/allocation work throughout a cold Explore build.
  const tokenCache = new Map<string, string[]>();
  const cachedTokens = (text: string): string[] => {
    let tokens = tokenCache.get(text);
    if (!tokens) {
      tokens = tokenize(text);
      tokenCache.set(text, tokens);
    }
    return tokens;
  };
  const deepCutBefore = new Date(now - DEEP_CUT_MIN_AGE_DAYS * 24 * 60 * 60 * 1000).toISOString();

  // Session quality feedback loop — adjust diversity/exploration slots if success rate is low
  let deepCutSlots = config.baseDeepCutSlots;
  let explorationSlots = config.baseExplorationSlots;
  // Keep one cold build below the default PostgreSQL pool budget. The RSS
  // snapshot is one aggregate statement; issuing at most three top-level
  // bootstrap operations leaves capacity for unrelated requests.
  const [recentSessions, rssSnapshot, watchTimes] = await Promise.all([
    database.getRecentExploreSessions(userId, 10),
    database.getExploreRssSnapshotForUser(userId, 6, EXPLORE_RICH_SCORE_CANDIDATE_LIMIT, 365, deepCutBefore),
    database.getExploreWatchTimes(userId, 365, EXPLORE_PERSONAL_HISTORY_LIMIT),
  ]);
  const recentSubDates = await database.getRecentSubscriptionDates(userId, NEW_SUB_RAMP_DAYS);
  if (recentSessions.length >= 3) {
    const successCount = recentSessions.filter(s => s.best_completion >= 0.3).length;
    const successRate = successCount / recentSessions.length;
    if (successRate < 0.5) {
      // Increase diversity when sessions aren't finding good content
      deepCutSlots = Math.ceil(config.baseDeepCutSlots * 1.5); // 4 → 6
      explorationSlots = Math.ceil(config.baseExplorationSlots * 1.5); // 6 → 9
    }
  }

  const run: ExploreRun = {
    config, now, sessionStartMs, cachedTokens,
    pauseForCpuSlice() {
      if (performance.now() < cpuDeadline) return;
      return yieldToEventLoop().then(() => {
        cpuDeadline = performance.now() + EXPLORE_CPU_SLICE_MS;
      });
    },
  };
  const catalog = indexExploreCatalog(rssSnapshot, watchTimes, config, now);
  if (catalog.allVideos.length === 0) {
    const emptySignals = await database.getExploreUserSignals(userId, [], [...catalog.subscribedChannels], 90);
    const empty: ExploreResult = {
      videos: [], continueWatching: [], newVideoIds: [],
      boostedChannelIds: emptySignals.boostedChannelIdRows,
      watchLaterVideoIds: [],
      mutedChannelIds: emptySignals.mutedChannelIdRows,
      ratings: [],
      topicFilters: emptySignals.topicFilterRows,
      durationSeconds: {},
      liveStatuses: {},
      viewCounts: {},
      categoryIds: {},
      categoryTitles: {},
      videoTopics: {},
      personalizedTopics: [],
    };
    return empty;
  }

  const history = await buildExploreHistory({ database, run, catalog, watchTimes, recentSubDates });
  const feedback = await loadExploreFeedback({ userId, database, run, catalog, history });
  const shortlist = shortlistExploreVideos(catalog, history, feedback);
  const candidates = await loadExploreCandidates({ userId, database, run, catalog, history, shortlist, recentSessions });
  const t1 = performance.now();
  const scores = await scoreExploreCandidates({ userId, instrument, run, catalog, history, feedback, shortlist, candidates });
  const t2 = performance.now();
  const { finalVideoList, personalizedTopics } = rerankExploreVideos({
    userId, instrument, run, catalog, history, shortlist, candidates, scores, deepCutSlots, explorationSlots,
  });
  const { scored, signalStats, count } = scores;
  const { scoredVideos, richTextCandidateIds, eligibleVideos } = shortlist;
  const { boostedChannelIdRows, watchLaterVideoIdRows, mutedChannelIdRows, ratingRows, topicFilterRows, videoImpressionCount } = feedback;
  const { videoMetadata, videoTopics } = candidates;
  const {
    durations: candidateDurations,
    liveStatuses: candidateLiveStatuses,
    viewCounts: candidateViewCounts,
    categoryIds: candidateCategoryIds,
    categoryTitles: candidateCategoryTitles,
  } = videoMetadata;

  // Explore evaluation metrics — comprehensive quality metrics
  if (instrument) {
    logger.sampledInfoLazy('explore-eval', 'explore-eval', () => {
      const metrics = computeExploreMetrics(scored, finalVideoList, signalStats, count);
      return {
        userId,
        scoreP25: metrics.scoreP25.toFixed(4),
        scoreP50: metrics.scoreP50.toFixed(4),
        scoreP75: metrics.scoreP75.toFixed(4),
        scoreStdDev: metrics.scoreStdDev.toFixed(4),
        channelHHI: metrics.channelHHI.toFixed(4),
        uniqueChannelsTop10: metrics.uniqueChannelsTop10,
        uniqueChannelsTop30: metrics.uniqueChannelsTop30,
        reasonDistribution: metrics.reasonDistribution,
        affinityVariance: metrics.affinityVariance.toFixed(6),
        recencyVariance: metrics.recencyVariance.toFixed(6),
        topicVariance: metrics.topicVariance.toFixed(6),
      };
    });
  }
  const newVideoIds = finalVideoList
    .filter(v => !videoImpressionCount.has(v.videoId))
    .map(v => v.videoId);
  const durationSeconds: Record<string, number> = {};
  const finalLiveStatuses: Record<string, string> = {};
  const finalViewCounts: Record<string, number> = {};
  const finalCategoryIds: Record<string, string> = {};
  const finalCategoryTitles: Record<string, string> = {};
  for (const video of finalVideoList) {
    const duration = candidateDurations[video.videoId];
    const liveStatus = candidateLiveStatuses[video.videoId];
    const viewCount = candidateViewCounts[video.videoId];
    const categoryId = candidateCategoryIds[video.videoId];
    const categoryTitle = candidateCategoryTitles[video.videoId];
    if (duration !== undefined) durationSeconds[video.videoId] = duration;
    if (liveStatus !== undefined) finalLiveStatuses[video.videoId] = liveStatus;
    if (viewCount !== undefined) finalViewCounts[video.videoId] = viewCount;
    if (categoryId) finalCategoryIds[video.videoId] = categoryId;
    if (categoryTitle) finalCategoryTitles[video.videoId] = categoryTitle;
  }
  const result: ExploreResult = {
    videos: finalVideoList,
    continueWatching: [],
    newVideoIds,
    boostedChannelIds: boostedChannelIdRows,
    watchLaterVideoIds: watchLaterVideoIdRows,
    mutedChannelIds: mutedChannelIdRows,
    ratings: ratingRows,
    topicFilters: topicFilterRows,
    durationSeconds,
    liveStatuses: finalLiveStatuses,
    viewCounts: finalViewCounts,
    categoryIds: finalCategoryIds,
    categoryTitles: finalCategoryTitles,
    videoTopics: Object.fromEntries(finalVideoList
      .filter(video => videoTopics[video.videoId]?.length)
      .map(video => [video.videoId, videoTopics[video.videoId]])),
    personalizedTopics,
  };

  // Performance instrumentation — t3: post-processing complete
  const t3 = performance.now();
  if (instrument) {
    logger.sampledInfo('explore-perf', 'explore-perf', {
      userId,
      totalMs: Math.round(t3 - t0),
      dbMs: Math.round(t1 - t0),
      scoringMs: Math.round(t2 - t1),
      postMs: Math.round(t3 - t2),
      candidates: scoredVideos.length,
      richTextCandidates: richTextCandidateIds.size,
      tokenCacheEntries: tokenCache.size,
      finalCount: finalVideoList.length,
    });
    observeMetric('explore_build_duration_seconds', (t3 - t0) / 1000);
    observeMetric('explore_db_duration_seconds', (t1 - t0) / 1000);
    observeMetric('explore_scoring_duration_seconds', (t2 - t1) / 1000);
    setMetricGauge('explore_candidates', scoredVideos.length);
    setMetricGauge('explore_candidates_eligible', eligibleVideos.length);
    setMetricGauge('explore_rich_text_candidates', richTextCandidateIds.size);
  }

  return result;
}
