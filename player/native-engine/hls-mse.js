import { SOURCEBUFFER_WATCHDOG_MS } from './config.js';
import {
  assertHlsAppendTransactionCurrent,
  createHlsAppendTransaction,
  hlsAppendTransactionIsCurrent,
} from './hls-append-transactions.js';
import { hlsSegmentInitSegment } from './hls-playlist.js';
import { appendBuffer, sourceBufferContainsSegment } from './media-source.js';
import { parseMp4FragmentTimestamp, parseMp4InitTrackInfo } from './mp4.js';
import { hlsInitSegmentKey } from './segment-identity.js';
import { clamp } from './utils.js';

function hlsTrackKind(provider, track) {
  return track && track !== provider && track.kind === 'audio' ? 'audio' : 'video';
}

function hlsTrackInitialTimestampGenerationKey(provider, track) {
  var segments = track && track.segments ? track.segments : (track === provider ? provider.segments : []);
  return segments && segments.length ? segments[0]._hlsTimestampGenerationKey || '' : '';
}

function hlsInitTimescaleKey(kind, initSegment, generationKey) {
  return kind + ':' + hlsInitSegmentKey(initSegment) + (generationKey ? ':generation=' + generationKey : '');
}

function recordHlsInitTimescale(provider, track, initSegment, data, generationKey) {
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

function appendHlsInitBuffer(provider, track, sb, initSegment, data, generationKey, guard) {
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

function hlsTrackTimestampInfo(provider, track, initSegment, generationKey) {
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

function setHlsTrackEpochTimestampOffset(track, epochId, offset) {
  var segments = track && track.segments ? track.segments : [];
  for (var i = 0; i < segments.length; i++) {
    if (segments[i]._hlsPlaylistEpoch !== epochId) continue;
    segments[i]._hlsEpochTimestampOffset = offset;
    var parts = segments[i].parts || [];
    for (var p = 0; p < parts.length; p++) parts[p]._hlsEpochTimestampOffset = offset;
  }
}

function setHlsTrackGenerationTimestampOffset(track, generationKey, offset) {
  var segments = track && track.segments ? track.segments : [];
  for (var i = 0; i < segments.length; i++) {
    if (segments[i]._hlsTimestampGenerationKey !== generationKey) continue;
    segments[i]._hlsTimestampOffset = offset;
    var parts = segments[i].parts || [];
    for (var p = 0; p < parts.length; p++) parts[p]._hlsTimestampOffset = offset;
  }
}

function hlsFmp4TimestampOffset(provider, track, seg, data) {
  // timestampOffset is sticky on SourceBuffer, so normal CMAF fragments must
  // explicitly establish their own mapping after every timestamp generation.
  // Derive it from the fragment's tfdt/first composition time; media sequence
  // and target duration are delivery coordinates, not the embedded media clock.
  if (!seg) return 0;
  var parent = seg._parentSegment || seg;
  var playlistUrl = seg._hlsPlaylistUrl || parent._hlsPlaylistUrl || '';
  var generationKey = seg._hlsTimestampGenerationKey || parent._hlsTimestampGenerationKey || '';
  var generation = provider && provider.hlsTimestampGenerationByKey && generationKey
    ? provider.hlsTimestampGenerationByKey[generationKey]
    : null;
  var epoch = provider && provider.playlistEpochByUrl
    ? provider.playlistEpochByUrl[String(playlistUrl)]
    : null;
  var timestampState = generation || (seg._hlsPlaylistEpoch ? epoch : null);
  if (!timestampState) return 0;
  if (timestampState.mediaTimestampResolved && isFinite(timestampState.mediaTimestampOffset)) {
    seg._hlsTimestampOffset = timestampState.mediaTimestampOffset;
    if (seg._hlsPlaylistEpoch) seg._hlsEpochTimestampOffset = timestampState.mediaTimestampOffset;
    return timestampState.mediaTimestampOffset;
  }
  var initSegment = provider ? hlsSegmentInitSegment(provider, track, seg) : null;
  var initInfo = provider ? hlsTrackTimestampInfo(provider, track, initSegment, generationKey) : null;
  var timing = initInfo ? parseMp4FragmentTimestamp(data, initInfo.trackId) : null;
  if (initInfo && timing && isFinite(seg.start) && isFinite(timing.presentationTime)) {
    var presentationTime = timing.presentationTime / initInfo.timescale;
    var offset = seg.start - presentationTime;
    if (isFinite(offset)) {
      timestampState.mediaTimestampOffset = offset;
      timestampState.mediaTimestampResolved = true;
      if (generation) setHlsTrackGenerationTimestampOffset(track, generationKey, offset);
      if (epoch) {
        epoch.mediaTimestampOffset = offset;
        epoch.mediaTimestampResolved = true;
      }
      seg._hlsTimestampOffset = offset;
      seg._hlsEpochTimestampOffset = offset;
      if (!generation && seg._hlsPlaylistEpoch) {
        setHlsTrackEpochTimestampOffset(track, seg._hlsPlaylistEpoch, offset);
      }
      provider.hlsFragmentTimestampParseCount = (provider.hlsFragmentTimestampParseCount || 0) + 1;
      if (generation) {
        provider.hlsTimestampGenerationResolutionCount = (provider.hlsTimestampGenerationResolutionCount || 0) + 1;
        if (generation.discontinuity) {
          provider.hlsDiscontinuityTimestampResolutionCount = (provider.hlsDiscontinuityTimestampResolutionCount || 0) + 1;
        }
        provider.lastHlsTimestampGenerationKey = generationKey;
      }
      provider.lastHlsFragmentDecodeTime = timing.decodeTime / initInfo.timescale;
      provider.lastHlsFragmentTimestampOffset = offset;
      return offset;
    }
  }
  if (generation) {
    if (provider) provider.hlsTimestampResolutionFailureCount = (provider.hlsTimestampResolutionFailureCount || 0) + 1;
    var unresolved = new Error('hls-timestamp-unresolved');
    unresolved.code = 'HLS_TIMESTAMP_UNRESOLVED';
    unresolved.generationKey = generationKey;
    throw unresolved;
  }
  if (provider && !timestampState.mediaTimestampFallbackRecorded) {
    provider.hlsFragmentTimestampFallbackCount = (provider.hlsFragmentTimestampFallbackCount || 0) + 1;
    timestampState.mediaTimestampFallbackRecorded = true;
    if (generation && generation.discontinuity) {
      provider.hlsDiscontinuityTimestampFallbackCount = (provider.hlsDiscontinuityTimestampFallbackCount || 0) + 1;
    }
  }
  var fallback = isFinite(seg._hlsEpochManifestOffset)
    ? seg._hlsEpochManifestOffset
    : (epoch && seg._hlsPlaylistEpoch && isFinite(epoch.timelineOffset)
      ? epoch.timelineOffset
      : (generation && generation.discontinuity && isFinite(generation.boundaryStart)
        ? generation.boundaryStart
        : 0));
  seg._hlsTimestampOffset = fallback;
  seg._hlsEpochTimestampOffset = fallback;
  return fallback;
}

function hlsLiveTimestampOffset(provider, track, seg) {
  if (!provider || !provider.live || !track || !seg) return NaN;
  if (!isFinite(seg.start) || seg.start < 0) return NaN;
  return seg.start;
}

function hlsAppendTransactionBuffered(provider, track, seg, transaction) {
  if (!hlsAppendTransactionIsCurrent(provider, transaction)) return false;
  if (!sourceBufferContainsSegment(transaction.primarySourceBuffer, seg)) return false;
  if (transaction.muxed && !sourceBufferContainsSegment(transaction.audioSourceBuffer, seg)) return false;
  return true;
}

function hlsAppendSegmentWithWatchdog(provider, track, seg, data, appendTransaction) {
  appendTransaction = appendTransaction || createHlsAppendTransaction(provider, track, seg);
  var append = provider._appendSegmentData(track, seg, data, appendTransaction);
  return new Promise(function (resolve, reject) {
    var done = false;
    var timeoutId = setTimeout(function () {
      if (done) return;
      done = true;
      if (hlsAppendTransactionBuffered(provider, track, seg, appendTransaction)) {
        if (appendTransaction.muxed) {
          provider.hlsMuxedWatchdogCompletionCount = (provider.hlsMuxedWatchdogCompletionCount || 0) + 1;
        }
        resolve();
      } else {
        try {
          assertHlsAppendTransactionCurrent(provider, appendTransaction);
          reject(new Error('hls-append-timeout'));
        } catch (err) {
          reject(err);
        }
      }
    }, SOURCEBUFFER_WATCHDOG_MS * 2);
    append.then(function (value) {
      if (done) return;
      done = true;
      clearTimeout(timeoutId);
      resolve(value);
    }).catch(function (err) {
      if (done) return;
      done = true;
      clearTimeout(timeoutId);
      reject(err);
    });
  });
}

function recoverStuckSourceBuffer(provider, track) {
  if (!track || !track.sb || !track.sb.updating) {
    if (track) track._sourceBufferUpdatingSince = 0;
    return true;
  }
  var now = performance.now();
  track._sourceBufferUpdatingSince = track._sourceBufferUpdatingSince || now;
  if (now - track._sourceBufferUpdatingSince < SOURCEBUFFER_WATCHDOG_MS) return false;
  try {
    if (track.sb.abort) track.sb.abort();
    if (provider) {
      provider.sourceBufferAbortCount = (provider.sourceBufferAbortCount || 0) + 1;
      provider.lastError = 'sourcebuffer-abort';
    }
  } catch (e) {}
  track._sourceBufferUpdatingSince = 0;
  return !track.sb.updating;
}

function hlsSeekTargetInsideSegment(provider, target) {
  var segments = provider && provider.segments ? provider.segments : [];
  if (!segments.length || !isFinite(target)) return target;
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    if (!isFinite(seg.start) || !isFinite(seg.end) || seg.end <= seg.start) continue;
    if (target >= seg.start - 0.05 && target < seg.end - 0.1) {
      return clamp(target, seg.start + 0.05, seg.end - 0.1);
    }
    if (Math.abs(target - seg.end) <= 0.1) {
      var next = segments[i + 1];
      if (next && isFinite(next.start) && isFinite(next.end) && next.end > next.start) {
        return clamp(next.start + 0.05, next.start + 0.05, next.end - 0.1);
      }
      return clamp(target, seg.start + 0.05, seg.end - 0.1);
    }
  }
  return target;
}

export {
  appendHlsInitBuffer,
  hlsAppendSegmentWithWatchdog,
  hlsFmp4TimestampOffset,
  hlsInitTimescaleKey,
  hlsLiveTimestampOffset,
  hlsSeekTargetInsideSegment,
  hlsTrackInitialTimestampGenerationKey,
  hlsTrackKind,
  recordHlsInitTimescale,
  recoverStuckSourceBuffer,
};
