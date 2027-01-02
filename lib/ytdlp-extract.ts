import { recordLookupStage } from './startup-timing.js';
import { incrementMetric, observeMetric } from './performance-metrics.js';
import { playbackWorker, type TrackListener } from './playback-worker.js';
import { runtimeConfig } from './runtime-config.js';
/**
 * Core yt-dlp extraction functions — shared between the web server
 * (routes/stream/extraction.ts) and the standalone worker (lib/extract.ts).
 *
 * Callers provide their own `withYtdlpSlot` semaphore since the web server
 * uses a Redis-aware distributed semaphore while the worker uses a simple
 * in-process one.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  YTDLP_BIN,
  ytdlpBaseArgs,
  ytdlpArgs,
  withYtdlpCookieSnapshot,
  ytdlpBrowserArgs,
  refreshCookiesFile,
} from '../ytdlp.js';
import { fetchScheduledStart } from '../extractors.js';
import { parseExtractionJsonBuffer } from './upstream-parser.js';
import { isHlsVideoFormat } from './extraction-richness.js';
import { classifyPermanentYouTubeUnavailable } from './extraction-errors.js';
import { recordPlayerRejection, verificationDeadline } from './playback-availability.js';

const execFileAsync = promisify(execFile);

const BROWSER_AUTH_PREFERENCE_TTL_MS = 10 * 60 * 1000;
let browserAuthPreferredUntil = 0;
// `formats=incomplete` exposes sequence-addressed adaptive live URLs without
// asking yt-dlp to enumerate an active stream's unbounded fragment generator.
const YOUTUBE_INCOMPLETE_LIVE_FORMAT_ARGS = ['--extractor-args', 'youtube:formats=incomplete'];
const AUTHENTICATED_REQUEST_ARGS = ['--socket-timeout', '8', '--retries', '0', '--extractor-retries', '0'];

interface ExtractionAttemptOptions {
  onTracks?: TrackListener;
  signal?: AbortSignal;
  deadlineAt?: number;
  priority?: 'playback' | 'background' | 'prefetch';
  preferCaptions?: boolean;
  renewVod?: boolean;
  bypassCircuitBreaker?: boolean;
}

interface ExtractionFormat {
  url?: string;
  protocol?: string;
  vcodec?: string;
  [key: string]: unknown;
}

interface ExtractionInfo {
  formats?: ExtractionFormat[];
  _completion?: Promise<ExtractionInfo | null>;
  _needsScheduledStart?: boolean;
  _extractedVia?: string;
  _extractionTimings?: unknown;
  [key: string]: unknown;
}

type SlotRunner = <T>(
  fn: () => Promise<T>,
  options?: { signal?: AbortSignal; priority?: string },
) => Promise<T>;

function remainingTimeout(options: ExtractionAttemptOptions, capMs: number) {
  const remaining = options.deadlineAt ? options.deadlineAt - Date.now() : capMs;
  return Math.max(1, Math.min(capMs, remaining));
}

function canAttempt(options: ExtractionAttemptOptions) {
  return !options.signal?.aborted && (!options.deadlineAt || Date.now() < options.deadlineAt);
}

function diagnosticText(value: string | Buffer | undefined) {
  return value?.toString() || '';
}

function isYtdlpAuthenticationChallenge(value: string) {
  const normalized = value.replace(/[\u2018\u2019]/g, "'");
  return /sign in to confirm|login_required|confirm you(?:'re| are) not a bot|page needs to be reloaded/i.test(normalized);
}

function hasCookieArgs(args: string[]) {
  return args.includes('--cookies-from-browser') || args.includes('--cookies');
}

/**
 * Level 1 & 2: yt-dlp with cookies -> browser cookies fallback.
 * @param videoId YouTube video ID
 * @param withSlot Semaphore function wrapping async work
 * @param logTag Log prefix for diagnostics
 */
async function extractViaYtdlp(
  videoId: string,
  withSlot: SlotRunner,
  logTag = 'extract',
  options: ExtractionAttemptOptions = {},
): Promise<ExtractionInfo | null> {
  if (!canAttempt(options)) return null;
  if (verificationDeadline(hasCookieArgs(ytdlpArgs()) ? 'configured' : 'guest')) return null;
  let shouldRefreshCookies = false;
  let usedBrowserCookies = false;
  let workerMode: 'standard' | 'quick' | undefined;
  const queuedAt = performance.now();
  const rawResult = await withSlot(async () => {
    recordLookupStage('slot', performance.now() - queuedAt);
    let stdout: Buffer | undefined;
    let initialArgs = ytdlpArgs();
    if (browserAuthPreferredUntil > Date.now()) {
      const preferredArgs = await ytdlpBrowserArgs();
      if (preferredArgs) initialArgs = preferredArgs;
      else browserAuthPreferredUntil = 0;
    }
    const initialUsedBrowserCookies = initialArgs.includes('--cookies-from-browser');
    const initialUsedCookieFile = initialArgs.includes('--cookies');
    const session = hasCookieArgs(initialArgs) ? 'configured' : 'guest';
    if (verificationDeadline(session)) return null;
    // Allow the shared deadline for signed-in extraction and a configured
    // proxy path. A guest extraction through an extra network hop can reach
    // viable formats after the usual direct-connection subprocess budget.
    const initialTimeout = initialUsedCookieFile || runtimeConfig.streaming.youtubeProxyUrl
      ? Math.max(1, options.deadlineAt ? options.deadlineAt - Date.now() : 75_000)
      : remainingTimeout(options, 30_000);
    const requestArgs = initialUsedCookieFile ? AUTHENTICATED_REQUEST_ARGS : [];
    const deferAutomaticCaptions = initialUsedCookieFile && options.priority === 'playback' && !options.preferCaptions;
    const captionArgs = deferAutomaticCaptions ? [] : ['--write-auto-subs'];
    try {
      // A queued successor already owns a slot and can use the same fast
      // VOD path. Keep full captions in the CLI fallback for prefetch.
      const useWorker = initialUsedCookieFile && !options.preferCaptions
        && (options.priority === 'playback' || options.priority === 'prefetch');
      if (playbackWorker && useWorker && (!options.bypassCircuitBreaker || options.renewVod)) {
        const started = performance.now();
        const mode = options.renewVod ? 'standard' : 'quick';
        const fast = await withYtdlpCookieSnapshot(initialArgs, args => playbackWorker.extract(
          videoId, args[args.indexOf('--cookies') + 1], Math.min(initialTimeout, options.renewVod ? 25_000 : 12_000),
          options.signal, options.renewVod, options.onTracks,
        ));
        recordLookupStage(fast ? mode : 'workerMiss', performance.now() - started);
        observeMetric('playback_worker_duration_ms', performance.now() - started, { mode, result: fast ? 'success' : 'miss' });
        if (fast) {
          workerMode = mode;
          return fast;
        }
        if (!canAttempt(options) || verificationDeadline(session)) return null;
      }
      const cliStarted = performance.now();
      const result = await withYtdlpCookieSnapshot(initialArgs, args => execFileAsync(YTDLP_BIN, [
        ...args, ...requestArgs, ...YOUTUBE_INCOMPLETE_LIVE_FORMAT_ARGS, ...captionArgs, '-j', '--', videoId
      ], {
        // The Docker launcher can reuse the public player and compact the
        // same subtitle tracks as the parser before transferring large JSON.
        // External yt-dlp installations keep their ordinary CLI behavior.
        env: { ...process.env, MY_YOUTUBE_PLAYBACK_JSON: '1' },
        timeout: remainingTimeout(options, initialTimeout), signal: options.signal, maxBuffer: 50 * 1024 * 1024, encoding: 'buffer',
      }));
      recordLookupStage('cli', performance.now() - cliStarted);
      if (result.stderr.length) console.warn(`[${logTag} ${videoId}]`, result.stderr.toString().trim());
      stdout = result.stdout;
      usedBrowserCookies = initialUsedBrowserCookies;
    } catch (err: unknown) {
      const e = err as Error & { stderr?: string | Buffer };
      const msg = diagnosticText(e.stderr) || e.message || '';
      if (options.signal?.aborted || recordPlayerRejection(session, msg)) return null;
      // Truly unavailable videos
      if (/live event will begin|Premieres in|is not currently live/i.test(msg)) {
        // Resolve Innertube metadata after releasing the subprocess slot below.
        return { formats: [], duration: 0, _unavailable: msg, _permanent: true, _needsScheduledStart: true };
      }
      const permanentUnavailable = classifyPermanentYouTubeUnavailable(msg);
      if (permanentUnavailable) {
        return {
          formats: [],
          duration: 0,
          id: videoId,
          live_status: permanentUnavailable === 'ended_live' ? 'was_live' : 'not_live',
          is_live: false,
          was_live: permanentUnavailable === 'ended_live',
          _unavailable: msg,
          _permanent: true,
          _extractedVia: 'yt-dlp',
        };
      }
      // Bot detection -> try fresh browser cookies (Level 2)
      if (isYtdlpAuthenticationChallenge(msg)) {
        if (initialUsedCookieFile) {
          console.warn('[%s %s] YouTube rejected the configured cookie session', logTag, videoId);
        }
        if (initialUsedBrowserCookies) {
          browserAuthPreferredUntil = 0;
          console.warn(`[${logTag} ${videoId}] browser authentication was rejected`);
          return null;
        }
        const browserArgs = await ytdlpBrowserArgs();
        if (browserArgs && canAttempt(options)) {
          console.warn(`[${logTag} ${videoId}] bot detection, retrying with browser cookies`);
          try {
            const retry = await execFileAsync(YTDLP_BIN, [
              ...browserArgs, ...YOUTUBE_INCOMPLETE_LIVE_FORMAT_ARGS, '--write-auto-subs', '-j', '--', videoId
            ], { timeout: remainingTimeout(options, 15000), signal: options.signal, maxBuffer: 50 * 1024 * 1024, encoding: 'buffer' });
            if (retry.stderr.length) console.warn(`[${logTag} ${videoId}]`, retry.stderr.toString().trim());
            stdout = retry.stdout;
            usedBrowserCookies = true;
            // Only replace an existing stale cookie file. When no cookie file
            // was configured, keep authentication in the browser source rather
            // than silently persisting a broad browser-cookie export.
            shouldRefreshCookies = initialUsedCookieFile;
          } catch (retryErr: unknown) {
            const re = retryErr as Error & { stderr?: string | Buffer };
            const reason = diagnosticText(re.stderr) || re.message || '';
            recordPlayerRejection('configured', reason);
            console.warn(`[${logTag} ${videoId}] browser cookie retry failed: ${reason.slice(0, 200)}`);
            return null;
          }
        } else {
          return null;
        }
      } else if (/rate.?limit|isn't available, try again/i.test(msg)) {
        return null;
      } else {
        // Cookie extraction problem -> retry without cookies
        const hasCookieFlag = hasCookieArgs(initialArgs);
        const isCookieError = /could not extract cookies|cookie.*decrypt|keyring|secretstorage/i.test(msg);
        if (hasCookieFlag && isCookieError && canAttempt(options) && !verificationDeadline('guest')) {
          console.warn(`[${logTag} ${videoId}] cookie extraction failed, retrying without cookies`);
          try {
            const retry = await execFileAsync(YTDLP_BIN, [
              ...ytdlpBaseArgs(), ...YOUTUBE_INCOMPLETE_LIVE_FORMAT_ARGS, '--write-auto-subs', '-j', '--', videoId
            ], { timeout: remainingTimeout(options, 15000), signal: options.signal, maxBuffer: 50 * 1024 * 1024, encoding: 'buffer' });
            if (retry.stderr.length) console.warn(`[${logTag} ${videoId}]`, retry.stderr.toString().trim());
            stdout = retry.stdout;
          } catch (retryErr: unknown) {
            const re = retryErr as Error & { stderr?: string | Buffer };
            const reason = diagnosticText(re.stderr) || re.message || '';
            recordPlayerRejection('guest', reason);
            console.warn(`[${logTag} ${videoId}] no-cookie retry failed: ${reason.slice(0, 200)}`);
            return null;
          }
        } else {
          return null;
        }
      }
    }
    if (!stdout) return null;
    return stdout;
  }, { signal: options.signal, priority: options.priority });
  // The extraction slot above is released before scheduling cookie export, so
  // a saturated pool cannot deadlock by trying to acquire itself recursively.
  if (shouldRefreshCookies) void refreshCookiesFile({ withSlot });
  let result: ExtractionInfo | null;
  if (Buffer.isBuffer(rawResult)) {
    try {
      const started = performance.now();
      result = await parseExtractionJsonBuffer(rawResult, 'yt-dlp') as ExtractionInfo;
      if (workerMode && result) {
        result._playbackMode = workerMode;
        const profile = result._workerProfile as Record<string, number> & { hintReasons?: string[] };
        if (Array.isArray(profile?.hintReasons)) {
          for (const reason of ['identity', 'protected', 'deferred', 'transport', 'index', 'ambiguous',
            'limit', 'no_video', 'no_audio', 'duration', 'live', 'no_direct', 'no_origin', 'unconfirmed',
            'before_io', 'not_enumerated']) {
            if (profile.hintReasons.includes(reason)) incrementMetric('playback_hint_reason_total', { reason, mode: workerMode });
          }
        }
        for (const stage of ['setup', 'extract', 'open', 'cpu', 'initialize', 'initial', 'player', 'read', 'embedded', 'formats', 'runtime', 'tracks', 'compact']) {
          if (!Number.isFinite(profile?.[stage])) continue;
          recordLookupStage(stage, profile[stage]);
          observeMetric('playback_worker_stage_ms', profile[stage], { mode: workerMode, stage });
        }
        delete result._workerProfile;
        recordLookupStage('parse', performance.now() - started);
        observeMetric('playback_worker_stage_ms', performance.now() - started, { mode: workerMode, stage: 'parse' });
        observeMetric('playback_worker_response_bytes', rawResult.length, { mode: workerMode });
      }
    } catch (error) {
      console.warn(`[${logTag} ${videoId}] failed to parse yt-dlp output:`, (error as Error).message);
      return null;
    }
  } else {
    result = rawResult as ExtractionInfo | null;
  }
  if (usedBrowserCookies && result) {
    browserAuthPreferredUntil = Date.now() + BROWSER_AUTH_PREFERENCE_TTL_MS;
  }
  if (result?._needsScheduledStart) {
    const { _needsScheduledStart: _, ...unavailable } = result;
    const scheduledStart = await fetchScheduledStart(videoId, options.signal).catch(() => undefined);
    return { ...unavailable, _scheduledStart: scheduledStart };
  }
  return result;
}

/**
 * Level 3: one independent guest-session attempt. Let current yt-dlp choose
 * its supported token-free clients instead of freezing a client list whose
 * authentication and PO-token requirements change upstream.
 */
async function extractViaYtdlpAlt(
  videoId: string,
  withSlot: SlotRunner,
  logTag = 'extract-alt',
  options: ExtractionAttemptOptions = {},
): Promise<ExtractionInfo | null> {
  if (!canAttempt(options)) return null;
  // If the primary was already a guest request, repeating it under a manually
  // selected client only burns the shared extraction deadline.
  if (!hasCookieArgs(ytdlpArgs()) || verificationDeadline('guest')) return null;
  try {
    const stdout = await withSlot(async () => {
      if (verificationDeadline('guest')) return null;
      const result = await execFileAsync(YTDLP_BIN, [
        ...ytdlpBaseArgs(), ...YOUTUBE_INCOMPLETE_LIVE_FORMAT_ARGS, '--write-auto-subs', '-j', '--', videoId
      ], {
        timeout: runtimeConfig.streaming.youtubeProxyUrl
          ? Math.max(1, options.deadlineAt ? options.deadlineAt - Date.now() : 75_000)
          : remainingTimeout(options, 18_000),
        signal: options.signal,
        maxBuffer: 50 * 1024 * 1024,
        encoding: 'buffer',
      });
      if (result.stderr.length) console.warn(`[${logTag} ${videoId}]`, result.stderr.toString().trim());
      return result.stdout;
    }, { signal: options.signal, priority: options.priority });
    if (!stdout) return null;
    const info = await parseExtractionJsonBuffer(stdout, 'yt-dlp-alt:guest') as ExtractionInfo;
    const playable = (info.formats || []).filter(f => f?.url && (
      !f.protocol || f.protocol === 'https' || f.protocol === 'http' || isHlsVideoFormat(f)
    ));
    if (!playable.length) return null;
    console.log(`[${logTag} ${videoId}] guest session returned ${playable.length} playback formats`);
    return info;
  } catch (err: unknown) {
    const e = err as Error & { stderr?: string | Buffer };
    const diagnostic = diagnosticText(e.stderr) || e.message || '';
    if (!options.signal?.aborted) recordPlayerRejection('guest', diagnostic);
    const msg = diagnostic.slice(0, 160);
    if (isYtdlpAuthenticationChallenge(msg)) {
      console.warn(`[${logTag} ${videoId}] guest session was bot-detected`);
      return null;
    }
    if (options.signal?.aborted || /ytdlp-admission|request-aborted|upstream parser/i.test(msg)) return null;
    console.warn(`[${logTag} ${videoId}] guest session failed: ${msg}`);
  }
  return null;
}

export { extractViaYtdlp, extractViaYtdlpAlt, isYtdlpAuthenticationChallenge };
export type { ExtractionAttemptOptions, ExtractionInfo, SlotRunner };
