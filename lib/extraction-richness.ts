/**
 * Extraction result quality tiers.
 *
 * A response that only carries a combined progressive rendition (or bare HLS
 * manifests) and no caption tracks is what YouTube serves to restricted
 * sessions — playback technically works but the viewer gets a single quality
 * and no subtitles. Such a shape is "basic". Separate audio/video sources or
 * any caption tracks are "rich" and always worth preferring over basic ones.
 * Kept dependency-free so both the extraction strategy and cache TTL policy
 * can share one definition without importing the extraction backends.
 */

const BASIC_EXTRACTION = 1;
const RICH_EXTRACTION = 2;

function usableExtraction(info) {
  return !!(info && (info._permanent || (Array.isArray(info.formats) && info.formats.length > 0)));
}

function hasCaptionTracks(info) {
  const maps = [info?.subtitles, info?.automatic_captions];
  return maps.some(map => map && Object.entries(map).some(([language, tracks]) => (
    language !== 'live_chat'
    && Array.isArray(tracks)
    && tracks.some(track => track?.ext === 'vtt')
  )));
}

function isHlsVideoFormat(format: { url?: string; protocol?: string; vcodec?: string } | null | undefined) {
  return Boolean(format?.url && format.vcodec && format.vcodec !== 'none'
    && typeof format.protocol === 'string' && format.protocol.startsWith('m3u8'));
}

function hasAdaptiveMedia(info) {
  const formats = Array.isArray(info?.formats) ? info.formats : [];
  const isDirectSource = f => !!f.url && (!f.protocol || f.protocol === 'https' || f.protocol === 'http');
  return (
    formats.some(f => isDirectSource(f) && f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none'))
    && formats.some(f => isDirectSource(f) && f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
  );
}

function mediaExtractionRichness(info) {
  if (!usableExtraction(info)) return 0;
  if (info._permanent) return RICH_EXTRACTION;
  return hasAdaptiveMedia(info) ? RICH_EXTRACTION : BASIC_EXTRACTION;
}

function extractionRichness(info) {
  if (!usableExtraction(info)) return 0;
  if (info._permanent) return RICH_EXTRACTION;
  if (!Array.isArray(info.formats) || !info.formats.length) return 0;
  const hasCaptions = hasCaptionTracks(info);
  return hasAdaptiveMedia(info) || hasCaptions ? RICH_EXTRACTION : BASIC_EXTRACTION;
}

export {
  BASIC_EXTRACTION,
  RICH_EXTRACTION,
  extractionRichness,
  mediaExtractionRichness,
  hasAdaptiveMedia,
  isHlsVideoFormat,
  hasCaptionTracks,
  usableExtraction,
};
