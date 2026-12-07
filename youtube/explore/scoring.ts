import logger from '../../lib/logger.js';
import { normalizeTopicKey } from '../../lib/video-topics.js';
import type { ExploreCandidateProfile, ExploreShortlist } from './candidates.js';
import type { ExploreCatalog } from './catalog.js';
import {
  DECAY_HALF_LIVES, DECAY_TIER_EVERGREEN, DECAY_TIER_NORMAL, DECAY_TIER_SLOW,
  DOW_SLOTS, SESSION_DURATION_FATIGUE_START, TIME_SLOTS,
} from './config.js';
import type { ExploreFeedback } from './feedback.js';
import { extractEpisodeNumber, type ExploreHistory } from './history.js';
import type { ExploreRun, ExploreVideo, ScoredExploreVideo } from './types.js';

const CHANNEL_STALENESS_FLOOR = 0.5;
const MIN_DOW_WATCHES = 5;
const COMMUNITY_BASE_MIN = 0.1;
const COMMUNITY_BASE_MAX = 0.25;
const REWATCH_PENALTY_EVERGREEN = 0;
const SESSION_DUR_PENALTY_CAP = 0.04;
const SESSION_DUR_SCALE = 0.015;
const RECOMMENDATION_REASONS = [
  'for you', 'trending', 'topic', 'session', 'binge', 'series',
  'live', 'community', 'new channel', 'return', 'emerging',
];
const MIN_TOD_WATCHES = 3;
const NEW_SUB_DECAY_TAU = 7;

interface ScoringInputs {
  userId: string;
  instrument: boolean;
  run: ExploreRun;
  catalog: ExploreCatalog;
  history: ExploreHistory;
  feedback: ExploreFeedback;
  shortlist: ExploreShortlist;
  candidates: ExploreCandidateProfile;
}

export async function scoreExploreCandidates(inputs: ScoringInputs) {
  const { userId, instrument, run, catalog, history, feedback, shortlist, candidates } = inputs;
  const { now, config, sessionStartMs, cachedTokens, pauseForCpuSlice } = run;
  const { allVideos, subscribedChannels, rssPublishMap, channelVideoCount, channelMedianInterval, channelDormancyMultiplier } = catalog;
  const { scoredVideos, richTextCandidateIds, rewatchCandidateIds } = shortlist;
  const {
    watchMap, meaningfulWatches, recentWatchIds, relatedRows, recentSubChannelIds, subDates,
    sessionMedianDuration, sessionRelatedSourceCount, momentumKeywordWeights, recentKeywordWeights,
    channelWatches, totalDecayedWatches, channelAbandons, channelDelays, channelLastWatchMs,
    channelDecayTier, medianDuration, channelMedianDelay, channelRecentWatches, bingeChannels,
    channelSeriesTokens, channelSeriesComplete, channelMaxWatchedEpisode, channelWatchedEpisodes,
    negativeKeywords,
  } = history;
  const {
    channelTrendMultiplier, boostedChannelIds, watchLaterChannelCount, ratedUpChannels, channelImpressions,
    channelWeightedClicks, channelBounceCount, channelTagCount, topicBoosts, topicSuppressions,
    videoImpressionCount, videoClickCompletion, channelTotalImpressions, channelTotalMeaningfulClicks,
    channelTotalTod, channelSlotCounts, currentSlot, channelTotalDow, channelDowCounts, currentDow,
    personalRatings, returnChannelCounts, mutedChannelIds, taggedSet, dismissedSet,
  } = feedback;
  const {
    videoMetadata, videoTopics, topicAffinityMap, communitySubCounts, maxTopicAffinity, topicAffinityWeights,
    videoPopularity, tagWeights, coWatchScores, descKeywordWeights, communityRatings, typicalSessionDuration,
    emergingChannels, recentVideoPopularity,
  } = candidates;
  const {
    durations: candidateDurations,
    liveStatuses: candidateLiveStatuses,
    tags: videoTagsMap,
    descriptions: videoDescMap,
  } = videoMetadata;
  const SESSION_BOOST = config.sessionBoost;
  const MOMENTUM_WEIGHT = config.momentumWeight;
  const BINGE_BOOST = config.bingeBoost;
  const BINGE_EXHAUST_THRESHOLD = config.bingeExhaustThreshold;
  const BINGE_EXHAUST_PENALTY = config.bingeExhaustPenalty;

  // Score each subscription video
  const isColdStart = meaningfulWatches.length === 0;
  const signalStats = {
    affinity: { sum: 0, min: Infinity, max: -Infinity, sumSq: 0 },
    recency: { sum: 0, min: Infinity, max: -Infinity, sumSq: 0 },
    topicTotal: { sum: 0, min: Infinity, max: -Infinity, sumSq: 0 },
    session: { sum: 0, min: Infinity, max: -Infinity, sumSq: 0 },
    trending: { sum: 0, min: Infinity, max: -Infinity, sumSq: 0 },
  };
  function trackSignal(stat: { sum: number; min: number; max: number; sumSq: number }, val: number) {
    stat.sum += val;
    if (val < stat.min) stat.min = val;
    if (val > stat.max) stat.max = val;
    stat.sumSq += val * val;
  }
  function scoreVideo(v: ExploreVideo) {
    // Channel affinity (weight 0.32) — time-decayed
    const chStats = channelWatches.get(v.channelId);
    let affinity: number;
    if (chStats && totalDecayedWatches > 0) {
      const avgCompletion = chStats.decayedCompletion / chStats.decayedCount;
      affinity = (chStats.decayedCount / totalDecayedWatches) * avgCompletion;
    } else if (recentSubChannelIds.has(v.channelId)) {
      // Smooth ramp: 0.1 + 0.4 * exp(-days/7) — Day 0→0.50, Day 7→0.25, Day 14→0.16
      const subDate = subDates.get(v.channelId);
      const daysSinceSub = subDate ? (now - new Date(subDate).getTime()) / (1000 * 60 * 60 * 24) : 0;
      affinity = 0.1 + 0.4 * Math.exp(-daysSinceSub / NEW_SUB_DECAY_TAU);
    } else {
      // Use topic-transferred affinity, community signal, or flat base
      const topicAff = topicAffinityMap.get(v.channelId) || 0;
      const communitySubs = communitySubCounts[v.channelId] || 0;
      const communityBase = Math.min(COMMUNITY_BASE_MAX,
        COMMUNITY_BASE_MIN + Math.log2(1 + communitySubs) * 0.05);
      affinity = Math.max(communityBase, topicAff);
    }

    // Abandon penalty — each abandon reduces affinity by 30%
    const abandons = channelAbandons.get(v.channelId) || 0;
    if (abandons > 0) {
      affinity *= Math.pow(0.7, abandons);
    }

    // Watch completeness trend — rising interest boosts, fatigue penalizes
    const trendMultiplier = channelTrendMultiplier.get(v.channelId) || 1.0;
    affinity *= trendMultiplier;

    // Channel boost — explicit positive signal from user
    const BOOST_MULTIPLIER = 1.5;
    if (boostedChannelIds.has(v.channelId)) {
      affinity *= BOOST_MULTIPLIER;
    }

    // Watch later affinity — saved videos signal interest in that channel.
    const watchLaterCount = watchLaterChannelCount.get(v.channelId) || 0;
    if (watchLaterCount > 0) {
      affinity += Math.min(
        config.watchLaterChannelCap,
        watchLaterCount * config.watchLaterChannelBoost,
      );
    }

    // Thumbs-up channel boost — channels with upvoted videos get additive affinity
    const ratedUpCount = ratedUpChannels.get(v.channelId) || 0;
    if (ratedUpCount > 0) {
      affinity += Math.min(config.ratingChannelCap, ratedUpCount * config.ratingChannelBoost);
    }

    // CTR multiplier — completion-weighted; kicks in after 3+ channel impressions
    const chImps = channelImpressions.get(v.channelId) || 0;
    const chWClks = channelWeightedClicks.get(v.channelId) || 0;
    let ctrMultiplier = chImps >= 3 ? (0.5 + chWClks / chImps) : 1.0;
    // Channel bounce penalty — channels with 3+ bounces get CTR multiplied by 0.85^bounceCount
    const chBounces = channelBounceCount.get(v.channelId) || 0;
    if (chBounces >= 3) {
      ctrMultiplier *= Math.pow(0.85, chBounces);
    }
    affinity *= ctrMultiplier;

    // Channel staleness suppression — dampen affinity for channels abandoned 60+ days ago
    const lastWatchMs = channelLastWatchMs.get(v.channelId);
    if (chStats && lastWatchMs) {
      const daysSinceLastWatch = (now - lastWatchMs) / (1000 * 60 * 60 * 24);
      if (daysSinceLastWatch > config.channelStalenessThresholdDays) {
        const staleFraction = Math.min(1, (daysSinceLastWatch - config.channelStalenessThresholdDays) / 120);
        affinity *= 1 - staleFraction * (1 - CHANNEL_STALENESS_FLOOR);
      }
    }

    // Channel upload dormancy — channels with no recent uploads get decaying affinity
    affinity *= channelDormancyMultiplier.get(v.channelId) ?? 1.0;

    // Recency (weight 0.25) — exponential decay, content-category-aware half-life
    const ageHours = (now - new Date(v.publishedAt).getTime()) / (1000 * 60 * 60);
    const decayTier = channelDecayTier.get(v.channelId) ?? DECAY_TIER_NORMAL;
    const recency = Math.exp(-ageHours / DECAY_HALF_LIVES[decayTier]);

    // Tag affinity (weight 0.12)
    const tagCount = channelTagCount.get(v.channelId) || 0;
    const tagScore = Math.min(1, tagCount / 5);

    // Watch velocity (weight 0.07) — how quickly user watches this channel's videos
    const delays = channelDelays.get(v.channelId);
    const velocityScore = delays
      ? Math.exp(-(delays.totalDelay / delays.count) / config.velocityHalfLifeMs)
      : 0.5;

    // Publish cadence (weight 0.05) — interval-based: infrequent posters keep videos fresh longer
    const medianInt = channelMedianInterval.get(v.channelId);
    let cadenceBoost: number;
    if (medianInt !== undefined && medianInt > 0) {
      const pubMs = rssPublishMap.get(v.videoId);
      const timeSincePublish = pubMs ? now - pubMs : medianInt;
      cadenceBoost = medianInt / (timeSincePublish + medianInt);
    } else {
      // Fallback to sqrt for channels with <2 videos
      const videoCount = channelVideoCount.get(v.channelId) || 1;
      cadenceBoost = 1 / Math.sqrt(videoCount);
    }

    // Tokenize candidate title — used by keyword similarity, negative keywords, and series detection
    const applyRichTextSignals = richTextCandidateIds.has(v.videoId);
    const candidateWords = applyRichTextSignals ? cachedTokens(v.title) : [];

    // Title keyword similarity (weight 0.07) — completion-weighted overlap with recent watches
    let titleSimilarity = 0;
    if (recentKeywordWeights.size > 0 && candidateWords.length > 0) {
      let weightedOverlap = 0;
      for (const w of candidateWords) {
        weightedOverlap += recentKeywordWeights.get(w) || 0;
      }
      titleSimilarity = weightedOverlap / candidateWords.length;
    }

    // Negative keyword penalty — abandoned video titles suggest disinterest
    let negativeKeywordPenalty = 0;
    if (negativeKeywords.size > 0 && candidateWords.length > 0) {
      let negOverlap = 0;
      for (const w of candidateWords) {
        if (negativeKeywords.has(w)) negOverlap++;
      }
      const negFraction = negOverlap / candidateWords.length;
      negativeKeywordPenalty = negFraction > 0 ? config.negativeKeywordPenalty * Math.min(1, negFraction * 3) : 0;
    }

    // Series boost — videos matching recurring title patterns, with gap-tolerant episode ordering
    let seriesBoost = 0;
    const seriesTokens = channelSeriesTokens.get(v.channelId);
    if (seriesTokens && seriesTokens.size > 0 && candidateWords.length > 0) {
      let seriesOverlap = 0;
      for (const w of candidateWords) if (seriesTokens.has(w)) seriesOverlap++;
      const seriesFraction = seriesOverlap / seriesTokens.size;
      if (seriesFraction >= 0.5) {
        // Suppress boost entirely for completed series (re-enables when new episodes appear)
        if (channelSeriesComplete.has(v.channelId)) {
          seriesBoost = 0;
        } else {
        seriesBoost = config.seriesBoost; // base +0.10
        const maxWatched = channelMaxWatchedEpisode.get(v.channelId);
        const watchedEps = channelWatchedEpisodes.get(v.channelId);
        if (maxWatched !== undefined) {
          const candidateEp = extractEpisodeNumber(v.title);
          if (candidateEp !== null) {
            if (watchedEps && watchedEps.has(candidateEp)) {
              seriesBoost = 0; // already watched: suppress
            } else {
              const gap = candidateEp - maxWatched;
              if (gap >= 1 && gap <= config.seriesGapTolerance) {
                // Graduated boost: EP+1 = +0.15, EP+2 = +0.10, EP+3 = +0.05
                seriesBoost += config.seriesNextBoost * (1 - (gap - 1) / config.seriesGapTolerance);
              } else if (gap < 1) {
                seriesBoost = 0; // earlier than max watched: suppress
              }
              // gap > SERIES_GAP_TOLERANCE: keep base +0.10 only
            }
          }
        }
        } // end else (not series-complete)
      }
    }

    // Duration preference (penalty: -0.05 to 0)
    let durationPenalty = 0;
    const candDur = candidateDurations[v.videoId];
    if (medianDuration > 0 && candDur > 0) {
      const distance = Math.abs(Math.log(candDur / medianDuration));
      durationPenalty = -Math.min(0.05, distance * 0.02);
    }

    // Session-duration affinity — bonus for matching current session's viewing mode
    let sessionDurBoost = 0;
    if (sessionMedianDuration > 0 && candDur > 0 && candDur > config.shortsDurationThreshold) {
      sessionDurBoost = -Math.min(SESSION_DUR_PENALTY_CAP, Math.abs(Math.log(candDur / sessionMedianDuration)) * SESSION_DUR_SCALE);
    }

    // Topic filter score — explicit user topic preferences
    let topicFilterScore = 0;
    const candidateTopics = videoTopics[v.videoId] || [];
    if (topicBoosts.size > 0 || topicSuppressions.size > 0) {
      const candidateTopicTerms = new Set<string>();
      for (const topic of candidateTopics) {
        candidateTopicTerms.add(topic.topicKey);
        candidateTopicTerms.add(normalizeTopicKey(topic.title));
      }
      for (const term of candidateTopicTerms) {
        if (topicBoosts.has(term)) { topicFilterScore = config.topicFilterBoost; break; }
        if (topicSuppressions.has(term)) { topicFilterScore = config.topicFilterSuppress; break; }
      }
      for (const w of candidateWords) {
        if (topicFilterScore !== 0) break;
        if (topicBoosts.has(w)) { topicFilterScore = config.topicFilterBoost; break; }
        if (topicSuppressions.has(w)) { topicFilterScore = config.topicFilterSuppress; break; }
      }
    }

    let learnedTopicAffinity = 0;
    if (maxTopicAffinity > 0 && candidateTopics.length) {
      let weightedAffinity = 0;
      let confidenceTotal = 0;
      for (const topic of candidateTopics) {
        weightedAffinity += (topicAffinityWeights.get(topic.topicKey) || 0) * topic.confidence;
        confidenceTotal += topic.confidence;
      }
      learnedTopicAffinity = confidenceTotal > 0
        ? weightedAffinity / confidenceTotal / maxTopicAffinity * config.topicAffinityWeight
        : 0;
    }

    // Per-video staleness penalty — escalating: shown 3+ times without a meaningful click.
    // A click with <10% completion counts as abandoned (not meaningful).
    // Escalates from -0.03 to -0.09 based on impression count.
    const vidImps = videoImpressionCount.get(v.videoId) || 0;
    const clickCompletion = videoClickCompletion.get(v.videoId) ?? -1;
    const meaningfullyClicked = clickCompletion >= 0.1;
    const stalenessPenalty = (!meaningfullyClicked && vidImps >= 3)
      ? -0.03 * Math.min(3, (vidImps - 2) / 3)
      : 0;

    // Per-channel impression fatigue — channels with 10+ impressions and <5% click rate
    const chTotalImps = channelTotalImpressions.get(v.channelId) || 0;
    const chTotalClks = channelTotalMeaningfulClicks.get(v.channelId) || 0;
    const channelFatiguePenalty = (chTotalImps >= 10 && (chTotalClks / chTotalImps) < 0.05)
      ? -0.02 * Math.min(2, chTotalImps / 20)
      : 0;

    // Time-of-day affinity (weight 0.05) — boost channels watched at this time of day
    const todTotal = channelTotalTod.get(v.channelId) || 0;
    let todScore = 0;
    if (todTotal >= MIN_TOD_WATCHES) {
      const slotCounts = channelSlotCounts.get(v.channelId)!;
      const slotFraction = slotCounts[currentSlot] / todTotal;
      // Maps uniform (0.25) → 0, all-in-slot (1.0) → 1, none-in-slot (0) → -0.5
      todScore = Math.max(-0.5, Math.min(1, slotFraction * TIME_SLOTS - 1));
    }

    // Day-of-week affinity — boost channels watched on this day of the week
    const dowTotal = channelTotalDow.get(v.channelId) || 0;
    let dowScore = 0;
    if (dowTotal >= MIN_DOW_WATCHES) {
      const dowCounts = channelDowCounts.get(v.channelId)!;
      const dowFraction = dowCounts[currentDow] / dowTotal;
      dowScore = Math.max(-0.5, Math.min(1, dowFraction * DOW_SLOTS - 1));
    }

    // Live/premiere boost — time-sensitive content gets urgency bonus
    const LIVE_BOOST = config.liveBoost;
    const UPCOMING_BOOST = config.upcomingBoost;
    const liveStatus = candidateLiveStatuses[v.videoId] || 'not_live';
    const liveBoost = liveStatus === 'is_live' ? LIVE_BOOST
                    : liveStatus === 'is_upcoming' ? UPCOMING_BOOST
                    : 0;

    // Shorts penalty — short-form videos ranked lower on long-form-oriented frontend
    const shortsPenalty = (candDur !== undefined && candDur > 0 && candDur <= config.shortsDurationThreshold)
      ? config.shortsPenalty
      : 0;

    // Channel watch recency — boost channels the user watched recently
    let channelRecency = 0;
    const chLastWatch = channelLastWatchMs.get(v.channelId);
    if (chLastWatch) {
      const hoursSinceWatch = (now - chLastWatch) / (1000 * 60 * 60);
      channelRecency = Math.exp(-hoursSinceWatch / config.channelRecencyHalfLifeHours);
    }

    // Cross-user popularity — mild boost for videos other users enjoyed (amplified for cold start)
    const distinctUsers = videoPopularity[v.videoId] || 0;
    const popWeight = isColdStart ? config.coldStartPopularityWeight : config.popularityWeight;
    const popCap = isColdStart ? config.coldStartPopularityCap : config.popularityCap;
    const popularityBoost = Math.min(popCap, Math.log2(1 + distinctUsers) * popWeight);

    // Tag-based topic similarity (weight 0.06)
    let tagSimilarity = 0;
    if (applyRichTextSignals && tagWeights.size > 0) {
      const candidateTags = videoTagsMap[v.videoId];
      if (candidateTags && candidateTags.length > 0) {
        let weightedOverlap = 0;
        for (const t of candidateTags) {
          weightedOverlap += tagWeights.get(t.toLowerCase()) || 0;
        }
        tagSimilarity = weightedOverlap / candidateTags.length;
      }
    }

    // Collaborative filtering co-watch boost
    const coWatchRaw = coWatchScores.get(v.videoId) || 0;
    const coWatchBoost = Math.min(config.cowatchCap, Math.log2(1 + coWatchRaw) * config.cowatchWeight);

    // Session boost — graduated by how many session seeds suggested this video
    const sessionSourceCount = sessionRelatedSourceCount.get(v.videoId) || 0;
    const sessionBoost = sessionSourceCount > 0
      ? SESSION_BOOST * Math.min(1, sessionSourceCount / 2)
      : 0;

    // Description-based topic similarity (weight 0.04)
    let descSimilarity = 0;
    if (applyRichTextSignals && descKeywordWeights.size > 0) {
      const candidateDesc = videoDescMap[v.videoId];
      if (candidateDesc) {
        const descWords = cachedTokens(candidateDesc.slice(0, 500));
        if (descWords.length > 0) {
          let weightedOverlap = 0;
          for (const w of descWords) {
            weightedOverlap += descKeywordWeights.get(w) || 0;
          }
          descSimilarity = weightedOverlap / descWords.length;
        }
      }
    }

    // Personal video rating — explicit thumbs up/down
    const personalRating = personalRatings.get(v.videoId) || 0;
    const ratingBoost = personalRating === 1 ? config.personalRatingUpBoost
      : personalRating === -1 ? config.personalRatingDownPenalty : 0;

    // Community rating signal — mild boost/penalty from other users' aggregate (amplified for cold start)
    const cr = communityRatings[v.videoId];
    const crWeight = isColdStart ? config.coldStartCommunityRatingWeight : config.communityRatingWeight;
    const crCap = isColdStart ? config.coldStartCommunityRatingCap : config.communityRatingCap;
    const communityRatingScore = cr && cr.up + cr.down > 0
      ? Math.max(-crCap, Math.min(crCap,
          (cr.up - cr.down) / (cr.up + cr.down) * crWeight))
      : 0;

    // Cross-session topic momentum (weight 0.05) — 48h keyword profile
    let momentumBoost = 0;
    if (momentumKeywordWeights.size > 0 && candidateWords.length > 0) {
      let momentumSum = 0;
      for (const w of candidateWords) {
        momentumSum += momentumKeywordWeights.get(w) || 0;
      }
      momentumBoost = (momentumSum / candidateWords.length) * MOMENTUM_WEIGHT;
    }

    // Content freshness urgency — per-channel typical response time
    let urgencyBoost = 0;
    const URGENCY_MAX = config.urgencyMax;
    const medianDelay = channelMedianDelay.get(v.channelId);
    if (medianDelay !== undefined && medianDelay > 0) {
      const pubMs = rssPublishMap.get(v.videoId);
      if (pubMs) {
        const timeSincePublish = now - pubMs;
        const urgencyWindow = medianDelay * 2;
        if (timeSincePublish < urgencyWindow) {
          urgencyBoost = URGENCY_MAX * (1 - timeSincePublish / urgencyWindow);
        }
      }
    }

    // Session duration budget — penalize long videos near end of typical session
    let budgetPenalty = 0;
    if (sessionStartMs && candDur && candDur > 600) {
      const typicalDuration = typicalSessionDuration;
      if (typicalDuration > 0) {
        const sessionAge = (now - sessionStartMs) / 1000;
        const fatigueThreshold = typicalDuration * SESSION_DURATION_FATIGUE_START;
        if (sessionAge > fatigueThreshold) {
          const fatigueFraction = Math.min(1, (sessionAge - fatigueThreshold) / (typicalDuration - fatigueThreshold));
          budgetPenalty = -0.04 * fatigueFraction * Math.min(1, candDur / 3600);
        }
      }
    }

    // Return-visit channel boost — channels user returned to Explore for
    const returnCount = returnChannelCounts[v.channelId] || 0;
    const returnBoost = returnCount >= 2 ? config.returnBoost : 0;

    // Emerging creator boost — small/new channels get discovery help
    const emergingBoost = emergingChannels.has(v.channelId) ? config.emergingBoost : 0;

    const bingeDepth = channelRecentWatches.get(v.channelId) || 0;
    const bingeBoost = bingeDepth >= BINGE_EXHAUST_THRESHOLD ? BINGE_EXHAUST_PENALTY
      : bingeChannels.has(v.channelId) ? BINGE_BOOST : 0;
    let rewatchPenalty = 0;
    if (rewatchCandidateIds.has(v.videoId)) {
      const rwTier = channelDecayTier.get(v.channelId) ?? DECAY_TIER_NORMAL;
      rewatchPenalty = rwTier === DECAY_TIER_EVERGREEN ? REWATCH_PENALTY_EVERGREEN
        : rwTier === DECAY_TIER_SLOW ? config.rewatchPenaltySlow : config.rewatchPenalty;
    }

    // Trending velocity — log-scaled recent watchers within 24h
    const recentUsers = recentVideoPopularity[v.videoId] || 0;
    const trendingBoost = recentUsers >= 2
      ? Math.min(config.trendingCap, Math.log2(recentUsers) * config.trendingWeight)
      : 0;

    // Topic signal consolidation — sum all 7 topic signals, cap positive total at 0.15
    const rawTopicTotal = tagScore * 0.12 + titleSimilarity * 0.07
      + tagSimilarity * config.tagSimilarityWeight + descSimilarity * config.descSimilarityWeight
      + momentumBoost + topicFilterScore + learnedTopicAffinity + negativeKeywordPenalty;
    const topicTotal = rawTopicTotal > 0 ? Math.min(config.topicCap, rawTopicTotal) : rawTopicTotal;

    const score = affinity * config.affinityWeight + recency * config.recencyWeight + topicTotal + sessionBoost + bingeBoost
      + velocityScore * config.velocityWeight + cadenceBoost * config.cadenceWeight
      + todScore * config.todWeight + durationPenalty + stalenessPenalty + channelFatiguePenalty + liveBoost + shortsPenalty
      + channelRecency * config.channelRecencyWeight
      + dowScore * config.dowWeight + seriesBoost + popularityBoost + rewatchPenalty
      + coWatchBoost
      + ratingBoost + communityRatingScore
      + sessionDurBoost
      + urgencyBoost + budgetPenalty + returnBoost + trendingBoost + emergingBoost;

    // Accumulate signal stats for metrics
    const affinityVal = affinity * config.affinityWeight;
    const recencyVal = recency * config.recencyWeight;
    trackSignal(signalStats.affinity, affinityVal);
    trackSignal(signalStats.recency, recencyVal);
    trackSignal(signalStats.topicTotal, topicTotal);
    trackSignal(signalStats.session, sessionBoost);
    trackSignal(signalStats.trending, trendingBoost);

    // Determine dominant signal for explainability badge
    const signalContributions = [
      Math.abs(affinityVal),
      Math.abs(recencyVal + trendingBoost),
      Math.abs(topicTotal),
      Math.abs(sessionBoost),
      Math.abs(bingeBoost),
      Math.abs(seriesBoost),
      Math.abs(liveBoost),
      Math.abs(popularityBoost + communityRatingScore + coWatchBoost),
      recentSubChannelIds.has(v.channelId) ? 0.1 : 0,
      returnBoost,
      emergingBoost,
    ];
    let bestReasonIndex = 0;
    let bestVal = 0;
    for (let index = 0; index < signalContributions.length; index++) {
      if (signalContributions[index] > bestVal) {
        bestVal = signalContributions[index];
        bestReasonIndex = index;
      }
    }
    v.reason = RECOMMENDATION_REASONS[bestReasonIndex];

    return { video: v, score };
  }

  // Bound each stretch of CPU work so a cold feed can coexist with streaming
  // requests and timers in the same worker.
  const scored: ScoredExploreVideo[] = [];
  for (const video of scoredVideos) {
    const pause = pauseForCpuSlice();
    if (pause !== undefined) await pause;
    scored.push(scoreVideo(video));
  }

  // Mix in related videos from non-subscribed channels
  const rssVideoIds = new Set(allVideos.map(v => v.videoId));
  // Ensure every channel seen in the flattened feed is represented.
  for (const v of allVideos) subscribedChannels.add(v.channelId);

  if (recentWatchIds.length > 0) {
    // Count how many source videos suggested each related video (reuses relatedRows from 4d)
    const relatedMap = new Map<string, { video: ExploreVideo; sourceCount: number }>();
    for (const r of relatedRows) {
      // Exclude subscribed channels, muted channels, already-in-RSS videos, and fully-watched
      if (subscribedChannels.has(r.channel_id)) continue;
      if (mutedChannelIds.has(r.channel_id)) continue;
      if (rssVideoIds.has(r.video_id)) continue;
      const wt = watchMap.get(r.video_id);
      if (wt && wt.duration > 0 && wt.completion >= 0.9) continue;
      if (taggedSet.has(r.video_id)) continue;
      if (dismissedSet.has(r.video_id)) continue;
      if (personalRatings.get(r.video_id) === -1) continue;

      const existing = relatedMap.get(r.video_id);
      if (existing) {
        existing.sourceCount++;
      } else {
        relatedMap.set(r.video_id, {
          video: {
            videoId: r.video_id,
            title: r.title,
            thumbnail: `https://i.ytimg.com/vi/${r.video_id}/mqdefault.jpg`,
            channelTitle: r.channel_title,
            channelId: r.channel_id,
            publishedAt: '', // related videos don't have exact dates
          },
          sourceCount: 1,
        });
      }
    }
    // Score related videos: 0.3 + min(1, sourceCount/3) * 0.3 + session bonus → range 0.3–0.75
    for (const entry of relatedMap.values()) {
      const sessionBonus = sessionRelatedSourceCount.get(entry.video.videoId) || 0;
      const relScore = 0.3 + Math.min(1, entry.sourceCount / 3) * 0.3
        + (sessionBonus > 0 ? SESSION_BOOST * Math.min(1, sessionBonus / 2) : 0);
      scored.push({ video: entry.video, score: relScore });
    }
  }

  // Score decomposition logging — emit aggregate signal averages
  const n = scoredVideos.length || 1;
  let topScore = 0;
  let bottomScore = 0;
  if (scored.length > 0) {
    topScore = -Infinity;
    bottomScore = Infinity;
    for (const entry of scored) {
      if (entry.score > topScore) topScore = entry.score;
      if (entry.score < bottomScore) bottomScore = entry.score;
    }
  }
  if (instrument) {
    logger.sampledInfo('explore-scores', 'explore-scores', {
      userId,
      candidates: scoredVideos.length,
      meaningful: meaningfulWatches.length,
      coldStart: isColdStart,
      avgAffinity: (signalStats.affinity.sum / n).toFixed(4),
      avgRecency: (signalStats.recency.sum / n).toFixed(4),
      avgTopicTotal: (signalStats.topicTotal.sum / n).toFixed(4),
      avgSession: (signalStats.session.sum / n).toFixed(4),
      avgTrending: (signalStats.trending.sum / n).toFixed(4),
      topScore: topScore.toFixed(4),
      bottomScore: bottomScore.toFixed(4),
    });
  }

  // Score normalization — min-max normalize all scores to [0, 1]
  if (scored.length > 1) {
    const range = topScore - bottomScore;
    if (range > 0) {
      for (const entry of scored) {
        entry.score = (entry.score - bottomScore) / range;
      }
    }
  }

  return { scored, isColdStart, rssVideoIds, signalStats, count: n };
}

export type ExploreScores = Awaited<ReturnType<typeof scoreExploreCandidates>>;
