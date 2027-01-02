import { isYouTubeCdnUrl } from '../../extractors.js';
import { isHlsVideoFormat } from '../../lib/extraction-richness.js';
import { readBodyBounded } from '../../lib/bounded-fetch.js';
import { verificationDeadline } from '../../lib/playback-availability.js';
import { incrementMetric, observeMetric } from '../../lib/performance-metrics.js';
import { type StreamFormat, mediaAvailableAt, earliestCopy, startupVideoFormat, progressiveFormatScore, selectProgressiveFormats } from './stream-selection.js';
import { validateDirectMP4Source } from './media-validation.js';
import { fetchWithConnTimeout, getOutboundMediaState, sanitizeHeaders, selectBestHlsFormat } from './shared.js';
import { PREFIX_BYTES } from './startup-bytes.js';

type Ladder = { videos: StreamFormat[]; audios: StreamFormat[] };
type Provider = 'hls' | 'progressive';

function matchesAudio(format: StreamFormat, audio: StreamFormat) {
  return format.acodec === audio.acodec && /^mp4a/i.test(audio.acodec)
    && format.language === audio.language && format.language_preference === audio.language_preference
    && format.audio_channels === audio.audio_channels && format.asr === audio.asr
    && (audio.abr || audio.tbr) > 0 && Number(format.abr) >= Number(audio.abr || audio.tbr)
    && !/dub|description|descriptive|drc|damaged|missing pot/i.test([audio.format_note, format.format_note].join(' '));
}

function matchesVideo(f: StreamFormat, v: StreamFormat) {
  return !v.has_drm && /^avc1/i.test(v.vcodec) && v.height > 0 && (v.vbr || v.tbr) > 0
    && f.height === v.height && f.width === v.width && f.fps === v.fps
    && f.dynamic_range === v.dynamic_range && f.vcodec === v.vcodec && Number(f.vbr) >= Number(v.vbr || v.tbr);
}

// Measure a single opening rendition separately from the complete replacement.
// A native URL reload or a switch between independent timelines is not seamless.
// No probes, URLs or unbounded labels for diagnostic-only candidates.
function assess(ladder: Ladder, variants: StreamFormat[], now: number) {
  const audio = ladder.audios[0];
  const first = startupVideoFormat(ladder.videos);
  if (!first || !audio || audio.has_drm || !variants.length) return { state: 'absent' };
  const safe = variants.filter(f => !f.has_drm && f.url?.startsWith('https://')
    && !/damaged|missing pot/i.test(f.format_note || ''));
  const matched = safe.filter(f => matchesAudio(f, audio));
  const opening = matched.filter(f => matchesVideo(f, first));
  if (!opening.length) return { state: !safe.length ? 'unsafe' : !matched.length ? 'audio' : 'video' };
  const at = Math.min(...opening.map(mediaAvailableAt));
  const complete = matched.length === variants.length && matched.every(f => mediaAvailableAt(f) <= now)
    && ladder.videos.every(v => matched.some(f => matchesVideo(f, v)));
  return { state: complete ? 'complete' : at <= now ? 'opening_only' : 'deferred', at };
}

function recordOpening(provider: Provider, result: ReturnType<typeof assess>, now: number, readyAt: number) {
  incrementMetric('playback_opening_candidates_total', { provider, state: result.state });
  if (result.at !== undefined) {
    observeMetric('playback_opening_lead_ms', Math.max(0, readyAt - Math.max(result.at, now)), { provider });
  }
}

export function planSources(formats, direct, language, dash: Ladder | null, live: boolean,
  exclusions: { avoidHls: boolean; avoidProgressive: boolean }) {
  const hlsFmt = exclusions.avoidHls ? null : selectBestHlsFormat(formats, language);
  const progressive = exclusions.avoidProgressive ? [] : selectProgressiveFormats(direct)
    .map(f => live ? f : earliestCopy(f, direct));
  const primary = [...progressive].sort((a, b) =>
    progressiveFormatScore(b) - progressiveFormatScore(a)
    || (Number(b.height) || 0) - (Number(a.height) || 0)
    || (Number(b.tbr) || 0) - (Number(a.tbr) || 0))[0];
  const alternatives: Provider[] = [];
  const available = (selection: StreamFormat[]) => Math.min(...selection.map(mediaAvailableAt));
  const readyAt = live ? 0 : dash ? Math.max(available(dash.videos), available(dash.audios))
    : mediaAvailableAt(hlsFmt || primary || {});
  const now = Date.now();
  let earlyHls = hlsFmt;
  let earlyFiles = progressive;
  if (readyAt > now && !live) {
    const hls = hlsFmt && formats.filter(f => isHlsVideoFormat(f)
      && (f.manifest_url || f.url) === (hlsFmt.manifest_url || hlsFmt.url));
    if (dash && !exclusions.avoidHls) {
      // Several independent masters can advertise the same top resolution.
      // Check each as a unit. Never assemble a playlist across masters.
      const masters = new Map<string, StreamFormat[]>();
      for (const f of formats.filter(isHlsVideoFormat)) {
        const key = f.manifest_url || f.url;
        if (!masters.has(key)) masters.set(key, []);
        masters.get(key).push(f);
      }
      let best = assess(dash, hls || [], now);
      for (const group of masters.values()) {
        if (best.state === 'complete') break;
        const result = assess(dash, group, now);
        if (result.state === 'complete') earlyHls = selectBestHlsFormat(group, language);
        if (result.state === 'complete' || (result.at ?? Infinity) < (best.at ?? Infinity)) best = result;
      }
      recordOpening('hls', best, now, readyAt);
      if (best.state === 'complete') alternatives.push('hls');
    }
    const preferred = dash || (hls && { videos: hls, audios: [hlsFmt] });
    if (preferred && !exclusions.avoidProgressive) {
      // Ranking one file per height can hide a matching original-language
      // copy behind a larger dub. Filter before collapsing duplicates.
      const audio = preferred.audios[0];
      const files = direct.filter(f => f.ext === 'mp4' && f.vcodec && f.vcodec !== 'none'
        && f.acodec && f.acodec !== 'none');
      const result = assess(preferred, files, now);
      const eligible = audio ? selectProgressiveFormats(files.filter(f => !f.has_drm && f.url?.startsWith('https://')
        && mediaAvailableAt(f) <= now && matchesAudio(f, audio)
        && preferred.videos.some(v => matchesVideo(f, v)))) : [];
      const original = progressive.every(f => f.ext === 'mp4') && assess(preferred, progressive, now).state === 'complete';
      const complete = original || assess(preferred, eligible, now).state === 'complete';
      if (complete) {
        earlyFiles = original ? progressive : eligible;
        alternatives.push('progressive');
      }
      recordOpening('progressive', complete ? { state: 'complete', at: now } : result, now, readyAt);
    }
  }
  return { readyAt, hlsFmt, progressive, primary, alternatives, dash, earlyHls, earlyFiles };
}

async function validatePlaylist(plan: ReturnType<typeof planSources>, signal: AbortSignal, timeout: number) {
  const f = plan.earlyHls;
  const url = f.manifest_url || f.url;
  if (!url.startsWith('https://') || !isYouTubeCdnUrl(url)) return false;
  const response = await fetchWithConnTimeout(url, {
    signal, headers: sanitizeHeaders(f.http_headers), redirect: 'error',
    outboundPriority: 'interactive', outboundQueueTimeoutMs: timeout, bodyIdleMs: timeout,
  }, timeout);
  if (!response.ok) {
    await response.body?.cancel();
    return false;
  }
  const data = (await readBodyBounded(response, 128 * 1024)).toString('utf8');
  if (!/^#EXTM3U\s/.test(data) || /#EXT-X-(?:SESSION-)?KEY:/.test(data)) return false;
  if (!data.includes('#EXT-X-STREAM-INF:')) {
    return plan.dash.videos.length === 1 && /^#EXTINF:.*\r?\n[^#\s]/m.test(data);
  }
  const heights = new Set([...data.matchAll(/^#EXT-X-STREAM-INF:.*?RESOLUTION=\d+x(\d+).*\r?\n[^#\s]/gm)]
    .map(match => Number(match[1])));
  return plan.dash.videos.every(v => heights.has(v.height));
}

// Only spend otherwise idle time before the preferred pair is eligible.
// Probes have no publication rights. Abort losers and commit just one winner.
export async function checkAlternatives(plan: ReturnType<typeof planSources>, signal?: AbortSignal) {
  const { active, limit, waiting } = getOutboundMediaState();
  const timeout = Math.min(1200, plan.readyAt - Date.now() - 100);
  if (!plan.alternatives.length || timeout < 100 || waiting || active >= limit || verificationDeadline()) return;
  const candidates = plan.alternatives.slice(0, limit - active);
  const controllers = candidates.map(() => new AbortController());
  let winner: Provider | undefined;
  const timer = setTimeout(() => controllers.forEach(c => c.abort()), timeout);
  try {
    winner = await Promise.any(candidates.map(async (kind, i) => {
      const controller = controllers[i];
      const probe = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const ready = kind === 'hls' ? await validatePlaylist(plan, probe, timeout)
        : await validateDirectMP4Source(plan.earlyFiles[0], PREFIX_BYTES, timeout, probe) === 'ready';
      probe.throwIfAborted();
      if (!ready) throw new Error('source-not-validated');
      return kind;
    }));
    incrementMetric('playback_early_provider_total', { provider: winner });
    return winner;
  } catch {
    signal?.throwIfAborted();
    return undefined;
  } finally {
    clearTimeout(timer);
    controllers.forEach((c, i) => { if (candidates[i] !== winner) c.abort(); });
  }
}
