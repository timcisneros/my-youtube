import { setTimeout as delay } from 'node:timers/promises';
import { rejectPlaybackSource } from '../../lib/extraction-strategy.js';
import logger from '../../lib/logger.js';
import { hasCacheRedis } from '../../lib/cache.js';
import { promoteExtraction } from '../../lib/extraction-queue.js';
import { sanitizeHeaders, formatCache, extractionInflight, mpdCache, urlLookup, dedup, CACHE_TTL } from './shared.js';
import { extractFormats, playbackCacheTtl } from './extraction.js';
import { notifyExtractionStep, notifyExtractionDone } from './status.js';
import { incrementMetric } from '../../lib/performance-metrics.js';
import { PREFIX_BYTES, MAX_INDEX_BYTES } from './startup-bytes.js';
import { verificationDeadline } from '../../lib/playback-availability.js';
import { prepareMediaConnection } from '../../lib/bounded-fetch.js';
import { mediaOrigin } from '../../lib/media-preconnect.js';
import { parseExtractionJsonBuffer } from '../../lib/upstream-parser.js';
import { warmupRecovery } from '../../lib/playback-warmup.js';
import { StartupTiming, timeManifest } from '../../lib/startup-timing.js';
import { earlyMediaProbes, mediaAvailability, sourceMP4Ranges, validateDirectMP4Source, mapWithConcurrency } from './media-validation.js';
import { mediaAvailableAt, selectStartupProbeFormats, startupVideoFormat } from './stream-selection.js';
import { generateMPD } from './dash-xml.js';
import { localManifest } from './local-dash.js';
import { isSequenceAddressedLiveFormat, probeLiveFormat, generateSequenceLiveMPD } from './live-dash.js';
import { isCurrentManifestShape, withManifestLease } from './manifest-cache.js';
import { recordManifestBuild, publishHls, publishProgressive } from './manifest-publish.js';
import { selectDashTracks, validateDash } from './dash-startup.js';
import { planSources, checkAlternatives } from './source-plan.js';
import { createPreparationScheduler } from './preparation.js';

export { sourceMP4Ranges, generateSequenceLiveMPD, isSequenceAddressedLiveFormat, isCurrentManifestShape };
export { completedQualities } from './dash-startup.js';
export { findEarliestAvailableSequence } from './live-dash.js';
export { selectProgressiveFormats } from './stream-selection.js';
export { hasCachedPlayback } from './manifest-cache.js';

// Exercise the deployed parser, media transport and DASH builder without
// populating viewer caches, history, source preferences or playback timings.
export async function warmPlayback(videoId: string, payload: Buffer, cancelled?: AbortSignal) {
  const finish = (result: string) => {
    incrementMetric('playback_warmup_total', { result });
    return result === 'ready';
  };
  const info = await parseExtractionJsonBuffer(payload, 'yt-dlp');
  if (verificationDeadline() || info.id !== videoId || !['not_live', 'was_live'].includes(info.live_status)
    || !(info.duration > 0) || !Array.isArray(info.formats)) return finish('unsupported');
  const direct = info.formats.filter(f => typeof f.url === 'string' && mediaOrigin(f.url)
    && !f.has_drm && f.protocol === 'https' && sourceMP4Ranges(f));
  const { videos, audios } = selectStartupProbeFormats(
    direct.filter(f => f.ext === 'mp4' && f.acodec === 'none' && /^avc1/i.test(f.vcodec)),
    direct.filter(f => f.ext === 'm4a' && f.vcodec === 'none' && /^mp4a/i.test(f.acodec)), info.language);
  if (!videos.length || !audios.length) return finish('unsupported');
  const pair = [startupVideoFormat(videos), audios[0]];
  const timeout = AbortSignal.timeout(3500);
  const signal = cancelled ? AbortSignal.any([cancelled, timeout]) : timeout;
  signal.throwIfAborted();
  const availableAt = Math.max(...pair.map(mediaAvailableAt));
  if (availableAt > Date.now()) {
    for (const f of pair) void prepareMediaConnection(mediaOrigin(f.url), signal);
    const wait = Math.ceil(availableAt - Date.now());
    if (wait > 1500) return finish('deferred');
    await delay(wait, undefined, { signal });
    if (availableAt > Date.now() || verificationDeadline()) return finish('deferred');
  }
  const status = await Promise.all(pair.map(f =>
    validateDirectMP4Source(f, MAX_INDEX_BYTES, 3000, signal, 'background', true)));
  if (!status.every(s => s === 'ready')) return finish('unavailable');
  generateMPD(videoId, info.duration, pair, Object.fromEntries(pair.map(f => [f.format_id, sourceMP4Ranges(f)])));
  return finish('ready');
}

// In-flight MPD build promises to deduplicate concurrent buildMPD calls
const mpdInflight = new Map();
const scheduler = createPreparationScheduler(buildMPD, () => mpdInflight.size);
export const prepareFeedVideo = scheduler.prepare;
export const preparationIdle = scheduler.idle;

// Build (or return cached) MPD for a videoId
export async function buildMPD(videoId, options: {
  onPrepared?: () => void;
  onLookup?: (origin: 'fresh' | 'joined' | 'formats' | 'unknown') => void;
  signal?: AbortSignal;
  priority?: 'playback' | 'background' | 'prefetch';
  preferLocal?: boolean;
  forceRefresh?: boolean;
  avoidHls?: boolean;
  avoidDash?: boolean;
  avoidProgressive?: boolean;
} = {}) {
  const priority = options.priority || 'playback';
  const signal = options.signal;
  if (priority === 'playback') warmupRecovery.interrupt();
  const preferLocal = options.preferLocal === true;
  const forceRefresh = options.forceRefresh === true;
  const avoidHls = options.avoidHls === true;
  const avoidDash = options.avoidDash === true;
  const avoidProgressive = options.avoidProgressive === true;
  const sourceExclusions = { avoidHls, avoidDash, avoidProgressive };
  if (priority === 'playback' || (priority === 'prefetch' && !signal)) {
    scheduler.claim(videoId, !preferLocal && !forceRefresh && !avoidHls && !avoidDash && !avoidProgressive);
  }
  let rejectedQuick = false;
  const buildStartedAt = Date.now();
  const timing = new StartupTiming();
  if (!preferLocal && !forceRefresh && !avoidHls && !avoidDash && !avoidProgressive) {
    const cached = mpdCache.get(videoId);
    if (cached && Date.now() < cached.expires && isCurrentManifestShape(cached.data)) {
      options.onPrepared?.();
      incrementMetric('manifest_requests_total', { result: 'l1_hit' });
      return timeManifest(Promise.resolve(cached.data), timing, !!options.onPrepared, true);
    }
  }

  // Check Redis for cross-worker cache hit before rebuilding
  if (!preferLocal && !forceRefresh && !avoidHls && !avoidDash && !avoidProgressive && hasCacheRedis()) {
    const redisEntry = await mpdCache.getAsync(videoId);
    if (redisEntry && redisEntry.data && Date.now() < redisEntry.expires && isCurrentManifestShape(redisEntry.data)) {
      options.onPrepared?.();
      incrementMetric('manifest_requests_total', { result: 'l2_hit' });
      return timeManifest(Promise.resolve(redisEntry.data), timing, !!options.onPrepared, true);
    }
  }
  incrementMetric('manifest_requests_total', { result: 'miss' });

  if (priority === 'playback') void promoteExtraction(videoId);

  const key = `${videoId}:${preferLocal ? 'local' : forceRefresh ? 'refresh' : 'default'}:`
    + `${avoidHls ? 'no-hls' : 'hls'}:${avoidDash ? 'no-dash' : 'dash'}:`
    + `${avoidProgressive ? 'no-progressive' : 'progressive'}`;
  if (options.onLookup) {
    const joined = mpdInflight.has(key) || ['', 'refresh:', 'rich:', 'refresh:rich:', 'captions:']
      .some(prefix => extractionInflight.has(prefix + videoId));
    options.onLookup(joined ? 'joined' : formatCache.get(videoId)?.expires > Date.now() ? 'formats'
      : hasCacheRedis() ? 'unknown' : 'fresh');
  }
  const build = dedup(mpdInflight, key,
    () => withManifestLease(videoId, preferLocal, sourceExclusions, async () => {
      try {
        signal?.throwIfAborted();
        const local = !avoidDash && await localManifest(videoId, timing);
        if (local) {
          recordManifestBuild(priority, 'dash', buildStartedAt, { result: 'local' });
          return local;
        }
        return await buildRemoteManifest();
      } finally {
        notifyExtractionDone(videoId);
      }
    }), { name: 'stream_manifests', maxEntries: 256 });
  return timeManifest(build, timing, !!options.onPrepared);

  // Keep the original single-flight and distributed lock across one renewal.
  async function buildRemoteManifest(renew = false) {
    signal?.throwIfAborted();
    const early = !avoidDash && priority !== 'background' ? earlyMediaProbes(timing, signal) : null;
    const info = await timing.extract(() => extractFormats(videoId, {
      onTracks: early?.start,
      signal,
      priority,
      forceRefresh: forceRefresh || renew,
      renewVod: renew,
      preferRich: !avoidDash && (avoidHls || renew),
    })).catch(error => {
      early?.retain();
      throw error;
    });
    signal?.throwIfAborted();
    if (!info._playbackMode || info._unavailable) early?.retain();
    if (info._unavailable) {
      recordManifestBuild(priority, 'none', buildStartedAt, {
        result: info._overloaded ? 'overloaded' : info._pending ? 'pending' : 'unavailable',
      });
      return {
        unavailable: info._unavailable,
        verificationRequired: info._verificationRequired === true,
        retryAfterSeconds: typeof info._retryAt === 'number'
          ? Math.max(1, Math.ceil((info._retryAt - Date.now()) / 1000))
          : info._overloaded || info._pending ? 2 : undefined,
        scheduledStart: info._scheduledStart,
      };
    }
    notifyExtractionStep(videoId, 'building');

    // Degraded extractions produce degraded manifests. Publishing those
    // payloads with the short basic-extraction TTL lets the next playback
    // attempt rebuild from a fresher extraction instead of pinning single-
    // quality, caption-less playback for the full cache lifetime.
    const publishTtlMs = playbackCacheTtl(info);

    const isDirect = f => f.url && (!f.protocol || f.protocol === 'https' || f.protocol === 'http');
    const allFmts = (info.formats || []).filter(f => isDirect(f));

    // Try DASH first — separate video-only + audio-only MP4 streams
    const videoFmts = allFmts.filter(f => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none'));
    const audioFmts = allFmts.filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
    const mp4Video = videoFmts.filter(f => f.ext === 'mp4');
    const mp4Audio = audioFmts.filter(f => f.ext === 'm4a');
    if (!mp4Video.length || !mp4Audio.length) early?.retain();

    const via = info._extractedVia || 'yt-dlp';
    let stats = { probeMs: 0, probedFormats: 0 };
    function report(playback: string) {
      logger.sampledInfo('manifest-perf', 'manifest-perf', {
        videoId, priority, playback, via, ...stats,
        sourceFormats: mp4Video.length + mp4Audio.length,
        totalMs: Date.now() - buildStartedAt,
      });
      recordManifestBuild(priority, playback, buildStartedAt, stats);
    }

    async function renewExpired() {
      rejectPlaybackSource(videoId, info);
      rejectedQuick = info._playbackMode === 'quick';
      await formatCache.deleteAsync(videoId);
      if (!forceRefresh && !renew) return buildRemoteManifest(true);
      recordManifestBuild(priority, 'none', buildStartedAt, { result: 'expired' });
      return null;
    }

    const isLive = info.live_status === 'is_live' || info.is_live === true;
    const availability = mediaAvailability(signal);
    function pendingMedia() {
      recordManifestBuild(priority, 'none', buildStartedAt, { result: 'pending' });
      const retryAfterSeconds = availability.retry();
      // Only a retained VOD generation with a known availability timestamp
      // can resume without requesting a fresh extraction.
      const cached = formatCache.get(videoId);
      const mediaPending = !isLive && retryAfterSeconds > 0 && retryAfterSeconds <= 30
        && !verificationDeadline() && cached?.expires > Date.now() + retryAfterSeconds * 1000;
      return { unavailable: 'The stream is not available yet.', retryAfterSeconds, mediaPending };
    }

    // YouTube's ordinary HLS media playlists expose only a few seconds around
    // the edge. Independent live formats expose the authoritative fragment
    // sequence and clock through response headers, which lets us build a real
    // bounded DVR window while retaining separate audio and video tracks.
    if (isLive && !avoidDash) {
      const liveVideos = videoFmts.filter(isSequenceAddressedLiveFormat);
      const liveAudios = audioFmts.filter(isSequenceAddressedLiveFormat);
      const selectedLive = selectStartupProbeFormats(liveVideos, liveAudios, info.language);
      const liveFormats = [...selectedLive.videos, ...selectedLive.audios];
      const liveProbes = new Map();
      await mapWithConcurrency(liveFormats, 4, async format => {
        const probe = await timing.measure('validation', probeLiveFormat(videoId, format));
        if (probe) liveProbes.set(String(format.format_id), probe);
      });
      const liveMpd = generateSequenceLiveMPD(videoId, liveFormats, liveProbes);
      if (liveMpd) {
        const via = info._extractedVia || 'yt-dlp';
        const publishedFormats = liveFormats.filter(format => liveProbes.has(String(format.format_id)));
        const expires = Date.now() + CACHE_TTL;
        await Promise.all([
          ...publishedFormats.map(format => urlLookup.setAsync(`${videoId}:${format.format_id}`, {
            url: format.url,
            headers: sanitizeHeaders(format.http_headers),
            expires,
          })),
          mpdCache.setAsync(videoId, { data: liveMpd, meta: { playback: 'dash-live', via }, expires }),
        ]);
        logger.sampledInfo('manifest-perf', 'manifest-perf', {
          videoId,
          priority,
          playback: 'dash-live',
          via,
          probedFormats: publishedFormats.length,
          totalMs: Date.now() - buildStartedAt,
        });
        recordManifestBuild(priority, 'dash-live', buildStartedAt, {
          probedFormats: publishedFormats.length,
        });
        return liveMpd;
      }
    }

    const selected = !avoidDash && mp4Video.length && mp4Audio.length
      ? selectDashTracks(mp4Video, mp4Audio, info.language, isLive, priority) : null;
    const plan = planSources(info.formats || [], allFmts, info.language, selected, isLive, sourceExclusions);
    const { hlsFmt } = plan;
    // A live master retains priority over ordinary file variants after the
    // sequence-addressed DVR path. Only VOD may switch on availability.
    if (isLive && hlsFmt) {
      early?.retain();
      const result = await publishHls(videoId, info, hlsFmt, CACHE_TTL);
      report('hls');
      return result;
    }
    const winner = priority !== 'background' && plan.alternatives.length
      ? await timing.measure('validation', checkAlternatives(plan, signal)) : undefined;
    signal?.throwIfAborted();
    if (winner) early?.retain();
    if (!winner && priority === 'prefetch' && signal && plan.readyAt > Date.now()) {
      // Reuse any eligible half of the pair. Matching probes have already
      // started and can finish while we wait for their counterpart.
      if (selected) early?.retain([...selected.videos, ...selected.audios]);
      await timing.measure('availability', scheduler.park(signal, plan.readyAt));
      signal.throwIfAborted();
    }
    if (!winner && selected) {
      const dash = await validateDash({ videoId, info, selected, mp4Video, mp4Audio, allFmts,
        isLive, priority, early, timing, availability, signal, forceRefresh, renew, rejectedQuick, publishTtlMs });
      stats = dash.stats;
      if (dash.renew) {
        incrementMetric('playback_early_renewals_total');
        return renewExpired();
      }
      if (dash.mpd) {
        report('dash');
        return dash.mpd;
      }
    }

    async function eligible(format) {
      return isLive || mediaAvailableAt(format) <= Date.now()
        || timing.measure('availability', availability.wait(format, true));
    }
    const playlist = winner === 'hls' ? plan.earlyHls : hlsFmt;
    const progressive = winner === 'progressive' ? plan.earlyFiles : plan.progressive;
    const primary = winner === 'progressive' ? progressive[0] : plan.primary;
    if (playlist && winner !== 'progressive' && await eligible(playlist)) {
      const result = await publishHls(videoId, info, playlist, publishTtlMs);
      report('hls');
      return result;
    }
    if (primary && await eligible(primary)) {
      // A timeout on the final fallback is inconclusive. Keep the range
      // proxy available, and never probe a winning source a second time.
      if (!winner && !isLive && priority !== 'background') {
        const status = await timing.measure('validation', validateDirectMP4Source(primary, PREFIX_BYTES, 1500, signal));
        signal?.throwIfAborted();
        if (status === 'expired') return renewExpired();
      }
      const result = await publishProgressive(videoId, info, progressive, primary, publishTtlMs);
      report('progressive');
      return result;
    }

    if (availability.retry()) return pendingMedia();
    recordManifestBuild(priority, 'none', buildStartedAt, { result: 'no_formats' });
    return null;
  }
}
