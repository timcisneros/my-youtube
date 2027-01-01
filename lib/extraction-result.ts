import { operationalEnvironment } from './runtime-config.js';
const MAX_EXTRACTION_FORMATS = Math.max(64, Number(operationalEnvironment.EXTRACTION_MAX_FORMATS) || 512);
const MAX_STORYBOARD_FRAGMENTS = Math.max(100, Number(operationalEnvironment.EXTRACTION_MAX_STORYBOARD_FRAGMENTS) || 2000);
const MAX_MANUAL_SUBTITLE_LANGUAGES = Math.max(10, Number(operationalEnvironment.EXTRACTION_MAX_SUBTITLE_LANGUAGES) || 100);
const MAX_SUBTITLE_VARIANTS = 8;
const MAX_CHAPTERS = 500;
const EXTRACTION_RETRY_DELAY_MS = 15_000;

const FORMAT_FIELDS = [
  'format_id', 'itag', 'url', 'manifest_url', 'protocol', 'ext', 'container',
  'format', 'format_note', 'resolution', 'width', 'height', 'fps', 'aspect_ratio',
  'vcodec', 'acodec', 'abr', 'vbr', 'tbr', 'asr', 'audio_channels',
  'target_duration', 'init_range', 'index_range',
  'filesize', 'filesize_approx', 'language', 'language_preference',
  'quality', 'source_preference', 'preference', 'dynamic_range', 'available_at', 'has_drm',
] as const;

const TOP_LEVEL_FIELDS = [
  'id', 'title', 'uploader', 'uploader_id', 'uploader_url', 'channel_id', 'channel_url',
  'description', 'duration', 'language',
  'live_status', 'is_live', 'was_live', 'upload_date', 'timestamp', 'release_timestamp',
  'view_count', 'concurrent_view_count', 'like_count', 'channel_follower_count',
  'category_id', 'category',
  'topic_categories', 'topic_ids',
  '_workerProfile', '_playbackMode',
  '_unavailable', '_pending', '_overloaded', '_permanent', '_scheduledStart', '_retryAt', '_verificationRequired', '_extractedVia', '_extractionTimings',
] as const;

function copyDefined(source, keys: readonly string[]) {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (source?.[key] !== undefined) result[key] = source[key];
  }
  return result;
}

function compactFormat(format) {
  const result = copyDefined(format, FORMAT_FIELDS);
  if (format?.protocol === 'mhtml' && Array.isArray(format.fragments)) {
    result.fragments = format.fragments.slice(0, MAX_STORYBOARD_FRAGMENTS).map(fragment => ({
      ...(fragment.url !== undefined ? { url: fragment.url } : {}),
      ...(fragment.path !== undefined ? { path: fragment.path } : {}),
      ...(fragment.duration !== undefined ? { duration: fragment.duration } : {}),
    }));
    if (format.rows !== undefined) result.rows = format.rows;
    if (format.columns !== undefined) result.columns = format.columns;
  }
  return result;
}

function compactFormats(formats) {
  if (!Array.isArray(formats)) return [];
  if (formats.length <= MAX_EXTRACTION_FORMATS) return formats.map(compactFormat);
  // Preserve storyboard formats even when an extractor returns an unexpectedly
  // large media ladder; they are usually last and would otherwise be truncated.
  const storyboards = formats.filter(format => format?.protocol === 'mhtml');
  const media = formats.filter(format => format?.protocol !== 'mhtml');
  return [
    ...media.slice(0, Math.max(0, MAX_EXTRACTION_FORMATS - storyboards.length)),
    ...storyboards.slice(0, MAX_EXTRACTION_FORMATS),
  ].slice(0, MAX_EXTRACTION_FORMATS).map(compactFormat);
}

function compactSubtitleTracks(tracks) {
  if (!Array.isArray(tracks)) return [];
  return tracks.slice(0, MAX_SUBTITLE_VARIANTS).map(track => ({
    ...(track.ext !== undefined ? { ext: track.ext } : {}),
    ...(track.name !== undefined ? { name: track.name } : {}),
    // Retain the selected caption URL so the web process can fetch VTT
    // directly. Subtitle routes validate the hostname before using it and
    // fall back to yt-dlp if the signed URL has expired.
    ...(track.ext === 'vtt' && track.url !== undefined ? { url: track.url } : {}),
  }));
}

function compactSubtitleMap(source, automatic = false) {
  if (!source || typeof source !== 'object') return {};
  let entries;
  if (automatic) {
    const preferred = Object.keys(source).filter(key => /-orig$/i.test(key));
    for (const key of ['en', 'en-orig']) {
      if (!preferred.includes(key) && Array.isArray(source[key])) preferred.push(key);
    }
    if (!preferred.length) {
      const first = Object.keys(source).find(key => Array.isArray(source[key]));
      if (first) preferred.push(first);
    }
    entries = preferred.slice(0, 3).map(key => [key, source[key]]);
  } else {
    entries = Object.entries(source).slice(0, MAX_MANUAL_SUBTITLE_LANGUAGES);
  }
  return Object.fromEntries(entries.map(([language, tracks]) => [language, compactSubtitleTracks(tracks)]));
}

function compactExtractionResult(info) {
  if (!info || typeof info !== 'object') return info;
  const result = copyDefined(info, TOP_LEVEL_FIELDS);
  const stringLimits = {
    id: 100, title: 1000, uploader: 500, uploader_id: 200, uploader_url: 1000,
    channel_id: 200, channel_url: 1000,
    description: 20_000, language: 100, live_status: 100, category_id: 16, category: 120,
    upload_date: 20, _unavailable: 2_000, _scheduledStart: 100, _extractedVia: 200,
  };
  for (const [field, limit] of Object.entries(stringLimits)) {
    if (result[field] !== undefined) result[field] = String(result[field]).slice(0, limit);
  }
  result.formats = compactFormats(info.formats);
  if (Array.isArray(info.tags)) result.tags = info.tags.slice(0, 50).map(value => String(value).slice(0, 200));
  if (Array.isArray(info.keywords)) result.keywords = info.keywords.slice(0, 50).map(value => String(value).slice(0, 200));
  if (Array.isArray(info.categories)) result.categories = info.categories.slice(0, 5).map(value => String(value).slice(0, 120));
  if (Array.isArray(info.topic_categories)) result.topic_categories = info.topic_categories.slice(0, 20).map(value => String(value).slice(0, 500));
  if (Array.isArray(info.topic_ids)) result.topic_ids = info.topic_ids.slice(0, 20).map(value => String(value).slice(0, 120));
  if (info.subtitles) result.subtitles = compactSubtitleMap(info.subtitles);
  if (info.automatic_captions) result.automatic_captions = compactSubtitleMap(info.automatic_captions, true);
  if (Array.isArray(info.chapters)) {
    result.chapters = info.chapters.slice(0, MAX_CHAPTERS).map(chapter => ({
      start_time: chapter.start_time,
      end_time: chapter.end_time,
      title: String(chapter.title || '').slice(0, 500),
    }));
  }
  return result;
}

// Caption discovery is a metadata capability, not a playback publication.
// Keep the currently published media generation byte-for-byte stable while
// allowing a caption-specific extraction to update only its text-track maps.
function mergeCaptionMetadata(playbackInfo, captionInfo) {
  if (!playbackInfo || typeof playbackInfo !== 'object') return playbackInfo;
  if (!captionInfo || typeof captionInfo !== 'object') return playbackInfo;
  return {
    ...playbackInfo,
    ...(Object.hasOwn(captionInfo, 'subtitles') ? { subtitles: captionInfo.subtitles } : {}),
    ...(Object.hasOwn(captionInfo, 'automatic_captions')
      ? { automatic_captions: captionInfo.automatic_captions }
      : {}),
  };
}

export { compactExtractionResult, EXTRACTION_RETRY_DELAY_MS, mergeCaptionMetadata };
