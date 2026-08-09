const CHANNEL_HANDLE_PATTERN = /^@[\p{L}\p{N}._-]{1,50}$/u;

function normalizeChannelHandle(value: unknown): string {
  if (typeof value !== 'string') return '';
  const handle = value.trim().normalize('NFKC');
  return CHANNEL_HANDLE_PATTERN.test(handle) ? handle : '';
}

function channelHandleFromUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  const direct = normalizeChannelHandle(value);
  if (direct) return direct;
  try {
    const url = new URL(value, 'https://www.youtube.com');
    for (const segment of url.pathname.split('/')) {
      let decoded = segment;
      try { decoded = decodeURIComponent(segment); } catch {}
      const handle = normalizeChannelHandle(decoded);
      if (handle) return handle;
    }
  } catch {}
  return '';
}

function channelHandleFromEndpoint(endpoint: unknown): string {
  if (!endpoint || typeof endpoint !== 'object') return '';
  const value = endpoint as {
    browseEndpoint?: { canonicalBaseUrl?: unknown };
    commandMetadata?: { webCommandMetadata?: { url?: unknown } };
    urlEndpoint?: { url?: unknown };
  };
  return channelHandleFromUrl(value.browseEndpoint?.canonicalBaseUrl)
    || channelHandleFromUrl(value.commandMetadata?.webCommandMetadata?.url)
    || channelHandleFromUrl(value.urlEndpoint?.url);
}

export { CHANNEL_HANDLE_PATTERN, channelHandleFromEndpoint, channelHandleFromUrl, normalizeChannelHandle };
