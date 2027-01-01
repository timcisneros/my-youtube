import { operationalEnvironment, runtimeConfig } from './runtime-config.js';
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
import { verificationDeadline } from './playback-availability.js';
import { incrementMetric } from './performance-metrics.js';
import type { TrackListener } from './playback-worker.js';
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
const CONFIGURED_SESSION_HEAD_START_MS = 5_000;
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

// The configured worker has two VOD paths within the same session. A
// single confirmed rescue earns one short trial on the next lookup. Only
// repeated rescues justify keeping the more expensive path for longer.
export class PlaybackModeHistory {
  private rescued = new Map<string, number>();
  private remaining = 0;
  private until = 0;

  record(videoId: string, mode: unknown, rescued: boolean) {
    if (mode === 'quick') {
      this.reset();
    } else if (mode === 'standard' && rescued) {
      this.prune();
      if (this.rescued.has(videoId)) return;
      this.rescued.set(videoId, Date.now() + 5 * 60_000);
      this.remaining = 1;
      this.until = Date.now() + 60_000;
      if (this.rescued.size >= 2) {
        this.remaining = 4;
        this.until = Date.now() + 5 * 60_000;
        this.rescued.clear();
      }
    }
  }

  private prune() {
    for (const [id, expires] of this.rescued) if (expires <= Date.now()) this.rescued.delete(id);
  }

  reset() {
    this.rescued.clear();
    this.remaining = 0;
  }

  preferStandard() {
    if (!this.remaining || this.until <= Date.now()) return false;
    this.remaining--;
    return true;
  }
}

const playbackModes = new PlaybackModeHistory();

interface ExtractionStrategyOptions {
  onTracks?: TrackListener;
  deadlineMs?: number;
  priority?: 'playback' | 'background' | 'prefetch';
  signal?: AbortSignal;
  forceRefresh?: boolean;
  preferRich?: boolean;
  renewVod?: boolean;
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
  return info;
}

// Never promote a list of URLs until the media server accepts a pair.
// Scope the shared preference to anonymous lookups. Configured playback
// always retains its session and learns the worker mode independently.
export function recordPlaybackSource(videoId: string, info: ExtractionInfo, rescued = false) {
  const source = extractionSource(info);
  if (!source) return;
  rememberExtractionSource(videoId, {}, info);
  playbackModes.record(videoId, info._playbackMode, rescued);
  const args = ytdlpArgs();
  if (!args.includes('--cookies') && !args.includes('--cookies-from-browser')) {
    sourcePreferenceCache.set('anonymous', { source, expires: Date.now() + 120_000 });
  }
}

export function rejectPlaybackSource(videoId: string, info: ExtractionInfo) {
  const source = extractionSource(info);
  for (const key of [videoId + ':playback', 'anonymous']) {
    if (sourcePreferenceCache.get(key)?.source === source) sourcePreferenceCache.delete(key);
  }
  if (info._playbackMode === 'standard') playbackModes.reset();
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

function abortableDelay(ms: number, signal: AbortSignal, startEarly?: Promise<void>) {
  if (ms <= 0 || signal.aborted) return Promise.resolve(!signal.aborted);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(onReady, ms);
    function finish(ready: boolean) {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(ready);
    }
    function onReady() {
      finish(true);
    }
    function onAbort() {
      finish(false);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    void startEarly?.then(onReady);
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
  strategies: Array<{
    delayMs: number;
    preferUsableResult?: boolean;
    run: (signal: AbortSignal) => Promise<ExtractionInfo | null>;
  }>,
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
    let startHedges: (() => void) | undefined;
    const startHedgesEarly = strategies[0].preferUsableResult
      ? new Promise<void>(resolve => { startHedges = resolve; })
      : undefined;
    const children = strategies.map(() => makeChildController(signal));
    const onParentAbort = () => finish();

    // Wait for a richer result unless the preferred attempt succeeded or all
    // other attempts have finished, exhausted their grace period, or timed out.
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
        const ready = await abortableDelay(
          strategy.delayMs, child.controller.signal, index === 0 ? undefined : startHedgesEarly,
        );
        if (!ready) return null;
        return strategy.run(child.controller.signal);
      })().then((result) => {
        const tier = strategy.preferUsableResult && usable(result) ? RICH_EXTRACTION : resultTier(result);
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
        if (index === 0) startHedges?.();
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
    renewVod: options.renewVod === true,
    preferCaptions: options.preferCaptions === true,
    bypassCircuitBreaker: options.forceRefresh === true,
  } as const;
  const logTag = options.logTag || 'extract';
  const sessionArgs = ytdlpArgs();
  const ordinary = !options.preferCaptions && !options.preferRich && !options.forceRefresh
    && attemptOptions.priority !== 'background';
  const anonymous = ordinary && !sessionArgs.includes('--cookies') && !sessionArgs.includes('--cookies-from-browser')
    ? sourcePreferenceCache.get('anonymous') : null;
  // A generation-wide media rejection already established the quick
  // attempt is unusable. Send the single renewal straight to the worker.
  const preferredSource = options.renewVod ? 'yt-dlp' : preferredExtractionSource(videoId, options)
    || (anonymous && anonymous.expires > Date.now() ? anonymous.source : null);

  try {
    // An explicit player recovery must be independent from the attempt that
    // just failed. Try the lightweight direct-format backend first and bypass
    // its aggregate circuit state; only fall back to the full chain if this
    // video's fresh request is genuinely unusable.
    if (options.forceRefresh && !options.renewVod && (!preferredSource || preferredSource === 'innertube')) {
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
        return options.preferCaptions ? rememberExtractionSource(videoId, options, recovered) : recovered;
      }
      if (controller.signal.aborted) return null;
    }

    const primaryStartedAt = Date.now();
    const interactivePlayback = (options.priority || 'playback') === 'playback';
    // A queued VOD can use the same warm process. Keep its low admission
    // priority and avoid scheduling a second extractor on a one-slot host.
    const queuedPlayback = options.priority === 'prefetch' && runtimeConfig.streaming.extractionConcurrency === 1
      && operationalEnvironment.YTDLP_PLAYBACK_WORKER === '1';
    const configuredSessionFirst = (interactivePlayback || queuedPlayback) && !options.forceRefresh
      && !options.preferRich && !options.preferCaptions && sessionArgs.includes('--cookies');
    // Give the configured session a head start while reserving time for
    // other backends, even when the signed-in subprocess stalls.
    const configuredFallbackDelayMs = Math.min(CONFIGURED_SESSION_HEAD_START_MS, Math.floor(deadlineMs / 2));
    const primaryStrategies = [
      {
        preferUsableResult: configuredSessionFirst,
        delayMs: configuredSessionFirst ? 0 : learnedHedgeDelay(
          preferredSource,
          'yt-dlp',
          interactivePlayback ? YTDLP_PLAYBACK_HEDGE_DELAY_MS : 0,
        ),
        run: (signal: AbortSignal) => {
          options.onStep?.('yt-dlp');
          const standard = configuredSessionFirst && playbackModes.preferStandard();
          if (standard) incrementMetric('playback_preferred_standard_total');
          const renewVod = standard || attemptOptions.renewVod;
          const params = { ...attemptOptions, signal, renewVod };
          const listen = options.onTracks;
          if (!listen) return extractViaYtdlp(videoId, withSlot, logTag, params);

          // A complete, validated pair can win the normal strategy race.
          // The same worker retains its slot until it finishes the metadata.
          // A failed probe or a provisional hint can never win that race.
          let publish: (value: ExtractionInfo) => void;
          const mediaReady = new Promise<ExtractionInfo>(resolve => { publish = resolve; });
          const complete = extractViaYtdlp(videoId, withSlot, logTag, {
            ...params,
            onTracks(tracks, media) {
              const validation = listen(tracks, media);
              if (!media || !validation) return;
              void validation.then(valid => {
                if (!valid || signal.aborted || verificationDeadline()) return;
                publish({
                  ...media, id: videoId, formats: tracks, _extractedVia: 'yt-dlp',
                  _playbackMode: renewVod ? 'standard' : 'quick', _completion: complete,
                });
              }).catch(() => {});
            },
          });
          return Promise.race([complete, mediaReady]);
        },
      },
      {
        // Authenticated YouTube clients often expose only a short HLS window
        // for public live streams, while the independent guest client exposes
        // sequence-addressed audio/video URLs. Race both generations so full
        // DVR and the adaptive ladder do not arrive as a late cache upgrade.
        // The guest extractor returns immediately when no auth source exists,
        // avoiding a duplicate of an already-guest primary request.
        // On a one-slot host a second subprocess can only start after the
        // first one exits, competing with parsing its successful output.
        // firstUsable releases this fallback immediately on primary failure.
        delayMs: configuredSessionFirst ? (
          runtimeConfig.streaming.extractionConcurrency === 1 ? deadlineMs : configuredFallbackDelayMs
        ) : learnedHedgeDelay(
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
    // An unlearned force refresh already gave Innertube an exclusive attempt.
    // A learned yt-dlp source skips that redundant path for this generation.
    if (!options.forceRefresh) {
      primaryStrategies.push({
        delayMs: configuredSessionFirst ? configuredFallbackDelayMs : learnedHedgeDelay(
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
    // An ordinary play request can start from a basic rendition while richer
    // work is handled separately. Explicit quality and caption requests give
    // the existing attempts their full shared deadline.
    const basicGraceMs = interactivePlayback && !options.preferRich && !options.preferCaptions
      ? PLAYBACK_RICH_EXTRACTION_GRACE_MS
      : undefined;
    const result = await firstUsable(
      primaryStrategies,
      controller.signal,
      basicGraceMs,
      info => requestedExtractionRichness(info, options),
    );
    if (result) {
      const finishedAt = Date.now();
      result._extractionTimings = {
        totalMs: finishedAt - startedAt,
        primaryMs: finishedAt - primaryStartedAt,
        fallbackMs: 0,
        deadlineMs,
      };
    }
    const retryAt = verificationDeadline();
    if (!result && retryAt && !options.signal?.aborted) {
      return {
        formats: [], duration: 0, _retryAt: retryAt, _verificationRequired: true,
        _unavailable: 'YouTube requested verification. Playback requests are paused briefly.',
      };
    }
    return options.preferCaptions ? rememberExtractionSource(videoId, options, result) : result;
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
