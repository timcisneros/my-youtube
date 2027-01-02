import { sanitizeHeaders, mpdCache, hlsCache, urlLookup } from './shared.js';
import { incrementMetric, observeMetric, setMetricGauge } from '../../lib/performance-metrics.js';

function recordManifestBuild(
  priority: string,
  playback: string,
  startedAt: number,
  options: { result?: string; probeMs?: number; probedFormats?: number } = {},
) {
  const result = options.result || 'success';
  incrementMetric('manifest_builds_total', { priority, playback, result });
  observeMetric('manifest_build_duration_seconds', (Date.now() - startedAt) / 1000, {
    priority,
    playback,
    result,
  });
  if ((options.probeMs || 0) > 0) {
    observeMetric('manifest_probe_duration_seconds', options.probeMs! / 1000, { playback });
  }
  if (options.probedFormats !== undefined) {
    setMetricGauge('manifest_last_probed_formats', options.probedFormats, { playback });
  }
}

export async function publishHls(videoId: string, info, hlsFmt, ttlMs: number) {
  const via = info._extractedVia || 'yt-dlp';
  console.log(`[stream ${videoId}] using HLS (${hlsFmt.height || '?'}p), duration=${info.duration}s via ${via}`);
  const expires = Date.now() + ttlMs;
  const hlsUrl = `/api/stream/${videoId}/hls.m3u8`;
  const hlsResult = {
    source: {
      type: 'hls',
      url: hlsUrl,
      mimeType: 'application/x-mpegurl',
      via,
    },
    // Rolling-deploy compatibility for older player bundles.
    hls: hlsUrl,
    via,
  };
  await Promise.all([
    hlsCache.setAsync(videoId, { url: hlsFmt.manifest_url || hlsFmt.url, headers: sanitizeHeaders(hlsFmt.http_headers), expires }),
    mpdCache.setAsync(videoId, { data: hlsResult, meta: { playback: 'hls', via }, expires }),
  ]);
  return hlsResult;
}

export async function publishProgressive(videoId: string, info, progressiveFormats, defaultProgressive, publishTtlMs: number) {
  const via = info._extractedVia || 'yt-dlp';
  const expires = Date.now() + publishTtlMs;
  const publishedProgressiveFormats = progressiveFormats.map(format => ({
    id: String(format.format_id),
    url: `/api/stream/${videoId}/fmt/${encodeURIComponent(String(format.format_id))}`,
    width: Number(format.width) || 0,
    height: Number(format.height) || 0,
    bandwidth: Math.max(0, Math.round((Number(format.tbr) || 0) * 1000)),
    codecs: [format.vcodec, format.acodec].filter(Boolean).join(','),
    mimeType: String(format.ext || '').toLowerCase() === 'webm' ? 'video/webm' : 'video/mp4',
    selected: String(format.format_id) === String(defaultProgressive.format_id),
  }));
  const defaultPublishedFormat = publishedProgressiveFormats.find(format => format.selected)!;
  const result = {
    source: {
      type: 'progressive',
      url: defaultPublishedFormat.url,
      mimeType: defaultPublishedFormat.mimeType,
      variants: publishedProgressiveFormats,
      selectedVariantId: defaultPublishedFormat.id,
      via,
    },
    // Rolling-deploy compatibility for older player bundles.
    progressive: defaultPublishedFormat.url,
    progressiveFormats: publishedProgressiveFormats,
    via,
  };
  await Promise.all([
    ...progressiveFormats.map(format => urlLookup.setAsync(`${videoId}:${format.format_id}`, {
      url: format.url,
      headers: sanitizeHeaders(format.http_headers),
      expires,
    })),
    mpdCache.setAsync(videoId, { data: result, meta: { playback: 'progressive', via }, expires }),
  ]);
  console.log(`[stream ${videoId}] using progressive (${progressiveFormats.length} qualities, default ${defaultProgressive.height || '?'}p), duration=${info.duration}s via ${via}`);
  return result;
}

export { recordManifestBuild };
