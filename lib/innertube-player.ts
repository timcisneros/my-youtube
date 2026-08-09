type MediaUrlValidator = (url: string) => boolean;

function liveTimestamp(value: unknown) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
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
      protocol: 'https',
      http_headers: {},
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

  return {
    formats,
    duration: parseInt(videoDetails.lengthSeconds, 10) || 0,
    title: videoDetails.title || '',
    description: videoDetails.shortDescription || '',
    uploader: videoDetails.author || '',
    channel_id: videoDetails.channelId || '',
    view_count: Number(videoDetails.viewCount) || undefined,
    concurrent_view_count: Number(videoDetails.concurrentViewCount) || undefined,
    release_timestamp: liveTimestamp(liveDetails.startTimestamp),
    live_status: liveStatus,
    is_live: isLive,
    was_live: liveStatus === 'was_live',
    _extractedVia: 'innertube',
  };
}

export { normalizeInnertubePlayerResponse };
