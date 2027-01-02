import { operationalEnvironment } from '../../lib/runtime-config.js';
import { fetchWithConnTimeout, sanitizeHeaders, liveSequenceWindowCache } from './shared.js';
import { escapeXML } from './dash-xml.js';

const configuredLiveDashWindow = Number(operationalEnvironment.LIVE_DASH_WINDOW_SECONDS);
const LIVE_SEQUENCE_WINDOW_CACHE_MS = Math.max(
  60_000,
  Number(operationalEnvironment.LIVE_SEQUENCE_WINDOW_CACHE_MS) || 30 * 60 * 1000,
);

function isSequenceAddressedLiveFormat(format) {
  if (!format?.url || !['http', 'https'].includes(format.protocol || 'https')) return false;
  try {
    const url = new URL(format.url);
    return url.searchParams.get('live') === '1'
      || url.searchParams.get('source') === 'yt_live_broadcast';
  } catch {
    return false;
  }
}

async function probeLiveSequenceAvailability(format, sequence) {
  try {
    const url = new URL(format.url);
    url.searchParams.set('sq', String(sequence));
    const response = await fetchWithConnTimeout(url.href, {
      method: 'GET',
      headers: sanitizeHeaders(format.http_headers),
      outboundPriority: 'interactive',
    }, 5_000);
    const status = response.status;
    await response.body?.cancel().catch(() => {});
    if (response.ok || status === 206) return true;
    if (status === 404 || status === 410 || status === 416) return false;
    return null;
  } catch {
    return null;
  }
}

async function findEarliestAvailableSequence(headSequence, checkAvailability, hint = null) {
  if (!Number.isInteger(headSequence) || headSequence < 0) return null;

  const checked = new Map();
  const check = async sequence => {
    const bounded = Math.max(0, Math.min(headSequence, Math.floor(sequence)));
    if (checked.has(bounded)) return checked.get(bounded);
    const available = await checkAvailability(bounded);
    const normalized = available === true ? true : available === false ? false : null;
    checked.set(bounded, normalized);
    return normalized;
  };

  // A stream whose first fragment still exists has an authoritative beginning
  // and needs only one request. This is the common case for ordinary lives.
  const zero = await check(0);
  if (zero === true) return 0;
  if (zero === null) return null;

  let low = 1;
  let high = headSequence;
  const retained = Number(hint?.retentionSegments);
  if (Number.isInteger(retained) && retained > 0) {
    const predicted = Math.max(1, headSequence - retained + 1);
    const predictedAvailable = await check(predicted);
    if (predictedAvailable === null) return null;
    if (predictedAvailable) {
      const previous = await check(predicted - 1);
      if (previous === null) return null;
      if (!previous) return predicted;
      high = predicted - 1;
    } else {
      low = predicted + 1;
    }
  }

  // Confirm the upper bound instead of assuming x-head-seqnum is already a
  // completed fragment. Some CDN generations report the fragment being
  // published rather than the last fully readable one.
  let highAvailable = await check(high);
  while (highAvailable === false && high > low && headSequence - high < 4) {
    high--;
    highAvailable = await check(high);
  }
  if (highAvailable !== true || low > high) return null;

  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const available = await check(middle);
    if (available === null) return null;
    if (available) high = middle;
    else low = middle + 1;
  }
  return low;
}

async function probeLiveFormat(videoId, format) {
  try {
    const response = await fetchWithConnTimeout(format.url, {
      method: 'HEAD',
      headers: sanitizeHeaders(format.http_headers),
      outboundPriority: 'interactive',
    }, 8_000);
    await response.body?.cancel().catch(() => {});
    if (!response.ok) return null;
    const headSequence = Number(response.headers.get('x-head-seqnum'));
    const headTime = Number(response.headers.get('x-head-time-millis')) / 1000
      || Number(response.headers.get('x-head-time-sec'));
    if (!Number.isInteger(headSequence) || headSequence < 1 || !Number.isFinite(headTime) || headTime <= 0) {
      return null;
    }
    const cacheKey = `${videoId}:${String(format.format_id)}`;
    const cached = await liveSequenceWindowCache.getAsync(cacheKey);
    const hint = cached && Date.now() < Number(cached.expires)
      ? cached
      : null;
    const firstSequence = await findEarliestAvailableSequence(
      headSequence,
      sequence => probeLiveSequenceAvailability(format, sequence),
      hint,
    );
    if (!Number.isInteger(firstSequence) || firstSequence < 0 || firstSequence > headSequence) return null;
    const retentionSegments = headSequence - firstSequence + 1;
    await liveSequenceWindowCache.setAsync(cacheKey, {
      firstSequence,
      headSequence,
      retentionSegments,
      expires: Date.now() + LIVE_SEQUENCE_WINDOW_CACHE_MS,
    });
    return { headSequence, headTime, firstSequence };
  } catch {
    return null;
  }
}

function isoSeconds(value) {
  return `PT${Math.max(0, Number(value) || 0).toFixed(3)}S`;
}

function liveRepresentationXml(videoId, format, kind, segmentDuration, startNumber) {
  const id = escapeXML(format.format_id);
  const codec = escapeXML(kind === 'audio' ? format.acodec : format.vcodec);
  const attributes = kind === 'audio'
    ? ` audioSamplingRate="${Number(format.asr) || 44100}"`
    : ` width="${Number(format.width) || 0}" height="${Number(format.height) || 0}"`;
  const timescale = 1_000_000;
  const duration = Math.max(1, Math.round(segmentDuration * timescale));
  const base = `/api/stream/${videoId}/fmt/${encodeURIComponent(format.format_id)}`;
  return `<Representation id="${id}" bandwidth="${format.tbr ? Math.round(format.tbr * 1000) : 0}"${attributes} codecs="${codec}">\n`
    + `<SegmentTemplate timescale="${timescale}" duration="${duration}" startNumber="${startNumber}" initialization="${base}?livePart=init&amp;sq=${startNumber}" media="${base}?livePart=media&amp;sq=$Number$"/>\n`
    + `</Representation>\n`;
}

function generateSequenceLiveMPD(videoId, formats, probes, generatedAt = Date.now()) {
  const available = formats.filter(format => probes.get(String(format.format_id)));
  const videos = available.filter(format => format.vcodec && format.vcodec !== 'none' && (!format.acodec || format.acodec === 'none'));
  const audios = available.filter(format => format.acodec && format.acodec !== 'none' && (!format.vcodec || format.vcodec === 'none'));
  if (!videos.length || !audios.length) return null;

  const ratios = available.map(format => {
    const probe = probes.get(String(format.format_id));
    return probe.headTime / probe.headSequence;
  }).filter(value => Number.isFinite(value) && value > 0.1 && value <= 10).sort((a, b) => a - b);
  if (!ratios.length) return null;
  const segmentDuration = ratios[Math.floor(ratios.length / 2)];
  const headTime = Math.min(...available.map(format => probes.get(String(format.format_id)).headTime));
  const headSequence = Math.min(...available.map(format => probes.get(String(format.format_id)).headSequence));
  const providerFirstSequence = Math.max(...available.map(format => {
    const first = Number(probes.get(String(format.format_id)).firstSequence);
    return Number.isInteger(first) && first >= 0 ? first : 0;
  }));
  const configuredWindow = Number.isFinite(configuredLiveDashWindow) && configuredLiveDashWindow > 0
    ? Math.max(12, configuredLiveDashWindow)
    : null;
  const configuredFirstSequence = configuredWindow
    ? Math.max(0, headSequence - Math.floor(configuredWindow / segmentDuration))
    : 0;
  const firstSequence = Math.max(providerFirstSequence, configuredFirstSequence);
  const availableHistorySeconds = Math.max(12, headTime - firstSequence * segmentDuration);
  // When sequence zero remains readable, omit timeShiftBufferDepth: the
  // provider has proven that presentation time zero still belongs in the DVR.
  // Once eviction begins, the measured retained duration becomes the rolling
  // window capacity and advances locally with the live clock.
  const timeShiftBufferDepth = firstSequence > 0 || configuredWindow
    ? availableHistorySeconds
    : null;
  // Shift presentation zero to the earliest retained segment. This keeps the
  // native dynamic-template index aligned with the nonzero CDN sequence.
  const availabilityStartTime = new Date(generatedAt - availableHistorySeconds * 1000).toISOString();
  // The native player materializes a finite SegmentTemplate window whenever
  // it parses this dynamic MPD. Refresh well before playback can consume the
  // known live tail; the old fixed 30-second interval routinely exhausted a
  // six-second live cushion even on an otherwise idle connection.
  const updatePeriod = Math.max(1, Math.min(5, segmentDuration / 2));
  const presentationDelay = Math.max(6, segmentDuration * 3);
  const timeShiftBufferAttribute = timeShiftBufferDepth
    ? ` timeShiftBufferDepth="${isoSeconds(timeShiftBufferDepth)}"`
    : '';

  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`
    + `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-live:2011" type="dynamic" availabilityStartTime="${availabilityStartTime}" minimumUpdatePeriod="${isoSeconds(updatePeriod)}" suggestedPresentationDelay="${isoSeconds(presentationDelay)}"${timeShiftBufferAttribute} minBufferTime="PT1S">\n`
    + `<Period id="live" start="PT0S">\n`
    + `<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">\n`;
  for (const format of videos) xml += liveRepresentationXml(videoId, format, 'video', segmentDuration, firstSequence);
  xml += `</AdaptationSet>\n<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1">\n`;
  for (const format of audios) xml += liveRepresentationXml(videoId, format, 'audio', segmentDuration, firstSequence);
  xml += `</AdaptationSet>\n</Period>\n</MPD>`;
  return xml;
}

export { generateSequenceLiveMPD, findEarliestAvailableSequence, isSequenceAddressedLiveFormat, probeLiveFormat };
