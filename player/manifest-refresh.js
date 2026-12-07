// Reconcile refreshed HLS playlists and DASH representations with existing media state.

import { generationKeyForRep, mergePeriodGenerations } from './dash-manifest.js';
import { hlsSegmentContainerHint } from './media-bytes.js';
import { clonePlain } from './media-utils.js';
import { BUFFER_AHEAD, LIVE_TARGET_LATENCY } from './playback-config.js';
import { hlsInitSegmentKey, isSegmentBusyOrDone, segmentKey } from './provider-buffering.js';
import { clearNativeTextOverlay } from './provider-captions.js';
import { getBufferAhead, hlsProgramDateOrigin } from './provider-timeline.js';

function dashTextRepresentationSignature(reps) {
  return (reps || []).map(function (rep) {
    return [
      rep.id || '', rep.language || '', rep.label || '', rep.mimeType || '',
      rep.url || rep.baseUrl || '', (rep.roles || []).join(','), rep.supported === false ? '0' : '1'
    ].join('|');
  }).sort().join('\n');
}

function reconcileDashTextRepresentations(provider, fresh) {
  var before = dashTextRepresentationSignature(provider.textReps);
  provider.textReps = fresh || [];
  if (provider.activeTextTrackId && !provider.textReps.some(function (rep) {
    return rep.id === provider.activeTextTrackId;
  })) {
    provider.activeTextTrackId = '';
    provider.textTrackVisibility = false;
    clearNativeTextOverlay(provider);
  }
  return before !== dashTextRepresentationSignature(provider.textReps);
}

function mergeLiveReps(existing, fresh) {
  var byId = {};
  for (var i = 0; i < fresh.length; i++) byId[fresh[i].id] = fresh[i];
  for (var j = 0; j < existing.length; j++) {
    var next = byId[existing[j].id];
    if (!next || !next.templateSegments) continue;
    mergeRepMetadata(existing[j], next);
    var oldByKey = {};
    var oldByTimeline = {};
    var oldSegments = existing[j].segments || existing[j].templateSegments || [];
    for (var k = 0; k < oldSegments.length; k++) {
      oldByKey[segmentKey(oldSegments[k])] = oldSegments[k];
      oldByTimeline[dashLiveSegmentTimelineKey(oldSegments[k])] = oldSegments[k];
    }
    var merged = next.templateSegments.map(function (seg) {
      var old = oldByKey[segmentKey(seg)] || oldByTimeline[dashLiveSegmentTimelineKey(seg)];
      if (old) {
        // Refreshes can arrive while a segment request or SourceBuffer append
        // is active. Keep the owned object alive so the async completion
        // updates the representation's actual ledger; copying only its
        // `state` creates a permanent ghost `fetching`/`appending` entry
        // after the old object falls out of the refreshed segment array.
        if (
          old.state === 'fetching'
          || old.state === 'fetched'
          || old.state === 'appending'
          || old.state === 'recovering'
        ) {
          old.start = seg.start;
          old.end = seg.end;
          old.duration = seg.duration;
          old.url = seg.url;
          old.range = seg.range;
          old.appendWindow = seg.appendWindow;
          old.mimeType = seg.mimeType;
          old.codecs = seg.codecs;
          old.generationKey = seg.generationKey;
          old.initUrl = seg.initUrl;
          old.initRange = seg.initRange;
          return old;
        }
        seg.appended = old.appended;
        seg.state = old.state;
      }
      return seg;
    });
    existing[j].templateSegments = merged;
    existing[j].segments = merged;
  }
}

function dashLiveSegmentTimelineKey(seg) {
  if (!seg) return '';
  var start = isFinite(Number(seg.start)) ? Math.round(Number(seg.start) * 1000) : 0;
  var end = isFinite(Number(seg.end)) ? Math.round(Number(seg.end) * 1000) : 0;
  return String(seg.generationKey || '') + ':' + start + ':' + end;
}

function mergeStaticReps(existing, fresh) {
  var byId = {};
  for (var i = 0; i < fresh.length; i++) byId[fresh[i].id] = fresh[i];
  for (var j = 0; j < existing.length; j++) {
    var current = existing[j];
    var next = byId[current.id];
    if (!next || current.mimeType !== next.mimeType || current.codecs !== next.codecs) continue;
    mergeRepMetadata(current, next);
    current.baseUrl = next.baseUrl || current.baseUrl;
    current.initUrl = next.initUrl || current.initUrl;
    current.initRange = next.initRange || current.initRange;
    current.indexRange = next.indexRange || current.indexRange;
    current.templateSegments = mergeSegmentState(current.templateSegments || current.segments, next.templateSegments || next.segments);
    if (next.templateSegments) current.segments = current.templateSegments;
    else if (next.segments) current.segments = mergeSegmentState(current.segments, next.segments);
  }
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

function shiftHlsPlaylistTimeline(parsed, offset) {
  if (!parsed || !parsed.segments || !isFinite(offset) || Math.abs(offset) < 0.000001) return 0;
  for (var i = 0; i < parsed.segments.length; i++) {
    var segment = parsed.segments[i];
    segment.start += offset;
    segment.end += offset;
    var parts = segment.parts || [];
    for (var p = 0; p < parts.length; p++) {
      parts[p].start += offset;
      parts[p].end += offset;
    }
  }
  if (isFinite(parsed.duration)) parsed.duration += offset;
  parsed._hlsTimelineOffset = (Number(parsed._hlsTimelineOffset) || 0) + offset;
  return offset;
}

/**
 * Keep a reloaded Media Playlist on the existing presentation timeline.
 * EXT-X-MEDIA-SEQUENCE identifies segments; it is not a media timestamp,
 * and EXT-X-TARGETDURATION is only a ceiling. Deriving time as MSN * TD
 * moves overlapping segments whenever actual EXTINF values differ from TD.
 */
function alignHlsPlaylistTimeline(parsed, previousSegments, referenceSegments) {
  if (!parsed || parsed.endList || !parsed.segments || !parsed.segments.length) return 0;
  previousSegments = previousSegments || [];
  referenceSegments = referenceSegments || [];
  var oldBySequence = {};
  for (var i = 0; i < previousSegments.length; i++) {
    var oldSegment = previousSegments[i];
    if (!oldSegment || oldSegment.mediaSequence == null) continue;
    oldBySequence[String(oldSegment.mediaSequence) + ':' + (oldSegment.discontinuitySequence || 0)] = oldSegment;
  }
  for (var j = 0; j < parsed.segments.length; j++) {
    var freshSegment = parsed.segments[j];
    var overlap = oldBySequence[String(freshSegment.mediaSequence) + ':' + (freshSegment.discontinuitySequence || 0)];
    if (overlap && isFinite(overlap.start) && isFinite(freshSegment.start)) {
      return shiftHlsPlaylistTimeline(parsed, overlap.start - freshSegment.start);
    }
  }

  // If a stalled client missed the whole prior window, wall-clock metadata
  // provides the strongest continuity signal available.
  var previousOrigin = hlsProgramDateOrigin(previousSegments);
  var freshOrigin = hlsProgramDateOrigin(parsed.segments);
  if (previousOrigin && freshOrigin) {
    var wallClockTime = previousOrigin.time + (freshOrigin.ms - previousOrigin.ms) / 1000;
    return shiftHlsPlaylistTimeline(parsed, wallClockTime - freshOrigin.time);
  }

  // Audio and video Renditions may have unrelated Media Sequence Numbers.
  // Without PROGRAM-DATE-TIME, align their concurrently loaded live edges by
  // relative playlist position instead of comparing their sequence values.
  if (!previousSegments.length && referenceSegments.length) {
    var referenceTail = referenceSegments[referenceSegments.length - 1];
    var freshTail = parsed.segments[parsed.segments.length - 1];
    if (isFinite(referenceTail.end) && isFinite(freshTail.end)) {
      return shiftHlsPlaylistTimeline(parsed, referenceTail.end - freshTail.end);
    }
  }

  // Normal reloads overlap. This fallback covers a window that advanced
  // completely between requests and has no wall-clock tags.
  if (previousSegments.length) {
    var previousTail = previousSegments[previousSegments.length - 1];
    var firstFresh = parsed.segments[0];
    if (isFinite(previousTail.end) && isFinite(firstFresh.start)) {
      var missingSegments = Math.max(0, Number(firstFresh.mediaSequence) - Number(previousTail.mediaSequence) - 1);
      var missingDuration = missingSegments * (Number(parsed.targetDuration) || 0);
      return shiftHlsPlaylistTimeline(parsed, previousTail.end + missingDuration - firstFresh.start);
    }
  }
  return 0;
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

function hlsHintRange(hint) {
  if (!hint) return null;
  var length = isFinite(hint.byteRangeLength) ? hint.byteRangeLength : NaN;
  var start = isFinite(hint.byteRangeStart) ? hint.byteRangeStart : NaN;
  return isFinite(start) && isFinite(length) && length > 0
    ? { start: start, end: start + length - 1 }
    : null;
}

function hlsHintKey(url, range) {
  return String(url || '') + (range ? ':' + range.start + '-' + range.end : '');
}

function reconcileHlsPreloadHints(provider, track, parsed) {
  if (!track || !track._preloadHintSegments) return;
  var hintsByKey = track._preloadHintSegments;
  var retained = {};
  var segments = parsed && parsed.segments ? parsed.segments : [];
  for (var i = 0; i < segments.length; i++) {
    var parts = segments[i].parts || [];
    for (var p = 0; p < parts.length; p++) {
      var official = parts[p];
      var officialKey = hlsHintKey(official.url, official.range);
      retained[officialKey] = true;
      var hinted = hintsByKey[officialKey];
      if (!hinted) continue;
      hinted.start = official.start;
      hinted.end = official.end;
      hinted.duration = official.duration;
      hinted.mediaSequence = official.mediaSequence;
      hinted.partIndex = official.partIndex;
      hinted.discontinuity = official.discontinuity;
      hinted.discontinuitySequence = official.discontinuitySequence;
      hinted.independent = official.independent;
      hinted.gap = official.gap;
      hinted.key = official.key;
      hinted.range = official.range;
      hinted._hlsInitSegment = official._hlsInitSegment || segments[i]._hlsInitSegment || hinted._hlsInitSegment;
      hinted._hlsTimestampGenerationKey = official._hlsTimestampGenerationKey || hinted._hlsTimestampGenerationKey;
      hinted._parentSegment = segments[i];
      hinted._hlsPart = true;
      hinted._hlsPreloadHint = false;
      hinted._hlsPreloadHintStale = false;
      if (hinted.state === 'failed' || hinted.state === 'expired') {
        hinted.state = 'pending';
        hinted.appended = false;
      }
      parts[p] = hinted;
      delete hintsByKey[officialKey];
      if (provider) provider.preloadHintReuseCount++;
    }
  }
  var nextHints = parsed && parsed.preloadHints ? parsed.preloadHints : [];
  for (var h = 0; h < nextHints.length; h++) {
    retained[hlsHintKey(nextHints[h].url, hlsHintRange(nextHints[h]))] = true;
  }
  for (var key in hintsByKey) {
    if (!hintsByKey.hasOwnProperty(key) || retained[key]) continue;
    hintsByKey[key]._hlsPreloadHintStale = true;
    if (hintsByKey[key].state !== 'fetching' && hintsByKey[key].state !== 'appending') {
      hintsByKey[key].state = 'expired';
      delete hintsByKey[key]._data;
    }
    delete hintsByKey[key];
    if (provider) provider.preloadHintDiscardCount++;
  }
}

function hlsDeliveryCursor(track) {
  if (!track || !track.segments || !track.segments.length) return null;
  var tail = track.segments[track.segments.length - 1];
  if (tail.mediaSequence == null) return null;
  var cursor = {
    msn: tail.mediaSequence,
    part: -1,
    partial: false,
    discontinuitySequence: tail.discontinuitySequence || 0,
    programDateTimeMs: isFinite(tail.programDateTimeMs)
      ? tail.programDateTimeMs + Math.max(0, tail.duration || 0) * 1000
      : null
  };
  if (tail._hlsPartialOnly) {
    cursor.part = Math.max(-1, ((tail.parts && tail.parts.length) || 0) - 1);
    cursor.partial = true;
  }
  return cursor;
}

function hlsTrackSignature(track) {
  if (!track) return '';
  var initSegment = track.initSegment || track.map || null;
  var initKey = hlsInitSegmentKey(initSegment);
  var segments = track.segments || [];
  var values = [initKey, String(track.endList === true), String(track.isTsPlaylist === true)];
  for (var i = 0; i < segments.length; i++) {
    values.push(segmentKey(segments[i]) + ':gap=' + (segments[i].gap ? '1' : '0'));
  }
  return values.join('|');
}

function hlsTrackRefreshOutcome(kind, applied, stale, advanced, changed) {
  return {
    kind: kind,
    applied: !!applied,
    stale: !!stale,
    advanced: !!advanced,
    changed: !!changed,
    failed: false,
    error: null
  };
}

function failedHlsTrackRefreshOutcome(kind, err) {
  return {
    kind: kind,
    applied: false,
    stale: false,
    advanced: false,
    changed: false,
    failed: true,
    error: err
  };
}

function hlsPlaylistFetchOutcome(kind, text) {
  return {
    kind: kind,
    text: text,
    failed: false,
    error: null
  };
}

function settleHlsPlaylistFetch(fetchPromise, kind, timeoutMs) {
  return new Promise(function (resolve) {
    var settled = false;
    var timer = setTimeout(function () {
      finish(failedHlsTrackRefreshOutcome(kind, new Error('hls-' + kind + '-playlist-refresh-timeout')));
    }, timeoutMs);
    function finish(outcome) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    }
    fetchPromise.then(function (text) {
      finish(hlsPlaylistFetchOutcome(kind, text));
    }, function (err) {
      finish(failedHlsTrackRefreshOutcome(kind, err));
    });
  });
}

function settleHlsPlaylistApplication(kind, apply) {
  try {
    return Promise.resolve(apply()).then(function (outcome) {
      return outcome || hlsTrackRefreshOutcome(kind, false, false, false, false);
    }, function (err) {
      return failedHlsTrackRefreshOutcome(kind, err);
    });
  } catch (err) {
    return Promise.resolve(failedHlsTrackRefreshOutcome(kind, err));
  }
}

function cloneHlsRefreshValue(value, sources, copies) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  var existingIndex = sources.indexOf(value);
  if (existingIndex !== -1) return copies[existingIndex];
  var copy = Array.isArray(value) ? [] : {};
  sources.push(value);
  copies.push(copy);
  for (var key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      copy[key] = cloneHlsRefreshValue(value[key], sources, copies);
    }
  }
  return copy;
}

function createHlsPlaylistRefreshDraft(provider, selectedVariant, selectedAudio) {
  var draft = Object.create(Object.getPrototypeOf(provider) || Object.prototype);
  for (var key in provider) {
    if (Object.prototype.hasOwnProperty.call(provider, key)) draft[key] = provider[key];
  }
  var videoSources = [];
  var videoCopies = [];
  draft.segments = cloneHlsRefreshValue(provider.segments || [], videoSources, videoCopies);
  draft._preloadHintSegments = cloneHlsRefreshValue(provider._preloadHintSegments || {}, videoSources, videoCopies);
  draft.playlistCursorByUrl = clonePlain(provider.playlistCursorByUrl || {});
  draft.playlistResetCandidateByUrl = clonePlain(provider.playlistResetCandidateByUrl || {});
  draft.playlistEpochByUrl = clonePlain(provider.playlistEpochByUrl || {});
  draft.hlsTimestampGenerationByKey = clonePlain(provider.hlsTimestampGenerationByKey || {});
  draft.manifestCompatibilityWarnings = (provider.manifestCompatibilityWarnings || []).slice();
  draft.activeVariant = selectedVariant;
  var audioDraft = null;
  if (selectedAudio) {
    audioDraft = {};
    for (var audioKey in selectedAudio) {
      if (Object.prototype.hasOwnProperty.call(selectedAudio, audioKey)) audioDraft[audioKey] = selectedAudio[audioKey];
    }
    var audioSources = [];
    var audioCopies = [];
    audioDraft.segments = cloneHlsRefreshValue(selectedAudio.segments || [], audioSources, audioCopies);
    audioDraft._preloadHintSegments = cloneHlsRefreshValue(selectedAudio._preloadHintSegments || {}, audioSources, audioCopies);
    draft.activeAudio = audioDraft;
    draft.audioSegments = audioDraft.segments;
    draft.audioInitSegment = audioDraft.initSegment || null;
  }
  draft._stagedTimelineRegions = [];
  draft._addTimelineRegions = function (regions) {
    if (regions && regions.length) this._stagedTimelineRegions = this._stagedTimelineRegions.concat(regions);
  };
  // Presentation changes affect the engine, MediaSource duration, and live
  // refresh timers. A draft computes the values without publishing any of
  // those side effects before both required tracks have been validated.
  draft._syncPresentationState = function () {
    var separateAudioPendingEnd = !!(this.activeAudio && this.audioEndList === false);
    this.live = !this.videoEndList || separateAudioPendingEnd;
    var duration = Math.max(
      this.videoDuration || 0,
      this.activeAudio && this.activeAudio.duration ? this.activeAudio.duration : 0
    );
    if (isFinite(duration) && duration > 0) this.duration = duration;
  };
  // Transmuxer setup can load code and mutate provider-owned adapters. The
  // live commit replays the already-validated manifests and performs that
  // work only after the transaction has been accepted.
  draft._ensureTsTransmuxer = function () { return Promise.resolve(); };
  return {
    provider: draft,
    variant: selectedVariant,
    audio: audioDraft
  };
}

function hlsCursorAdvanced(previous, current) {
  return compareHlsCursors(current, previous) > 0;
}

function hlsEpochTrackWindowsCompatible(videoTrack, audioTrack) {
  var videoSegments = videoTrack && videoTrack.segments ? videoTrack.segments : [];
  var audioSegments = audioTrack && audioTrack.segments ? audioTrack.segments : [];
  if (!videoSegments.length || !audioSegments.length) return false;
  var videoTail = videoSegments[videoSegments.length - 1];
  var audioTail = audioSegments[audioSegments.length - 1];
  if (!isFinite(videoTail.end) || !isFinite(audioTail.end)) return false;
  var tolerance = Math.max(
    0.5,
    (videoTrack && videoTrack.targetDuration) || 0,
    (audioTrack && audioTrack.targetDuration) || 0
  ) * 2;
  return Math.abs(videoTail.end - audioTail.end) <= tolerance;
}

function compareHlsCursors(current, previous) {
  if (!previous) return current ? 1 : 0;
  if (!current) return -1;
  if (current.msn !== previous.msn) return current.msn > previous.msn ? 1 : -1;
  if (previous.partial && !current.partial) return 1;
  if (!previous.partial && current.partial) return -1;
  if (current.part === previous.part) return 0;
  return current.part > previous.part ? 1 : -1;
}

function copyHlsPlaylistCursor(cursor) {
  if (!cursor) return null;
  return {
    msn: cursor.msn,
    part: cursor.part,
    partial: cursor.partial,
    discontinuitySequence: cursor.discontinuitySequence || 0,
    programDateTimeMs: isFinite(cursor.programDateTimeMs) ? cursor.programDateTimeMs : null
  };
}

function acceptHlsPlaylistCursor(provider, url, parsed, kind) {
  if (!provider) return true;
  provider.playlistCursorByUrl = provider.playlistCursorByUrl || {};
  provider.playlistResetCandidateByUrl = provider.playlistResetCandidateByUrl || {};
  provider.playlistEpochByUrl = provider.playlistEpochByUrl || {};
  var key = String(url || '');
  var incoming = hlsDeliveryCursor(parsed);
  var previous = provider.playlistCursorByUrl[key];
  if (previous && incoming && compareHlsCursors(incoming, previous) < 0) {
    var previousPdt = previous.programDateTimeMs;
    var incomingPdt = incoming.programDateTimeMs;
    var newerProgramDate = previousPdt != null && incomingPdt != null
      && isFinite(previousPdt) && isFinite(incomingPdt) && incomingPdt > previousPdt + 250;
    var newerDiscontinuity = (incoming.discontinuitySequence || 0) > (previous.discontinuitySequence || 0);
    var dramaticDrop = previous.msn - incoming.msn >= Math.max(3, (parsed.segments && parsed.segments.length) || 0);
    var confirmedAdvancingReset = false;
    var candidate = provider.playlistResetCandidateByUrl[key];
    if (!newerProgramDate && !newerDiscontinuity && provider.live && !parsed.endList && dramaticDrop) {
      if (candidate && compareHlsCursors(incoming, candidate.cursor) > 0) {
        confirmedAdvancingReset = true;
      } else if (!candidate || compareHlsCursors(incoming, candidate.cursor) < 0) {
        provider.playlistResetCandidateByUrl[key] = { cursor: copyHlsPlaylistCursor(incoming) };
      }
    }
    if (!newerProgramDate && !newerDiscontinuity && !confirmedAdvancingReset) return false;
    delete provider.playlistResetCandidateByUrl[key];
    var previousEpoch = provider.playlistEpochByUrl[key];
    parsed._hlsEpochReset = true;
    parsed._hlsPlaylistEpoch = previousEpoch && previousEpoch.id ? previousEpoch.id + 1 : 1;
    provider.playlistEpochResetCount = (provider.playlistEpochResetCount || 0) + 1;
    provider.lastPlaylistEpochResetTrack = kind || '';
  } else {
    delete provider.playlistResetCandidateByUrl[key];
  }
  if (incoming && (!previous || compareHlsCursors(incoming, previous) >= 0)) {
    provider.playlistCursorByUrl[key] = copyHlsPlaylistCursor(incoming);
  } else if (parsed._hlsEpochReset && incoming) {
    provider.playlistCursorByUrl[key] = copyHlsPlaylistCursor(incoming);
  }
  return true;
}

function clearHlsPreloadHintEpochState(provider) {
  if (!provider) return;
  var hints = provider._preloadHintSegments || {};
  for (var key in hints) {
    if (!Object.prototype.hasOwnProperty.call(hints, key)) continue;
    hints[key]._hlsPreloadHintStale = true;
    hints[key].state = 'expired';
    delete hints[key]._data;
    provider.preloadHintDiscardCount = (provider.preloadHintDiscardCount || 0) + 1;
  }
  provider._preloadHintSegments = {};
}

function hlsSegmentInitSegment(provider, track, seg) {
  var parent = seg && (seg._parentSegment || seg);
  if (seg && seg._hlsInitSegment) return seg._hlsInitSegment;
  if (parent && parent._hlsInitSegment) return parent._hlsInitSegment;
  var isAudio = track && track !== provider && track.kind === 'audio';
  return isAudio
    ? (track.initSegment || provider.audioInitSegment || null)
    : (provider.initSegment || null);
}

function hlsTimestampGenerationKey(kind, url, segment) {
  return (kind || 'video')
    + ':' + String(url || segment && segment._hlsPlaylistUrl || '')
    + ':epoch=' + (segment && segment._hlsPlaylistEpoch || 0)
    + ':disc=' + (segment && segment.discontinuitySequence || 0)
    + ':map=' + hlsInitSegmentKey(segment && segment._hlsInitSegment);
}

function assignHlsTimestampGenerations(provider, url, parsed, kind) {
  if (!provider || !parsed || !parsed.segments) return;
  provider.hlsTimestampGenerationByKey = provider.hlsTimestampGenerationByKey || {};
  var previousKey = '';
  var previousSequence = null;
  for (var i = 0; i < parsed.segments.length; i++) {
    var segment = parsed.segments[i];
    if (!segment._hlsInitSegment) segment._hlsInitSegment = parsed.map || null;
    var key = hlsTimestampGenerationKey(kind, url, segment);
    var generation = provider.hlsTimestampGenerationByKey[key];
    var isDiscontinuity = !!segment.discontinuity
      || previousSequence != null && previousSequence !== (segment.discontinuitySequence || 0);
    if (!generation) {
      generation = {
        key: key,
        kind: kind || 'video',
        playlistUrl: String(url || ''),
        playlistEpoch: segment._hlsPlaylistEpoch || 0,
        discontinuitySequence: segment.discontinuitySequence || 0,
        initKey: hlsInitSegmentKey(segment._hlsInitSegment),
        boundaryStart: segment.start,
        previousKey: previousKey,
        discontinuity: isDiscontinuity,
        containerHint: hlsSegmentContainerHint(segment),
        container: '',
        mediaTimestampOffset: null,
        mediaTimestampResolved: false
      };
      provider.hlsTimestampGenerationByKey[key] = generation;
    } else if (isDiscontinuity) {
      generation.discontinuity = true;
    }
    segment._hlsTimestampGenerationKey = key;
    var parts = segment.parts || [];
    for (var p = 0; p < parts.length; p++) {
      parts[p]._hlsInitSegment = parts[p]._hlsInitSegment || segment._hlsInitSegment || null;
      parts[p]._hlsTimestampGenerationKey = key;
    }
    previousKey = key;
    previousSequence = segment.discontinuitySequence || 0;
  }
  var hints = parsed.preloadHints || [];
  var tail = parsed.segments.length ? parsed.segments[parsed.segments.length - 1] : null;
  for (var h = 0; h < hints.length; h++) {
    hints[h]._hlsInitSegment = hints[h]._hlsInitSegment || tail && tail._hlsInitSegment || parsed.map || null;
    hints[h]._hlsTimestampGenerationKey = tail ? tail._hlsTimestampGenerationKey : '';
  }
}

function pruneHlsTimestampGenerations(provider) {
  if (!provider || !provider.hlsTimestampGenerationByKey) return 0;
  var retained = {};
  function collectTrack(track) {
    var segments = track && track.segments ? track.segments : [];
    for (var i = 0; i < segments.length; i++) {
      var segmentKey = segments[i]._hlsTimestampGenerationKey || '';
      if (segmentKey) retained[segmentKey] = true;
      var parts = segments[i].parts || [];
      for (var p = 0; p < parts.length; p++) {
        if (parts[p]._hlsTimestampGenerationKey) retained[parts[p]._hlsTimestampGenerationKey] = true;
      }
    }
    var hints = track && track._preloadHintSegments ? track._preloadHintSegments : {};
    for (var hintKey in hints) {
      if (Object.prototype.hasOwnProperty.call(hints, hintKey) && hints[hintKey]._hlsTimestampGenerationKey) {
        retained[hints[hintKey]._hlsTimestampGenerationKey] = true;
      }
    }
  }
  collectTrack(provider);
  collectTrack(provider.activeAudio);
  for (var a = 0; provider.audioRenditions && a < provider.audioRenditions.length; a++) collectTrack(provider.audioRenditions[a]);
  var removedKeys = [];
  for (var key in provider.hlsTimestampGenerationByKey) {
    if (!Object.prototype.hasOwnProperty.call(provider.hlsTimestampGenerationByKey, key) || retained[key]) continue;
    removedKeys.push(key);
    delete provider.hlsTimestampGenerationByKey[key];
  }
  function pruneGenerationCache(cache) {
    if (!cache || !removedKeys.length) return;
    for (var cacheKey in cache) {
      if (!Object.prototype.hasOwnProperty.call(cache, cacheKey)) continue;
      for (var r = 0; r < removedKeys.length; r++) {
        if (cacheKey.indexOf(':generation=' + removedKeys[r]) !== -1) {
          delete cache[cacheKey];
          break;
        }
      }
    }
  }
  pruneGenerationCache(provider.hlsInitTimescaleByKey);
  pruneGenerationCache(provider.hlsInitTrackInfoByKey);
  if (provider.hlsTsTimelineByGeneration) {
    for (var timelineIndex = 0; timelineIndex < removedKeys.length; timelineIndex++) {
      delete provider.hlsTsTimelineByGeneration[removedKeys[timelineIndex]];
      if (provider.hlsTsProgramByGeneration) {
        delete provider.hlsTsProgramByGeneration[removedKeys[timelineIndex]];
      }
    }
  }
  provider.hlsTimestampGenerationPruneCount = (provider.hlsTimestampGenerationPruneCount || 0) + removedKeys.length;
  return removedKeys.length;
}

function applyHlsPlaylistEpoch(provider, url, parsed, previousSegments, kind) {
  if (!provider || !parsed || !parsed.segments || !parsed.segments.length) return;
  provider.playlistEpochByUrl = provider.playlistEpochByUrl || {};
  var key = String(url || '');
  var epoch = provider.playlistEpochByUrl[key];
  var oldSegments = previousSegments || [];
  var oldTail = oldSegments.length ? oldSegments[oldSegments.length - 1] : null;
  if (parsed._hlsEpochReset) {
    var oldOrigin = hlsProgramDateOrigin(oldSegments);
    var newOrigin = hlsProgramDateOrigin(parsed.segments);
    var first = parsed.segments[0];
    var timelineStart = oldTail && isFinite(oldTail.end) ? oldTail.end : first.start;
    if (oldOrigin && newOrigin) {
      timelineStart = oldOrigin.time + (newOrigin.ms - oldOrigin.ms) / 1000;
    }
    var timelineOffset = timelineStart - first.start;
    if (!isFinite(timelineOffset)) timelineOffset = 0;
    var incomingDiscontinuity = first.discontinuitySequence || parsed.discontinuitySequence || 0;
    var priorDiscontinuity = oldTail ? oldTail.discontinuitySequence || 0 : incomingDiscontinuity - 1;
    var discontinuityOffset = Math.max(0, priorDiscontinuity + 1 - incomingDiscontinuity);
    epoch = {
      id: parsed._hlsPlaylistEpoch || 1,
      timelineOffset: timelineOffset,
      discontinuityOffset: discontinuityOffset,
      mediaTimestampOffset: null,
      mediaTimestampResolved: false,
      kind: kind || ''
    };
    provider.playlistEpochByUrl[key] = epoch;
    provider.lastPlaylistEpochResetOffset = timelineOffset;
  } else if (!epoch && oldTail && oldTail._hlsPlaylistEpoch && isFinite(oldTail._hlsEpochManifestOffset)) {
    var firstSegment = parsed.segments[0];
    epoch = {
      id: oldTail._hlsPlaylistEpoch,
      timelineOffset: oldTail._hlsEpochManifestOffset,
      discontinuityOffset: Math.max(0, (oldTail.discontinuitySequence || 0) - (firstSegment.discontinuitySequence || 0)),
      mediaTimestampOffset: null,
      mediaTimestampResolved: false,
      kind: kind || ''
    };
    provider.playlistEpochByUrl[key] = epoch;
  }
  if (!epoch) return;
  parsed._hlsPlaylistEpoch = epoch.id || 0;
  var offset = Number(epoch.timelineOffset) || 0;
  var discontinuityOffset = Number(epoch.discontinuityOffset) || 0;
  for (var i = 0; i < parsed.segments.length; i++) {
    var segment = parsed.segments[i];
    segment.start += offset;
    segment.end += offset;
    segment.discontinuitySequence = (segment.discontinuitySequence || 0) + discontinuityOffset;
    segment._hlsPlaylistEpoch = epoch.id || 0;
    segment._hlsEpochManifestOffset = offset;
    segment._hlsEpochTimestampOffset = epoch.mediaTimestampResolved ? epoch.mediaTimestampOffset : NaN;
    if (parsed._hlsEpochReset && i === 0) segment.discontinuity = true;
    var parts = segment.parts || [];
    for (var p = 0; p < parts.length; p++) {
      parts[p].start += offset;
      parts[p].end += offset;
      parts[p].discontinuitySequence = (parts[p].discontinuitySequence || 0) + discontinuityOffset;
      parts[p]._hlsPlaylistEpoch = epoch.id || 0;
      parts[p]._hlsPlaylistUrl = segment._hlsPlaylistUrl || parts[p]._hlsPlaylistUrl || '';
      parts[p]._hlsEpochManifestOffset = offset;
      parts[p]._hlsEpochTimestampOffset = epoch.mediaTimestampResolved ? epoch.mediaTimestampOffset : NaN;
    }
  }
  parsed.duration += offset;
  parsed.discontinuitySequence = (parsed.discontinuitySequence || 0) + discontinuityOffset;
  if (parsed._hlsEpochReset) parsed.discontinuityCount = (parsed.discontinuityCount || 0) + 1;
}

function hlsBlockingReloadUrl(url, track) {
  if (!url || !track || !track.serverControl || !track.serverControl.canBlockReload) return url;
  var cursor = hlsDeliveryCursor(track);
  if (!cursor) return url;
  var msn = cursor.partial ? cursor.msn : cursor.msn + 1;
  var part = cursor.partial
    ? cursor.part + 1
    : (track.lowLatencyPlaylist && track.partTargetDuration > 0 ? 0 : null);
  try {
    var requestUrl = new URL(url, window.location.href);
    requestUrl.searchParams.set('_HLS_msn', String(msn));
    if (part != null) requestUrl.searchParams.set('_HLS_part', String(part));
    else requestUrl.searchParams.delete('_HLS_part');
    return requestUrl.href;
  } catch (e) {
    return url;
  }
}

function hlsPlayableSegments(provider, track, segments) {
  if (!segments || !segments.length) return segments || [];
  var withoutDeclaredGaps = segments.filter(function (segment) { return !segment.gap; });
  if (!provider || !provider.live || !track || track.isTsPlaylist || provider.isTsPlaylist && (track === provider || track.kind === 'video')) {
    return withoutDeclaredGaps;
  }
  var lowLatency = track.lowLatencyPlaylist || provider.lowLatencyPlaylist;
  if (!lowLatency) return withoutDeclaredGaps;
  var out = [];
  var isVideo = track === provider || track.kind === 'video';
  // Before MSE has metadata, assigning the live startup time may not update
  // HTMLMediaElement.currentTime yet. Use the scheduler's pending startup or
  // seek target so LL parts are selected instead of prematurely fetching the
  // full parent segment.
  var schedulerTime = provider._schedulerTime ? provider._schedulerTime() : NaN;
  var ct = isFinite(schedulerTime)
    ? schedulerTime
    : (provider.video && isFinite(provider.video.currentTime) ? provider.video.currentTime : 0);
  var liveEnd = provider.liveWindow ? provider.liveWindow.end : 0;
  var targetLatency = provider._targetLiveLatency ? provider._targetLiveLatency() : LIVE_TARGET_LATENCY;
  var nearLiveEdge = liveEnd && liveEnd - ct <= Math.max(targetLatency + 2, provider._bufferAheadGoal ? provider._bufferAheadGoal() : BUFFER_AHEAD);
  for (var i = 0; i < withoutDeclaredGaps.length; i++) {
    var seg = withoutDeclaredGaps[i];
    var parts = seg.parts || [];
    var usableParts = lowLatency && parts.length && nearLiveEdge
      ? playableHlsParts(parts, isVideo)
      : [];
    if (usableParts.length && !seg.appended && seg.state !== 'appended') {
      var unavailablePart = parts.some(function (part) { return part.gap || part.state === 'failed'; });
      if (!unavailablePart || seg._hlsPartialOnly) {
        for (var p = 0; p < usableParts.length; p++) out.push(usableParts[p]);
        continue;
      }
    }
    // An in-progress Parent Segment has no resource of its own to fetch.
    // Wait for another playlist update when none of its published parts can
    // be decoded; never issue a request for its intentionally empty URL.
    if (seg._hlsPartialOnly) continue;
    out.push(seg);
  }
  appendHlsPreloadHint(provider, track, out);
  return out;
}

function hlsIndependentPartStart(segments, time) {
  if (!segments || !segments.length || !isFinite(time)) return time;
  var selected = -1;
  for (var i = 0; i < segments.length; i++) {
    var part = segments[i];
    if (!part || !part._hlsPart) continue;
    if (part.start <= time + 0.05 && (!part._parentSegment || time <= part._parentSegment.end + 0.1)) {
      selected = i;
      continue;
    }
    if (part.start > time + 0.05) break;
  }
  if (selected < 0) return time;
  var parent = segments[selected]._parentSegment;
  for (var j = selected; j >= 0; j--) {
    var candidate = segments[j];
    if (!candidate || !candidate._hlsPart) continue;
    if (parent && candidate._parentSegment !== parent) break;
    if (candidate.independent) return Math.min(time, candidate.start);
  }
  return time;
}

function hlsNextPlayableStart(segments, time) {
  if (!segments || !segments.length || !isFinite(time)) return time;
  for (var i = 0; i < segments.length; i++) {
    var segment = segments[i];
    if (!segment || segment.gap || segment.state === 'expired' || segment.end <= time - 0.05) continue;
    return segment.start > time + 0.05 ? segment.start : time;
  }
  return time;
}

function playableHlsParts(parts, requireIndependent) {
  var out = [];
  var decodable = !requireIndependent;
  for (var i = 0; i < (parts || []).length; i++) {
    var part = parts[i];
    if (part.gap || part.state === 'failed') {
      decodable = !requireIndependent;
      continue;
    }
    if (part.independent) decodable = true;
    if (decodable) out.push(part);
  }
  return out;
}

function appendHlsPreloadHint(provider, track, out) {
  if (!provider || !track || !provider.live) return;
  var isVideo = track === provider || track.kind === 'video';
  var source = isVideo ? provider : track;
  if (!source.lowLatencyPlaylist || source.isTsPlaylist || (isVideo && provider.isTsPlaylist)) return;
  if (getBufferAhead(provider.video) >= Math.min(1, provider._startupBufferGoal ? provider._startupBufferGoal() : 1)) return;
  var hints = source.preloadHints || [];
  for (var i = 0; i < hints.length; i++) {
    var hint = hints[i];
    if (String(hint.type || '').toUpperCase() !== 'PART' || !hint.url) continue;
    var range = hlsHintRange(hint);
    source._preloadHintSegments = source._preloadHintSegments || {};
    var key = hlsHintKey(hint.url, range);
    var seg = source._preloadHintSegments[key];
    if (!seg) {
      var sourceSegments = source.segments || [];
      var tail = sourceSegments.length ? sourceSegments[sourceSegments.length - 1] : null;
      var liveEnd = tail ? tail.end : (provider.liveWindow ? provider.liveWindow.end : 0);
      var duration = source.partTargetDuration || provider.partTargetDuration || 0.25;
      var cursor = hlsDeliveryCursor(source);
      var mediaSequence = cursor
        ? (cursor.partial ? cursor.msn : cursor.msn + 1)
        : (source.mediaSequence || 0) + sourceSegments.length;
      var partIndex = cursor && cursor.partial ? cursor.part + 1 : 0;
      seg = source._preloadHintSegments[key] = {
        start: liveEnd,
        end: liveEnd + duration,
        duration: duration,
        mediaSequence: mediaSequence,
        partIndex: partIndex,
        discontinuitySequence: source.discontinuitySequence || provider.discontinuitySequence || 0,
        url: hint.url,
        range: range,
        _hlsPlaylistUrl: source.playlistUrl || provider.mediaPlaylistUrl || '',
        _hlsInitSegment: hint._hlsInitSegment || tail && tail._hlsInitSegment || source.initSegment || provider.initSegment || null,
        _hlsTimestampGenerationKey: hint._hlsTimestampGenerationKey || tail && tail._hlsTimestampGenerationKey || '',
        _hlsPreloadHint: true,
        _hlsPart: true
      };
    }
    if (!seg._hlsPreloadHintStale && !isSegmentBusyOrDone(seg) && seg.state !== 'failed' && seg.state !== 'expired') out.push(seg);
    break;
  }
}

function mergeRepMetadata(current, next) {
  current.periodGenerations = mergePeriodGenerations(current.periodGenerations, next.periodGenerations);
  current._initDataByKey = current._initDataByKey || {};
  var nextInit = next._initDataByKey || {};
  for (var key in nextInit) {
    if (nextInit.hasOwnProperty(key) && !current._initDataByKey[key]) current._initDataByKey[key] = nextInit[key];
  }
  if (!current.generationKey) current.generationKey = next.generationKey || generationKeyForRep(current);
  if (next._dynamicTemplateInfo) current._dynamicTemplateInfo = next._dynamicTemplateInfo;
}

export {
  acceptHlsPlaylistCursor,
  alignHlsPlaylistTimeline,
  applyHlsPlaylistEpoch,
  assignHlsTimestampGenerations,
  clearHlsPreloadHintEpochState,
  cloneHlsRefreshValue,
  createHlsPlaylistRefreshDraft,
  hlsBlockingReloadUrl,
  hlsCursorAdvanced,
  hlsDeliveryCursor,
  hlsEpochTrackWindowsCompatible,
  hlsIndependentPartStart,
  hlsNextPlayableStart,
  hlsPlayableSegments,
  hlsSegmentInitSegment,
  hlsTrackRefreshOutcome,
  hlsTrackSignature,
  markCompletedHlsParent,
  mergeLiveReps,
  mergeSegmentState,
  mergeStaticReps,
  pruneHlsTimestampGenerations,
  reconcileDashTextRepresentations,
  reconcileHlsPreloadHints,
  settleHlsPlaylistApplication,
  settleHlsPlaylistFetch,
};
