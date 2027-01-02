export type StreamFormat = {
  format_id: string; url: string; ext: string; protocol?: string; manifest_url?: string;
  vcodec?: string; acodec?: string; height?: number; width?: number; fps?: number;
  tbr?: number; abr?: number; vbr?: number; audio_channels?: number; asr?: number;
  language?: string; language_preference?: number; dynamic_range?: string; format_note?: string;
  available_at?: number; has_drm?: boolean;
};

function progressiveFormatScore(format) {
  const container = String(format.ext || format.container || '').toLowerCase();
  const videoCodec = String(format.vcodec || '').toLowerCase();
  const audioCodec = String(format.acodec || '').toLowerCase();
  let score = 0;
  if (container === 'mp4' || container.startsWith('mp4')) score += 100;
  if (/^(?:avc|h264)/.test(videoCodec)) score += 40;
  if (/^(?:mp4a|aac)/.test(audioCodec)) score += 20;
  return score;
}

// Progressive playback still has a rendition ladder. Preserve one best
// muxed format per resolution instead of collapsing the provider to a single
// URL before the player can present or switch quality.
function selectProgressiveFormats(formats) {
  const candidates = (formats || [])
    .filter(format => format?.url
      && (!format.protocol || format.protocol === 'https' || format.protocol === 'http')
      && format.vcodec && format.vcodec !== 'none'
      && format.acodec && format.acodec !== 'none')
    .sort((a, b) => progressiveFormatScore(b) - progressiveFormatScore(a)
      || (Number(b.height) || 0) - (Number(a.height) || 0)
      || (Number(b.tbr) || 0) - (Number(a.tbr) || 0));
  const byHeight = new Map();
  for (const format of candidates) {
    const height = Number(format.height) || 0;
    const key = height > 0 ? height : String(format.format_id || 'unknown');
    if (!byHeight.has(key)) byHeight.set(key, format);
  }
  return [...byHeight.values()]
    .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0)
      || progressiveFormatScore(b) - progressiveFormatScore(a)
      || (Number(b.tbr) || 0) - (Number(a.tbr) || 0))
    .slice(0, 20);
}

function representativeFormats(formats, maxCount) {
  const byHeight = new Map();
  for (const format of formats) {
    const height = Number(format.height) || 0;
    const previous = byHeight.get(height);
    if (!previous || (Number(format.tbr) || 0) > (Number(previous.tbr) || 0)) byHeight.set(height, format);
  }
  const unique = [...byHeight.values()].sort((a, b) => (a.height || 0) - (b.height || 0));
  if (unique.length <= maxCount) return unique;
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < maxCount; i++) {
    const index = Math.round(i * (unique.length - 1) / (maxCount - 1));
    const format = unique[index];
    if (!seen.has(format.format_id)) {
      seen.add(format.format_id);
      picked.push(format);
    }
  }
  return picked;
}

function startupVideoFormat(videos) {
  // Mirror chooseVideoRep's initial 35% of 500 kbps on browsers without
  // Network Information (including iPhones). Keep the entire validated ladder.
  const avc = videos.filter(f => /^avc1/i.test(f.vcodec || ''));
  const candidates = (avc.length ? avc : videos).slice().sort((a, b) => a.height - b.height);
  return candidates.filter(f => (Number(f.tbr) || 0) <= 175).at(-1) || candidates[0];
}

function selectStartupProbeFormats(videoFormats, audioFormats, language) {
  const avc = videoFormats.filter(f => /^avc1/i.test(f.vcodec || ''));
  const preferredVideoFamily = avc.length ? avc : videoFormats;
  // Three video probes and one audio probe fit in a single wave.
  const videos = representativeFormats(preferredVideoFamily, 3);

  const preferredAudio = audioFormats.filter(f => /^mp4a/i.test(f.acodec || ''));
  const audioPool = preferredAudio.length ? preferredAudio : audioFormats;
  const languageRoot = String(language || '').split('-')[0];
  const audios = [...audioPool]
    .sort((a, b) => {
      const aOriginal = /original/i.test(a.format_note || '') || (languageRoot && String(a.language || '').split('-')[0] === languageRoot) ? 1 : 0;
      const bOriginal = /original/i.test(b.format_note || '') || (languageRoot && String(b.language || '').split('-')[0] === languageRoot) ? 1 : 0;
      return bOriginal - aOriginal || (Number(b.tbr) || 0) - (Number(a.tbr) || 0);
    })
    .slice(0, 1);
  return {
    videos: videos.map(f => earliestCopy(f, preferredVideoFamily)),
    audios: audios.map(f => earliestCopy(f, audioPool)),
  };
}

function mediaAvailableAt(format) {
  const time = Math.ceil(Number(format.available_at) * 1000);
  return Number.isSafeInteger(time) && time > 0 ? time : 0;
}

// A reserve used before the original finishes must be interchangeable.
// Never switch to a dub, descriptive audio, DRC or a smaller video.
function equivalentTrack(primary, candidate, eligibleBy = Date.now()) {
  if (!candidate.url?.startsWith('https://') || candidate.url === primary.url
    || primary.has_drm || candidate.has_drm || mediaAvailableAt(candidate) > eligibleBy
    || candidate.ext !== primary.ext || candidate.vcodec !== primary.vcodec || candidate.acodec !== primary.acodec
    || !(Number(candidate.tbr) >= Number(primary.tbr) && Number(primary.tbr) > 0)
    || /damaged|missing pot/i.test(candidate.format_note || '')) return false;
  if (primary.ext === 'mp4' && (!/^avc1/i.test(primary.vcodec) || !(primary.height > 0)
    || primary.height !== candidate.height || primary.width !== candidate.width
    || primary.fps !== candidate.fps || primary.dynamic_range !== candidate.dynamic_range)) return false;
  if (primary.acodec === 'none') return primary.ext === 'mp4';
  // A combined MP4 must match both tracks. Total bandwidth alone could hide
  // a lower-quality audio track or a different language.
  if (primary.ext === 'mp4' && !(primary.abr > 0 && candidate.abr >= primary.abr
    && primary.vbr > 0 && candidate.vbr >= primary.vbr)) return false;
  return /^mp4a/i.test(primary.acodec) && candidate.language === primary.language
    && candidate.language_preference === primary.language_preference
    && candidate.audio_channels === primary.audio_channels && candidate.asr === primary.asr
    && candidate.format_note === primary.format_note;
}

// Consider the full set before duplicate resolutions are collapsed. If
// every copy is deferred, wait for the earliest equivalent's own timestamp.
function earliestCopy(primary, pool) {
  const now = Date.now();
  let best = primary;
  let at = mediaAvailableAt(primary);
  if (at <= now) return primary;
  for (const candidate of pool) {
    if (!equivalentTrack(primary, candidate, at - 1)) continue;
    best = candidate;
    at = mediaAvailableAt(candidate);
    if (at <= now) break;
  }
  return best;
}

export { progressiveFormatScore, selectProgressiveFormats, representativeFormats, startupVideoFormat, selectStartupProbeFormats, mediaAvailableAt, equivalentTrack, earliestCopy };
