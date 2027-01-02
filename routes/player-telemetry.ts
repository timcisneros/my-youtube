import type { RequestHandler } from 'express';
import logger from '../lib/logger.js';
import { incrementMetric, observeMetric } from '../lib/performance-metrics.js';
import { predictionSources } from '../lib/playback-prediction.js';
import { runtimeConfig } from '../lib/runtime-config.js';

const PLAYER_EVENT_TYPES = new Set([
  'audio-switch', 'capability-skip', 'caption-switch', 'drm-ready', 'fatal-error',
  'first-frame', 'gap-jump', 'load-start', 'loaded', 'manifest-refresh',
  'media-fetch-complete', 'native-unsupported', 'playback-rate-change',
  'playback-started', 'quality-switch', 'rebuffer-end', 'rebuffer-start',
  'play-request', 'play-result', 'play-event',
  'recovery', 'request-cancel', 'scheduler-backpressure', 'scheduler-drain',
  'recovery-exhausted', 'source-failover',
  'seek-buffer-ready', 'seek-complete', 'server-down', 'server-up',
  'stall-report', 'startup-buffer-ready', 'startup-buffer-timeout',
  'startup-load-timeout', 'unload-summary', 'video-error',
]);
const PLAYER_DIAGNOSTIC_EVENT_TYPES = new Set([
  'fatal-error', 'native-unsupported', 'recovery', 'recovery-exhausted',
  'server-down', 'source-failover', 'startup-buffer-timeout',
  'startup-load-timeout', 'video-error',
]);
const PLAYER_METRIC_PROVIDERS = new Set(['', 'native-dash', 'native-hls', 'native-url']);
const STARTUP_STAGES = new Set(['load-start', 'loaded', 'startup-buffer-ready', 'play-event', 'playback-started']);
const PLAYER_EVENT_LOG_SAMPLE_RATE = runtimeConfig.telemetry.playerEventLogSampleRate;

function sanitizePlayerEvent(event: unknown) {
  if (!event || typeof event !== 'object') return null;
  const src = event as Record<string, unknown>;
  const videoId = typeof src.videoId === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(src.videoId) ? src.videoId : '';
  const rawType = clampText(src.type, 40);
  if (!rawType) return null;
  const type = PLAYER_EVENT_TYPES.has(rawType) ? rawType : 'other';
  return {
    type,
    videoId,
    attemptId: typeof src.attemptId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(src.attemptId)
      ? src.attemptId : '',
    phase: clampText(src.phase, 40),
    loadGeneration: clampNumber(src.loadGeneration, 0, 10_000),
    sourceGeneration: clampNumber(src.sourceGeneration, 0, 100),
    provider: clampText(src.provider, 40),
    mode: clampText(src.mode, 30),
    fallbackReason: clampText(src.fallbackReason, 120),
    transmuxerProvider: clampText(src.transmuxerProvider, 40),
    transmuxedSegmentCount: clampNumber(src.transmuxedSegmentCount, 0, 10_000),
    lastError: clampText(src.lastError, 120),
    lastHttpStatus: clampNumber(src.lastHttpStatus, 0, 599),
    activeHeight: clampNumber(src.activeHeight, 0, 4320),
    bandwidthEstimate: clampNumber(src.bandwidthEstimate, 0, 1_000_000_000),
    bufferAhead: clampNumber(src.bufferAhead, 0, 600),
    rebufferCount: clampNumber(src.rebufferCount, 0, 10_000),
    rebufferDuration: clampNumber(src.rebufferDuration, 0, 86_400),
    recoveryCount: clampNumber(src.recoveryCount, 0, 10_000),
    recoveryState: clampText(src.recoveryState, 40),
    sourceFailoverAttempts: clampNumber(src.sourceFailoverAttempts, 0, 100),
    providerRepairAttempts: clampNumber(src.providerRepairAttempts, 0, 10_000),
    recoveryExhaustedCount: clampNumber(src.recoveryExhaustedCount, 0, 10_000),
    failedSources: clampText(src.failedSources, 80),
    mediaFetchRetryCount: clampNumber(src.mediaFetchRetryCount, 0, 10_000),
    mediaUrlRefreshCount: clampNumber(src.mediaUrlRefreshCount, 0, 10_000),
    networkTimeoutCount: clampNumber(src.networkTimeoutCount, 0, 10_000),
    lastRecoveryReason: clampText(src.lastRecoveryReason, 120),
    manifestRefreshReason: clampText(src.manifestRefreshReason, 80),
    droppedFrames: clampNumber(src.droppedFrames, 0, 10_000_000),
    totalFrames: clampNumber(src.totalFrames, 0, 10_000_000),
    startupMs: clampNumber(src.startupMs, 0, 300_000),
    firstFrameMs: clampNumber(src.firstFrameMs, 0, 300_000),
    startupBufferMs: typeof src.startupBufferMs === 'number' ? clampNumber(src.startupBufferMs, 0, 300_000) : null,
    readyToFrameMs: typeof src.readyToFrameMs === 'number' ? clampNumber(src.readyToFrameMs, 0, 300_000) : null,
    videoStartupMs: clampNumber(src.videoStartupMs, 0, 300_000),
    playToPlayingMs: clampNumber(src.playToPlayingMs, 0, 300_000),
    startupState: src.startupState === 'prepared' || src.startupState === 'unprepared'
      || src.startupState === 'retry' ? src.startupState : 'unknown',
    predictionSource: predictionSources.find(source => source === src.predictionSource) || 'none',
    standalone: src.standalone === true,
    tapToFirstFrameMs: clampNumber(src.tapToFirstFrameMs, 0, 300_000),
    tapElapsedMs: typeof src.tapElapsedMs === 'number' ? clampNumber(src.tapElapsedMs, 0, 300_000) : null,
    playOrigin: src.playOrigin === 'tap' || src.playOrigin === 'ready' || src.playOrigin === 'manual'
      ? String(src.playOrigin) : 'other',
    playResult: src.playResult === 'accepted' || src.playResult === 'blocked' || src.playResult === 'interrupted'
      ? String(src.playResult) : 'other',
    pageToFirstFrameMs: clampNumber(src.pageToFirstFrameMs, 0, 300_000),
    seekLatencyMs: clampNumber(src.seekLatencyMs, 0, 300_000),
    at: clampNumber(src.at, 0, 86_400),
    ts: clampNumber(src.ts, 0, Number.MAX_SAFE_INTEGER),
  };
}

function clampText(value: unknown, max: number) {
  if (typeof value !== 'string') return '';
  return value.slice(0, max);
}

function clampNumber(value: unknown, min: number, max: number) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, n));
}

const receivePlayerTelemetry: RequestHandler = (req, res) => {
  const rawEvents = Array.isArray(req.body?.events) ? req.body.events : [];
  const events = rawEvents.slice(0, 20).map((event) => sanitizePlayerEvent(event)).filter(Boolean);
  if (!events.length) return res.status(400).json({ error: 'events required' });
  const diagnosticEvents = events.filter((event) => PLAYER_DIAGNOSTIC_EVENT_TYPES.has(event!.type));
  for (const event of events) {
    const provider = PLAYER_METRIC_PROVIDERS.has(event!.provider) ? event!.provider : 'other';
    incrementMetric('player_events_total', { type: event!.type, provider });
    const iphone = /iPhone/i.test(req.headers?.['user-agent'] || '');
    const device = iphone ? (event!.standalone ? 'iphone_pwa' : 'iphone') : 'other';
    const first = event!.type === 'first-frame';
    const incomplete = !event!.firstFrameMs && (event!.type === 'startup-load-timeout'
      || event!.type === 'startup-buffer-timeout' || event!.type === 'fatal-error' || event!.type === 'unload-summary');
    const buffer = event!.type === 'startup-buffer-ready';
    if (first || incomplete || buffer) {
      // No session, video or signed media identifiers. Use the random
      // per-playback ID to match the server entry, never as a metric label.
      const { attemptId, startupState, startupBufferMs, readyToFrameMs, tapToFirstFrameMs, firstFrameMs } = event!;
      if (attemptId) logger.info('playback-startup-client', {
        playbackAttemptId: attemptId, result: event!.type, device, provider, preparation: startupState,
        startupBufferMs, readyToFrameMs, firstFrameMs: first ? firstFrameMs : null,
        tapToFirstFrameMs: tapToFirstFrameMs || null, elapsedMs: event!.tapElapsedMs,
      });
      if (buffer && startupBufferMs !== null) {
        observeMetric('player_startup_stage_ms', startupBufferMs, { stage: 'startupBufferMs', device, preparation: startupState });
      }
      if (first && readyToFrameMs !== null) {
        observeMetric('player_startup_stage_ms', readyToFrameMs, { stage: 'readyToFrameMs', device, preparation: startupState });
      }
    }
    if (event!.tapElapsedMs !== null) {
      if (STARTUP_STAGES.has(event!.type)) {
        observeMetric('player_tap_stage_ms', event!.tapElapsedMs, { device, stage: event!.type });
      } else if (event!.type === 'play-request' || event!.type === 'play-result') {
        const result = event!.type === 'play-request' ? 'requested' : event!.playResult;
        observeMetric('player_tap_play_ms', event!.tapElapsedMs, { device, origin: event!.playOrigin, result });
      }
    }
    if (event!.type === 'first-frame' && event!.tapToFirstFrameMs > 0) {
      observeMetric('player_tap_to_first_frame_ms', event!.tapToFirstFrameMs, {
        provider, preparation: event!.startupState,
      });
      const source = event!.predictionSource;
      incrementMetric('player_tap_target_total', {
        device, source, result: event!.tapToFirstFrameMs <= 2000 ? 'within_2s' : 'over_2s',
      });
      if (iphone) observeMetric('player_iphone_tap_to_first_frame_ms', event!.tapToFirstFrameMs, { device, source });
    }
    if (event!.type === 'first-frame' && event!.videoStartupMs > 0) {
      observeMetric('player_video_startup_ms', event!.videoStartupMs, { provider });
    }
    // play() can happen after the entire manifest lookup. Measure the full
    // navigation too, from the browser time origin to a moving video frame.
    if (event!.type === 'first-frame' && event!.pageToFirstFrameMs > 0) {
      observeMetric('player_page_to_first_frame_ms', event!.pageToFirstFrameMs, { provider });
    }
  }
  incrementMetric('player_telemetry_batches_total', {
    diagnostic: diagnosticEvents.length ? 'true' : 'false',
  });
  if (diagnosticEvents.length || Math.random() < PLAYER_EVENT_LOG_SAMPLE_RATE) {
    logger.info('player event batch', {
      count: events.length,
      eventTypes: events.map((event) => event!.type),
      diagnostics: diagnosticEvents.slice(0, 3),
      ip: req.ip,
    });
  }
  res.json({ ok: true });
};

export { receivePlayerTelemetry };
