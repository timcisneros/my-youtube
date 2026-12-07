import { abortError } from './failures.js';
import { waitForVodSourceBufferQueue } from './media-source.js';
import { clonePlain } from './timeline.js';

function assertHlsTrackTransitionCurrent(provider, generation) {
  if (
    !provider
    || provider.destroyed
    || generation !== (provider.trackTransitionGeneration || 0)
    || !provider.mediaSource
    || provider.mediaSource.readyState !== 'open'
  ) throw abortError();
}

function captureHlsTrackSourceBufferState(provider, kind) {
  var isAudio = kind === 'audio';
  var sourceBuffer = isAudio ? provider.audioSb : provider.sb;
  return {
    exists: !!sourceBuffer,
    sourceBuffer: sourceBuffer || null,
    mime: (isAudio ? provider.audioSourceBufferMime : provider.videoSourceBufferMime) || '',
    initKey: (isAudio ? provider._appendedAudioInitKey : provider._appendedVideoInitKey) || '',
    initGenerationKey: (isAudio ? provider._appendedAudioInitGenerationKey : provider._appendedVideoInitGenerationKey) || '',
    initSegment: (isAudio ? provider._sourceBufferAudioInitSegment : provider._sourceBufferVideoInitSegment)
      || (isAudio ? provider.audioInitSegment : provider.initSegment)
      || null
  };
}

function snapshotOwnProperties(target) {
  var properties = {};
  if (!target) return properties;
  for (var key in target) {
    if (Object.prototype.hasOwnProperty.call(target, key)) properties[key] = target[key];
  }
  return properties;
}

function restoreOwnProperties(target, properties) {
  if (!target) return;
  for (var key in target) {
    if (Object.prototype.hasOwnProperty.call(target, key) && !Object.prototype.hasOwnProperty.call(properties, key)) delete target[key];
  }
  for (var name in properties) {
    if (Object.prototype.hasOwnProperty.call(properties, name)) target[name] = properties[name];
  }
}

function snapshotHlsObjects(objects) {
  return (objects || []).map(function (target) {
    return { target: target, properties: snapshotOwnProperties(target) };
  });
}

function hlsSegmentObjects(segments) {
  var objects = [];
  for (var i = 0; segments && i < segments.length; i++) {
    objects.push(segments[i]);
    var parts = segments[i].parts || [];
    for (var p = 0; p < parts.length; p++) objects.push(parts[p]);
  }
  return objects;
}

function hlsPreloadHintObjects(provider) {
  var objects = [];
  function collect(track) {
    var hints = track && track._preloadHintSegments ? track._preloadHintSegments : {};
    for (var key in hints) {
      if (Object.prototype.hasOwnProperty.call(hints, key) && objects.indexOf(hints[key]) === -1) objects.push(hints[key]);
    }
  }
  collect(provider);
  for (var i = 0; provider && provider.audioRenditions && i < provider.audioRenditions.length; i++) collect(provider.audioRenditions[i]);
  return objects;
}

function restoreHlsObjects(snapshots) {
  for (var i = 0; snapshots && i < snapshots.length; i++) {
    restoreOwnProperties(snapshots[i].target, snapshots[i].properties);
  }
}

function captureHlsTrackTransitionState(provider) {
  var fields = [
    'activeVariant', 'activeAudio', 'manualTrackId', 'lastSwitchAt', 'lastSwitchReason',
    'segments', 'initSegment', 'audioSegments', 'audioInitSegment',
    'isTsPlaylist', 'muxedTsAudio', 'lowLatencyPlaylist', 'partialSegmentCount',
    'partialSegmentGapCount', 'partTargetDuration', 'preloadHints', 'serverControl',
    'preloadHintCount', 'renditionReportCount', 'skippedSegmentCount',
    'manifestCompatibilityWarnings', 'videoDuration', 'videoEndList', 'audioEndList',
    'live', 'duration', 'manifestStartTime', 'mediaSequence', 'discontinuitySequence',
    'discontinuityCount', 'targetDuration', 'mediaPlaylistUrl', 'liveWindow', 'mimeType',
    'audioMimeType', 'suppressedVideoGapTrack', 'suppressedAudioGapTrack',
    'suppressedGapTrackCount', '_preloadHintSegments'
  ];
  var values = {};
  for (var i = 0; i < fields.length; i++) values[fields[i]] = provider[fields[i]];
  return {
    fields: values,
    abrEnabled: !!(provider.engine && provider.engine._player && provider.engine._player.config.abr.enabled),
    variants: snapshotHlsObjects(provider.variants),
    audioRenditions: snapshotHlsObjects(provider.audioRenditions),
    videoSegmentObjects: snapshotHlsObjects(hlsSegmentObjects(provider.segments)),
    audioSegmentObjects: snapshotHlsObjects(hlsSegmentObjects(provider.activeAudio && provider.activeAudio.segments)),
    preloadHintObjects: snapshotHlsObjects(hlsPreloadHintObjects(provider)),
    playlistCursorByUrl: clonePlain(provider.playlistCursorByUrl || {}),
    playlistResetCandidateByUrl: clonePlain(provider.playlistResetCandidateByUrl || {}),
    playlistEpochByUrl: clonePlain(provider.playlistEpochByUrl || {}),
    hlsTimestampGenerationByKey: clonePlain(provider.hlsTimestampGenerationByKey || {}),
    videoSourceBuffer: captureHlsTrackSourceBufferState(provider, 'video'),
    audioSourceBuffer: captureHlsTrackSourceBufferState(provider, 'audio')
  };
}

function restoreHlsTrackTransitionState(provider, snapshot) {
  if (!provider || !snapshot) return;
  for (var key in snapshot.fields) {
    if (Object.prototype.hasOwnProperty.call(snapshot.fields, key)) provider[key] = snapshot.fields[key];
  }
  restoreHlsObjects(snapshot.variants);
  restoreHlsObjects(snapshot.audioRenditions);
  restoreHlsObjects(snapshot.videoSegmentObjects);
  restoreHlsObjects(snapshot.audioSegmentObjects);
  restoreHlsObjects(snapshot.preloadHintObjects);
  provider.playlistCursorByUrl = clonePlain(snapshot.playlistCursorByUrl || {});
  provider.playlistResetCandidateByUrl = clonePlain(snapshot.playlistResetCandidateByUrl || {});
  provider.playlistEpochByUrl = clonePlain(snapshot.playlistEpochByUrl || {});
  provider.hlsTimestampGenerationByKey = clonePlain(snapshot.hlsTimestampGenerationByKey || {});
  if (provider.engine && provider.engine._player) provider.engine._player.config.abr.enabled = snapshot.abrEnabled;
}

function removeHlsGapSourceBuffer(provider, kind, generation) {
  if (!provider || !provider.mediaSource) return Promise.resolve();
  var field = kind === 'audio' ? 'audioSb' : 'sb';
  var sourceBuffer = provider[field];
  if (!sourceBuffer) return Promise.resolve();
  return waitForVodSourceBufferQueue(sourceBuffer).then(function () {
    assertHlsTrackTransitionCurrent(provider, generation == null ? (provider.trackTransitionGeneration || 0) : generation);
    try {
      provider.mediaSource.removeSourceBuffer(sourceBuffer);
      provider[field] = null;
    } catch (e) {}
  });
}

export {
  assertHlsTrackTransitionCurrent,
  captureHlsTrackSourceBufferState,
  captureHlsTrackTransitionState,
  removeHlsGapSourceBuffer,
  restoreHlsTrackTransitionState,
};
