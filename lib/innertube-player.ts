type MediaUrlValidator = (url: string) => boolean;

function captionLabel(value: unknown, fallback: string) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const runs = (value as { runs?: Array<{ text?: string }> } | undefined)?.runs;
  if (Array.isArray(runs)) {
    const label = runs.map(run => run?.text || '').join('').trim();
    if (label) return label;
  }
  const simpleText = (value as { simpleText?: string } | undefined)?.simpleText;
  return typeof simpleText === 'string' && simpleText.trim() ? simpleText.trim() : fallback;
}

function liveCaptionMaps(data, isAllowedMediaUrl: MediaUrlValidator) {
  const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  const subtitles: Record<string, Array<{ ext: string; url: string; name: string }>> = {};
  const automaticCaptions: Record<string, Array<{ ext: string; url: string; name: string }>> = {};
  if (!Array.isArray(tracks)) return { subtitles, automaticCaptions };

  for (const track of tracks) {
    const language = String(track?.languageCode || '').trim();
    const sourceUrl = typeof track?.baseUrl === 'string' ? track.baseUrl : '';
    if (!language || !sourceUrl || !isAllowedMediaUrl(sourceUrl)) continue;
    let url = sourceUrl;
    try {
      const parsed = new URL(sourceUrl);
      parsed.searchParams.set('fmt', 'vtt');
      url = parsed.href;
    } catch {}
    const target = track?.kind === 'asr' ? automaticCaptions : subtitles;
    const key = track?.kind === 'asr' ? `${language}-orig` : language;
    (target[key] ||= []).push({
      ext: 'vtt',
      url,
      name: captionLabel(track?.name, language),
    });
  }
  return { subtitles, automaticCaptions };
}

function liveTimestamp(value: unknown) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

function byteRange(value: unknown) {
  const range = value as { start?: unknown; end?: unknown } | undefined;
  const start = Number(range?.start);
  const end = Number(range?.end);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) return '';
  return `${start}-${end}`;
}

/**
 * Convert an Innertube player response into the subset of yt-dlp's result
 * consumed by the stream and metadata pipelines.
 *
 * Live manifests are first-class formats. Innertube also returns adaptive
 * byte-range URLs for broadcasts, but those are not a substitute for the
 * moving live window exposed by the HLS/DASH manifest.
 */
function normalizeInnertubePlayerResponse(data, isAllowedMediaUrl: MediaUrlValidator) {
  const streamingData = data?.streamingData || {};
  const formats = [];
  const allStreams = [
    ...(streamingData.adaptiveFormats || []),
    ...(streamingData.formats || []),
  ];

  for (const format of allStreams) {
    if (format.signatureCipher || format.cipher || !format.url) continue;
    if (!isAllowedMediaUrl(format.url)) continue;

    const mimeMatch = (format.mimeType || '').match(/^(video|audio)\/(\w+);\s*codecs="([^"]+)"/);
    if (!mimeMatch) continue;

    const mediaType = mimeMatch[1];
    const container = mimeMatch[2];
    const codec = mimeMatch[3];
    // Innertube already tells us where the MP4 initialization and segment
    // index boxes live. Retaining those ranges avoids probing every selected
    // rendition before the first DASH manifest can be returned.
    const initRange = byteRange(format.initRange);
    const indexRange = byteRange(format.indexRange);
    const normalized = {
      format_id: String(format.itag),
      url: format.url,
      vcodec: mediaType === 'video' ? codec : 'none',
      acodec: mediaType === 'audio' ? codec : (format.audioQuality ? codec : 'none'),
      height: format.height || 0,
      width: format.width || 0,
      ext: container === 'mp4' ? (mediaType === 'audio' ? 'm4a' : 'mp4') : container,
      tbr: format.bitrate ? Math.round(format.bitrate / 1000) : 0,
      asr: format.audioSampleRate ? parseInt(format.audioSampleRate, 10) : 0,
      target_duration: Number(format.targetDurationSec) || undefined,
      protocol: 'https',
      http_headers: {},
      ...(initRange && indexRange ? {
        init_range: initRange,
        index_range: indexRange,
      } : {}),
    };

    if (mediaType === 'video' && format.audioQuality) {
      const audioCodecMatch = (format.mimeType || '').match(/codecs="([^,]+),\s*([^"]+)"/);
      if (audioCodecMatch) {
        normalized.vcodec = audioCodecMatch[1];
        normalized.acodec = audioCodecMatch[2];
      }
    }

    formats.push(normalized);
  }

  const hlsManifestUrl = typeof streamingData.hlsManifestUrl === 'string'
    && isAllowedMediaUrl(streamingData.hlsManifestUrl)
    ? streamingData.hlsManifestUrl
    : '';
  const dashManifestUrl = typeof streamingData.dashManifestUrl === 'string'
    && isAllowedMediaUrl(streamingData.dashManifestUrl)
    ? streamingData.dashManifestUrl
    : '';

  // The HLS proxy already preserves master/media playlist refresh semantics,
  // encryption, byte ranges, and expiring URL recovery. Represent the master
  // explicitly so the normal format selection path can choose it.
  if (hlsManifestUrl) {
    formats.unshift({
      format_id: 'hls-live',
      url: hlsManifestUrl,
      manifest_url: hlsManifestUrl,
      protocol: 'm3u8_native',
      ext: 'mp4',
      vcodec: 'unknown',
      acodec: 'unknown',
      height: 0,
      width: 0,
      tbr: 0,
      asr: 0,
      http_headers: {},
    });
  }

  const videoDetails = data?.videoDetails || {};
  const liveDetails = data?.microformat?.playerMicroformatRenderer?.liveBroadcastDetails || {};
  const isLiveContent = videoDetails.isLiveContent === true;
  const isLive = isLiveContent && (
    liveDetails.isLiveNow === true
    || videoDetails.isLive === true
    || Boolean(hlsManifestUrl || dashManifestUrl)
  );
  const liveStatus = isLive ? 'is_live' : (isLiveContent ? 'was_live' : 'not_live');
  const captionMaps = liveCaptionMaps(data, isAllowedMediaUrl);

  return {
    formats,
    duration: parseInt(videoDetails.lengthSeconds, 10) || 0,
    title: videoDetails.title || '',
    description: videoDetails.shortDescription || '',
    uploader: videoDetails.author || '',
    channel_id: videoDetails.channelId || '',
    categories: data?.microformat?.playerMicroformatRenderer?.category
      ? [data.microformat.playerMicroformatRenderer.category]
      : [],
    view_count: Number(videoDetails.viewCount) || undefined,
    concurrent_view_count: Number(videoDetails.concurrentViewCount) || undefined,
    release_timestamp: liveTimestamp(liveDetails.startTimestamp),
    live_status: liveStatus,
    is_live: isLive,
    was_live: liveStatus === 'was_live',
    subtitles: captionMaps.subtitles,
    automatic_captions: captionMaps.automaticCaptions,
    _extractedVia: 'innertube',
  };
}

export { normalizeInnertubePlayerResponse };
