import { operationalEnvironment } from '../../lib/runtime-config.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import { runtimeConfig } from '../../lib/runtime-config.js';

const FIXTURE_VIDEO_ID = 'PLAYERTEST1';
const FIXTURE_DIR = path.join(os.tmpdir(), 'my-youtube-player-fixtures');
const FIXTURE_DURATION = 6;
const QUALITY_FIXTURE_DURATION = boundedEnvironmentInt(
  operationalEnvironment.PLAYER_QUALITY_FIXTURE_DURATION_SECONDS,
  90,
  45,
  900,
);
const QUALITY_FIXTURE_INITIAL_EDGE_SECONDS = 20;
const QUALITY_FIXTURE_VIDEO_ID = 'quality-v1080';
const QUALITY_FIXTURE_AUDIO_ID = 'quality-a128';
const ADAPTIVE_FIXTURE_VIDEO_ID = 'quality-v360';
const FIXTURE_VIDEO_REPS = [
  { formatId: 'v240', width: 426, height: 240, bandwidth: 350_000, bitrate: '350k' },
  { formatId: 'v360', width: 640, height: 360, bandwidth: 800_000, bitrate: '800k' },
  { formatId: 'v720', width: 1280, height: 720, bandwidth: 1_800_000, bitrate: '1800k' },
];
// Same-height tier for presentation-resolution coverage: identical 640x360
// dimensions to v360 with a distinct bitrate, so rendition ownership can only
// be resolved through segment timelines rather than resolution changes.
// Opt-in per manifest via the fixtureSameHeight query flag so existing ladder
// expectations across the suite stay untouched.
const SAME_HEIGHT_TIER = { formatId: 'v360hi', width: 640, height: 360, bandwidth: 1_400_000, bitrate: '1400k' };
const fixtureFaultCounts = new Map<string, number>();
const fixtureLiveSeq = new Map<string, number>();
const fixtureQualityLiveStartedAt = new Map<string, number>();
const fixtureSegmentsCache = new Map<string, Array<{ start: number; end: number; range: BoxRange }>>();
const FIXTURE_HLS_KEYS = [
  Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
  Buffer.from('ffeeddccbbaa99887766554433221100', 'hex'),
];
let fixtureH264Encoder: string | null = null;
let fixtureQualityFormatsCache: Record<string, FixtureFormat> | null = null;
let fixtureAdaptiveVideoCache: FixtureFormat | null = null;
let fixtureEnabledForTest: boolean | null = null;

type BoxRange = { start: number; end: number };
type FixtureFormat = {
  formatId: string;
  filePath: string;
  contentType: string;
  initRange: BoxRange;
  indexRange: BoxRange;
  bandwidth: number;
  codecs: string;
  width?: number;
  height?: number;
  audioSamplingRate?: number;
};

function isPlayerFixtureEnabled() {
  return fixtureEnabledForTest ?? runtimeConfig.environment.fixtureMode;
}

function setPlayerFixtureEnabledForTest(enabled: boolean | null) {
  if (runtimeConfig.environment.production) {
    throw new Error('Player fixture overrides are unavailable in production');
  }
  fixtureEnabledForTest = enabled;
}

function isPlayerFixtureVideo(videoId: string) {
  return isPlayerFixtureEnabled() && videoId === FIXTURE_VIDEO_ID;
}

function boundedEnvironmentInt(value: string | undefined, fallback: number, min: number, max: number) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function ensureFixtureFiles() {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const audioPath = path.join(FIXTURE_DIR, 'audio.mp4');
  const videoPaths = FIXTURE_VIDEO_REPS.map(rep => path.join(FIXTURE_DIR, `${rep.formatId}.mp4`));
  const videoMainPaths = FIXTURE_VIDEO_REPS.map(rep => path.join(FIXTURE_DIR, `${rep.formatId}-main.mp4`));
  const tsPaths = FIXTURE_VIDEO_REPS.map(rep => path.join(FIXTURE_DIR, `${rep.formatId}.ts`));
  const muxedTsPaths = FIXTURE_VIDEO_REPS.map(rep => path.join(FIXTURE_DIR, `${rep.formatId}-muxed.ts`));
  const audioTsPath = path.join(FIXTURE_DIR, 'audio.ts');
  const timelineTsPath = path.join(FIXTURE_DIR, 'v360-timeline.ts');
  const seekTsPaths = [0, 1].map(index => path.join(FIXTURE_DIR, `v360-seek-${index}.ts`));
  const sameHeightPath = path.join(FIXTURE_DIR, `${SAME_HEIGHT_TIER.formatId}.mp4`);
  if (
    fs.existsSync(audioPath)
    && videoPaths.every(filePath => fs.existsSync(filePath))
    && videoMainPaths.every(filePath => fs.existsSync(filePath))
    && tsPaths.every(filePath => fs.existsSync(filePath))
    && muxedTsPaths.every(filePath => fs.existsSync(filePath))
    && fs.existsSync(audioTsPath)
    && fs.existsSync(timelineTsPath)
    && seekTsPaths.every(filePath => fs.existsSync(filePath))
    && fs.existsSync(sameHeightPath)
  ) return;

  if (!fs.existsSync(audioPath) || !videoPaths.every(filePath => fs.existsSync(filePath))) {
    execFileSync('ffmpeg', [
      '-y',
      '-f', 'lavfi',
      '-i', `testsrc=size=${FIXTURE_VIDEO_REPS[0].width}x${FIXTURE_VIDEO_REPS[0].height}:rate=24:duration=${FIXTURE_DURATION}`,
      '-f', 'lavfi',
      '-i', `sine=frequency=440:duration=${FIXTURE_DURATION}`,
      ...FIXTURE_VIDEO_REPS.flatMap((rep, index) => [
        '-map', '0:v',
        '-an',
        '-vf', `scale=${rep.width}:${rep.height}`,
        ...h264FixtureEncoderArgs('baseline'),
        '-level:v', '3.1',
        '-pix_fmt', 'yuv420p',
        '-b:v', rep.bitrate,
        '-maxrate', rep.bitrate,
        '-bufsize', rep.bitrate,
        '-g', '24',
        '-keyint_min', '24',
        '-sc_threshold', '0',
        '-movflags', '+faststart+dash+frag_keyframe+global_sidx',
        videoPaths[index],
      ]),
      '-map', '1:a',
      '-vn',
      '-c:a', 'aac',
      '-b:a', '64k',
      '-movflags', '+faststart+dash+frag_keyframe+global_sidx',
      audioPath,
    ], { stdio: 'ignore' });
  }

  if (!fs.existsSync(sameHeightPath)) {
    execFileSync('ffmpeg', [
      '-y',
      '-f', 'lavfi',
      '-i', `testsrc=size=${SAME_HEIGHT_TIER.width}x${SAME_HEIGHT_TIER.height}:rate=24:duration=${FIXTURE_DURATION}`,
      '-an',
      '-vf', `scale=${SAME_HEIGHT_TIER.width}:${SAME_HEIGHT_TIER.height}`,
      ...h264FixtureEncoderArgs('baseline'),
      '-level:v', '3.1',
      '-pix_fmt', 'yuv420p',
      '-b:v', SAME_HEIGHT_TIER.bitrate,
      '-maxrate', SAME_HEIGHT_TIER.bitrate,
      '-bufsize', SAME_HEIGHT_TIER.bitrate,
      '-g', '24',
      '-keyint_min', '24',
      '-sc_threshold', '0',
      '-movflags', '+faststart+dash+frag_keyframe+global_sidx',
      sameHeightPath,
    ], { stdio: 'ignore' });
  }

  if (!videoMainPaths.every(filePath => fs.existsSync(filePath))) {
    execFileSync('ffmpeg', [
      '-y',
      '-f', 'lavfi',
      '-i', `testsrc=size=${FIXTURE_VIDEO_REPS[0].width}x${FIXTURE_VIDEO_REPS[0].height}:rate=24:duration=${FIXTURE_DURATION}`,
      ...FIXTURE_VIDEO_REPS.flatMap((rep, index) => [
        '-map', '0:v',
        '-an',
        '-vf', `scale=${rep.width}:${rep.height}`,
        ...h264FixtureEncoderArgs('main'),
        '-level:v', '3.1',
        '-pix_fmt', 'yuv420p',
        '-b:v', rep.bitrate,
        '-maxrate', rep.bitrate,
        '-bufsize', rep.bitrate,
        '-g', '24',
        '-keyint_min', '24',
        '-sc_threshold', '0',
        '-movflags', '+faststart+dash+frag_keyframe+global_sidx',
        videoMainPaths[index],
      ]),
    ], { stdio: 'ignore' });
  }

  FIXTURE_VIDEO_REPS.forEach((_rep, index) => {
    if (fs.existsSync(tsPaths[index])) return;
    execFileSync('ffmpeg', [
      '-y',
      '-i', videoPaths[index],
      '-an',
      '-c:v', 'copy',
      '-bsf:v', 'h264_mp4toannexb',
      '-f', 'mpegts',
      tsPaths[index],
    ], { stdio: 'ignore' });
  });

  if (!fs.existsSync(audioTsPath)) {
    execFileSync('ffmpeg', [
      '-y',
      '-i', audioPath,
      '-vn',
      '-c:a', 'copy',
      '-f', 'mpegts',
      audioTsPath,
    ], { stdio: 'ignore' });
  }

  FIXTURE_VIDEO_REPS.forEach((_rep, index) => {
    if (fs.existsSync(muxedTsPaths[index])) return;
    execFileSync('ffmpeg', [
      '-y',
      '-i', videoPaths[index],
      '-i', audioPath,
      '-map', '0:v',
      '-map', '1:a',
      '-c:v', 'copy',
      '-bsf:v', 'h264_mp4toannexb',
      '-c:a', 'copy',
      '-f', 'mpegts',
      muxedTsPaths[index],
    ], { stdio: 'ignore' });
  });

  if (!fs.existsSync(timelineTsPath)) {
    execFileSync('ffmpeg', [
      '-y',
      '-i', videoMainPaths[1],
      '-itsoffset', '0.125',
      '-i', audioPath,
      '-map', '0:v',
      '-map', '1:a',
      '-c:v', 'copy',
      '-bsf:v', 'h264_mp4toannexb,setts=pts=PTS+0.04/TB',
      '-c:a', 'copy',
      '-muxpreload', '0',
      '-muxdelay', '0',
      '-f', 'mpegts',
      timelineTsPath,
    ], { stdio: 'ignore' });
  }

  if (!seekTsPaths.every(filePath => fs.existsSync(filePath))) {
    execFileSync('ffmpeg', [
      '-y',
      '-stream_loop', '1',
      '-i', videoMainPaths[1],
      '-itsoffset', '0.125',
      '-stream_loop', '1',
      '-i', audioPath,
      '-map', '0:v',
      '-map', '1:a',
      '-t', '12',
      '-c:v', 'copy',
      '-bsf:v', 'h264_mp4toannexb',
      '-c:a', 'copy',
      '-muxpreload', '0',
      '-muxdelay', '0',
      '-f', 'segment',
      '-segment_time', '6',
      '-segment_format', 'mpegts',
      '-reset_timestamps', '0',
      path.join(FIXTURE_DIR, 'v360-seek-%d.ts'),
    ], { stdio: 'ignore' });
  }
}

function h264FixtureEncoderArgs(profile: 'baseline' | 'main') {
  const encoder = fixtureH264EncoderName();
  if (encoder === 'libx264') return ['-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', profile];
  if (encoder === 'libopenh264') return ['-c:v', 'libopenh264', '-profile:v', profile === 'baseline' ? 'constrained_baseline' : 'main'];
  return ['-c:v', encoder];
}

function fixtureH264EncoderName() {
  if (fixtureH264Encoder) return fixtureH264Encoder;
  let encoders = '';
  try {
    encoders = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    encoders = '';
  }
  if (/\blibx264\b/.test(encoders)) fixtureH264Encoder = 'libx264';
  else if (/\blibopenh264\b/.test(encoders)) fixtureH264Encoder = 'libopenh264';
  else fixtureH264Encoder = 'h264';
  return fixtureH264Encoder;
}

function fixtureVideoFormats(): Record<string, FixtureFormat> {
  const baseline = FIXTURE_VIDEO_REPS.map(rep => {
    const filePath = path.join(FIXTURE_DIR, `${rep.formatId}.mp4`);
    return [rep.formatId, {
      formatId: rep.formatId,
      filePath,
      contentType: 'video/mp4',
      ...rangesFor(filePath),
      bandwidth: rep.bandwidth,
      codecs: 'avc1.42c01f',
      width: rep.width,
      height: rep.height,
    }] as const;
  });
  const main = FIXTURE_VIDEO_REPS.map(rep => {
    const formatId = `${rep.formatId}-main`;
    const filePath = path.join(FIXTURE_DIR, `${formatId}.mp4`);
    return [formatId, {
      formatId,
      filePath,
      contentType: 'video/mp4',
      ...rangesFor(filePath),
      bandwidth: rep.bandwidth,
      codecs: 'avc1.4d401f',
      width: rep.width,
      height: rep.height,
    }] as const;
  });
  const sameHeightPath = path.join(FIXTURE_DIR, `${SAME_HEIGHT_TIER.formatId}.mp4`);
  const sameHeight = [[SAME_HEIGHT_TIER.formatId, {
    formatId: SAME_HEIGHT_TIER.formatId,
    filePath: sameHeightPath,
    contentType: 'video/mp4',
    ...rangesFor(sameHeightPath),
    bandwidth: SAME_HEIGHT_TIER.bandwidth,
    codecs: 'avc1.42c01f',
    width: SAME_HEIGHT_TIER.width,
    height: SAME_HEIGHT_TIER.height,
  }]] as const;
  return Object.fromEntries([...baseline, ...main, ...sameHeight]);
}

function getFixtureFormats(): Record<string, FixtureFormat> {
  ensureFixtureFiles();
  const audioPath = path.join(FIXTURE_DIR, 'audio.mp4');
  return {
    ...fixtureVideoFormats(),
    a64: {
      formatId: 'a64',
      filePath: audioPath,
      contentType: 'audio/mp4',
      ...rangesFor(audioPath),
      bandwidth: 64_000,
      codecs: 'mp4a.40.2',
      audioSamplingRate: 44100,
    },
  };
}

function qualityFixtureFileIsComplete(filePath: string) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const duration = Number(execFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    return Number.isFinite(duration) && duration >= QUALITY_FIXTURE_DURATION - 1;
  } catch {
    return false;
  }
}

function generateQualityFixtureAtomically(filePath: string, args: string[]) {
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp.mp4`;
  try {
    execFileSync('ffmpeg', [...args, temporaryPath], { stdio: 'ignore' });
    if (!qualityFixtureFileIsComplete(temporaryPath)) {
      throw new Error(`ffmpeg produced an incomplete quality fixture: ${path.basename(filePath)}`);
    }
    fs.renameSync(temporaryPath, filePath);
  } finally {
    if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
  }
}

function qualityFixtureVideo(formatId: string, width: number, height: number, bitrateKbps: number): FixtureFormat {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const videoPath = path.join(FIXTURE_DIR, `${formatId}-${QUALITY_FIXTURE_DURATION}s-v3.mp4`);
  const bitrate = `${bitrateKbps}k`;
  if (!qualityFixtureFileIsComplete(videoPath)) {
    generateQualityFixtureAtomically(videoPath, [
      '-y',
      '-f', 'lavfi',
      '-i', `testsrc2=size=${width}x${height}:rate=30:duration=${QUALITY_FIXTURE_DURATION}`,
      '-an',
      ...h264FixtureEncoderArgs('baseline'),
      '-level:v', '4.0',
      '-pix_fmt', 'yuv420p',
      '-b:v', bitrate,
      '-maxrate', bitrate,
      '-bufsize', `${bitrateKbps * 2}k`,
      '-g', '30',
      '-keyint_min', '30',
      '-sc_threshold', '0',
      '-frag_duration', '1000000',
      '-movflags', '+faststart+dash+frag_keyframe+global_sidx',
    ]);
  }
  return {
    formatId,
    filePath: videoPath,
    contentType: 'video/mp4',
    ...rangesFor(videoPath),
    bandwidth: bitrateKbps * 1000,
    codecs: 'avc1.42c028',
    width,
    height,
  };
}

function qualityFixtureFormats(): Record<string, FixtureFormat> {
  if (fixtureQualityFormatsCache) return fixtureQualityFormatsCache;
  const video = qualityFixtureVideo(QUALITY_FIXTURE_VIDEO_ID, 1920, 1080, 2500);
  const audioPath = path.join(FIXTURE_DIR, `${QUALITY_FIXTURE_AUDIO_ID}-${QUALITY_FIXTURE_DURATION}s-v3.mp4`);
  if (!qualityFixtureFileIsComplete(audioPath)) {
    generateQualityFixtureAtomically(audioPath, [
      '-y',
      '-f', 'lavfi',
      '-i', `sine=frequency=440:sample_rate=48000:duration=${QUALITY_FIXTURE_DURATION}`,
      '-vn',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-frag_duration', '1000000',
      '-movflags', '+faststart+dash+frag_keyframe+global_sidx',
    ]);
  }
  fixtureQualityFormatsCache = {
    [QUALITY_FIXTURE_VIDEO_ID]: video,
    [QUALITY_FIXTURE_AUDIO_ID]: {
      formatId: QUALITY_FIXTURE_AUDIO_ID,
      filePath: audioPath,
      contentType: 'audio/mp4',
      ...rangesFor(audioPath),
      bandwidth: 128_000,
      codecs: 'mp4a.40.2',
      audioSamplingRate: 48000,
    },
  };
  return fixtureQualityFormatsCache;
}

function adaptiveFixtureVideo() {
  fixtureAdaptiveVideoCache ??= qualityFixtureVideo(ADAPTIVE_FIXTURE_VIDEO_ID, 640, 360, 650);
  return fixtureAdaptiveVideoCache;
}

function fixtureFormat(formatId: string) {
  if (formatId === ADAPTIVE_FIXTURE_VIDEO_ID) return adaptiveFixtureVideo();
  if (formatId === QUALITY_FIXTURE_VIDEO_ID || formatId === QUALITY_FIXTURE_AUDIO_ID) {
    return qualityFixtureFormats()[formatId];
  }
  return getFixtureFormats()[formatId];
}

function rangeAttr(range: BoxRange) {
  return `${range.start}-${range.end}`;
}

function fixtureLadderFor(formats: Record<string, FixtureFormat>, query: Record<string, unknown> = {}) {
  const videos = FIXTURE_VIDEO_REPS.map(rep => formats[rep.formatId]);
  if (firstQueryValue(query.fixtureSameHeight)) {
    const insertAfter = videos.findIndex(video => video.height === SAME_HEIGHT_TIER.height);
    videos.splice(insertAfter + 1, 0, formats[SAME_HEIGHT_TIER.formatId]);
  }
  return videos;
}

function buildFixtureMPD(videoId: string, query: Record<string, unknown> = {}) {
  const liveMode = firstQueryValue(query.fixtureLive);
  if (liveMode === 'quality1080' || liveMode === 'quality-adaptive') {
    return buildFixtureQualityLiveMPD(videoId, query, liveMode === 'quality-adaptive');
  }
  const formats = getFixtureFormats();
  const videos = fixtureLadderFor(formats, query);
  const audio = formats.a64;
  const faultQuery = fixtureFaultQuery(query);
  const templateMode = firstQueryValue(query.fixtureTemplate);
  const segmentListMode = firstQueryValue(query.fixtureSegmentList);
  if (firstQueryValue(query.fixturePeriodCodec)) return buildFixturePeriodCodecMPD(videoId, videos, audio);
  if (liveMode) return buildFixtureLiveMPD(videoId, videos, audio, query);
  if (templateMode) return buildFixtureTemplateMPD(videoId, videos, audio, templateMode);
  if (segmentListMode) return buildFixtureSegmentListMPD(videoId, videos, audio, segmentListMode);
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT${FIXTURE_DURATION}.000S" minBufferTime="PT0.5S">
<Period duration="PT${FIXTURE_DURATION}.000S">
<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
${videos.map(video => `<Representation id="${video.formatId}" bandwidth="${video.bandwidth}" width="${video.width}" height="${video.height}" codecs="${video.codecs}">
<BaseURL>/api/stream/${videoId}/fmt/${video.formatId}${faultQuery}</BaseURL>
<SegmentBase indexRange="${rangeAttr(video.indexRange)}"><Initialization range="${rangeAttr(video.initRange)}"/></SegmentBase>
</Representation>`).join('\n')}
</AdaptationSet>
<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1">
<Representation id="${audio.formatId}" bandwidth="${audio.bandwidth}" codecs="${audio.codecs}" audioSamplingRate="${audio.audioSamplingRate}">
<BaseURL>/api/stream/${videoId}/fmt/${audio.formatId}${faultQuery}</BaseURL>
<SegmentBase indexRange="${rangeAttr(audio.indexRange)}"><Initialization range="${rangeAttr(audio.initRange)}"/></SegmentBase>
</Representation>
</AdaptationSet>
</Period>
</MPD>`;
}

function buildFixtureQualityLiveMPD(videoId: string, query: Record<string, unknown>, adaptive: boolean) {
  const formats = qualityFixtureFormats();
  const videos = adaptive ? [adaptiveFixtureVideo(), formats[QUALITY_FIXTURE_VIDEO_ID]] : [formats[QUALITY_FIXTURE_VIDEO_ID]];
  const audio = formats[QUALITY_FIXTURE_AUDIO_ID];
  const key = `${videoId}:${firstQueryValue(query.fixtureLiveKey) || 'default'}`;
  const now = Date.now();
  const startedAt = fixtureQualityLiveStartedAt.get(key) || now;
  fixtureQualityLiveStartedAt.set(key, startedAt);
  const elapsedSeconds = Math.max(0, (now - startedAt) / 1000);
  const availableEnd = Math.min(
    QUALITY_FIXTURE_DURATION,
    QUALITY_FIXTURE_INITIAL_EDGE_SECONDS + elapsedSeconds,
  );
  const windowStart = Math.max(0, availableEnd - 30);
  const timeline = (fmt: FixtureFormat) => segmentsFor(fmt.filePath, fmt.indexRange.end)
    .filter(segment => segment.end > windowStart + 0.01 && segment.end <= availableEnd + 0.01)
    .map(segment => `<S t="${Math.round(segment.start * 1000)}" d="${Math.round((segment.end - segment.start) * 1000)}"/>`)
    .join('');
  const template = (fmt: FixtureFormat) => `<SegmentTemplate timescale="1000" presentationTimeOffset="0" initialization="/api/stream/${videoId}/tmpl/${fmt.formatId}/init" media="/api/stream/${videoId}/tmpl/${fmt.formatId}/seg/$Time$"><SegmentTimeline>${timeline(fmt)}</SegmentTimeline></SegmentTemplate>`;
  const availabilityStartTime = new Date(startedAt - QUALITY_FIXTURE_INITIAL_EDGE_SECONDS * 1000).toISOString();
  const publishTime = new Date(now).toISOString();
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-live:2011" type="dynamic" availabilityStartTime="${availabilityStartTime}" publishTime="${publishTime}" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT30S" suggestedPresentationDelay="PT6S" minBufferTime="PT2S">
<Period id="quality-live" start="PT0S">
<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
${videos.map(video => `<Representation id="${video.formatId}" bandwidth="${video.bandwidth}" width="${video.width}" height="${video.height}" frameRate="30" codecs="${video.codecs}">
${template(video)}
</Representation>`).join('\n')}
</AdaptationSet>
<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1" lang="en" label="English">
<Representation id="${audio.formatId}" bandwidth="${audio.bandwidth}" codecs="${audio.codecs}" audioSamplingRate="${audio.audioSamplingRate}">
${template(audio)}
</Representation>
</AdaptationSet>
</Period>
</MPD>`;
}

function buildFixtureHlsMaster(videoId: string, query: Record<string, unknown> = {}) {
  const formats = getFixtureFormats();
  const fixtureMode = firstQueryValue(query.fixtureHls);
  const videos = fixtureMode === 'ts-timeline' || fixtureMode === 'ts-seek'
    ? [formats.v360]
    : fixtureLadderFor(formats, query);
  const benchmarkGroups = fixtureMode === 'benchmark-groups';
  const mediaGroups = fixtureMode === 'groups' || fixtureMode === 'ts-groups' || benchmarkGroups;
  const tsMode = fixtureMode === 'ts' || fixtureMode === 'ts-muxed' || fixtureMode === 'ts-groups' || fixtureMode === 'ts-aes' || fixtureMode === 'ts-extensionless' || fixtureMode === 'mixed-container' || fixtureMode === 'ts-timeline' || fixtureMode === 'ts-seek';
  const muxedTsMode = fixtureMode === 'ts-muxed' || fixtureMode === 'ts-timeline' || fixtureMode === 'ts-seek';
  const hlsQuery = hlsFixtureQuery(query, tsMode ? fixtureMode : (mediaGroups ? 'groups' : (fixtureMode || '1')));
  const subtitleData = encodeURIComponent('WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nNative HLS captions\n');
  const audioGroupLine = mediaGroups
    ? `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-main",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="/api/stream/${videoId}/hls/a64.m3u8?${hlsQuery}",CODECS="mp4a.40.2"`
    : '';
  const subtitleGroupLine = mediaGroups && !benchmarkGroups
    ? `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English captions",LANGUAGE="en",DEFAULT=NO,AUTOSELECT=YES,URI="data:text/vtt,${subtitleData}"`
    : '';
  return `#EXTM3U
#EXT-X-VERSION:7
${[audioGroupLine, subtitleGroupLine].filter(Boolean).join('\n')}
${videos.map(video => `#EXT-X-STREAM-INF:BANDWIDTH=${video.bandwidth + (mediaGroups || muxedTsMode ? formats.a64.bandwidth : 0)},RESOLUTION=${video.width}x${video.height},CODECS="${fixtureMode === 'ts-timeline' || fixtureMode === 'ts-seek' ? 'avc1.4d401f,mp4a.40.2' : (mediaGroups || muxedTsMode ? `${video.codecs},mp4a.40.2` : video.codecs)}"${mediaGroups ? `,AUDIO="audio-main"${benchmarkGroups ? '' : ',SUBTITLES="subs"'}` : ''}
/api/stream/${videoId}/hls/${video.formatId}.m3u8?${hlsQuery}`).join('\n')}`;
}

function buildFixtureHlsMedia(videoId: string, formatId: string, query: Record<string, unknown> = {}) {
  const fmt = getFixtureFormats()[formatId];
  if (!fmt) return '';
  const fixtureMode = firstQueryValue(query.fixtureHls);
  if (fixtureMode === 'live' || fixtureMode === 'sliding' || fixtureMode === 'live-discontinuity') {
    return buildFixtureLiveHlsMedia(videoId, fmt, query, fixtureMode);
  }
  if (fixtureMode === 'aes' || fixtureMode === 'aes-rotate' || fixtureMode === 'aes-map' || fixtureMode === 'ts-aes') {
    return buildFixtureEncryptedHlsMedia(videoId, fmt, fixtureMode);
  }
  if (fixtureMode === 'ts-extensionless') {
    const tsKind = formatId === 'a64' ? 'audio' : 'video';
    return `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:${FIXTURE_DURATION}
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:${FIXTURE_DURATION}.000,
/api/stream/${videoId}/hls-ts-raw/${fmt.formatId}?fixtureTs=${tsKind}
#EXT-X-ENDLIST`;
  }
  if (fixtureMode === 'mixed-container') {
    const segments = segmentsFor(fmt.filePath, fmt.indexRange.end);
    if (!segments.length) return '';
    const first = segments[0];
    const firstDuration = first.end - first.start;
    return `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:${Math.max(FIXTURE_DURATION, Math.ceil(firstDuration))}
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="/api/stream/${videoId}/fmt/${fmt.formatId}",BYTERANGE="${fmt.initRange.end - fmt.initRange.start + 1}@${fmt.initRange.start}"
#EXTINF:${firstDuration.toFixed(3)},
#EXT-X-BYTERANGE:${first.range.end - first.range.start + 1}@${first.range.start}
/api/stream/${videoId}/fmt/${fmt.formatId}
#EXT-X-DISCONTINUITY
#EXTINF:${FIXTURE_DURATION}.000,
/api/stream/${videoId}/hls-ts-raw/${fmt.formatId}?fixtureTs=video
#EXT-X-ENDLIST`;
  }
  if (fixtureMode === 'ts-timeline') {
    return `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:7
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:6.125,
/api/stream/${videoId}/hls-ts/${fmt.formatId}.ts?fixtureTs=timeline
#EXT-X-ENDLIST`;
  }
  if (fixtureMode === 'ts-seek') {
    return `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:6.000,
/api/stream/${videoId}/hls-ts/${fmt.formatId}.ts?fixtureTs=seek-0
#EXTINF:6.000,
/api/stream/${videoId}/hls-ts/${fmt.formatId}.ts?fixtureTs=seek-1
#EXT-X-ENDLIST`;
  }
  if (fixtureMode === 'ts' || fixtureMode === 'ts-muxed' || fixtureMode === 'ts-groups') {
    const tsKind = formatId === 'a64' ? 'audio' : (fixtureMode === 'ts-muxed' ? 'muxed' : 'video');
    return `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:${FIXTURE_DURATION}
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:${FIXTURE_DURATION}.000,
/api/stream/${videoId}/hls-ts/${fmt.formatId}.ts?fixtureTs=${tsKind}
#EXT-X-ENDLIST`;
  }
  const segments = segmentsFor(fmt.filePath, fmt.indexRange.end);
  if (!segments.length) return '';
  const targetDuration = Math.max(1, Math.ceil(Math.max(...segments.map(seg => seg.end - seg.start))));
  return `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:${targetDuration}
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="/api/stream/${videoId}/fmt/${fmt.formatId}",BYTERANGE="${fmt.initRange.end - fmt.initRange.start + 1}@${fmt.initRange.start}"
${segments.map(seg => `#EXTINF:${(seg.end - seg.start).toFixed(3)},
#EXT-X-BYTERANGE:${seg.range.end - seg.range.start + 1}@${seg.range.start}
/api/stream/${videoId}/fmt/${fmt.formatId}`).join('\n')}
#EXT-X-ENDLIST`;
}

function buildFixtureEncryptedHlsMedia(videoId: string, fmt: FixtureFormat, fixtureMode: string) {
  if (fixtureMode === 'ts-aes') {
    return `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:${FIXTURE_DURATION}
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-KEY:METHOD=AES-128,URI="/api/stream/${videoId}/hls-key/0.key"
#EXTINF:${FIXTURE_DURATION}.000,
/api/stream/${videoId}/hls-aes/${fmt.formatId}/0.ts?fixtureTs=video&fixtureKey=0
#EXT-X-ENDLIST`;
  }
  const segments = segmentsFor(fmt.filePath, fmt.indexRange.end);
  if (!segments.length) return '';
  const targetDuration = Math.max(1, Math.ceil(Math.max(...segments.map(seg => seg.end - seg.start))));
  if (fixtureMode === 'aes-map') {
    return `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:${targetDuration}
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-KEY:METHOD=AES-128,URI="/api/stream/${videoId}/hls-key/0.key",IV=0x00000000000000000000000000000000
#EXT-X-MAP:URI="/api/stream/${videoId}/hls-aes/${fmt.formatId}/0.bin?fixtureKey=0&fixtureInit=1"
#EXT-X-KEY:METHOD=AES-128,URI="/api/stream/${videoId}/hls-key/0.key"
${segments.map((seg, index) => `#EXTINF:${(seg.end - seg.start).toFixed(3)},
/api/stream/${videoId}/hls-aes/${fmt.formatId}/${index}.bin?fixtureKey=0`).join('\n')}
#EXT-X-ENDLIST`;
  }
  return `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:${targetDuration}
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="/api/stream/${videoId}/fmt/${fmt.formatId}",BYTERANGE="${fmt.initRange.end - fmt.initRange.start + 1}@${fmt.initRange.start}"
${segments.map((seg, index) => {
    const keyId = fixtureMode === 'aes-rotate' ? index % FIXTURE_HLS_KEYS.length : 0;
    return `#EXT-X-KEY:METHOD=AES-128,URI="/api/stream/${videoId}/hls-key/${keyId}.key"
#EXTINF:${(seg.end - seg.start).toFixed(3)},
/api/stream/${videoId}/hls-aes/${fmt.formatId}/${index}.bin?fixtureKey=${keyId}`;
  }).join('\n')}
#EXT-X-ENDLIST`;
}

function buildFixtureLiveHlsMedia(videoId: string, fmt: FixtureFormat, query: Record<string, unknown>, fixtureMode: string) {
  const allSegments = segmentsFor(fmt.filePath, fmt.indexRange.end);
  if (!allSegments.length) return '';
  const sliding = fixtureMode === 'sliding';
  const seq = fixtureLiveSequence(`${videoId}:${fmt.formatId}`, query, sliding);
  const segments = sliding ? slidingLiveSegments(allSegments, seq) : allSegments;
  const mediaSequence = sliding ? Math.min(seq, Math.max(0, allSegments.length - segments.length)) : 0;
  const targetDuration = Math.max(1, Math.ceil(Math.max(...segments.map(seg => seg.end - seg.start))));
  const discontinuityIndex = fixtureMode === 'live-discontinuity' && segments.length > 1 ? Math.floor(segments.length / 2) : -1;
  return `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:${targetDuration}
#EXT-X-MEDIA-SEQUENCE:${mediaSequence}
${fixtureMode === 'live-discontinuity' ? '#EXT-X-DISCONTINUITY-SEQUENCE:3\n' : ''}#EXT-X-MAP:URI="/api/stream/${videoId}/fmt/${fmt.formatId}",BYTERANGE="${fmt.initRange.end - fmt.initRange.start + 1}@${fmt.initRange.start}"
${segments.map((seg, index) => `${index === discontinuityIndex ? '#EXT-X-DISCONTINUITY\n' : ''}#EXTINF:${(seg.end - seg.start).toFixed(3)},
#EXT-X-BYTERANGE:${seg.range.end - seg.range.start + 1}@${seg.range.start}
/api/stream/${videoId}/fmt/${fmt.formatId}`).join('\n')}`;
}

function buildFixtureLiveMPD(videoId: string, videos: FixtureFormat[], audio: FixtureFormat, query: Record<string, unknown> = {}) {
  const publishTime = new Date().toISOString();
  const availabilityStartTime = new Date(Date.now() - 60_000).toISOString();
  const sliding = firstQueryValue(query.fixtureLive) === 'sliding';
  const multiperiod = firstQueryValue(query.fixtureLive) === 'multiperiod';
  const numberTemplate = firstQueryValue(query.fixtureLive) === 'number' || firstQueryValue(query.fixtureLive) === 'number-sliding';
  if (numberTemplate) return buildFixtureLiveNumberTemplateMPD(videoId, videos, audio, query);
  if (multiperiod) return buildFixtureLiveMultiPeriodMPD(videoId, videos, audio, availabilityStartTime, publishTime);
  const seq = fixtureLiveSequence(videoId, query, sliding);
  const templateAttrs = (fmt: FixtureFormat) => {
    const allSegments = segmentsFor(fmt.filePath, fmt.indexRange.end);
    const segments = sliding ? slidingLiveSegments(allSegments, seq) : allSegments;
    return `<SegmentTemplate timescale="1000" presentationTimeOffset="0" initialization="/api/stream/${videoId}/tmpl/${fmt.formatId}/init" media="/api/stream/${videoId}/tmpl/${fmt.formatId}/seg/$Time$"><SegmentTimeline>${segments.map(seg => `<S t="${Math.round(seg.start * 1000)}" d="${Math.round((seg.end - seg.start) * 1000)}"/>`).join('')}</SegmentTimeline></SegmentTemplate>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-live:2011" type="dynamic" availabilityStartTime="${availabilityStartTime}" publishTime="${publishTime}" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT30S" minBufferTime="PT0.5S">
<Period id="live" start="PT0S">
<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
${videos.map(video => `<Representation id="${video.formatId}" bandwidth="${video.bandwidth}" width="${video.width}" height="${video.height}" codecs="${video.codecs}">
${templateAttrs(video)}
</Representation>`).join('\n')}
</AdaptationSet>
<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1" lang="en" label="English">
<Representation id="${audio.formatId}" bandwidth="${audio.bandwidth}" codecs="${audio.codecs}" audioSamplingRate="${audio.audioSamplingRate}">
${templateAttrs(audio)}
</Representation>
</AdaptationSet>
</Period>
</MPD>`;
}

function buildFixtureLiveNumberTemplateMPD(videoId: string, videos: FixtureFormat[], audio: FixtureFormat, query: Record<string, unknown> = {}) {
  const sliding = firstQueryValue(query.fixtureLive) === 'number-sliding';
  const seq = fixtureLiveSequence(`${videoId}:dash-number`, query, sliding);
  const allSegments = segmentsFor(videos[0].filePath, videos[0].indexRange.end);
  const segmentDurationMs = allSegments[0] ? Math.round((allSegments[0].end - allSegments[0].start) * 1000) : 2000;
  const segmentCount = allSegments.length || Math.ceil(FIXTURE_DURATION * 1000 / segmentDurationMs);
  const lastSegment = Math.min(segmentCount, Math.max(2, 2 + seq));
  const publishOffsetMs = lastSegment * segmentDurationMs;
  const availabilityStartTime = new Date(Date.now() - publishOffsetMs).toISOString();
  const publishTime = new Date(Date.now()).toISOString();
  const templateAttrs = (fmt: FixtureFormat) => `<SegmentTemplate timescale="1000" duration="${segmentDurationMs}" startNumber="1" initialization="/api/stream/${videoId}/tmpl/${fmt.formatId}/init" media="/api/stream/${videoId}/tmpl/${fmt.formatId}/seg/$Number$"/>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-live:2011" type="dynamic" availabilityStartTime="${availabilityStartTime}" publishTime="${publishTime}" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT4S" minBufferTime="PT0.5S">
<Period id="live" start="PT0S">
<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
${videos.map(video => `<Representation id="${video.formatId}" bandwidth="${video.bandwidth}" width="${video.width}" height="${video.height}" codecs="${video.codecs}">
${templateAttrs(video)}
</Representation>`).join('\n')}
</AdaptationSet>
<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1" lang="en" label="English">
<Representation id="${audio.formatId}" bandwidth="${audio.bandwidth}" codecs="${audio.codecs}" audioSamplingRate="${audio.audioSamplingRate}">
${templateAttrs(audio)}
</Representation>
</AdaptationSet>
</Period>
</MPD>`;
}

function buildFixtureLiveMultiPeriodMPD(videoId: string, videos: FixtureFormat[], audio: FixtureFormat, availabilityStartTime: string, publishTime: string) {
  const periodAttrs = (fmt: FixtureFormat, periodStart: number, periodDuration: number) => {
    const segments = segmentsFor(fmt.filePath, fmt.indexRange.end)
      .filter(seg => seg.start >= periodStart && seg.start < periodStart + periodDuration);
    return `<SegmentTemplate timescale="1000" presentationTimeOffset="${periodStart * 1000}" initialization="/api/stream/${videoId}/tmpl/${fmt.formatId}/init" media="/api/stream/${videoId}/tmpl/${fmt.formatId}/seg/$Time$"><SegmentTimeline>${segments.map(seg => `<S t="${Math.round(seg.start * 1000)}" d="${Math.round((seg.end - seg.start) * 1000)}"/>`).join('')}</SegmentTimeline></SegmentTemplate>`;
  };
  const period = (id: string, start: number, duration: number) => `<Period id="${id}" start="PT${start}S" duration="PT${duration}S">
<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
${videos.map(video => `<Representation id="${video.formatId}" bandwidth="${video.bandwidth}" width="${video.width}" height="${video.height}" codecs="${video.codecs}">
${periodAttrs(video, start, duration)}
</Representation>`).join('\n')}
</AdaptationSet>
<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1" lang="en" label="English">
<Representation id="${audio.formatId}" bandwidth="${audio.bandwidth}" codecs="${audio.codecs}" audioSamplingRate="${audio.audioSamplingRate}">
${periodAttrs(audio, start, duration)}
</Representation>
</AdaptationSet>
</Period>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-live:2011" type="dynamic" availabilityStartTime="${availabilityStartTime}" publishTime="${publishTime}" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT30S" minBufferTime="PT0.5S">
${period('live-a', 0, 2)}
${period('live-b', 2, 4)}
</MPD>`;
}

function buildFixturePeriodCodecMPD(videoId: string, videos: FixtureFormat[], audio: FixtureFormat) {
  const formats = getFixtureFormats();
  const periodAttrs = (fmt: FixtureFormat, periodStart: number, periodDuration: number) => {
    const segments = segmentsFor(fmt.filePath, fmt.indexRange.end)
      .filter(seg => seg.start >= periodStart && seg.start < periodStart + periodDuration);
    return `<SegmentTemplate timescale="1000" presentationTimeOffset="${periodStart * 1000}" initialization="/api/stream/${videoId}/tmpl/${fmt.formatId}/init" media="/api/stream/${videoId}/tmpl/${fmt.formatId}/seg/$Time$"><SegmentTimeline>${segments.map(seg => `<S t="${Math.round(seg.start * 1000)}" d="${Math.round((seg.end - seg.start) * 1000)}"/>`).join('')}</SegmentTimeline></SegmentTemplate>`;
  };
  const audioAttrs = () => {
    const segments = segmentsFor(audio.filePath, audio.indexRange.end);
    return `<SegmentTemplate timescale="1000" presentationTimeOffset="0" initialization="/api/stream/${videoId}/tmpl/${audio.formatId}/init" media="/api/stream/${videoId}/tmpl/${audio.formatId}/seg/$Time$"><SegmentTimeline>${segments.map(seg => `<S t="${Math.round(seg.start * 1000)}" d="${Math.round((seg.end - seg.start) * 1000)}"/>`).join('')}</SegmentTimeline></SegmentTemplate>`;
  };
  const videoSet = (start: number, duration: number, mainProfile: boolean) => `<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
${videos.map(video => {
    const fmt = mainProfile ? formats[`${video.formatId}-main`] : video;
    return `<Representation id="${video.formatId}" bandwidth="${fmt.bandwidth}" width="${fmt.width}" height="${fmt.height}" codecs="${fmt.codecs}">
${periodAttrs(fmt, start, duration)}
</Representation>`;
  }).join('\n')}
</AdaptationSet>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT${FIXTURE_DURATION}.000S" minBufferTime="PT0.5S">
<Period id="codec-a" start="PT0S" duration="PT${FIXTURE_DURATION}S">
${videoSet(0, 2, false)}
<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1" lang="en" label="English">
<Representation id="${audio.formatId}" bandwidth="${audio.bandwidth}" codecs="${audio.codecs}" audioSamplingRate="${audio.audioSamplingRate}">
${audioAttrs()}
</Representation>
</AdaptationSet>
</Period>
<Period id="codec-b" start="PT2S" duration="PT4S">
${videoSet(2, 4, true)}
</Period>
</MPD>`;
}

function fixtureLiveSequence(videoId: string, query: Record<string, unknown>, sliding: boolean) {
  const explicit = firstQueryValue(query.fixtureLiveSeq);
  if (explicit != null) return boundedInt(explicit, 0, 100);
  if (!sliding) return 0;
  const key = `${videoId}:${firstQueryValue(query.fixtureLiveKey) || 'default'}`;
  const next = fixtureLiveSeq.get(key) || 0;
  fixtureLiveSeq.set(key, next + 1);
  return next;
}

function slidingLiveSegments(segments: Array<{ start: number; end: number; range: BoxRange }>, seq: number) {
  if (segments.length <= 2) return segments;
  const start = Math.min(Math.max(0, seq), Math.max(0, segments.length - 2));
  return segments.slice(start, Math.min(segments.length, start + 2));
}

function buildFixtureTemplateMPD(videoId: string, videos: FixtureFormat[], audio: FixtureFormat, templateMode: string) {
  const timeline = templateMode === 'timeline';
  const templateAttrs = (fmt: FixtureFormat) => {
    const segments = segmentsFor(fmt.filePath, fmt.indexRange.end);
    const duration = segments[0] ? Math.round((segments[0].end - segments[0].start) * 1000) : FIXTURE_DURATION * 1000;
    if (timeline) {
      return `<SegmentTemplate timescale="1000" initialization="/api/stream/${videoId}/tmpl/${fmt.formatId}/init" media="/api/stream/${videoId}/tmpl/${fmt.formatId}/seg/$Time$"><SegmentTimeline>${segments.map(seg => `<S t="${Math.round(seg.start * 1000)}" d="${Math.round((seg.end - seg.start) * 1000)}"/>`).join('')}</SegmentTimeline></SegmentTemplate>`;
    }
    return `<SegmentTemplate timescale="1000" duration="${duration}" startNumber="1" initialization="/api/stream/${videoId}/tmpl/${fmt.formatId}/init" media="/api/stream/${videoId}/tmpl/${fmt.formatId}/seg/$Number$"/>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT${FIXTURE_DURATION}.000S" minBufferTime="PT0.5S">
<Period duration="PT${FIXTURE_DURATION}.000S">
<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
${videos.map(video => `<Representation id="${video.formatId}" bandwidth="${video.bandwidth}" width="${video.width}" height="${video.height}" codecs="${video.codecs}">
${templateAttrs(video)}
</Representation>`).join('\n')}
</AdaptationSet>
<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1">
<Representation id="${audio.formatId}" bandwidth="${audio.bandwidth}" codecs="${audio.codecs}" audioSamplingRate="${audio.audioSamplingRate}">
${templateAttrs(audio)}
</Representation>
</AdaptationSet>
</Period>
</MPD>`;
}

function buildFixtureSegmentListMPD(videoId: string, videos: FixtureFormat[], audio: FixtureFormat, segmentListMode: string) {
  const rangeMode = segmentListMode === 'range';
  const listAttrs = (fmt: FixtureFormat) => {
    const segments = segmentsFor(fmt.filePath, fmt.indexRange.end);
    const duration = segments[0] ? Math.round((segments[0].end - segments[0].start) * 1000) : FIXTURE_DURATION * 1000;
    if (rangeMode) {
      return `<BaseURL>/api/stream/${videoId}/fmt/${fmt.formatId}</BaseURL>
<SegmentList timescale="1000" duration="${duration}">
<Initialization range="${rangeAttr(fmt.initRange)}"/>
${segments.map(seg => `<SegmentURL mediaRange="${rangeAttr(seg.range)}"/>`).join('\n')}
</SegmentList>`;
    }
    return `<SegmentList timescale="1000" duration="${duration}">
<Initialization sourceURL="/api/stream/${videoId}/tmpl/${fmt.formatId}/init"/>
${segments.map(seg => `<SegmentURL media="/api/stream/${videoId}/tmpl/${fmt.formatId}/seg/${Math.round(seg.start * 1000)}"/>`).join('\n')}
</SegmentList>`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT${FIXTURE_DURATION}.000S" minBufferTime="PT0.5S">
<Period duration="PT${FIXTURE_DURATION}.000S">
<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
${videos.map(video => `<Representation id="${video.formatId}" bandwidth="${video.bandwidth}" width="${video.width}" height="${video.height}" codecs="${video.codecs}">
${listAttrs(video)}
</Representation>`).join('\n')}
</AdaptationSet>
<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1">
<Representation id="${audio.formatId}" bandwidth="${audio.bandwidth}" codecs="${audio.codecs}" audioSamplingRate="${audio.audioSamplingRate}">
${listAttrs(audio)}
</Representation>
</AdaptationSet>
</Period>
</MPD>`;
}

function serveFixtureFormat(videoId: string, formatId: string, req, res) {
  if (!isPlayerFixtureVideo(videoId)) return false;
  const fmt = getFixtureFormats()[formatId];
  if (!fmt) {
    res.status(404).json({ error: 'Fixture format not found' });
    return true;
  }
  const stat = fs.statSync(fmt.filePath);
  const rangeHeader = req.headers.range as string | undefined;
  const match = rangeHeader && rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
  if (!match) {
    res.status(200);
    res.set('Content-Type', fmt.contentType);
    res.set('Content-Length', String(stat.size));
    res.set('Accept-Ranges', 'bytes');
    fs.createReadStream(fmt.filePath).pipe(res);
    return true;
  }

  const start = parseInt(match[1], 10);
  const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
  if (start >= stat.size || end >= stat.size || end < start) {
    res.status(416).set('Content-Range', `bytes */${stat.size}`).end();
    return true;
  }
  const fault = fixtureFaultFor(req.query, formatId, fmt, start, end);
  if (fault.status) {
    res.status(fault.status).set('Cache-Control', 'no-store').end(`fixture fault ${fault.status}`);
    return true;
  }
  const sendRange = () => {
    res.status(206);
    res.set('Content-Type', fmt.contentType);
    res.set('Content-Length', String(end - start + 1));
    res.set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.set('Accept-Ranges', 'bytes');
    fs.createReadStream(fmt.filePath, { start, end }).pipe(res);
  };
  if (fault.delayMs > 0) {
    setTimeout(sendRange, fault.delayMs);
    return true;
  }
  sendRange();
  return true;
}

function serveFixtureProgressive(videoId: string, req, res) {
  if (!isPlayerFixtureVideo(videoId)) return false;
  const fmt = getFixtureFormats().v360;
  const stat = fs.statSync(fmt.filePath);
  const rangeHeader = req.headers.range as string | undefined;
  const match = rangeHeader && rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
  res.set('Content-Type', fmt.contentType);
  res.set('Accept-Ranges', 'bytes');
  if (!match) {
    res.status(200);
    res.set('Content-Length', String(stat.size));
    fs.createReadStream(fmt.filePath).pipe(res);
    return true;
  }
  const start = parseInt(match[1], 10);
  const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
  if (start >= stat.size || end >= stat.size || end < start) {
    res.status(416).set('Content-Range', `bytes */${stat.size}`).end();
    return true;
  }
  res.status(206);
  res.set('Content-Length', String(end - start + 1));
  res.set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
  fs.createReadStream(fmt.filePath, { start, end }).pipe(res);
  return true;
}

function fixtureTsFilename(formatId: string, kind: string | undefined) {
  if (kind === 'audio') return 'audio.ts';
  if (kind === 'muxed') return `${formatId}-muxed.ts`;
  if (kind === 'timeline') return 'v360-timeline.ts';
  if (kind === 'seek-0' || kind === 'seek-1') return `v360-${kind}.ts`;
  return `${formatId}.ts`;
}

function serveFixtureTsSegment(videoId: string, formatId: string, req, res) {
  if (!isPlayerFixtureVideo(videoId)) return false;
  const fmt = getFixtureFormats()[formatId];
  if (!fmt) {
    res.status(404).json({ error: 'Fixture format not found' });
    return true;
  }
  const kind = firstQueryValue(req.query.fixtureTs);
  const filename = fixtureTsFilename(fmt.formatId, kind);
  const tsPath = path.join(FIXTURE_DIR, filename);
  if (!fs.existsSync(tsPath)) {
    res.status(404).json({ error: 'Fixture TS not found' });
    return true;
  }
  const stat = fs.statSync(tsPath);
  res.status(200);
  res.set('Content-Type', 'video/mp2t');
  res.set('Content-Length', String(stat.size));
  res.set('Cache-Control', 'no-store');
  fs.createReadStream(tsPath).pipe(res);
  return true;
}

function serveFixtureHlsKey(videoId: string, keyId: string, _req, res) {
  if (!isPlayerFixtureVideo(videoId)) return false;
  const index = boundedInt(keyId, 0, FIXTURE_HLS_KEYS.length - 1);
  const key = FIXTURE_HLS_KEYS[index];
  res.status(200);
  res.set('Content-Type', 'application/octet-stream');
  res.set('Content-Length', String(key.length));
  res.set('Cache-Control', 'no-store');
  res.end(key);
  return true;
}

function serveFixtureEncryptedHlsSegment(videoId: string, formatId: string, segmentId: string, req, res) {
  if (!isPlayerFixtureVideo(videoId)) return false;
  const fmt = getFixtureFormats()[formatId];
  if (!fmt) {
    res.status(404).json({ error: 'Fixture format not found' });
    return true;
  }
  const sequence = boundedInt(segmentId, 0, 1000);
  const keyId = boundedInt(firstQueryValue(req.query.fixtureKey), 0, FIXTURE_HLS_KEYS.length - 1);
  const bytes = firstQueryValue(req.query.fixtureInit)
    ? readFixtureRangeBytes(fmt.filePath, fmt.initRange)
    : (firstQueryValue(req.query.fixtureTs)
      ? readFixtureTsBytes(fmt.formatId, firstQueryValue(req.query.fixtureTs))
      : readFixtureSegmentBytes(fmt, sequence));
  if (!bytes) {
    res.status(404).json({ error: 'Fixture encrypted segment not found' });
    return true;
  }
  const encrypted = encryptFixtureHlsSegment(bytes, FIXTURE_HLS_KEYS[keyId], hlsFixtureIv(sequence));
  res.status(200);
  res.set('Content-Type', 'application/octet-stream');
  res.set('Content-Length', String(encrypted.length));
  res.set('Cache-Control', 'no-store');
  res.end(encrypted);
  return true;
}

function serveFixtureTemplatePart(videoId: string, formatId: string, part: string, _req, res) {
  if (!isPlayerFixtureVideo(videoId)) return false;
  const fmt = fixtureFormat(formatId);
  if (!fmt) {
    res.status(404).json({ error: 'Fixture format not found' });
    return true;
  }
  const range = templatePartRange(fmt, part);
  if (!range) {
    res.status(404).json({ error: 'Fixture template part not found' });
    return true;
  }
  res.status(200);
  res.set('Content-Type', fmt.contentType);
  res.set('Content-Length', String(range.end - range.start + 1));
  res.set('Cache-Control', 'no-store');
  fs.createReadStream(fmt.filePath, { start: range.start, end: range.end }).pipe(res);
  return true;
}

function readFixtureSegmentBytes(fmt: FixtureFormat, sequence: number) {
  const segments = segmentsFor(fmt.filePath, fmt.indexRange.end);
  const seg = segments[sequence];
  if (!seg) return null;
  const length = seg.range.end - seg.range.start + 1;
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(fmt.filePath, 'r');
  fs.readSync(fd, buf, 0, length, seg.range.start);
  fs.closeSync(fd);
  return buf;
}

function readFixtureRangeBytes(filePath: string, range: BoxRange) {
  const length = range.end - range.start + 1;
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  fs.readSync(fd, buf, 0, length, range.start);
  fs.closeSync(fd);
  return buf;
}

function readFixtureTsBytes(formatId: string, kind: string | undefined) {
  const filename = fixtureTsFilename(formatId, kind);
  const tsPath = path.join(FIXTURE_DIR, filename);
  return fs.existsSync(tsPath) ? fs.readFileSync(tsPath) : null;
}

function encryptFixtureHlsSegment(bytes: Buffer, key: Buffer, iv: Buffer) {
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([cipher.update(bytes), cipher.final()]);
}

function hlsFixtureIv(sequence: number) {
  const iv = Buffer.alloc(16);
  iv.writeUInt32BE(sequence >>> 0, 12);
  return iv;
}

function templatePartRange(fmt: FixtureFormat, part: string) {
  if (part === 'init') return fmt.initRange;
  const segments = segmentsFor(fmt.filePath, fmt.indexRange.end);
  const number = parseInt(part, 10);
  if (Number.isFinite(number) && number >= 1 && number <= segments.length) return segments[number - 1].range;
  const time = parseInt(part, 10);
  const seg = segments.find(s => Math.round(s.start * 1000) === time);
  return seg ? seg.range : null;
}

function fixtureFaultQuery(query: Record<string, unknown>) {
  const params = new URLSearchParams();
  for (const key of ['fixtureDelayMs', 'fixtureFailStatus', 'fixtureFailCount', 'fixtureFailFormat', 'fixtureFailPhase']) {
    const value = firstQueryValue(query[key]);
    if (value) params.set(key, value);
  }
  const text = params.toString();
  return text ? `?${text.replace(/&/g, '&amp;')}` : '';
}

function hlsFixtureQuery(query: Record<string, unknown>, fixtureHls: string) {
  const params = new URLSearchParams();
  params.set('fixtureHls', fixtureHls);
  for (const key of ['fixtureLiveKey', 'fixtureLiveSeq']) {
    const value = firstQueryValue(query[key]);
    if (value) params.set(key, value);
  }
  return params.toString();
}

function fixtureFaultFor(query, formatId: string, fmt: FixtureFormat, start: number, end: number) {
  const phase = fixtureRangePhase(fmt, start, end);
  const targetFormat = firstQueryValue(query.fixtureFailFormat);
  const targetPhase = firstQueryValue(query.fixtureFailPhase) || 'media';
  const delayMs = targetMatches(firstQueryValue(query.fixtureDelayMs), formatId, targetFormat, phase, targetPhase)
    ? boundedInt(firstQueryValue(query.fixtureDelayMs), 0, 2000)
    : 0;
  const status = boundedInt(firstQueryValue(query.fixtureFailStatus), 0, 599);
  if (!status || !targetMatches(String(status), formatId, targetFormat, phase, targetPhase)) return { delayMs, status: 0 };
  const count = boundedInt(firstQueryValue(query.fixtureFailCount), 1, 20);
  const key = [
    firstQueryValue(query.fixtureFailStatus),
    firstQueryValue(query.fixtureFailCount),
    targetFormat || '*',
    targetPhase,
    formatId,
    phase,
    start,
    end,
  ].join(':');
  const seen = fixtureFaultCounts.get(key) || 0;
  if (seen >= count) return { delayMs, status: 0 };
  fixtureFaultCounts.set(key, seen + 1);
  return { delayMs, status };
}

function fixtureRangePhase(fmt: FixtureFormat, start: number, end: number) {
  if (start === fmt.initRange.start && end === fmt.initRange.end) return 'init';
  if (start === fmt.indexRange.start && end === fmt.indexRange.end) return 'index';
  return 'media';
}

function targetMatches(value: string | undefined, formatId: string, targetFormat: string | undefined, phase: string, targetPhase: string) {
  if (!value) return false;
  if (targetFormat && targetFormat !== formatId) return false;
  return targetPhase === 'all' || targetPhase === phase;
}

function firstQueryValue(value: unknown) {
  if (Array.isArray(value)) return value[0] == null ? undefined : String(value[0]);
  return value == null ? undefined : String(value);
}

function boundedInt(value: string | undefined, min: number, max: number) {
  const parsed = parseInt(value || '', 10);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(min, Math.min(max, parsed));
}

function readTopLevelBoxes(filePath: string) {
  const buf = fs.readFileSync(filePath);
  const boxes: Array<{ type: string; start: number; end: number }> = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    let size = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (size === 1) size = Number(buf.readBigUInt64BE(offset + 8));
    if (!size || offset + size > buf.length) break;
    boxes.push({ type, start: offset, end: offset + size - 1 });
    offset += size;
  }
  return boxes;
}

function rangesFor(filePath: string) {
  const boxes = readTopLevelBoxes(filePath);
  const moov = boxes.find(box => box.type === 'moov');
  const sidx = boxes.find(box => box.type === 'sidx');
  if (!moov || !sidx) throw new Error('Fixture MP4 missing moov/sidx boxes');
  return {
    initRange: { start: 0, end: moov.end },
    indexRange: { start: sidx.start, end: sidx.end },
  };
}

function segmentsFor(filePath: string, indexEnd: number) {
  const cached = fixtureSegmentsCache.get(filePath);
  if (cached) return cached;
  const range = rangesFor(filePath).indexRange;
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(range.end - range.start + 1);
  fs.readSync(fd, buf, 0, buf.length, range.start);
  fs.closeSync(fd);
  let pos = 0;
  const size = buf.readUInt32BE(pos); pos += 4;
  const type = buf.toString('ascii', pos, pos + 4); pos += 4;
  if (type !== 'sidx') return [];
  if (size === 1) pos += 8;
  const version = buf.readUInt8(pos); pos += 4;
  pos += 4;
  const timescale = buf.readUInt32BE(pos); pos += 4;
  let firstOffset = 0;
  if (version === 0) {
    pos += 4;
    firstOffset = buf.readUInt32BE(pos);
    pos += 4;
  } else {
    pos += 8;
    firstOffset = Number(buf.readBigUInt64BE(pos));
    pos += 8;
  }
  pos += 2;
  const count = buf.readUInt16BE(pos); pos += 2;
  let byteStart = indexEnd + 1 + firstOffset;
  let time = 0;
  const segments: Array<{ start: number; end: number; range: BoxRange }> = [];
  for (let i = 0; i < count; i++) {
    const ref = buf.readUInt32BE(pos); pos += 4;
    const refType = ref >>> 31;
    const refSize = ref & 0x7fffffff;
    const dur = buf.readUInt32BE(pos); pos += 4;
    pos += 4;
    if (refType === 0 && refSize > 0) {
      const seconds = dur / timescale;
      segments.push({ start: time, end: time + seconds, range: { start: byteStart, end: byteStart + refSize - 1 } });
      time += seconds;
      byteStart += refSize;
    }
  }
  fixtureSegmentsCache.set(filePath, segments);
  return segments;
}

export {
  buildFixtureHlsMaster,
  buildFixtureHlsMedia,
  buildFixtureMPD,
  isPlayerFixtureVideo,
  setPlayerFixtureEnabledForTest,
  serveFixtureFormat,
  serveFixtureProgressive,
  serveFixtureEncryptedHlsSegment,
  serveFixtureHlsKey,
  serveFixtureTsSegment,
  serveFixtureTemplatePart,
};
