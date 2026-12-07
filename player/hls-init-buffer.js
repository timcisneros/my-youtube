import { parseMp4InitTrackInfo } from './media-bytes.js';
import { hlsInitSegmentKey } from './provider-buffering.js';
import { appendBuffer } from './source-buffer.js';

export function hlsTrackKind(provider, track) {
  return track && track !== provider && track.kind === 'audio' ? 'audio' : 'video';
}

export function hlsTrackInitialTimestampGenerationKey(provider, track) {
  var segments = track && track.segments ? track.segments : (track === provider ? provider.segments : []);
  return segments && segments.length ? segments[0]._hlsTimestampGenerationKey || '' : '';
}

export function hlsInitTimescaleKey(kind, initSegment, generationKey) {
  return kind + ':' + hlsInitSegmentKey(initSegment) + (generationKey ? ':generation=' + generationKey : '');
}

export function recordHlsInitTimescale(provider, track, initSegment, data, generationKey) {
  if (!provider || !track || !initSegment || !data) return null;
  var kind = hlsTrackKind(provider, track);
  var wantedHandler = kind === 'audio' ? 'soun' : 'vide';
  var tracks = parseMp4InitTrackInfo(data);
  var selected = tracks.find(function (item) { return item.handlerType === wantedHandler; }) || tracks[0] || null;
  if (!selected || !selected.timescale) {
    provider.hlsInitTimescaleParseFailureCount = (provider.hlsInitTimescaleParseFailureCount || 0) + 1;
    return null;
  }
  provider.hlsInitTimescaleByKey = provider.hlsInitTimescaleByKey || {};
  provider.hlsInitTrackInfoByKey = provider.hlsInitTrackInfoByKey || {};
  provider.hlsInitTimescaleByKey[hlsInitTimescaleKey(kind, initSegment, generationKey)] = selected;
  provider.hlsInitTrackInfoByKey[hlsInitTimescaleKey(kind, initSegment, generationKey)] = tracks;
  track._hlsMediaTimescale = selected.timescale;
  track._hlsMediaTrackId = selected.trackId || 0;
  return selected;
}

export function appendHlsInitBuffer(provider, track, sb, initSegment, data, generationKey, guard) {
  generationKey = generationKey || hlsTrackInitialTimestampGenerationKey(provider, track);
  if (guard) guard();
  var decrypt = provider && provider._decryptHlsInitIfNeeded
    ? provider._decryptHlsInitIfNeeded(initSegment, data)
    : Promise.resolve(data);
  return decrypt.then(function (plainData) {
    if (guard) guard();
    recordHlsInitTimescale(provider, track, initSegment, plainData, generationKey);
    return appendBuffer(sb, plainData, null, undefined, guard);
  });
}

export function hlsTrackTimestampInfo(provider, track, initSegment, generationKey) {
  var kind = hlsTrackKind(provider, track);
  var explicitInitSegment = !!initSegment;
  initSegment = initSegment || (kind === 'audio'
    ? (track && track.initSegment) || provider.audioInitSegment
    : provider.initSegment);
  var cached = provider.hlsInitTimescaleByKey
    ? provider.hlsInitTimescaleByKey[hlsInitTimescaleKey(kind, initSegment, generationKey)]
    : null;
  if (cached) return cached;
  // A track-level value describes only the most recently appended init. It
  // must not leak across an explicit EXT-X-MAP boundary whose init has not
  // been parsed yet.
  if (!explicitInitSegment && track && track._hlsMediaTimescale) {
    return { timescale: track._hlsMediaTimescale, trackId: track._hlsMediaTrackId || 0 };
  }
  return null;
}
