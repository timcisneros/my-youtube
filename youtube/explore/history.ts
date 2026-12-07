import type { ExploreCatalog } from './catalog.js';
import { DECAY_TIER_EVERGREEN, DECAY_TIER_FAST, DECAY_TIER_SLOW } from './config.js';
import type { ExploreDatabase, ExploreRun, ExploreWatchTimes } from './types.js';

const WATCH_TIME_REFERENCE_SECONDS = 600; // 10 minutes — neutral point for duration weighting

const FAST_KEYWORDS = new Set([
  'news', 'breaking', 'react', 'reaction', 'reacting', 'drama', 'update',
  'leaked', 'exposed', 'controversy', 'responds', 'response', 'addressed',
  'callout', 'beef', 'recap', 'today', 'tonight', 'yesterday', 'weekly', 'daily',
]);

const SLOW_KEYWORDS = new Set([
  'tutorial', 'guide', 'howto', 'learn', 'course', 'lesson', 'explained',
  'explanation', 'fundamentals', 'basics', 'beginner', 'advanced',
  'masterclass', 'workshop', 'lecture', 'education', 'teaching',
  'documentation', 'reference', 'setup', 'install', 'installation',
  'review', 'comparison', 'versus',
]);

const EVERGREEN_KEYWORDS = new Set([
  'music', 'song', 'album', 'mix', 'playlist', 'remix',
  'ambient', 'lofi', 'chill', 'relaxing', 'meditation', 'sleep',
  'asmr', 'rain', 'nature', 'sounds',
  'podcast', 'interview', 'conversation', 'discussion',
  'documentary', 'essay', 'analysis',
]);

export function extractEpisodeNumber(title: string): number | null {
  const patterns = [
    /S\d+E(\d+)/i,                    // S2E3
    /season\s*\d+\s*episode\s*(\d+)/i, // Season 2 Episode 3
    /[Ee]pisode\s*(\d+)/,             // Episode 12
    /[Ee]p\.?\s*(\d+)/,               // Ep 4, Ep. 4
    /[Pp]art\s*(\d+)/,                // Part 3
    /[Dd]ay\s*(\d+)/,                 // Day 14
    /#(\d+)/,                          // #5
    /\|\s*(\d+)\s*$/,                  // "Title | 42"
    /(?:^|\s)(\d+)\s*$/,              // trailing standalone number
  ];
  for (const re of patterns) {
    const m = title.match(re);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > 0 && n < 10000) return n;
    }
  }
  return null;
}

interface HistoryInputs {
  database: ExploreDatabase;
  run: ExploreRun;
  catalog: ExploreCatalog;
  watchTimes: ExploreWatchTimes;
  recentSubDates: Awaited<ReturnType<ExploreDatabase['getRecentSubscriptionDates']>>;
}

export async function buildExploreHistory(inputs: HistoryInputs) {
  const { database, run, catalog, watchTimes, recentSubDates } = inputs;
  const { now, config, cachedTokens } = run;
  const { videoChannelMap, videoTitleMap, rssPublishMap } = catalog;

  // Get all watch times — compute time-decayed channel affinity + abandon counts
  const watchMap = new Map<string, ExploreWatchTimes[number]>();
  const AFFINITY_HALF_LIFE_DAYS = config.affinityHalfLifeDays;
  const channelWatches = new Map<string, { decayedCount: number; decayedCompletion: number }>();
  const channelRawCompletion = new Map<string, { count: number; totalCompletion: number }>();
  const channelAbandons = new Map<string, number>();
  const channelDelays = new Map<string, { totalDelay: number; count: number }>();
  let totalDecayedWatches = 0;
  const channelLastWatchMs = new Map<string, number>();

  for (const wt of watchTimes) {
    watchMap.set(wt.video_id, wt);
    const chId = videoChannelMap.get(wt.video_id);
    if (chId && wt.duration > 0) {
      const watchMs = new Date(wt.updated_at).getTime();
      if (watchMs > (channelLastWatchMs.get(chId) || 0)) channelLastWatchMs.set(chId, watchMs);
      const ageDays = (now - watchMs) / (1000 * 60 * 60 * 24);
      const decay = Math.exp(-ageDays / AFFINITY_HALF_LIFE_DAYS);
      const completion = wt.completion;
      // Absolute watch time weighting: log-scale by duration
      const watchSeconds = completion * wt.duration;
      const durationWeight = Math.log2(1 + watchSeconds / WATCH_TIME_REFERENCE_SECONDS);
      const weightedDecay = decay * durationWeight;
      const entry = channelWatches.get(chId) || { decayedCount: 0, decayedCompletion: 0 };
      entry.decayedCount += weightedDecay;
      entry.decayedCompletion += completion * weightedDecay;
      channelWatches.set(chId, entry);
      totalDecayedWatches += weightedDecay;

      const rawEntry = channelRawCompletion.get(chId) || { count: 0, totalCompletion: 0 };
      rawEntry.count++;
      rawEntry.totalCompletion += completion;
      channelRawCompletion.set(chId, rawEntry);

      // Track abandons: longer videos with less than 10% watched
      if (wt.duration > config.shortsDurationThreshold && wt.completion < 0.1) {
        channelAbandons.set(chId, (channelAbandons.get(chId) || 0) + 1);
      }

      // Track watch velocity — delay from publish to watch
      const pubMs = rssPublishMap.get(wt.video_id);
      if (pubMs) {
        const delay = Math.max(0, watchMs - pubMs);
        const d = channelDelays.get(chId) || { totalDelay: 0, count: 0 };
        d.totalDelay += delay;
        d.count++;
        channelDelays.set(chId, d);
      }
    }
  }

  // Per-channel median response delay — for freshness urgency
  const channelMedianDelay = new Map<string, number>();
  for (const [chId, d] of channelDelays) {
    if (d.count < 2) continue;
    // Use average as proxy (true median would need stored individual delays)
    channelMedianDelay.set(chId, d.totalDelay / d.count);
  }

  // New subscription ramp — smooth exponential decay over 14 days
  const recentSubChannelIds = new Set(recentSubDates.keys());
  const subDates = recentSubDates;

  // Session context — find videos related to the 3 most recently watched
  const meaningfulWatches = watchTimes
    .filter(wt => wt.duration > 0 && wt.completion > 0.3)
    .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
  const recentWatchIds = meaningfulWatches.slice(0, 50).map(wt => wt.video_id);
  // Start this bounded lookup while CPU-only affinity work proceeds below.
  // The result is also included in the scoped signal query so dismissed or
  // negatively-rated related videos cannot be reintroduced later.
  const relatedRowsPromise = recentWatchIds.length > 0
    ? Promise.resolve(database.getRelatedVideosForSources(recentWatchIds))
    : Promise.resolve([]);

  const SESSION_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
  const SESSION_MAX_SEEDS = 8;

  // Detect current session: meaningful watches within 2-hour window
  const sessionCutoff = now - SESSION_WINDOW_MS;
  const currentSessionWatches = meaningfulWatches.filter(
    wt => new Date(wt.updated_at).getTime() >= sessionCutoff
  );

  // Use full session as seeds (up to cap), fall back to 3 most recent if no active session
  const sessionSeeds = currentSessionWatches.length >= 2
    ? currentSessionWatches.slice(0, SESSION_MAX_SEEDS)
    : meaningfulWatches.slice(0, 3);

  const recentSessionIds = sessionSeeds.map(wt => wt.video_id);
  const sessionRelatedIds = new Set<string>();
  const sessionRelatedSourceCount = new Map<string, number>();
  if (recentSessionIds.length > 0) {
    const recentSessionIdSet = new Set(recentSessionIds);
    for (const r of await relatedRowsPromise) {
      if (!recentSessionIdSet.has(r.source_video_id)) continue;
      sessionRelatedIds.add(r.video_id);
      sessionRelatedSourceCount.set(
        r.video_id,
        (sessionRelatedSourceCount.get(r.video_id) || 0) + 1
      );
    }
  }

  // Cross-session topic momentum — 48h keyword profile with 24h half-life
  const MOMENTUM_HALF_LIFE_HOURS = config.momentumHalfLifeHours;
  const MOMENTUM_WINDOW_MS = config.momentumHalfLifeHours * 2 * 60 * 60 * 1000;
  const momentumKeywordWeights = new Map<string, number>();
  for (const wt of meaningfulWatches) {
    const watchMs = new Date(wt.updated_at).getTime();
    if (now - watchMs > MOMENTUM_WINDOW_MS) break; // sorted newest-first
    const title = videoTitleMap.get(wt.video_id);
    if (!title || wt.duration <= 0) continue;
    const hoursSinceWatch = (now - watchMs) / (1000 * 60 * 60);
    const recencyWeight = Math.exp(-hoursSinceWatch / MOMENTUM_HALF_LIFE_HOURS);
    const completion = wt.completion;
    for (const kw of cachedTokens(title)) {
      momentumKeywordWeights.set(kw, Math.max(momentumKeywordWeights.get(kw) || 0, recencyWeight * completion));
    }
  }

  // Session-type detection — prefer candidates matching session viewing mode
  const sessionDurValues = sessionSeeds.map(watch => Number(watch.duration) || 0)
    .filter(d => d > config.shortsDurationThreshold)
    .sort((a, b) => a - b);
  const sessionMedianDuration = sessionDurValues.length >= 2
    ? sessionDurValues[Math.floor(sessionDurValues.length / 2)]
    : 0;

  // Binge detection — per-channel burst in recent session
  const BINGE_THRESHOLD = config.bingeThreshold;
  const BINGE_WINDOW_MS = 2 * 60 * 60 * 1000;
  const bingeChannels = new Set<string>();
  const recentCutoff = now - BINGE_WINDOW_MS;
  const channelRecentWatches = new Map<string, number>();
  for (const wt of meaningfulWatches) {
    const watchTime = new Date(wt.updated_at).getTime();
    if (watchTime < recentCutoff) break; // sorted newest-first
    const chId = videoChannelMap.get(wt.video_id);
    if (!chId) continue;
    const count = (channelRecentWatches.get(chId) || 0) + 1;
    channelRecentWatches.set(chId, count);
    if (count >= BINGE_THRESHOLD) bingeChannels.add(chId);
  }

  // Duration preference — compute median from meaningful watches
  const durationValues = meaningfulWatches.slice(0, 100)
    .map(watch => Number(watch.duration) || 0)
    .filter(d => d > config.shortsDurationThreshold)
    .sort((a, b) => a - b);
  const medianDuration = durationValues.length > 0
    ? durationValues[Math.floor(durationValues.length / 2)]
    : 0;

  // Title keyword similarity — completion-weighted keywords from last 10 meaningful watches
  const recentKeywordWeights = new Map<string, number>();
  for (const wt of meaningfulWatches.slice(0, 10)) {
    const title = videoTitleMap.get(wt.video_id);
    if (!title || wt.duration <= 0) continue;
    const completion = wt.completion;
    for (const kw of cachedTokens(title)) {
      recentKeywordWeights.set(kw, Math.max(recentKeywordWeights.get(kw) || 0, completion));
    }
  }

  // Negative keywords from abandoned watches
  const negativeKeywords = new Set<string>();
  for (const wt of watchTimes) {
    if (wt.duration > config.shortsDurationThreshold && wt.completion < 0.1) {
      const title = videoTitleMap.get(wt.video_id);
      if (title) {
        for (const kw of cachedTokens(title)) {
          if (!recentKeywordWeights.has(kw)) negativeKeywords.add(kw);
        }
      }
    }
  }

  // Series detection — recurring title patterns per channel
  const channelTitleTokens = new Map<string, Map<string, number>>();
  for (const wt of meaningfulWatches.slice(0, 30)) {
    const chId = videoChannelMap.get(wt.video_id);
    const title = videoTitleMap.get(wt.video_id);
    if (!chId || !title) continue;
    let tokens = channelTitleTokens.get(chId);
    if (!tokens) {
      tokens = new Map<string, number>();
      channelTitleTokens.set(chId, tokens);
    }
    for (const kw of cachedTokens(title)) {
      tokens.set(kw, (tokens.get(kw) || 0) + 1);
    }
  }

  const channelSeriesTokens = new Map<string, Set<string>>();
  for (const [chId, tokens] of channelTitleTokens) {
    const seriesTokens = new Set<string>();
    for (const [token, count] of tokens) {
      if (count >= config.minSeriesWatches) seriesTokens.add(token);
    }
    if (seriesTokens.size > 0) channelSeriesTokens.set(chId, seriesTokens);
  }

  // Series episode tracking — highest watched episode + watched episode set per channel
  const channelMaxWatchedEpisode = new Map<string, number>();
  const channelWatchedEpisodes = new Map<string, Set<number>>();
  for (const wt of meaningfulWatches.slice(0, 30)) {
    const chId = videoChannelMap.get(wt.video_id);
    const title = videoTitleMap.get(wt.video_id);
    if (!chId || !title || !channelSeriesTokens.has(chId)) continue;
    const seriesTokens = channelSeriesTokens.get(chId)!;
    const words = cachedTokens(title);
    let overlap = 0;
    for (const w of words) if (seriesTokens.has(w)) overlap++;
    if (seriesTokens.size > 0 && overlap / seriesTokens.size >= 0.5) {
      const epNum = extractEpisodeNumber(title);
      if (epNum !== null) {
        const current = channelMaxWatchedEpisode.get(chId) || 0;
        if (epNum > current) channelMaxWatchedEpisode.set(chId, epNum);
        let epSet = channelWatchedEpisodes.get(chId);
        if (!epSet) { epSet = new Set(); channelWatchedEpisodes.set(chId, epSet); }
        epSet.add(epNum);
      }
    }
  }

  // Series completion detection — suppress boost for fully-watched series
  const channelSeriesComplete = new Set<string>();
  for (const [chId, watchedEps] of channelWatchedEpisodes) {
    const maxEp = channelMaxWatchedEpisode.get(chId);
    if (maxEp !== undefined && maxEp >= config.minSeriesWatches && watchedEps.size >= maxEp * 0.8) {
      channelSeriesComplete.add(chId);
    }
  }

  // Content-category decay tiers — classify channels by title keywords
  const channelCategoryHits = new Map<string, [number, number, number]>();
  for (const [videoId, title] of videoTitleMap) {
    const chId = videoChannelMap.get(videoId);
    if (!chId) continue;
    let hits = channelCategoryHits.get(chId);
    if (!hits) { hits = [0, 0, 0]; channelCategoryHits.set(chId, hits); }
    const words = cachedTokens(title);
    for (const w of words) {
      if (FAST_KEYWORDS.has(w)) hits[0]++;
      if (SLOW_KEYWORDS.has(w)) hits[1]++;
      if (EVERGREEN_KEYWORDS.has(w)) hits[2]++;
    }
  }

  const channelDecayTier = new Map<string, number>();
  for (const [chId, [fast, slow, evergreen]] of channelCategoryHits) {
    const total = fast + slow + evergreen;
    if (total === 0) continue;
    const threshold = total * 0.4;
    if (evergreen >= threshold) channelDecayTier.set(chId, DECAY_TIER_EVERGREEN);
    else if (slow >= threshold) channelDecayTier.set(chId, DECAY_TIER_SLOW);
    else if (fast >= threshold) channelDecayTier.set(chId, DECAY_TIER_FAST);
  }
  const relatedRows = await relatedRowsPromise;

  return {
    relatedRows,
    watchMap,
    channelWatches,
    channelRawCompletion,
    channelAbandons,
    channelDelays,
    channelMedianDelay,
    channelLastWatchMs,
    totalDecayedWatches,
    subDates,
    recentSubChannelIds,
    meaningfulWatches,
    recentWatchIds,
    sessionRelatedIds,
    sessionRelatedSourceCount,
    momentumKeywordWeights,
    sessionMedianDuration,
    channelRecentWatches,
    bingeChannels,
    medianDuration,
    recentKeywordWeights,
    negativeKeywords,
    channelSeriesTokens,
    channelMaxWatchedEpisode,
    channelWatchedEpisodes,
    channelSeriesComplete,
    channelDecayTier,
  };
}

export type ExploreHistory = Awaited<ReturnType<typeof buildExploreHistory>>;
