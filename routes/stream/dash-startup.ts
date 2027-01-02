import type { ExtractionInfo } from '../../lib/ytdlp-extract.js';
import { randomBytes } from 'node:crypto';
import { runtimeConfig } from '../../lib/runtime-config.js';
import { hasCacheRedis } from '../../lib/cache.js';
import { recordPlaybackSource, rejectPlaybackSource } from '../../lib/extraction-strategy.js';
import { verificationDeadline } from '../../lib/playback-availability.js';
import { incrementMetric } from '../../lib/performance-metrics.js';
import type { StartupTiming } from '../../lib/startup-timing.js';
import { getOutboundMediaState, mp4ProbeCache, mpdCache, urlLookup, sanitizeHeaders, selectBestHlsFormat } from './shared.js';
import { type StreamFormat, selectProgressiveFormats, selectStartupProbeFormats, startupVideoFormat, representativeFormats,
  equivalentTrack, mediaAvailableAt } from './stream-selection.js';
import { checkTrack, sourceMP4Ranges, mapWithConcurrency, pairHeadStart, type earlyMediaProbes, type mediaAvailability } from './media-validation.js';
import { startupSegmentEnd } from './startup-bytes.js';
import { generateMPD } from './dash-xml.js';

// A VOD startup manifest may be returned while the last optional video
// probes are running. Only the owning process publishes this upgrade.
// Bind the follow-up to the exact L1 generation, including after a refresh.
const qualityUpdates = new Map<string, Promise<void>>();

export async function completedQualities(videoId: string, generation: string) {
  const entry = mpdCache.get(videoId);
  if (!generation || entry?.meta?.generation !== generation || entry.expires <= Date.now()) return null;
  await qualityUpdates.get(generation);
  const current = mpdCache.get(videoId);
  return current?.meta?.generation === generation && current.expires > Date.now() ? current.data : null;
}

export function selectDashTracks(mp4Video, mp4Audio, language, isLive: boolean, priority: string) {
  // Probe a representative, broadly-compatible startup ladder. Probing
  // every duplicate codec/height caused dozens of simultaneous CDN range
  // requests and made the slowest optional rendition gate first playback.
  const selected = selectStartupProbeFormats(mp4Video, mp4Audio, language);
  const canExtend = !isLive && priority !== 'background' && !hasCacheRedis()
    && runtimeConfig.cluster.workerCount === 1 && qualityUpdates.size < 64;
  // An omitted intermediate AVC rendition can already be playable when
  // all three usual representatives are deferred. Keep the full original
  // selection for later upgrades and never reduce the startup quality.
  const normal = startupVideoFormat(selected.videos);
  const now = Date.now();
  if (canExtend && normal && selected.videos.every(f => mediaAvailableAt(f) > now)) {
    const ready = mp4Video.filter(f => f.url?.startsWith('https://') && !f.has_drm
      && /^avc1/i.test(f.vcodec) && /^avc1/i.test(normal.vcodec)
      && f.height > normal.height && f.width >= normal.width && f.fps === normal.fps
      && f.dynamic_range === normal.dynamic_range && f.tbr >= normal.tbr
      && !/damaged|missing pot/i.test(f.format_note || '') && mediaAvailableAt(f) <= now
      && !selected.videos.some(other => other.format_id === f.format_id))
      .sort((a, b) => a.height - b.height || a.tbr - b.tbr)[0];
    if (ready) {
      selected.videos.push(ready);
      incrementMetric('playback_available_renditions_total');
    }
  }
  return { ...selected, canExtend };
}

type DashRequest = {
  videoId: string; info: ExtractionInfo; mp4Video: StreamFormat[]; mp4Audio: StreamFormat[]; allFmts: StreamFormat[];
  selected: ReturnType<typeof selectDashTracks>; isLive: boolean; priority: string;
  early: ReturnType<typeof earlyMediaProbes> | null; timing: StartupTiming;
  availability: ReturnType<typeof mediaAvailability>; signal?: AbortSignal;
  forceRefresh: boolean; renew: boolean; rejectedQuick: boolean; publishTtlMs: number;
};

export async function validateDash(request: DashRequest) {
  const { videoId, info, mp4Video, mp4Audio, allFmts, selected, isLive, priority, early, timing, availability,
    signal, forceRefresh, renew, rejectedQuick, publishTtlMs } = request;
  const { canExtend } = selected;
  const now = Date.now();
  let probedFormatsCount = 0;
  const manifestFormats = [...selected.videos, ...selected.audios];
  early?.retain(manifestFormats);
  const rangeMap = {};
  const probeStartedAt = Date.now();
  const readyVideos = selected.videos.filter(f => mediaAvailableAt(f) <= now);
  const primaryVideo = startupVideoFormat(readyVideos.length ? readyVideos : selected.videos);
  const warmTracks = new Set([primaryVideo, selected.audios[0]]);
  const expired = new Set();
  const initial = new Set(manifestFormats.map(f => f.format_id));
  const valid = f => Boolean(rangeMap[f.format_id]);
  let wakePair: () => void;
  const pairReady = new Promise<void>(resolve => { wakePair = resolve; });
  let wakeVideo: () => void;
  const videoReady = new Promise<void>(resolve => { wakeVideo = resolve; });
  const probe = async f => {
    signal?.throwIfAborted();
    if (!isLive && mediaAvailableAt(f) > Date.now()
      && !await timing.measure('availability', availability.wait(f, warmTracks.has(f)))) return;
    const probeKey = videoId + ':' + f.format_id;
    const sourceRanges = sourceMP4Ranges(f) || mp4ProbeCache.get(probeKey);
    probedFormatsCount++;
    const warm = !isLive && priority !== 'background' ? warmTracks.has(f) : undefined;
    const { status, ranges } = await (early?.get(f)
      ?? timing.measure('validation', checkTrack(f, sourceRanges, warm, signal)));
    if (status === 'expired') expired.add(f);
    if (!ranges) return;
    rangeMap[f.format_id] = ranges;
    mp4ProbeCache.set(probeKey, ranges);
    if (f.ext === 'mp4') wakeVideo();
    if (canExtend && manifestFormats.some(f => valid(f) && /^avc1/i.test(f.vcodec))
      && manifestFormats.some(f => valid(f) && /^mp4a/i.test(f.acodec))) wakePair();
  };
  // One failed track may have a valid replacement. Only skip reserves
  // when every primary audio and video response explicitly expired.
  const probeFormats = formats => mapWithConcurrency(formats, 4, probe);
  const initialAudio = probeFormats(selected.audios);
  const firstVideo = probe(primaryVideo);
  const optional = selected.videos.filter(f => f !== primaryVideo);
  const rest = canExtend && optional.length
    ? pairHeadStart([initialAudio, firstVideo], Math.min(...manifestFormats.map(mediaAvailableAt)))
      .then(() => probeFormats(optional))
    : probeFormats(optional);
  const initialVideos = Promise.all([firstVideo, rest]);
  // One extra request at most per stalled VOD selection. The original
  // continues, so it can still win or join the completed quality list.
  let backup: { audio: boolean; format: typeof manifestFormats[number]; done: Promise<void> };
  const finished = new Set<boolean>();
  const timer = canExtend && setTimeout(() => {
    const { active, waiting, limit } = getOutboundMediaState();
    if (signal?.aborted || verificationDeadline() || expired.size || waiting || active >= limit) return;
    for (const audio of [true, false]) {
      const first = audio ? selected.audios : selected.videos;
      if (finished.has(audio) || first.some(valid)) continue;
      const format = (audio ? mp4Audio : mp4Video).find(f => !initial.has(f.format_id)
        && !manifestFormats.some(other => other.url === f.url)
        && first.some(primary => equivalentTrack(primary, f)));
      if (!format) continue;
      initial.add(format.format_id);
      manifestFormats.push(format);
      warmTracks.add(format);
      incrementMetric('playback_backup_checks_total', { kind: audio ? 'audio' : 'video' });
      backup = { audio, format, done: probe(format) };
      break;
    }
  }, 400);
  const allExpired = () => selected.videos.every(f => expired.has(f))
    && selected.audios.every(f => expired.has(f)) && (!backup || expired.has(backup.format));
  const earlyRenew = () => !renew && !forceRefresh && !isLive && priority !== 'background'
    && !verificationDeadline() && allExpired()
    && (info._playbackMode === 'quick' || (!info._playbackMode && !selectProgressiveFormats(allFmts).length))
    && !selectBestHlsFormat(info.formats || [], info.language);
  const probeTrack = async (first, pool, audio: boolean) => {
    await (audio ? initialAudio : initialVideos);
    finished.add(audio);
    if (backup?.audio === audio) {
      await backup.done;
      if (valid(backup.format)) return;
    }
    if (first.some(valid)) return;
    if (first.every(f => expired.has(f))) {
      // A single good video is enough to start audio recovery, even
      // when an optional high resolution request is still pending.
      await (audio ? Promise.race([initialVideos, videoReady]) : initialAudio);
      if (earlyRenew()) return;
    }
    const remaining = pool.filter(f => !initial.has(f.format_id));
    const avc = remaining.filter(f => /^avc1/i.test(f.vcodec || ''));
    const reserve = audio ? remaining.slice(0, 1)
      : avc.length >= 2 ? representativeFormats(avc, 2)
        : [...new Set([...avc, ...remaining])].slice(0, 2);
    if (!reserve.length) return;
    warmTracks.add(audio ? reserve[0] : startupVideoFormat(reserve));
    manifestFormats.push(...reserve);
    await probeFormats(reserve);
  };
  let complete = false;
  const allProbes = Promise.all([
    probeTrack(selected.audios, mp4Audio, true),
    probeTrack(selected.videos, mp4Video, false),
  ]).finally(() => { if (timer) clearTimeout(timer); }).then(() => { complete = true; });
  if (canExtend) {
    // Coalesce responses already in the same event-loop turn.
    await Promise.race([allProbes, pairReady.then(() => new Promise<void>(resolve => setImmediate(resolve)))]);
  } else await allProbes;
  signal?.throwIfAborted();
  const stats = { probeMs: Date.now() - probeStartedAt, probedFormats: probedFormatsCount };
  if (earlyRenew()) return { renew: true, stats, mpd: null };
  const publishedFormats = manifestFormats.filter(valid);
  if (allExpired() && !publishedFormats.length) rejectPlaybackSource(videoId, info);
  const videoCount = publishedFormats.filter(f => f.ext === 'mp4').length;
  const audioCount = publishedFormats.filter(f => f.ext === 'm4a').length;
  if (!isLive && priority !== 'background' && videoCount && audioCount) {
    for (const f of warmTracks) {
      const layout = rangeMap[f.format_id];
      if (!layout) continue;
      const startupEnd = startupSegmentEnd(f.url, layout.indexRange);
      if (startupEnd) rangeMap[f.format_id] = { ...layout, startupEnd };
    }
  }
  if (!videoCount || !audioCount) return { renew: false, stats, mpd: null };
  const generation = complete ? '' : randomBytes(12).toString('hex');
  const mpd = generateMPD(videoId, info.duration || 0, publishedFormats, rangeMap, generation);
  if (!isLive) recordPlaybackSource(videoId, info, rejectedQuick);
  const via = info._extractedVia || 'yt-dlp';
  console.log(`[stream ${videoId}] using DASH (${videoCount} video + ${audioCount} audio), duration=${info.duration}s via ${via}`);
  const expires = Date.now() + publishTtlMs;
  const meta = { playback: 'dash', via, generation };
  const entry = { data: mpd, meta, expires };
  await Promise.all([
    ...publishedFormats.map(f => urlLookup.setAsync(`${videoId}:${f.format_id}`, {
      url: f.url,
      headers: sanitizeHeaders(f.http_headers),
      expires,
    })),
    mpdCache.setAsync(videoId, entry),
  ]);
  if (generation) {
    const update = allProbes.then(() => {
      if (signal?.aborted || mpdCache.get(videoId) !== entry || expires <= Date.now()) return;
      const finalFormats = manifestFormats.filter(valid);
      for (const f of finalFormats) {
        if (publishedFormats.includes(f)) continue;
        urlLookup.set(videoId + ':' + f.format_id, {
          url: f.url, headers: sanitizeHeaders(f.http_headers), expires,
        });
      }
      const data = generateMPD(videoId, info.duration || 0, finalFormats, rangeMap);
      mpdCache.set(videoId, { data, meta, expires });
    }).catch(() => {
      incrementMetric('playback_quality_update_errors_total');
    }).finally(() => qualityUpdates.delete(generation));
    qualityUpdates.set(generation, update);
  }
  return { renew: false, stats, mpd };
}
