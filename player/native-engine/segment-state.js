import { forgetBufferedVideoQuality } from './buffered-video-quality.js';
import { SEGMENT_BUSY_WATCHDOG_MS } from './config.js';
import { hlsInitSegmentKey, isSegmentBusyOrDone, segmentKey } from './segment-identity.js';

function markSegmentsUnappended(rep) {
  if (!rep || !rep.segments) return;
  for (var i = 0; i < rep.segments.length; i++) {
    rep.segments[i].appended = false;
    rep.segments[i].state = 'pending';
  }
}

function segmentOverlapsRemovedRange(seg, range) {
  if (!seg || !range || !isFinite(range.start) || !isFinite(range.end)) return false;
  return seg.end > range.start + 0.001 && seg.start < range.end - 0.001;
}

function invalidateRepresentationSegmentLedger(rep, range, preserveSegment, fullReset) {
  if (!rep) return 0;
  if (fullReset) {
    if (Object.prototype.hasOwnProperty.call(rep, '_appendedInitKey')) rep._appendedInitKey = '';
    if (Object.prototype.hasOwnProperty.call(rep, '_lastAppendInitKey')) rep._lastAppendInitKey = '';
    if (Object.prototype.hasOwnProperty.call(rep, '_lastAppendInitGenerationKey')) rep._lastAppendInitGenerationKey = '';
  }
  if (!rep.segments) return 0;
  var invalidated = 0;
  for (var i = 0; i < rep.segments.length; i++) {
    var seg = rep.segments[i];
    if (seg === preserveSegment || seg.state === 'expired' || seg.gap) continue;
    if (!fullReset && !segmentOverlapsRemovedRange(seg, range)) continue;
    if (seg.appended || seg.state !== 'pending') invalidated++;
    seg.appended = false;
    seg.state = 'pending';
    delete seg._data;
    delete seg._fetchStartedAt;
    delete seg._appendStartedAt;
    delete seg._appendOwner;
    resetHlsPartState(seg);
  }
  return invalidated;
}

function uniqueRepresentations(items) {
  var result = [];
  for (var i = 0; i < items.length; i++) {
    if (items[i] && result.indexOf(items[i]) === -1) result.push(items[i]);
  }
  return result;
}

function dashRepresentationsForSourceBuffer(provider, kind, primaryRep) {
  var reps = kind === 'audio' ? (provider.audioReps || []) : (provider.videoReps || []);
  return uniqueRepresentations(reps.concat([
    primaryRep || null,
    kind === 'audio' ? provider.audio : provider.activeVideo
  ]));
}

function reconcileDashSegmentLedgers(provider, kind, range, primaryRep, preserveSegment, fullReset) {
  if (!provider) return 0;
  if (kind === 'video') forgetBufferedVideoQuality(provider, range, fullReset);
  var reps = dashRepresentationsForSourceBuffer(provider, kind, primaryRep);
  var invalidated = 0;
  for (var i = 0; i < reps.length; i++) {
    invalidated += invalidateRepresentationSegmentLedger(reps[i], range, preserveSegment, fullReset);
  }
  if (invalidated) {
    provider.dashSegmentLedgerReconcileCount = (provider.dashSegmentLedgerReconcileCount || 0) + 1;
    provider.dashSegmentLedgerInvalidationCount = (provider.dashSegmentLedgerInvalidationCount || 0) + invalidated;
  }
  return invalidated;
}

function hlsRepresentationsForSourceBuffer(provider, kind, primaryRep) {
  if (kind !== 'audio') return uniqueRepresentations([provider, primaryRep]);
  return uniqueRepresentations((provider.audioRenditions || []).concat([
    provider.activeAudio,
    provider._muxedAudioTrack,
    primaryRep
  ]));
}

function reconcileHlsSegmentLedgers(provider, kind, range, primaryRep, preserveSegment, fullReset) {
  if (!provider) return 0;
  if (kind === 'video') forgetBufferedVideoQuality(provider, range, fullReset);
  var reps = hlsRepresentationsForSourceBuffer(provider, kind, primaryRep);
  var invalidated = 0;
  for (var i = 0; i < reps.length; i++) {
    invalidated += invalidateRepresentationSegmentLedger(reps[i], range, preserveSegment, fullReset);
  }
  if (invalidated) {
    provider.hlsSegmentLedgerReconcileCount = (provider.hlsSegmentLedgerReconcileCount || 0) + 1;
    provider.hlsSegmentLedgerInvalidationCount = (provider.hlsSegmentLedgerInvalidationCount || 0) + invalidated;
  }
  return invalidated;
}

function markSegmentsCoveredByBuffer(rep, video) {
  if (!rep || !rep.segments || !video || !video.buffered) return;
  var buffered = video.buffered;
  for (var i = 0; i < rep.segments.length; i++) {
    var seg = rep.segments[i];
    if (seg.gap) continue;
    for (var rangeIndex = 0; rangeIndex < buffered.length; rangeIndex++) {
      if (
        seg.start >= buffered.start(rangeIndex) - 0.05
        && seg.end <= buffered.end(rangeIndex) + 0.05
      ) {
        seg.appended = true;
        seg.state = 'appended';
        if (seg.parts) {
          for (var partIndex = 0; partIndex < seg.parts.length; partIndex++) {
            seg.parts[partIndex].appended = true;
            seg.parts[partIndex].state = 'appended';
          }
        }
        break;
      }
    }
  }
}

function markSegmentsForTime(rep, time, ahead) {
  if (!rep || !rep.segments) return;
  for (var i = 0; i < rep.segments.length; i++) {
    var seg = rep.segments[i];
    if (seg.end < time - 1 || seg.start > time + ahead) {
      seg.appended = false;
      seg.state = 'pending';
      resetHlsPartState(seg);
    } else if (seg.state === 'failed') {
      seg.state = 'pending';
      seg.appended = false;
      resetHlsPartState(seg);
    } else if (!seg.appended && (!seg.state || seg.state === 'idle')) {
      seg.state = 'pending';
    }
  }
}

function prepareSegmentsForRefill(rep, bufferedSource, time, ahead) {
  if (!rep) return;
  markSegmentsUnappended(rep);
  markSegmentsCoveredByBuffer(rep, bufferedSource);
  markSegmentsForTime(rep, time, ahead);
}

function segmentsAppendedThroughEnd(segments, duration) {
  if (!segments || !segments.length) return false;
  var terminal = null;
  var manifestEnd = 0;
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    manifestEnd = Math.max(manifestEnd, seg.end || 0);
    if (seg.gap) continue;
    if (seg.end < 0.05) continue;
    if (!terminal || seg.end > terminal.end) terminal = seg;
  }
  // An all-gap rendition has no media bytes left to append. Closing it is
  // preferable to waiting forever for an object the Playlist forbids us to
  // request.
  if (!terminal) return segments.every(function (seg) { return !!seg.gap; });
  if (!terminal.appended && terminal.state !== 'appended') return false;
  // A finite VOD manifest is authoritative about its final segment. Earlier
  // segments may legitimately be absent after a seek or an ABR switch, and
  // requiring them all prevents MediaSource.endOfStream() forever. Keep the
  // duration check only as protection against a genuinely incomplete index.
  var effectiveDuration = duration;
  if (manifestEnd > terminal.end) {
    var trailingEntriesAreGaps = segments.every(function (seg) {
      return seg.end <= terminal.end + 0.001 || !!seg.gap;
    });
    if (trailingEntriesAreGaps && isFinite(effectiveDuration)) {
      effectiveDuration = Math.max(0, effectiveDuration - (manifestEnd - terminal.end));
    }
  }
  return !(isFinite(effectiveDuration) && effectiveDuration > 0 && terminal.end < effectiveDuration - Math.max(1, effectiveDuration * 0.01));
}

function segmentPriority(seg, currentTime, readyGoal) {
  if (currentTime >= seg.start - 0.05 && currentTime < seg.end + 0.05) return 0;
  if (seg.start < currentTime + readyGoal) return 1;
  return 2 + Math.max(0, seg.start - currentTime);
}

function nextFetchedSegmentForAppend(rep, currentTime) {
  if (!rep || !rep.segments) return null;
  var fetched = rep.segments.filter(function (seg) {
    // EXT-X-PRELOAD-HINT authorizes an early download, not speculative
    // presentation. Keep the bytes parked until a subsequent EXT-X-PART
    // confirms and adopts this object.
    return seg.state === 'fetched'
      && seg._data
      && !seg._hlsPreloadHint
      && seg.end > currentTime - 0.5;
  }).sort(function (a, b) {
    return a.start - b.start;
  });
  for (var i = 0; i < fetched.length; i++) {
    if (!hasEarlierFetchedOrFetching(rep, fetched[i], currentTime)) return fetched[i];
  }
  return null;
}

function hasEarlierFetchedOrFetching(rep, seg, currentTime) {
  var now = performance.now();
  for (var i = 0; i < rep.segments.length; i++) {
    var other = rep.segments[i];
    if (other === seg || other.state === 'expired' || other.end <= currentTime - 0.5 || other.start >= seg.start) continue;
    if (other.state === 'fetching' || other.state === 'appending') {
      var startedAt = other.state === 'fetching' ? other._fetchStartedAt : other._appendStartedAt;
      if (startedAt && now - startedAt > SEGMENT_BUSY_WATCHDOG_MS) {
        other.state = 'pending';
        other.appended = false;
        delete other._data;
        delete other._fetchStartedAt;
        delete other._appendStartedAt;
        continue;
      }
      return true;
    }
    if (other.state === 'fetched') return true;
  }
  return false;
}

function resetActiveSegmentRequests(rep) {
  if (!rep || !rep.segments) return;
  rep._appending = false;
  rep._appendOwner = null;
  for (var i = 0; i < rep.segments.length; i++) {
    var seg = rep.segments[i];
    if (seg.state === 'fetching' || seg.state === 'fetched' || seg.state === 'appending') {
      seg.state = 'pending';
      seg.appended = false;
      delete seg._data;
      delete seg._fetchStartedAt;
      delete seg._appendStartedAt;
      delete seg._appendOwner;
    }
    resetActiveHlsPartRequests(seg);
  }
}

function resetHlsPartState(seg) {
  if (!seg || !seg.parts) return;
  for (var i = 0; i < seg.parts.length; i++) {
    seg.parts[i].appended = false;
    seg.parts[i].state = 'pending';
    delete seg.parts[i]._data;
    delete seg.parts[i]._fetchStartedAt;
  }
}

function resetActiveHlsPartRequests(seg) {
  if (!seg || !seg.parts) return;
  for (var i = 0; i < seg.parts.length; i++) {
    var part = seg.parts[i];
    if (part.state === 'fetching' || part.state === 'fetched' || part.state === 'appending') {
      part.state = 'pending';
      part.appended = false;
      delete part._data;
      delete part._fetchStartedAt;
    }
  }
}

function pendingSegments(rep) {
  if (!rep || !rep.segments) return 0;
  var count = 0;
  for (var i = 0; i < rep.segments.length; i++) {
    if (rep.segments[i].state !== 'expired' && !isSegmentBusyOrDone(rep.segments[i])) count++;
  }
  return count;
}

function segmentStateAtTime(rep, time) {
  if (!rep || !rep.segments) return null;
  for (var i = 0; i < rep.segments.length; i++) {
    var seg = rep.segments[i];
    if (seg.end > time - 0.05 && seg.start <= time + 0.05) {
      return {
        start: seg.start,
        end: seg.end,
        state: seg.state || 'pending',
        appended: !!seg.appended,
        hasData: !!seg._data
      };
    }
  }
  return null;
}

function fetchedSegments(rep) {
  if (!rep || !rep.segments) return 0;
  var count = 0;
  for (var i = 0; i < rep.segments.length; i++) {
    if (rep.segments[i].state === 'fetched') count++;
  }
  return count;
}

function mergeSegmentState(oldSegments, freshSegments) {
  if (!freshSegments || !freshSegments.length) return oldSegments || freshSegments;
  var oldByKey = {};
  var oldBySequence = {};
  oldSegments = oldSegments || [];
  for (var i = 0; i < oldSegments.length; i++) {
    oldByKey[segmentKey(oldSegments[i])] = oldSegments[i];
    var sequenceKey = hlsSequenceKey(oldSegments[i]);
    if (sequenceKey) oldBySequence[sequenceKey] = oldSegments[i];
  }
  return freshSegments.map(function (seg) {
    var old = oldByKey[segmentKey(seg)];
    if (!old) {
      var oldAtSequence = oldBySequence[hlsSequenceKey(seg)];
      if (oldAtSequence && (oldAtSequence._hlsPartialOnly || seg._hlsPartialOnly)) old = oldAtSequence;
    }
    if (old) {
      if (old.state === 'fetching' || old.state === 'fetched' || old.state === 'appending') {
        var oldParts = old.parts;
        old.start = seg.start;
        old.end = seg.end;
        old.duration = seg.duration;
        old.mediaSequence = seg.mediaSequence;
        old.discontinuity = seg.discontinuity;
        old.discontinuitySequence = seg.discontinuitySequence;
        old.url = seg.url;
        old.range = seg.range;
        old.key = seg.key || old.key;
        old.gap = !!seg.gap;
        old._hlsPartialOnly = !!seg._hlsPartialOnly;
        old._hlsPlaylistUrl = seg._hlsPlaylistUrl || old._hlsPlaylistUrl;
        old._hlsInitSegment = seg._hlsInitSegment || old._hlsInitSegment;
        old._hlsTimestampGenerationKey = seg._hlsTimestampGenerationKey || old._hlsTimestampGenerationKey;
        if (isFinite(seg.programDateTimeMs)) old.programDateTimeMs = seg.programDateTimeMs;
        mergeHlsPartState(old, seg);
        old.parts = seg.parts || oldParts;
        markCompletedHlsParent(old, null);
        return old;
      }
      seg.appended = old.appended;
      if (old.state === 'fetched' && old._data) {
        seg.state = old.state;
        seg._data = old._data;
      } else {
        seg.state = old.state === 'failed' || old.state === 'recovering' || old.state === 'fetching' || old.state === 'fetched' ? '' : old.state;
      }
      mergeHlsPartState(old, seg);
      markCompletedHlsParent(seg, old);
    }
    return seg;
  });
}

function mergeHlsPartState(oldSeg, freshSeg) {
  if (!oldSeg || !freshSeg || !oldSeg.parts || !freshSeg.parts) return;
  var oldByKey = {};
  for (var i = 0; i < oldSeg.parts.length; i++) oldByKey[segmentKey(oldSeg.parts[i])] = oldSeg.parts[i];
  for (var j = 0; j < freshSeg.parts.length; j++) {
    var fresh = freshSeg.parts[j];
    var old = oldByKey[segmentKey(fresh)];
    if (!old) continue;
    if (old.state === 'fetching' || old.state === 'fetched' || old.state === 'appending') {
      old.start = fresh.start;
      old.end = fresh.end;
      old.duration = fresh.duration;
      old.mediaSequence = fresh.mediaSequence;
      old.partIndex = fresh.partIndex;
      old.discontinuity = fresh.discontinuity;
      old.discontinuitySequence = fresh.discontinuitySequence;
      old.independent = fresh.independent;
      old.gap = fresh.gap;
      old.key = fresh.key || old.key;
      old._hlsInitSegment = fresh._hlsInitSegment || freshSeg._hlsInitSegment || old._hlsInitSegment;
      old._hlsTimestampGenerationKey = fresh._hlsTimestampGenerationKey || old._hlsTimestampGenerationKey;
      old._parentSegment = freshSeg;
      old._hlsPart = true;
      old._hlsPreloadHint = false;
      freshSeg.parts[j] = old;
      continue;
    }
    fresh.appended = old.appended;
    fresh.state = old.state === 'recovering' ? '' : old.state;
  }
}

function hlsSequenceKey(seg) {
  if (!seg || seg.mediaSequence == null || !seg._hlsPlaylistUrl) return '';
  return seg._hlsPlaylistUrl
    + ':ms' + seg.mediaSequence
    + ':ds' + (seg.discontinuitySequence || 0)
    + ':map=' + hlsInitSegmentKey(seg._hlsInitSegment);
}

function markCompletedHlsParent(parent, previous) {
  if (!parent || parent._hlsPartialOnly || parent.gap) return;
  var parts = parent.parts || [];
  var allCurrentPartsAppended = parts.length && parts.every(function (part) {
    return !part.gap && (part.appended || part.state === 'appended');
  });
  var previousParts = previous && previous.parts ? previous.parts : [];
  var previousDuration = previousParts.reduce(function (sum, part) {
    return sum + (part.duration || 0);
  }, 0);
  var allPreviousPartsAppended = previousParts.length && previousParts.every(function (part) {
    return !part.gap && (part.appended || part.state === 'appended');
  });
  var previousPartsCoverParent = allPreviousPartsAppended
    && previousDuration >= (parent.duration || 0) - 0.05;
  if (!allCurrentPartsAppended && !previousPartsCoverParent) return;
  parent.appended = true;
  parent.state = 'appended';
}

export {
  fetchedSegments,
  markCompletedHlsParent,
  markSegmentsCoveredByBuffer,
  markSegmentsForTime,
  markSegmentsUnappended,
  mergeSegmentState,
  nextFetchedSegmentForAppend,
  pendingSegments,
  prepareSegmentsForRefill,
  reconcileDashSegmentLedgers,
  reconcileHlsSegmentLedgers,
  resetActiveSegmentRequests,
  segmentPriority,
  segmentsAppendedThroughEnd,
  segmentStateAtTime,
};
