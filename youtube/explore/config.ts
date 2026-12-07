import { operationalEnvironment } from '../../lib/runtime-config.js';

/** Typed configuration for all explore algorithm weights, thresholds, and slot counts. */
export interface ExploreConfig {
  // Core weights
  affinityWeight: number;
  recencyWeight: number;
  topicCap: number;
  topicAffinityWeight: number;
  velocityWeight: number;
  cadenceWeight: number;
  todWeight: number;
  channelRecencyWeight: number;
  dowWeight: number;
  // Boosts/penalties
  sessionBoost: number;
  seriesBoost: number;
  seriesNextBoost: number;
  bingeBoost: number;
  bingeExhaustPenalty: number;
  shortsPenalty: number;
  liveBoost: number;
  upcomingBoost: number;
  emergingBoost: number;
  personalRatingUpBoost: number;
  personalRatingDownPenalty: number;
  communityRatingWeight: number;
  communityRatingCap: number;
  ratingChannelBoost: number;
  ratingChannelCap: number;
  popularityWeight: number;
  popularityCap: number;
  trendingWeight: number;
  trendingCap: number;
  cowatchWeight: number;
  cowatchCap: number;
  tagSimilarityWeight: number;
  descSimilarityWeight: number;
  topicFilterBoost: number;
  topicFilterSuppress: number;
  negativeKeywordPenalty: number;
  momentumWeight: number;
  urgencyMax: number;
  returnBoost: number;
  watchLaterChannelBoost: number;
  watchLaterChannelCap: number;
  rewatchPenalty: number;
  rewatchPenaltySlow: number;
  // Half-lives
  affinityHalfLifeDays: number;
  velocityHalfLifeMs: number;
  ctrHalfLifeDays: number;
  channelRecencyHalfLifeHours: number;
  momentumHalfLifeHours: number;
  // Thresholds
  shortsDurationThreshold: number;
  channelStalenessThresholdDays: number;
  dormancyThresholdDays: number;
  bingeThreshold: number;
  bingeExhaustThreshold: number;
  minSeriesWatches: number;
  seriesGapTolerance: number;
  // Slots
  baseDeepCutSlots: number;
  baseExplorationSlots: number;
  diversitySlots: number;
  topCount: number;
  emergingSlots: number;
  // Cold start overrides
  coldStartPopularityWeight: number;
  coldStartPopularityCap: number;
  coldStartCommunityRatingWeight: number;
  coldStartCommunityRatingCap: number;
}

export const DEFAULT_EXPLORE_CONFIG: ExploreConfig = {
  // Core weights
  affinityWeight: 0.32,
  recencyWeight: 0.25,
  topicCap: 0.15,
  topicAffinityWeight: 0.10,
  velocityWeight: 0.07,
  cadenceWeight: 0.05,
  todWeight: 0.05,
  channelRecencyWeight: 0.04,
  dowWeight: 0.03,
  // Boosts/penalties
  sessionBoost: 0.12,
  seriesBoost: 0.10,
  seriesNextBoost: 0.15,
  bingeBoost: 0.08,
  bingeExhaustPenalty: -0.04,
  shortsPenalty: -0.04,
  liveBoost: 0.10,
  upcomingBoost: 0.04,
  emergingBoost: 0.06,
  personalRatingUpBoost: 0.15,
  personalRatingDownPenalty: -0.10,
  communityRatingWeight: 0.04,
  communityRatingCap: 0.04,
  ratingChannelBoost: 0.05,
  ratingChannelCap: 0.20,
  popularityWeight: 0.03,
  popularityCap: 0.06,
  trendingWeight: 0.04,
  trendingCap: 0.08,
  cowatchWeight: 0.05,
  cowatchCap: 0.08,
  tagSimilarityWeight: 0.06,
  descSimilarityWeight: 0.04,
  topicFilterBoost: 0.06,
  topicFilterSuppress: -0.06,
  negativeKeywordPenalty: -0.03,
  momentumWeight: 0.05,
  urgencyMax: 0.06,
  returnBoost: 0.04,
  watchLaterChannelBoost: 0.08,
  watchLaterChannelCap: 0.24,
  rewatchPenalty: -0.15,
  rewatchPenaltySlow: -0.05,
  // Half-lives
  affinityHalfLifeDays: 14,
  velocityHalfLifeMs: 48 * 60 * 60 * 1000,
  ctrHalfLifeDays: 21,
  channelRecencyHalfLifeHours: 168,
  momentumHalfLifeHours: 24,
  // Thresholds
  shortsDurationThreshold: 60,
  channelStalenessThresholdDays: 60,
  dormancyThresholdDays: 45,
  bingeThreshold: 3,
  bingeExhaustThreshold: 5,
  minSeriesWatches: 2,
  seriesGapTolerance: 3,
  // Slots
  baseDeepCutSlots: 4,
  baseExplorationSlots: 6,
  diversitySlots: 6,
  topCount: 60,
  emergingSlots: 2,
  // Cold start overrides
  coldStartPopularityWeight: 0.08,
  coldStartPopularityCap: 0.12,
  coldStartCommunityRatingWeight: 0.10,
  coldStartCommunityRatingCap: 0.08,
};

export const TIME_SLOTS = 4;
export const DOW_SLOTS = 7;
export const DEEP_CUT_MIN_AGE_DAYS = 7;
export const SESSION_DURATION_MIN_SECONDS = 60;
export const SESSION_DURATION_FATIGUE_START = 0.7;
export const DECAY_TIER_FAST = 0;
export const DECAY_TIER_NORMAL = 1;
export const DECAY_TIER_SLOW = 2;
export const DECAY_TIER_EVERGREEN = 3;
export const DECAY_HALF_LIVES = [24, 72, 336, 2016]; // hours: 1d, 3d, 14d, 12w
export const NEW_SUB_RAMP_DAYS = 14;
export const EXPLORE_RICH_SCORE_CANDIDATE_LIMIT = Math.max(100, Number(operationalEnvironment.EXPLORE_RICH_SCORE_CANDIDATE_LIMIT) || 2000);
export const EXPLORE_RICH_TEXT_CANDIDATE_LIMIT = Math.max(100, Number(operationalEnvironment.EXPLORE_RICH_TEXT_CANDIDATE_LIMIT) || 800);
export const EXPLORE_PERSONAL_HISTORY_LIMIT = Math.min(1000, Math.max(100,
  Number(operationalEnvironment.EXPLORE_PERSONAL_HISTORY_LIMIT) || 500));
export const EXPLORE_COWATCH_MAX_AGE_DAYS = Math.max(7, Number(operationalEnvironment.EXPLORE_COWATCH_MAX_AGE_DAYS) || 90);
export const EXPLORE_COWATCH_MAX_USERS = Math.max(10, Number(operationalEnvironment.EXPLORE_COWATCH_MAX_USERS) || 500);
