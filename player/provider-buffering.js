// Shared native segment scheduling state, buffer accounting, and presentation lifecycle.

import { forgetBufferedVideoQuality } from './buffered-quality.js';
import { SEGMENT_BUSY_WATCHDOG_MS } from './playback-config.js';
import { assignInternalMediaTime, markStartupBufferReady } from './provider-timeline.js';
import {
  appendQueueDepth,
  providerSourceBuffers,
  sourceBufferHighestEnd,
  waitForSourceBufferIdle,
} from './source-buffer.js';

function invalidateHlsAppendTransactions(provider, reason) {
  if (!provider) return 0;
  provider.hlsAppendEpoch = (provider.hlsAppendEpoch || 0) + 1;
  provider.hlsAppendInvalidationCount = (provider.hlsAppendInvalidationCount || 0) + 1;
  provider.lastHlsAppendInvalidationReason = reason || 'lifecycle-change';
  var ledger = provider.hlsMuxedAppendLedger || {};
  for (var key in ledger) {
    if (!Object.prototype.hasOwnProperty.call(ledger, key)) continue;
    var entry = ledger[key];
    if (entry.audioAppended !== entry.videoAppended && !entry.partialCarryRecorded) {
      entry.partialCarryRecorded = true;
      provider.hlsMuxedPartialCarryCount = (provider.hlsMuxedPartialCarryCount || 0) + 1;
    }
    delete entry.outputs;
    entry.transaction = null;
  }
  return provider.hlsAppendEpoch;
}

function synchronizeMediaSourceDuration(provider) {
  if (!provider || provider.destroyed || !provider.mediaSource) return;
  var sourceBuffers = providerSourceBuffers(provider);
  Promise.all(sourceBuffers.map(waitForVodSourceBufferQueue)).then(function () {
    if (!provider || provider.destroyed || !provider.mediaSource || provider.mediaSource.readyState !== 'open') return;
    var duration = provider.live ? Infinity : Number(provider.duration);
    if (!provider.live) {
      if (!isFinite(duration) || duration <= 0) return;
      for (var i = 0; i < sourceBuffers.length; i++) duration = Math.max(duration, sourceBufferHighestEnd(sourceBuffers[i]));
    }
    try {
      if (provider.mediaSource.duration !== duration) provider.mediaSource.duration = duration;
    } catch (e) {}
  });
}

function applyProviderPresentationState(provider, live, duration) {
  if (!provider) return;
  var wasLive = provider.live === true;
  provider.live = !!live;
  if (isFinite(Number(duration)) && Number(duration) > 0) provider.duration = Number(duration);
  provider.host?.setLive(provider.live);
  if (wasLive && !provider.live) {
    provider.liveToVodTransitionCount = (provider.liveToVodTransitionCount || 0) + 1;
    if (provider.manifestRefreshTimer) {
      clearTimeout(provider.manifestRefreshTimer);
      provider.manifestRefreshTimer = 0;
    }
  }
  synchronizeMediaSourceDuration(provider);
}

function applyLivePlaybackRatePolicy(provider) {
  if (!provider?.live || !provider.atLiveEdge || !provider.host) return false;
  var host = provider.host;
  if (host.streamingConfig.resetCatchupRateAtLiveEdge === false || host.getPlaybackRate() <= 1.01) return false;
  if (!host.resetPlaybackRate()) return false;
  provider.liveCatchupRateResetCount = (provider.liveCatchupRateResetCount || 0) + 1;
  return true;
}

function playableSegmentEnd(segments) {
  var end = 0;
  for (var i = 0; segments && i < segments.length; i++) {
    if (!segments[i].gap) end = Math.max(end, segments[i].end || 0);
  }
  return end;
}

function allSegmentsDeclaredGap(segments) {
  return !!(segments && segments.length && segments.every(function (segment) { return !!segment.gap; }));
}

function sourceBufferCoversPlayableEnd(sb, expectedEnd) {
  if (!isFinite(expectedEnd) || expectedEnd <= 0 || !sb || !sb.buffered) return true;
  for (var i = 0; i < sb.buffered.length; i++) {
    if (sb.buffered.start(i) < expectedEnd && sb.buffered.end(i) >= expectedEnd - 0.25) return true;
  }
  return false;
}

function bufferedVodTailCoversSegment(provider, segment) {
  if (!provider || provider.live || !provider.video || !segment || segment.gap) return false;
  var expectedEnd = providerPlayableEnd(provider);
  if (!isFinite(expectedEnd) || expectedEnd <= 0) expectedEnd = Number(provider.duration) || 0;
  if (!isFinite(expectedEnd) || expectedEnd <= 0 || segment.end < expectedEnd - 0.25) return false;
  var ranges = provider.video.buffered;
  var currentTime = Number(provider.video.currentTime) || 0;
  if (!ranges || !isFinite(currentTime)) return false;
  try {
    for (var i = 0; i < ranges.length; i++) {
      if (
        currentTime >= ranges.start(i) - 0.05
        && currentTime <= ranges.end(i) + 0.05
        && ranges.end(i) >= expectedEnd - 0.25
      ) return true;
    }
  } catch (e) {}
  return false;
}

function providerPlayableEnd(provider) {
  if (!provider) return 0;
  if (provider.name === 'native-dash' || provider.activeVideo) {
    return Math.max(
      playableSegmentEnd(provider.activeVideo && provider.activeVideo.segments),
      playableSegmentEnd(provider.audio && provider.audio.segments)
    );
  }
  return Math.max(
    playableSegmentEnd(provider.segments),
    playableSegmentEnd(provider.audioSegments)
  );
}

function prepareVodStreamRefill(provider) {
  if (
    !provider
    || provider.live
    || !provider.mediaSource
    || provider.mediaSource.readyState !== 'ended'
  ) return false;
  // An all-gap presentation has no media object that could reopen MSE.
  // Let the media element replay its already-finalized empty timeline
  // without entering a refill state that can never complete.
  if (providerPlayableEnd(provider) <= 0) {
    clearVodEndOfStreamState(provider);
    return false;
  }
  if (provider.vodEndOfStreamRefillPending) return true;
  clearVodEndOfStreamState(provider);
  provider.vodEndOfStreamRefillPending = true;
  provider.vodEndOfStreamReopenCount = (provider.vodEndOfStreamReopenCount || 0) + 1;
  provider.vodFinalDuration = 0;
  return true;
}

function endedVodSchedulerIsIdle(provider) {
  return !!(
    provider
    && provider.mediaSource
    && provider.mediaSource.readyState === 'ended'
    && !provider.vodEndOfStreamRefillPending
  );
}

function vodSourceBufferBusy(sb) {
  return !!(sb && (sb.updating || appendQueueDepth(sb) > 0));
}

function waitForVodSourceBufferQueue(sb) {
  if (!sb) return Promise.resolve();
  return Promise.resolve(sb._nativeQueue).catch(function () {}).then(function () {
    return sb.updating ? waitForSourceBufferIdle(sb) : undefined;
  });
}

function scheduleVodEndOfStream(provider, sourceBuffers, delayMs) {
  if (
    !provider
    || provider.destroyed
    || !provider.vodEndOfStreamPending
    || provider._vodEndOfStreamScheduled
  ) return;
  provider._vodEndOfStreamScheduled = true;
  Promise.all((sourceBuffers || []).filter(Boolean).map(waitForVodSourceBufferQueue)).then(function () {
    if (provider.destroyed || !provider.vodEndOfStreamPending) {
      provider._vodEndOfStreamScheduled = false;
      return;
    }
    function retry() {
      provider._vodEndOfStreamRetryTimer = 0;
      provider._vodEndOfStreamScheduled = false;
      if (!provider.destroyed && provider.vodEndOfStreamPending && provider._maybeEndVodStream) {
        provider._maybeEndVodStream();
      }
    }
    if (delayMs > 0) {
      provider._vodEndOfStreamRetryTimer = setTimeout(retry, delayMs);
    } else {
      retry();
    }
  });
}

function finalizeVodEndOfStream(provider, sourceBuffers) {
  if (!provider || provider.destroyed || !provider.mediaSource) return false;
  if (provider.mediaSource.readyState === 'ended') {
    provider.vodEndOfStreamPending = false;
    provider._vodEndOfStreamRetryAttempt = 0;
    return false;
  }
  if (provider.mediaSource.readyState !== 'open') return false;
  sourceBuffers = (sourceBuffers || []).filter(Boolean);
  if (sourceBuffers.some(vodSourceBufferBusy)) {
    scheduleVodEndOfStream(provider, sourceBuffers, 0);
    return false;
  }
  try {
    provider.mediaSource.endOfStream();
    provider.vodEndOfStreamPending = false;
    provider._vodEndOfStreamRetryAttempt = 0;
    if (provider._vodEndOfStreamRetryTimer) clearTimeout(provider._vodEndOfStreamRetryTimer);
    provider._vodEndOfStreamRetryTimer = 0;
    provider.vodEndOfStreamCount = (provider.vodEndOfStreamCount || 0) + 1;
    provider.vodEndOfStreamRefillPending = false;
    provider.vodFinalDuration = providerPlayableEnd(provider);
    // A terminal all-gap playlist has a valid empty presentation but can
    // never append media. Resolve startup once MSE has accepted its end so
    // callers can observe the ended state instead of timing out.
    if (!provider.startupBufferComplete && provider.vodFinalDuration <= 0) {
      markStartupBufferReady(provider);
    }
    return true;
  } catch (e) {
    provider.vodEndOfStreamRetryCount = (provider.vodEndOfStreamRetryCount || 0) + 1;
    provider._vodEndOfStreamRetryAttempt = (provider._vodEndOfStreamRetryAttempt || 0) + 1;
    scheduleVodEndOfStream(
      provider,
      sourceBuffers,
      Math.min(1000, 50 * Math.pow(2, Math.min(4, provider._vodEndOfStreamRetryAttempt - 1)))
    );
    return false;
  }
}

function clearVodEndOfStreamState(provider) {
  if (!provider) return;
  provider.vodEndOfStreamPending = false;
  provider.vodEndOfStreamRefillPending = false;
  provider._vodEndOfStreamScheduled = false;
  provider._vodEndOfStreamRetryAttempt = 0;
  if (provider._vodEndOfStreamRetryTimer) clearTimeout(provider._vodEndOfStreamRetryTimer);
  provider._vodEndOfStreamRetryTimer = 0;
}

function bufferedContains(ranges, time) {
  if (!ranges || !isFinite(time)) return false;
  try {
    for (var i = 0; i < ranges.length; i++) {
      if (time >= ranges.start(i) - 0.05 && time <= ranges.end(i) - 0.05) return true;
    }
  } catch (e) {}
  return false;
}

function segmentBuffered(video, seg) {
  if (!video || !video.buffered || !seg || !isFinite(seg.start) || !isFinite(seg.end)) return false;
  var probe = Math.max(seg.start, seg.end - 0.1);
  return bufferedContains(video.buffered, probe);
}

function playableRangeAround(video) {
  var buf = video.buffered;
  var ct = video.currentTime || 0;
  for (var i = 0; i < buf.length; i++) {
    if (ct >= buf.start(i) - 0.5 && ct <= buf.end(i) + 0.05) {
      return { start: buf.start(i), end: buf.end(i) };
    }
  }
  return null;
}

function nextBufferedGap(video) {
  var buf = video.buffered;
  var ct = video.currentTime || 0;
  for (var i = 0; i < buf.length; i++) {
    var start = buf.start(i);
    var end = buf.end(i);
    if (ct >= start - 0.05 && ct <= end) return null;
    if (start > ct) {
      return { start: start, size: start - ct };
    }
  }
  return null;
}

function bufferedRangeStartAtOrAfter(video, time) {
  if (!video || !video.buffered) return null;
  for (var i = 0; i < video.buffered.length; i++) {
    var start = video.buffered.start(i);
    var end = video.buffered.end(i);
    if (end < time - 0.05) continue;
    if (start <= time + 0.1) return Math.max(start, time);
    return start;
  }
  return null;
}

function hlsDeclaredTrackGapAtPlayhead(segments, currentTime) {
  if (!segments || !segments.length) return null;
  var gapStart = 0;
  var gapEnd = 0;
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    if (!seg.gap || currentTime < seg.start - 0.15 || currentTime >= seg.end) continue;
    gapStart = seg.start;
    gapEnd = seg.end;
    for (var j = i + 1; j < segments.length; j++) {
      if (!segments[j].gap || segments[j].start > gapEnd + 0.05) break;
      gapEnd = Math.max(gapEnd, segments[j].end);
    }
    break;
  }
  if (gapEnd <= gapStart) return null;
  return { start: gapStart, end: gapEnd };
}

function hlsDeclaredGapAtPlayhead(provider) {
  var currentTime = provider && provider.video ? (provider.video.currentTime || 0) : 0;
  if (!provider) return null;
  var tracks = [];
  if (!provider.suppressedVideoGapTrack && provider.segments && provider.segments.length) {
    tracks.push({ kind: 'video', segments: provider.segments, buffered: provider.sb ? provider.sb.buffered : provider.video.buffered });
  }
  if (provider.activeAudio && provider.audioSb) {
    tracks.push({ kind: 'audio', segments: provider.audioSegments, buffered: provider.audioSb.buffered });
  }
  var declared = [];
  for (var i = 0; i < tracks.length; i++) {
    var gap = hlsDeclaredTrackGapAtPlayhead(tracks[i].segments, currentTime);
    if (gap) declared.push({ kind: tracks[i].kind, start: gap.start, end: gap.end });
  }
  if (!declared.length) return null;
  var gapStart = declared[0].start;
  var gapEnd = declared[0].end;
  for (var j = 1; j < declared.length; j++) {
    gapStart = Math.min(gapStart, declared[j].start);
    gapEnd = Math.max(gapEnd, declared[j].end);
  }
  var bufferedStart = bufferedRangeStartAtOrAfter(provider.video, gapEnd);
  if (bufferedStart == null || bufferedStart > gapEnd + 0.25) return null;
  for (var k = 0; k < tracks.length; k++) {
    var trackStart = bufferedRangeStartAtOrAfter({ buffered: tracks[k].buffered }, bufferedStart);
    if (trackStart == null || trackStart > bufferedStart + 0.25) return null;
  }
  return {
    target: bufferedStart + 0.01,
    size: gapEnd - gapStart,
    track: declared.map(function (item) { return item.kind; }).join('+')
  };
}

function bufferedGapAtPlayhead(video) {
  if (!video || !video.buffered || video.buffered.length < 2) return null;
  var currentTime = video.currentTime || 0;
  for (var i = 0; i < video.buffered.length - 1; i++) {
    var end = video.buffered.end(i);
    var nextStart = video.buffered.start(i + 1);
    if (currentTime >= video.buffered.start(i) - 0.05 && currentTime >= end - 0.15 && currentTime < nextStart) {
      return { start: end, end: nextStart };
    }
  }
  return null;
}

function representationDeclaresTimelineGap(rep, gap) {
  var segments = rep && (rep.segments || rep.templateSegments);
  if (!segments || !segments.length || !gap) return false;
  var before = false;
  var after = false;
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    if (seg.end <= gap.start + 0.15) before = true;
    if (seg.start >= gap.end - 0.15) after = true;
    if (seg.start < gap.end - 0.15 && seg.end > gap.start + 0.15) return false;
  }
  return before && after;
}

function dashDeclaredGapAtPlayhead(provider) {
  var gap = bufferedGapAtPlayhead(provider && provider.video);
  if (!gap) return null;
  if (!representationDeclaresTimelineGap(provider.activeVideo, gap)) return null;
  if (provider.audio && !representationDeclaresTimelineGap(provider.audio, gap)) return null;
  return { target: gap.end + 0.01, size: gap.end - gap.start };
}

function jumpDeclaredManifestGap(provider, type) {
  if (!provider || provider.destroyed || !provider.video || provider.video.seeking) return false;
  var gap = type === 'hls' ? hlsDeclaredGapAtPlayhead(provider) : dashDeclaredGapAtPlayhead(provider);
  if (!gap || gap.size <= 0) return false;
  try {
    assignInternalMediaTime(provider, gap.target);
    provider.manifestGapJumpCount = (provider.manifestGapJumpCount || 0) + 1;
    provider.lastManifestGapSize = gap.size;
    provider.lastManifestGapTrack = gap.track || type;
    provider.lastError = 'manifest-gap-jump';
    if (provider.host) {
      provider.host.recordTelemetry('gap-jump', {
        lastGapSize: gap.size,
        manifestGap: true
      });
    }
    return true;
  } catch (e) {
    return false;
  }
}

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

function isSegmentBusyOrDone(seg) {
  return seg.appended || seg.state === 'fetching' || seg.state === 'fetched' || seg.state === 'appending' || seg.state === 'appended';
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

function segmentKey(seg) {
  var range = seg.range ? ':' + seg.range.start + '-' + seg.range.end : '';
  var hlsSeq = seg.mediaSequence != null ? ':ms' + seg.mediaSequence + ':ds' + (seg.discontinuitySequence || 0) : '';
  var hlsPart = seg.partIndex != null ? ':part' + seg.partIndex : (seg._hlsPreloadHint ? ':preload' : '');
  var hlsMap = seg._hlsInitSegment ? ':map=' + hlsInitSegmentKey(seg._hlsInitSegment) : '';
  return (seg.url || String(seg.start)) + range + hlsSeq + hlsPart + hlsMap;
}

function hlsInitSegmentKey(initSegment) {
  if (!initSegment) return '';
  var range = initSegment.range
    ? ':' + initSegment.range.start + '-' + initSegment.range.end
    : '';
  var encryption = '';
  if (initSegment.key) {
    var iv = initSegment.key.iv;
    var ivHex = '';
    if (iv && typeof iv.length === 'number') {
      for (var i = 0; i < iv.length; i++) ivHex += ('0' + Number(iv[i]).toString(16)).slice(-2);
    }
    encryption = ':key=' + String(initSegment.key.uri || '') + ':iv=' + ivHex;
  }
  return String(initSegment.url || '') + range + encryption;
}

export {
  allSegmentsDeclaredGap,
  applyLivePlaybackRatePolicy,
  applyProviderPresentationState,
  bufferedContains,
  bufferedVodTailCoversSegment,
  clearVodEndOfStreamState,
  endedVodSchedulerIsIdle,
  fetchedSegments,
  finalizeVodEndOfStream,
  hlsInitSegmentKey,
  invalidateHlsAppendTransactions,
  isSegmentBusyOrDone,
  jumpDeclaredManifestGap,
  markSegmentsCoveredByBuffer,
  markSegmentsForTime,
  markSegmentsUnappended,
  nextBufferedGap,
  nextFetchedSegmentForAppend,
  pendingSegments,
  playableRangeAround,
  playableSegmentEnd,
  prepareSegmentsForRefill,
  prepareVodStreamRefill,
  reconcileDashSegmentLedgers,
  reconcileHlsSegmentLedgers,
  resetActiveSegmentRequests,
  segmentKey,
  segmentPriority,
  segmentStateAtTime,
  segmentsAppendedThroughEnd,
  sourceBufferCoversPlayableEnd,
  waitForVodSourceBufferQueue,
};
