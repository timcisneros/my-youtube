export function isYouTubeUpstreamHost(hostname: string) {
  return /^([a-z0-9-]+\.)*(youtube|googlevideo|ytimg|ggpht|googleusercontent)\.com$/.test(hostname)
    || hostname === 'youtubei.googleapis.com';
}

export function isYouTubeUpstream(url: URL) {
  return url.protocol === 'https:' && !url.port && isYouTubeUpstreamHost(url.hostname);
}
