/**
 * Bounded extraction strategy shared by web and worker processes.
 *
 * The full yt-dlp path starts first, then the lightweight Innertube request is
 * hedged after a short delay. The first usable result wins and losing work is
 * aborted. This keeps yt-dlp's broad compatibility while preventing a healthy
 * one-second live-manifest request from waiting behind a 30-second subprocess.
 */
import { extractViaInnertube } from '../extractors.js';
import { extractViaYtdlp, extractViaYtdlpAlt } from './ytdlp-extract.js';
import type { ExtractionInfo, SlotRunner } from './ytdlp-extract.js';

const configuredDeadline = parseInt(process.env.EXTRACTION_DEADLINE_MS || '', 10);
const EXTRACTION_DEADLINE_MS = Number.isFinite(configuredDeadline)
  ? Math.max(30_000, Math.min(180_000, configuredDeadline))
  : 75_000;
const configuredInnertubeHedgeDelay = parseInt(process.env.INNERTUBE_HEDGE_DELAY_MS || '', 10);
const INNERTUBE_HEDGE_DELAY_MS = Number.isFinite(configuredInnertubeHedgeDelay)
  ? Math.max(0, Math.min(5_000, configuredInnertubeHedgeDelay))
  : 750;

interface ExtractionStrategyOptions {
  deadlineMs?: number;
  priority?: 'playback' | 'background' | 'prefetch';
  signal?: AbortSignal;
  forceRefresh?: boolean;
  onStep?: (step: string) => void;
  logTag?: string;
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

function usable(info) {
  return !!(info && (info._permanent || (Array.isArray(info.formats) && info.formats.length > 0)));
}

async function firstUsable<T>(
  strategies: Array<{ delayMs: number; run: (signal: AbortSignal) => Promise<T> }>,
  signal: AbortSignal,
): Promise<T | null> {
  if (!strategies.length || signal.aborted) return null;
  return new Promise((resolve) => {
    let remaining = strategies.length;
    let settled = false;
    const children = strategies.map(() => makeChildController(signal));
    const onParentAbort = () => finish(null);

    function finish(value: T | null, winner = -1) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onParentAbort);
      children.forEach((child, index) => {
        if (index !== winner) child.controller.abort();
        child.cleanup();
      });
      resolve(value);
    }

    strategies.forEach((strategy, index) => {
      const child = children[index];
      void (async () => {
        const ready = await abortableDelay(strategy.delayMs, child.controller.signal);
        if (!ready) return null;
        return strategy.run(child.controller.signal);
      })().then((result) => {
        if (usable(result)) finish(result, index);
      }).catch(() => null).finally(() => {
        remaining--;
        if (remaining === 0) finish(null);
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
    bypassCircuitBreaker: options.forceRefresh === true,
  } as const;
  const logTag = options.logTag || 'extract';

  try {
    // An explicit player recovery must be independent from the attempt that
    // just failed. Try the lightweight direct-format backend first and bypass
    // its aggregate circuit state; only fall back to the full chain if this
    // video's fresh request is genuinely unusable.
    if (options.forceRefresh) {
      options.onStep?.('innertube');
      const recoveryStartedAt = Date.now();
      const recovery = await extractViaInnertube(videoId, attemptOptions);
      if (usable(recovery)) {
        const recovered: ExtractionInfo = {
          ...recovery,
          _extractionTimings: {
            totalMs: Date.now() - startedAt,
            primaryMs: 0,
            fallbackMs: Date.now() - recoveryStartedAt,
            deadlineMs,
          },
        };
        return recovered;
      }
      if (controller.signal.aborted) return null;
    }

    const primaryStartedAt = Date.now();
    const primaryStrategies = [
      {
        delayMs: 0,
        run: (signal: AbortSignal) => {
          options.onStep?.('yt-dlp');
          return extractViaYtdlp(videoId, withSlot, logTag, { ...attemptOptions, signal });
        },
      },
    ];
    // A force refresh already gave Innertube an exclusive first attempt above;
    // do not immediately repeat the same request when it was unusable.
    if (!options.forceRefresh) {
      primaryStrategies.push({
        delayMs: INNERTUBE_HEDGE_DELAY_MS,
        run: (signal: AbortSignal) => {
          options.onStep?.('innertube');
          return extractViaInnertube(videoId, { ...attemptOptions, signal });
        },
      });
    }
    const primary = await firstUsable(primaryStrategies, controller.signal);
    const primaryMs = Date.now() - primaryStartedAt;
    if (usable(primary)) {
      primary._extractionTimings = { totalMs: Date.now() - startedAt, primaryMs, fallbackMs: 0, deadlineMs };
      return primary;
    }
    if (controller.signal.aborted) return null;

    const fallbackStartedAt = Date.now();
    const fallback = await firstUsable([{
      delayMs: 0,
      run: (signal) => {
        options.onStep?.('yt-dlp-alt');
        return extractViaYtdlpAlt(videoId, withSlot, `${logTag}-alt`, { ...attemptOptions, signal });
      },
    }], controller.signal);
    if (fallback) {
      fallback._extractionTimings = {
        totalMs: Date.now() - startedAt,
        primaryMs,
        fallbackMs: Date.now() - fallbackStartedAt,
        deadlineMs,
      };
    }
    return fallback;
  } finally {
    clearTimeout(deadlineTimer);
    if (options.signal) options.signal.removeEventListener('abort', abortFromParent);
  }
}

export { EXTRACTION_DEADLINE_MS, INNERTUBE_HEDGE_DELAY_MS, extractWithStrategy };
export type { ExtractionStrategyOptions };
