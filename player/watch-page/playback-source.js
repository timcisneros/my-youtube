export function playbackSourceFromResponse(data) {
  data = data || {};
  if (data.source && data.source.url) return data.source;
  if (data.hls) {
    return {
      type: 'hls',
      url: data.hls,
      mimeType: 'application/x-mpegurl',
      via: data.via || 'yt-dlp'
    };
  }
  if (data.progressive) {
    return {
      type: 'progressive',
      url: data.progressive,
      mimeType: 'video/mp4',
      variants: data.progressiveFormats || [],
      via: data.via || 'yt-dlp'
    };
  }
  return null;
}

export function loadPlaybackSource(player, source, startTime) {
  if (player.loadSource) return player.loadSource(source, startTime);
  // Rolling-deploy compatibility when the HTML and engine bundle are
  // briefly served from adjacent releases.
  return player.load(source.url, startTime, source.mimeType);
}

export function playbackSourceVia(source) {
  var via = source.via || 'yt-dlp';
  return via.slice(-source.type.length - 1) === '/' + source.type
    ? via
    : via + '/' + source.type;
}
