import type { ExploreCatalog } from './catalog.js';
import { DOW_SLOTS, TIME_SLOTS } from './config.js';
import type { ExploreHistory } from './history.js';
import type { ExploreDatabase, ExploreRun } from './types.js';

const REWATCH_COMPLETION_THRESHOLD = 0.8;
const REWATCH_MIN_WATCHES = 5;

function expectedCTR(pos: number): number {
  return 1 / (1 + Math.log2(1 + pos));
}

/** Map hour (0-23) to one of 4 six-hour time-of-day slots. */
function getTimeSlot(hour: number): number {
  return Math.floor(hour / 6); // 0=night, 1=morning, 2=afternoon, 3=evening
}

interface FeedbackInputs {
  userId: string;
  database: ExploreDatabase;
  run: ExploreRun;
  catalog: ExploreCatalog;
  history: ExploreHistory;
}

export async function loadExploreFeedback(inputs: FeedbackInputs) {
  const { userId, database, run, catalog, history } = inputs;
  const { now, config } = run;
  const { allVideos, videoChannelMap } = catalog;
  const { relatedRows, watchMap, meaningfulWatches, channelRawCompletion } = history;

  // Candidate-scoped state is enough for per-video filters. Historical
  // channel behavior comes from the incremental user/channel rollup, so old
  // watch IDs no longer inflate every UNION branch in the signal query.
  const relevantVideoIds = new Set(allVideos.map(video => video.videoId));
  const relevantChannelIds = new Set(videoChannelMap.values());
  for (const row of relatedRows) {
    relevantVideoIds.add(row.video_id);
    relevantVideoIds.add(row.source_video_id);
    if (row.channel_id) relevantChannelIds.add(row.channel_id);
  }
  const {
    exploreBounces,
    exploreEvents,
    topicFilterRows,
    taggedVideoIds,
    dismissedVideoIds,
    boostedChannelIdRows,
    mutedChannelIdRows,
    watchLaterVideoIdRows,
    ratingRows,
    returnChannelCounts,
    channelBehaviors,
    eventDurations,
  } = await database.getExploreUserSignals(
    userId,
    [...relevantVideoIds],
    [...relevantChannelIds],
    90,
  );

  // Explore click-through data — completion-weighted, time-decayed.
  //     Each click's value = watch completion ratio (0.0–1.0).
  //     Impressions and clicks decay with a 21-day half-life.
  //     Bounced clicks use reduced weight based on bounce seconds.
  const CTR_HALF_LIFE_DAYS = config.ctrHalfLifeDays;
  const bounceMap = new Map<string, number>();
  const channelBounceCount = new Map<string, number>();
  for (const b of exploreBounces) {
    bounceMap.set(b.video_id, b.bounce_seconds);
    channelBounceCount.set(b.channel_id, (channelBounceCount.get(b.channel_id) || 0) + 1);
  }
  const channelImpressions = new Map<string, number>();
  const channelWeightedClicks = new Map<string, number>();
  const videoImpressionCount = new Map<string, number>();
  const videoClickCompletion = new Map<string, number>();
  const DEFAULT_CLICK_WEIGHT = 0.5;
  for (const ev of exploreEvents) {
    // Skip shorts from CTR data — they inflate impressions and skew channel CTR
    const evDur = eventDurations[ev.video_id];
    if (evDur !== undefined && evDur > 0 && evDur <= config.shortsDurationThreshold) continue;

    const eventAgeDays = (now - new Date(ev.created_at).getTime()) / (1000 * 60 * 60 * 24);
    const eventDecay = Math.exp(-eventAgeDays * Math.LN2 / CTR_HALF_LIFE_DAYS);
    // Position bias correction — weight by inverse expected CTR
    // Old rows have position=0 → expectedCTR(0)=1.0 → posWeight=1.0 (no distortion)
    const posWeight = 1 / expectedCTR(ev.position);
    if (ev.event_type === 'impression') {
      const decayedImpressions = ev.impression_count * eventDecay * posWeight;
      channelImpressions.set(ev.channel_id, (channelImpressions.get(ev.channel_id) || 0) + decayedImpressions);
      videoImpressionCount.set(ev.video_id, ev.impression_count); // raw count for staleness
    } else if (ev.event_type === 'click') {
      const bounceSeconds = bounceMap.get(ev.video_id);
      let clickWeight: number;
      if (bounceSeconds !== undefined) {
        // Quick-bounce: reduced click weight (10s→0.08, 30s→0.25, 60s→0.50)
        clickWeight = Math.max(0.05, bounceSeconds / 120);
      } else {
        const wt = watchMap.get(ev.video_id);
        clickWeight = (wt && wt.duration > 0)
          ? wt.completion
          : DEFAULT_CLICK_WEIGHT;
      }
      videoClickCompletion.set(ev.video_id, clickWeight);
      channelWeightedClicks.set(
        ev.channel_id,
        (channelWeightedClicks.get(ev.channel_id) || 0) + clickWeight * eventDecay * posWeight
      );
    }
  }

  // Channel-level impression fatigue — aggregate raw impressions and meaningful clicks per channel
  const channelTotalImpressions = new Map<string, number>();
  const channelTotalMeaningfulClicks = new Map<string, number>();
  for (const [channelId, behavior] of Object.entries(channelBehaviors)) {
    channelTotalImpressions.set(channelId, behavior.impressions);
    channelTotalMeaningfulClicks.set(channelId, behavior.clicks);
  }
  for (const ev of exploreEvents) {
    if (channelBehaviors[ev.channel_id]) continue;
    if (ev.event_type === 'impression') {
      channelTotalImpressions.set(ev.channel_id, (channelTotalImpressions.get(ev.channel_id) || 0) + ev.impression_count);
    } else if (ev.event_type === 'click') {
      const wt = watchMap.get(ev.video_id);
      const completion = (wt && wt.duration > 0)
        ? wt.completion
        : DEFAULT_CLICK_WEIGHT;
      if (completion >= 0.1) {
        channelTotalMeaningfulClicks.set(ev.channel_id, (channelTotalMeaningfulClicks.get(ev.channel_id) || 0) + 1);
      }
    }
  }

  // Topic filters — explicit user preferences for cross-channel topics
  const topicBoosts = new Set<string>();
  const topicSuppressions = new Set<string>();
  for (const tf of topicFilterRows) {
    if (tf.filter === 'boost') topicBoosts.add(tf.topic);
    else topicSuppressions.add(tf.topic);
  }

  // Time-of-day affinity — per-channel slot profile from meaningful watches
  const channelSlotCounts = new Map<string, number[]>();
  const channelTotalTod = new Map<string, number>();
  const currentSlot = getTimeSlot(new Date().getHours());

  for (const wt of meaningfulWatches) {
    const chId = videoChannelMap.get(wt.video_id);
    if (!chId) continue;
    const hour = new Date(wt.updated_at).getHours();
    const slot = getTimeSlot(hour);
    let counts = channelSlotCounts.get(chId);
    if (!counts) {
      counts = new Array(TIME_SLOTS).fill(0);
      channelSlotCounts.set(chId, counts);
    }
    counts[slot]++;
    channelTotalTod.set(chId, (channelTotalTod.get(chId) || 0) + 1);
  }

  // Day-of-week affinity — per-channel weekday/weekend profile
  const channelDowCounts = new Map<string, number[]>();
  const channelTotalDow = new Map<string, number>();
  const currentDow = new Date().getDay();

  for (const wt of meaningfulWatches) {
    const chId = videoChannelMap.get(wt.video_id);
    if (!chId) continue;
    const dow = new Date(wt.updated_at).getDay();
    let counts = channelDowCounts.get(chId);
    if (!counts) {
      counts = new Array(DOW_SLOTS).fill(0);
      channelDowCounts.set(chId, counts);
    }
    counts[dow]++;
    channelTotalDow.set(chId, (channelTotalDow.get(chId) || 0) + 1);
  }

  // Watch completeness trend — detect rising/falling interest per channel
  const MIN_TREND_WATCHES = 6;
  const channelCompletionsByRecency = new Map<string, number[]>();

  for (const wt of meaningfulWatches) {
    const chId = videoChannelMap.get(wt.video_id);
    if (!chId || wt.duration <= 0) continue;
    const completion = wt.completion;
    let completions = channelCompletionsByRecency.get(chId);
    if (!completions) {
      completions = [];
      channelCompletionsByRecency.set(chId, completions);
    }
    completions.push(completion); // already sorted newest-first from meaningfulWatches
  }

  const channelTrendMultiplier = new Map<string, number>();
  for (const [chId, completions] of channelCompletionsByRecency) {
    if (completions.length < MIN_TREND_WATCHES) continue;
    const half = Math.floor(completions.length / 2);
    const recentHalf = completions.slice(0, half);
    const olderHalf = completions.slice(half);
    const recentMedian = recentHalf[Math.floor(recentHalf.length / 2)];
    const olderMedian = olderHalf[Math.floor(olderHalf.length / 2)];
    if (olderMedian <= 0) continue;
    // slope: positive = rising interest, negative = fatigue
    const slope = (recentMedian - olderMedian) / olderMedian;
    // Clamp to 0.85–1.15 multiplier range
    channelTrendMultiplier.set(chId, Math.max(0.85, Math.min(1.15, 1 + slope * 0.5)));
  }

  // Get tagged video IDs — compute per-channel tag count
  const taggedSet = new Set(taggedVideoIds);

  // Get dismissed video IDs
  const dismissedSet = new Set(dismissedVideoIds);

  // Channel boosts — explicit positive signal from user
  const boostedChannelIds = new Set(boostedChannelIdRows);

  // Channel mutes — hard exclude
  const mutedChannelIds = new Set(mutedChannelIdRows);

  // Watch later channel affinity boost
  const watchLaterVideoIds = new Set(watchLaterVideoIdRows);
  const watchLaterChannelCount = new Map<string, number>();
  for (const vid of watchLaterVideoIds) {
    const chId = videoChannelMap.get(vid);
    if (chId) watchLaterChannelCount.set(chId, (watchLaterChannelCount.get(chId) || 0) + 1);
  }

  // Video ratings — explicit per-video thumbs up/down
  const personalRatings = new Map<string, number>();
  const ratedUpChannels = new Map<string, number>();
  for (const r of ratingRows) {
    personalRatings.set(r.video_id, r.rating);
    if (r.rating === 1) {
      const chId = videoChannelMap.get(r.video_id);
      if (chId) ratedUpChannels.set(chId, (ratedUpChannels.get(chId) || 0) + 1);
    }
  }

  // Rewatch-eligible channels — comfort channels with high engagement + explicit intent
  const rewatchEligibleChannels = new Set<string>();
  for (const [chId, raw] of channelRawCompletion) {
    if (raw.count < REWATCH_MIN_WATCHES) continue;
    if (raw.totalCompletion / raw.count < REWATCH_COMPLETION_THRESHOLD) continue;
    if (boostedChannelIds.has(chId) || watchLaterChannelCount.has(chId)) {
      rewatchEligibleChannels.add(chId);
    }
  }

  const channelTagCount = new Map<string, number>();
  for (const vid of taggedVideoIds) {
    const chId = videoChannelMap.get(vid);
    if (chId) {
      channelTagCount.set(chId, (channelTagCount.get(chId) || 0) + 1);
    }
  }

  return {
    topicFilterRows,
    boostedChannelIdRows,
    mutedChannelIdRows,
    watchLaterVideoIdRows,
    ratingRows,
    returnChannelCounts,
    channelBounceCount,
    channelImpressions,
    channelWeightedClicks,
    videoImpressionCount,
    videoClickCompletion,
    channelTotalImpressions,
    channelTotalMeaningfulClicks,
    topicBoosts,
    topicSuppressions,
    channelSlotCounts,
    channelTotalTod,
    currentSlot,
    channelDowCounts,
    channelTotalDow,
    currentDow,
    channelTrendMultiplier,
    taggedSet,
    dismissedSet,
    boostedChannelIds,
    mutedChannelIds,
    watchLaterChannelCount,
    personalRatings,
    ratedUpChannels,
    rewatchEligibleChannels,
    channelTagCount,
  };
}

export type ExploreFeedback = Awaited<ReturnType<typeof loadExploreFeedback>>;
