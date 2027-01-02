import { isYouTubeCdnUrl } from '../../extractors.js';
import { isHlsVideoFormat } from '../../lib/extraction-richness.js';
import { readBodyBounded } from '../../lib/bounded-fetch.js';
import { verificationDeadline } from '../../lib/playback-availability.js';
import { incrementMetric } from '../../lib/performance-metrics.js';
import { type StreamFormat, mediaAvailableAt, earliestCopy, progressiveFormatScore, selectProgressiveFormats } from './stream-selection.js';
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

// A faster provider may only take priority if it covers the entire selected
// ladder with the same audio. Unknown per-track bitrates are inconclusive.
function covers(ladder: Ladder, variants: StreamFormat[], now: number) {
  const audio = ladder.audios[0];
  if (!audio || !variants.length || !ladder.videos.length) return false;
  if (!variants.every(f => !f.has_drm && f.url?.startsWith('https://')
    && mediaAvailableAt(f) <= now && matchesAudio(f, audio))) return false;
  return !audio.has_drm && ladder.videos.every(v => !v.has_drm && /^avc1/i.test(v.vcodec) && v.height > 0
    && (v.vbr || v.tbr) > 0 && variants.some(f => f.height === v.height && f.width === v.width
      && f.fps === v.fps && f.dynamic_range === v.dynamic_range && f.vcodec === v.vcodec
      && Number(f.vbr) >= Number(v.vbr || v.tbr)));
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
  if (readyAt > now && !live) {
    const hls = hlsFmt && formats.filter(f => isHlsVideoFormat(f)
      && (f.manifest_url || f.url) === (hlsFmt.manifest_url || hlsFmt.url));
    if (dash && hls && covers(dash, hls, now)) alternatives.push('hls');
    const preferred = dash || (hls && { videos: hls, audios: [hlsFmt] });
    if (preferred && progressive.every(f => f.ext === 'mp4')
      && covers(preferred, progressive, now)) alternatives.push('progressive');
  }
  return { readyAt, hlsFmt, progressive, primary, alternatives, dash };
}

async function validatePlaylist(plan: ReturnType<typeof planSources>, signal: AbortSignal, timeout: number) {
  const f = plan.hlsFmt;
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
        : await validateDirectMP4Source(plan.primary, PREFIX_BYTES, timeout, probe) === 'ready';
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
