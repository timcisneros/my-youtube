import { operationalEnvironment } from './runtime-config.js';
/**
 * Bounded extraction strategy shared by web and worker processes.
 *
 * Interactive playback starts with the lightweight Innertube request and
 * hedges yt-dlp shortly afterwards. Background work keeps yt-dlp first for its
 * broader metadata compatibility. The first usable result wins and losing
 * work is aborted.
 */
import { extractViaInnertube } from '../extractors.js';
import { ytdlpArgs } from '../ytdlp.js';
import { extractViaYtdlp, extractViaYtdlpAlt } from './ytdlp-extract.js';
import LRUMap from './lru-map.js';
import type { ExtractionInfo, SlotRunner } from './ytdlp-extract.js';
import {
  RICH_EXTRACTION,
  BASIC_EXTRACTION,
  hasAdaptiveMedia,
  hasCaptionTracks,
  mediaExtractionRichness,
  usableExtraction as usable,
} from './extraction-richness.js';

const configuredDeadline = parseInt(operationalEnvironment.EXTRACTION_DEADLINE_MS || '', 10);
const EXTRACTION_DEADLINE_MS = Number.isFinite(configuredDeadline)
  ? Math.max(30_000, Math.min(180_000, configuredDeadline))
  : 75_000;
const configuredInnertubeHedgeDelay = parseInt(operationalEnvironment.INNERTUBE_HEDGE_DELAY_MS || '', 10);
const INNERTUBE_HEDGE_DELAY_MS = Number.isFinite(configuredInnertubeHedgeDelay)
  ? Math.max(0, Math.min(5_000, configuredInnertubeHedgeDelay))
  : 750;
const configuredYtdlpPlaybackHedgeDelay = parseInt(operationalEnvironment.YTDLP_PLAYBACK_HEDGE_DELAY_MS || '', 10);
const YTDLP_PLAYBACK_HEDGE_DELAY_MS = Number.isFinite(configuredYtdlpPlaybackHedgeDelay)
  ? Math.max(0, Math.min(5_000, configuredYtdlpPlaybackHedgeDelay))
  : 250;
// Interactive playback may briefly wait for a full adaptive ladder, but a
// usable progressive/HLS answer must not sit behind a hung rich extractor for
// the entire backend deadline. Background extraction still waits for the best
// available result.
const PLAYBACK_RICH_EXTRACTION_GRACE_MS = 3_000;
const SOURCE_PREFERENCE_TTL_MS = Math.max(
  60_000,
  Number(operationalEnvironment.EXTRACTION_SOURCE_PREFERENCE_TTL_MS) || 30 * 60 * 1000,
);
const SOURCE_PREFERENCE_HEDGE_DELAY_MS = Math.max(
  250,
  Math.min(5_000, Number(operationalEnvironment.EXTRACTION_SOURCE_PREFERENCE_HEDGE_DELAY_MS) || 1_000),
);
type ExtractionSource = 'yt-dlp' | 'yt-dlp-alt' | 'innertube';
const sourcePreferenceCache = new LRUMap<string, { source: ExtractionSource; expires: number }>(512);

interface ExtractionStrategyOptions {
  deadlineMs?: number;
  priority?: 'playback' | 'background' | 'prefetch';
  signal?: AbortSignal;
  forceRefresh?: boolean;
  preferRich?: boolean;
  preferCaptions?: boolean;
  onStep?: (step: string) => void;
  logTag?: string;
}

function extractionSource(info: ExtractionInfo | null): ExtractionSource | null {
  const via = String(info?._extractedVia || '');
  if (via.startsWith('yt-dlp-alt')) return 'yt-dlp-alt';
  if (via.startsWith('yt-dlp')) return 'yt-dlp';
  if (via.startsWith('innertube')) return 'innertube';
  return null;
}

function preferenceKey(videoId: string, options: ExtractionStrategyOptions) {
  if (options.preferCaptions) return `${videoId}:captions`;
  if (options.preferRich) return `${videoId}:rich`;
  return `${videoId}:playback`;
}

function preferredExtractionSource(videoId: string, options: ExtractionStrategyOptions) {
  const key = preferenceKey(videoId, options);
  let preferenceCacheKey = key;
  let preference = sourcePreferenceCache.get(key);
  if (!preference && !options.preferCaptions && key !== `${videoId}:playback`) {
    preferenceCacheKey = `${videoId}:playback`;
    preference = sourcePreferenceCache.get(preferenceCacheKey);
  }
  if (!preference || Date.now() >= preference.expires) {
    if (preference) sourcePreferenceCache.delete(preferenceCacheKey);
    return null;
  }
  return preference.source;
}

function rememberExtractionSource(videoId: string, options: ExtractionStrategyOptions, info: ExtractionInfo | null) {
  const source = extractionSource(info);
  const satisfiesRequestedCapability = options.preferCaptions
    ? hasCaptionTracks(info)
    : hasAdaptiveMedia(info);
  if (!source || !satisfiesRequestedCapability) return info;
  sourcePreferenceCache.set(preferenceKey(videoId, options), {
    source,
    expires: Date.now() + SOURCE_PREFERENCE_TTL_MS,
  });
  if (!options.preferCaptions) {
    sourcePreferenceCache.set(`${videoId}:playback`, {
      source,
      expires: Date.now() + SOURCE_PREFERENCE_TTL_MS,
    });
  }
  return info;
}

function requestedExtractionRichness(info: ExtractionInfo | null, options: ExtractionStrategyOptions) {
  if (!usable(info)) return 0;
  if (info?._permanent) return RICH_EXTRACTION;
  if (options.preferCaptions) return hasCaptionTracks(info) ? RICH_EXTRACTION : BASIC_EXTRACTION;
  return mediaExtractionRichness(info);
}

function learnedHedgeDelay(preferred: ExtractionSource | null, source: ExtractionSource, defaultDelay: number) {
  if (!preferred) return defaultDelay;
  if (preferred === source) return 0;
  return Math.max(defaultDelay, SOURCE_PREFERENCE_HEDGE_DELAY_MS);
}

function abortableDelay(ms: number, signal: AbortSignal) {
  if (ms <= 0 || signal.aborted) return Promise.resolve(!signal.aborted);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function makeChildController(parent: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent.aborted) controller.abort();
  else parent.addEventListener('abort', abort, { once: true });
  return {
    controller,
    cleanup: () => parent.removeEventListener('abort', abort),
  };
}

async function firstUsable(
  strategies: Array<{ delayMs: number; run: (signal: AbortSignal) => Promise<ExtractionInfo | null> }>,
  signal: AbortSignal,
  basicGraceMs?: number,
  resultTier: (info: ExtractionInfo | null) => number = extraction => mediaExtractionRichness(extraction),
): Promise<ExtractionInfo | null> {
  if (!strategies.length || signal.aborted) return null;
  return new Promise((resolve) => {
    let remaining = strategies.length;
    let settled = false;
    let bestIndex = -1;
    let bestTier = 0;
    let bestValue: ExtractionInfo | null = null;
    let basicGraceTimer: ReturnType<typeof setTimeout> | null = null;
    const children = strategies.map(() => makeChildController(signal));
    const onParentAbort = () => finish();

    // A basic result does not end the race by itself: another strategy may
    // still deliver the rich shape the viewer actually wants. Only a rich
    // answer (or exhaustion of every strategy) settles the contest.
    function finish() {
      if (settled) return;
      settled = true;
      if (basicGraceTimer) clearTimeout(basicGraceTimer);
      signal.removeEventListener('abort', onParentAbort);
      children.forEach((child, index) => {
        if (index !== bestIndex) child.controller.abort();
        child.cleanup();
      });
      resolve(bestValue);
    }

    strategies.forEach((strategy, index) => {
      const child = children[index];
      void (async () => {
        const ready = await abortableDelay(strategy.delayMs, child.controller.signal);
        if (!ready) return null;
        return strategy.run(child.controller.signal);
      })().then((result) => {
        const tier = resultTier(result);
        if (tier > 0 && (tier > bestTier || bestIndex === -1)) {
          bestTier = tier;
          bestIndex = index;
          bestValue = result;
        }
        if (bestTier >= RICH_EXTRACTION) finish();
        else if (
          bestTier > 0
          && basicGraceTimer === null
          && Number.isFinite(basicGraceMs)
        ) {
          basicGraceTimer = setTimeout(finish, Math.max(0, Number(basicGraceMs) || 0));
        }
      }).catch(() => null).finally(() => {
        remaining--;
        if (remaining === 0) finish();
      });
    });

    signal.addEventListener('abort', onParentAbort, { once: true });
  });
}

async function extractWithStrategy(
  videoId: string,
  withSlot: SlotRunner,
  options: ExtractionStrategyOptions = {},
): Promise<ExtractionInfo | null> {
  const startedAt = Date.now();
  const deadlineMs = Math.max(1, options.deadlineMs || EXTRACTION_DEADLINE_MS);
  const deadlineAt = startedAt + deadlineMs;
  const controller = new AbortController();
  const abortFromParent = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', abortFromParent, { once: true });
  }
  const deadlineTimer = setTimeout(() => controller.abort(), deadlineMs);
  if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();
  const attemptOptions = {
    signal: controller.signal,
    deadlineAt,
    priority: options.priority || 'playback',
    preferCaptions: options.preferCaptions === true,
    bypassCircuitBreaker: options.forceRefresh === true,
  } as const;
  const logTag = options.logTag || 'extract';
  const preferredSource = preferredExtractionSource(videoId, options);

  try {
    // An explicit player recovery must be independent from the attempt that
    // just failed. Try the lightweight direct-format backend first and bypass
    // its aggregate circuit state; only fall back to the full chain if this
    // video's fresh request is genuinely unusable.
    if (options.forceRefresh && (!preferredSource || preferredSource === 'innertube')) {
      options.onStep?.('innertube');
      const recoveryStartedAt = Date.now();
      const recovery = await extractViaInnertube(videoId, attemptOptions);
      if (usable(recovery) && (
        (options.preferCaptions === true && hasCaptionTracks(recovery))
        || (options.preferCaptions !== true && (
          options.preferRich !== true
          || requestedExtractionRichness(recovery, options) >= RICH_EXTRACTION
        ))
      )) {
        const recovered: ExtractionInfo = {
          ...recovery,
          _extractionTimings: {
            totalMs: Date.now() - startedAt,
            primaryMs: 0,
            fallbackMs: Date.now() - recoveryStartedAt,
            deadlineMs,
          },
        };
        return rememberExtractionSource(videoId, options, recovered);
      }
      if (controller.signal.aborted) return null;
    }

    const primaryStartedAt = Date.now();
    const interactivePlayback = (options.priority || 'playback') === 'playback';
    const configuredSessionFirst = interactivePlayback && !options.forceRefresh
      && !options.preferRich && !options.preferCaptions && ytdlpArgs().includes('--cookies');
    if (configuredSessionFirst) {
      options.onStep?.('yt-dlp');
      const signedIn = await extractViaYtdlp(videoId, withSlot, logTag, attemptOptions);
      if (usable(signedIn)) {
        signedIn._extractionTimings = {
          totalMs: Date.now() - startedAt,
          primaryMs: Date.now() - primaryStartedAt,
          fallbackMs: 0,
          deadlineMs,
        };
        return rememberExtractionSource(videoId, options, signedIn);
      }
      if (controller.signal.aborted) return null;
    }
    const primaryStrategies = [
      {
        delayMs: learnedHedgeDelay(
          preferredSource,
          'yt-dlp',
          interactivePlayback ? YTDLP_PLAYBACK_HEDGE_DELAY_MS : 0,
        ),
        run: (signal: AbortSignal) => {
          options.onStep?.('yt-dlp');
          return extractViaYtdlp(videoId, withSlot, logTag, { ...attemptOptions, signal });
        },
      },
      {
        // Authenticated YouTube clients often expose only a short HLS window
        // for public live streams, while the independent guest client exposes
        // sequence-addressed audio/video URLs. Race both generations so full
        // DVR and the adaptive ladder do not arrive as a late cache upgrade.
        // The guest extractor returns immediately when no auth source exists,
        // avoiding a duplicate of an already-guest primary request.
        delayMs: learnedHedgeDelay(
          preferredSource,
          'yt-dlp-alt',
          interactivePlayback ? 0 : INNERTUBE_HEDGE_DELAY_MS,
        ),
        run: (signal: AbortSignal) => {
          options.onStep?.('yt-dlp-alt');
          return extractViaYtdlpAlt(videoId, withSlot, `${logTag}-alt`, { ...attemptOptions, signal });
        },
      },
    ];
    if (configuredSessionFirst) primaryStrategies.shift();
    // An unlearned force refresh already gave Innertube an exclusive attempt.
    // A learned yt-dlp source skips that redundant path for this generation.
    if (!options.forceRefresh) {
      primaryStrategies.push({
        delayMs: learnedHedgeDelay(
          preferredSource,
          'innertube',
          interactivePlayback ? 0 : INNERTUBE_HEDGE_DELAY_MS,
        ),
        run: (signal: AbortSignal) => {
          options.onStep?.('innertube');
          return extractViaInnertube(videoId, { ...attemptOptions, signal });
        },
      });
    }
    const primary = await firstUsable(
      primaryStrategies,
      controller.signal,
      interactivePlayback ? PLAYBACK_RICH_EXTRACTION_GRACE_MS : undefined,
      info => requestedExtractionRichness(info, options),
    );
    const primaryMs = Date.now() - primaryStartedAt;
    // A usable-but-basic answer (single progressive rendition, no captions) is
    // what restricted sessions receive. When cookies are configured, the
    // independent guest attempt below can still return the full ladder, so a
    // basic primary must not end the chain — unless the deadline already did.
    if (usable(primary) && (
      (options.preferCaptions === true && hasCaptionTracks(primary))
      || (options.preferCaptions !== true && mediaExtractionRichness(primary) >= RICH_EXTRACTION)
      || controller.signal.aborted
      || (interactivePlayback && options.preferRich !== true && options.preferCaptions !== true)
    )) {
      primary._extractionTimings = { totalMs: Date.now() - startedAt, primaryMs, fallbackMs: 0, deadlineMs };
      return rememberExtractionSource(videoId, options, primary);
    }
    if (controller.signal.aborted) {
      if (usable(primary)) {
        primary._extractionTimings = { totalMs: Date.now() - startedAt, primaryMs, fallbackMs: 0, deadlineMs };
        return rememberExtractionSource(videoId, options, primary);
      }
      return null;
    }

    const fallbackStartedAt = Date.now();
    const fallback = await firstUsable([{
      delayMs: 0,
      run: (signal) => {
        options.onStep?.('yt-dlp-alt');
        return extractViaYtdlpAlt(videoId, withSlot, `${logTag}-alt`, { ...attemptOptions, signal });
      },
    }], controller.signal, undefined, info => requestedExtractionRichness(info, options));
    const fallbackMs = Date.now() - fallbackStartedAt;
    if (fallback && (
      !usable(primary)
      || (options.preferCaptions === true && hasCaptionTracks(fallback) && !hasCaptionTracks(primary))
      || requestedExtractionRichness(fallback, options) >= requestedExtractionRichness(primary, options)
    )) {
      fallback._extractionTimings = {
        totalMs: Date.now() - startedAt,
        primaryMs,
        fallbackMs,
        deadlineMs,
      };
      return rememberExtractionSource(videoId, options, fallback);
    }
    if (usable(primary)) {
      primary._extractionTimings = { totalMs: Date.now() - startedAt, primaryMs, fallbackMs, deadlineMs };
      return rememberExtractionSource(videoId, options, primary);
    }
    if (fallback) {
      fallback._extractionTimings = {
        totalMs: Date.now() - startedAt,
        primaryMs,
        fallbackMs,
        deadlineMs,
      };
    }
    return rememberExtractionSource(videoId, options, fallback);
  } finally {
    clearTimeout(deadlineTimer);
    if (options.signal) options.signal.removeEventListener('abort', abortFromParent);
  }
}

export {
  EXTRACTION_DEADLINE_MS,
  INNERTUBE_HEDGE_DELAY_MS,
  YTDLP_PLAYBACK_HEDGE_DELAY_MS,
  PLAYBACK_RICH_EXTRACTION_GRACE_MS,
  firstUsable,
  extractWithStrategy,
};
export type { ExtractionStrategyOptions };
