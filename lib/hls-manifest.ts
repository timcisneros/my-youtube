type HlsReloadQuery = Record<string, unknown>;

const PLAYLIST_URI_TAG = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF|RENDITION-REPORT)\b/i;

function proxyHlsUrl(value: string, videoId: string, baseUrl: string, token: string, playlist: boolean) {
  let absolute: URL;
  try {
    absolute = new URL(value, baseUrl);
  } catch {
    return value;
  }
  if (absolute.protocol !== 'https:' && absolute.protocol !== 'http:') return value;
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  if (playlist) params.set('kind', 'playlist');
  params.set('u', absolute.href);
  return `/api/stream/${videoId}/hls-proxy?${params.toString()}`;
}

/**
 * Rewrites a YouTube HLS manifest without caching by byte length. HLS playlists
 * are intentionally marked so the service worker can keep them out of the
 * cache-first media path while still caching immutable segments and keys.
 */
function rewriteHlsManifest(body: string, videoId: string, baseUrl: string, token = '') {
  const lines = body.split('\n');
  const variants: Array<{ infoLine: string; urlLine: string; height: number; bandwidth: number }> = [];
  const otherLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('#EXT-X-STREAM-INF')) {
      if (/EgtkdWJiZWQtYXV0bw/.test(trimmed)) {
        i++;
        continue;
      }
      const urlLine = i + 1 < lines.length ? lines[i + 1] : '';
      i++;
      const resMatch = trimmed.match(/RESOLUTION=(\d+)x(\d+)/);
      const bwMatch = trimmed.match(/BANDWIDTH=(\d+)/);
      variants.push({
        infoLine: lines[i - 1],
        urlLine,
        height: resMatch ? parseInt(resMatch[2], 10) : 0,
        bandwidth: bwMatch ? parseInt(bwMatch[1], 10) : 0,
      });
    } else {
      otherLines.push(lines[i]);
    }
  }

  // The first-party MPEG-TS remuxer emits a two-byte AudioSpecificConfig,
  // which is correct for AAC-LC but not HE-AAC/SBR (object types 5 and 29).
  // YouTube masters normally pair HE-AAC with only the 144p/240p renditions
  // and provide AAC-LC alternatives. Do not advertise a rendition the local
  // remuxer cannot represent correctly.
  const aacLcVariants = variants.filter(variant => !/mp4a\.40\.(?:5|29)(?:[^\d]|$)/i.test(variant.infoLine));
  const compatibleVariants = aacLcVariants.length ? aacLcVariants : variants;
  const bestByHeight = new Map<number, typeof variants[number]>();
  for (const variant of compatibleVariants) {
    const key = variant.height || variant.bandwidth;
    const current = bestByHeight.get(key);
    if (!current || variant.bandwidth > current.bandwidth) bestByHeight.set(key, variant);
  }

  const filtered: string[] = [];
  for (const line of otherLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      const playlistUri = PLAYLIST_URI_TAG.test(trimmed);
      filtered.push(line.replace(/URI="([^"]+)"/g, (_match, uri: string) => (
        `URI="${proxyHlsUrl(uri, videoId, baseUrl, token, playlistUri)}"`
      )));
    } else {
      // Bare URLs outside EXT-X-STREAM-INF pairs are media objects.
      filtered.push(proxyHlsUrl(trimmed, videoId, baseUrl, token, false));
    }
  }

  const variantLines: string[] = [];
  for (const variant of bestByHeight.values()) {
    variantLines.push(variant.infoLine);
    const url = variant.urlLine.trim();
    if (url) variantLines.push(proxyHlsUrl(url, videoId, baseUrl, token, true));
  }

  let insertAt = filtered.length;
  for (let i = 0; i < filtered.length; i++) {
    const value = filtered[i].trim();
    if (value && !value.startsWith('#')) {
      insertAt = i;
      break;
    }
  }
  filtered.splice(insertAt, 0, ...variantLines);
  return filtered.join('\n');
}

/** Forward only standardized LL-HLS delivery directives to the upstream URL. */
function appendHlsReloadParams(url: string, query: HlsReloadQuery) {
  const upstream = new URL(url);
  const msn = typeof query._HLS_msn === 'string' ? query._HLS_msn : '';
  const part = typeof query._HLS_part === 'string' ? query._HLS_part : '';
  const skip = typeof query._HLS_skip === 'string' ? query._HLS_skip : '';
  if (/^\d+$/.test(msn)) upstream.searchParams.set('_HLS_msn', msn);
  if (/^\d+$/.test(part)) upstream.searchParams.set('_HLS_part', part);
  if (/^(?:YES|v2)$/i.test(skip)) upstream.searchParams.set('_HLS_skip', skip);
  return upstream.href;
}

/**
 * Bound a live DVR playlist before it reaches the browser. YouTube can return
 * thousands of signed segment URLs (multiple megabytes) on every five-second
 * refresh. The player only needs a useful recent seek window, and retaining
 * the entire DVR history makes live refreshes unnecessarily expensive.
 */
function trimLiveHlsManifest(body: string, maxSegments: number) {
  if (body.includes('#EXT-X-ENDLIST') || body.includes('#EXT-X-STREAM-INF')) return body;
  maxSegments = Math.max(2, Math.floor(Number(maxSegments) || 0));
  const lines = body.split(/\r?\n/);
  const segmentUriLines: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line && !line.startsWith('#')) segmentUriLines.push(i);
  }
  if (segmentUriLines.length <= maxSegments) return body;

  const droppedSegments = segmentUriLines.length - maxSegments;
  const retainedStart = segmentUriLines[droppedSegments - 1] + 1;
  const firstRetainedUri = segmentUriLines[droppedSegments];
  const retainedPrefix = lines.slice(retainedStart, firstRetainedUri);
  const oldMediaSequence = Number((body.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m) || [])[1]) || 0;
  const oldDiscontinuitySequence = Number((body.match(/^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/m) || [])[1]) || 0;
  const droppedLines = lines.slice(0, retainedStart);
  const droppedDiscontinuities = droppedLines.filter(line => line.trim() === '#EXT-X-DISCONTINUITY').length;

  const globalTag = /^#EXT(?:M3U|-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|PLAYLIST-TYPE|I-FRAMES-ONLY|INDEPENDENT-SEGMENTS|START|DEFINE|SERVER-CONTROL|PART-INF|ALLOW-CACHE))(?::|$)/;
  const header = lines
    .slice(0, segmentUriLines[0])
    .filter(line => globalTag.test(line.trim()));

  function replaceOrAppend(tag: string, value: number) {
    const prefix = `#EXT-X-${tag}:`;
    const index = header.findIndex(line => line.trim().startsWith(prefix));
    const next = prefix + value;
    if (index === -1) header.push(next);
    else header[index] = next;
  }

  replaceOrAppend('MEDIA-SEQUENCE', oldMediaSequence + droppedSegments);
  replaceOrAppend('DISCONTINUITY-SEQUENCE', oldDiscontinuitySequence + droppedDiscontinuities);

  // Carry the encryption/init state across the cut boundary.
  for (const tag of ['#EXT-X-KEY:', '#EXT-X-MAP:']) {
    if (retainedPrefix.some(line => line.trim().startsWith(tag))) continue;
    for (let i = retainedStart - 1; i >= 0; i--) {
      if (lines[i].trim().startsWith(tag)) {
        header.push(lines[i]);
        break;
      }
    }
  }

  if (!retainedPrefix.some(line => line.trim().startsWith('#EXT-X-PROGRAM-DATE-TIME:'))) {
    let programDateTimeMs = NaN;
    let pendingSegmentDuration = 0;
    for (let i = 0; i < retainedStart; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
        programDateTimeMs = Date.parse(line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length));
      } else if (line.startsWith('#EXTINF:')) {
        pendingSegmentDuration = Number((line.match(/^#EXTINF:([\d.]+)/) || [])[1]) || 0;
      } else if (line && !line.startsWith('#')) {
        if (Number.isFinite(programDateTimeMs)) programDateTimeMs += pendingSegmentDuration * 1000;
        pendingSegmentDuration = 0;
      }
    }
    if (Number.isFinite(programDateTimeMs)) {
      header.push('#EXT-X-PROGRAM-DATE-TIME:' + new Date(programDateTimeMs).toISOString());
    }
  }

  return [...header, ...lines.slice(retainedStart)].join('\n');
}

export {
  appendHlsReloadParams,
  rewriteHlsManifest,
  trimLiveHlsManifest,
};
