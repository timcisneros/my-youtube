function inferPlaybackSourceType(url, mimeType) {
  url = String(url || '');
  if (isHlsMimeType(mimeType) || /\.m3u8(?:\?|$)/i.test(url)) return 'hls';
  if (isNativeMediaMimeType(mimeType) || isLikelyNativeUrl(url)) return 'progressive';
  return 'manifest';
}

function normalizePlaybackSource(source, fallbackUrl, fallbackMimeType) {
  if (typeof source === 'string') source = { url: source, mimeType: fallbackMimeType };
  source = source && typeof source === 'object' ? source : {};
  var url = String(source.url || fallbackUrl || '');
  var mimeType = String(source.mimeType || fallbackMimeType || '');
  var type = String(source.type || inferPlaybackSourceType(url, mimeType)).toLowerCase();
  if (type !== 'hls' && type !== 'progressive' && type !== 'dash' && type !== 'manifest') {
    type = inferPlaybackSourceType(url, mimeType);
  }
  if (!mimeType) {
    if (type === 'hls') mimeType = 'application/x-mpegurl';
    else if (type === 'progressive') mimeType = 'video/mp4';
    else if (type === 'dash') mimeType = 'application/dash+xml';
  }
  return {
    type: type,
    url: url,
    mimeType: mimeType,
    variants: Array.isArray(source.variants) ? source.variants.slice(0, 20) : [],
    selectedVariantId: source.selectedVariantId == null ? '' : String(source.selectedVariantId),
    via: String(source.via || '')
  };
}

function playbackSourceFromManifestJson(data) {
  data = data || {};
  if (data.source && data.source.url) return normalizePlaybackSource(data.source);
  if (data.hls) {
    return normalizePlaybackSource({
      type: 'hls',
      url: data.hls,
      mimeType: 'application/x-mpegurl',
      via: data.via
    });
  }
  if (data.progressive) {
    return normalizePlaybackSource({
      type: 'progressive',
      url: data.progressive,
      mimeType: 'video/mp4',
      variants: data.progressiveFormats,
      via: data.via
    });
  }
  return null;
}

function isLikelyNativeUrl(url) {
  return /\.(m3u8|mp4|m4v|webm)(\?|$)/i.test(url);
}

function shouldUseFirstPartyHls(url) {
  return !!(window.MediaSource && url && url.indexOf('/api/stream/') !== -1 && /\.m3u8(\?|$)/i.test(url));
}

function isHlsMimeType(mimeType) {
  return /mpegurl|vnd\.apple\.mpegurl/i.test(mimeType || '');
}

function isNativeMediaMimeType(mimeType) {
  return /^(?:video|audio)\//i.test(mimeType || '');
}

function canPlayNativeHls(video) {
  if (!video || !video.canPlayType) return false;
  return !!(
    video.canPlayType('application/vnd.apple.mpegurl') ||
    video.canPlayType('application/x-mpegURL') ||
    video.canPlayType('audio/mpegurl')
  );
}

export {
  canPlayNativeHls,
  normalizePlaybackSource,
  playbackSourceFromManifestJson,
  shouldUseFirstPartyHls,
};
