import {
  FRAME_DROP_MIN_COUNT,
  FRAME_DROP_RATIO_THRESHOLD,
  FRAME_SAMPLE_INTERVAL_MS,
  STARTUP_BUFFER_GOAL,
} from './config.js';
import { bufferedRangeStartAtOrAfter, getBufferAhead } from './media-source.js';
import { clamp } from './utils.js';

function applyLivePlaybackRatePolicy(provider) {
  if (!provider || !provider.live || !provider.atLiveEdge || !provider.engine) return false;
  var player = provider.engine._player;
  if (!player || !player.getPlaybackRate) return false;
  var streaming = player.config && player.config.streaming ? player.config.streaming : {};
  if (streaming.resetCatchupRateAtLiveEdge === false || player.getPlaybackRate() <= 1.01) return false;
  if (player.cancelTrickPlay) player.cancelTrickPlay();
  else if (player.setPlaybackRate) player.setPlaybackRate(1);
  else return false;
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

function pendingLoadStartTime(provider) {
  if (!provider || !provider.engine) return null;
  var pending = provider.engine._pendingLoadStartTime;
  if (pending == null) return null;
  var target = Number(pending);
  if (!isFinite(target) || target < 0) return null;
  var range = provider.seekRange ? provider.seekRange() : null;
  if (range && isFinite(range.start) && isFinite(range.end) && range.end >= range.start) {
    target = clamp(target, range.start, range.end);
  }
  return target;
}

function assignInternalMediaTime(provider, target) {
  if (!provider || !provider.video || !isFinite(Number(target))) return false;
  var normalizedTarget = Number(target);
  provider._internalMediaSeekTarget = normalizedTarget;
  provider._internalMediaSeekExpiresAt = performance.now() + 2000;
  try {
    provider.video.currentTime = normalizedTarget;
    return true;
  } catch (e) {
    provider._internalMediaSeekTarget = null;
    provider._internalMediaSeekExpiresAt = 0;
    return false;
  }
}

function isInternalMediaSeek(provider) {
  if (!provider || provider._internalMediaSeekTarget == null || !isFinite(provider._internalMediaSeekTarget)) return false;
  if (performance.now() > (provider._internalMediaSeekExpiresAt || 0)) {
    provider._internalMediaSeekTarget = null;
    provider._internalMediaSeekExpiresAt = 0;
    return false;
  }
  return Math.abs((provider.video.currentTime || 0) - provider._internalMediaSeekTarget) <= 0.5;
}

function applyPendingLoadStartTime(provider) {
  var target = pendingLoadStartTime(provider);
  if (target == null || !provider.video) return Promise.resolve();
  var video = provider.video;
  return new Promise(function (resolve) {
    var settled = false;
    var timeout = 0;
    var retryTimer = 0;
    provider._applyingInitialStart = true;
    function cleanup() {
      video.removeEventListener('loadedmetadata', attempt);
      video.removeEventListener('durationchange', attempt);
      video.removeEventListener('loadeddata', attempt);
      video.removeEventListener('progress', attempt);
      if (timeout) clearTimeout(timeout);
      if (retryTimer) clearInterval(retryTimer);
      provider._applyingInitialStart = false;
    }
    function finish() {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }
    function attempt() {
      if (settled || provider.destroyed) return finish();
      target = pendingLoadStartTime(provider);
      if (target == null) return finish();
      assignInternalMediaTime(provider, target);
      if (Math.abs((video.currentTime || 0) - target) <= 0.05) finish();
    }
    video.addEventListener('loadedmetadata', attempt);
    video.addEventListener('durationchange', attempt);
    video.addEventListener('loadeddata', attempt);
    video.addEventListener('progress', attempt);
    attempt();
    if (!settled) {
      retryTimer = setInterval(attempt, 25);
      timeout = setTimeout(function () {
        attempt();
        finish();
      }, 2000);
    }
  });
}

function startupReadinessTarget(provider) {
  if (!provider) return 0;
  var target;
  if (provider.seekBufferPending && isFinite(Number(provider.lastSeekTarget))) {
    target = Number(provider.lastSeekTarget);
  } else if (!provider.startupBufferComplete) {
    var pending = pendingLoadStartTime(provider);
    if (pending != null) target = pending;
    else if (provider.startupLiveTarget != null && isFinite(Number(provider.startupLiveTarget))) {
      target = Number(provider.startupLiveTarget);
    }
  }
  if (!isFinite(target)) target = Number(provider.video && provider.video.currentTime) || 0;
  if (provider.live) {
    var liveRange = provider._effectiveLiveWindow
      ? provider._effectiveLiveWindow()
      : provider.liveWindow;
    if (liveRange && isFinite(Number(liveRange.start)) && isFinite(Number(liveRange.end))) {
      // A cold load can outlive several manifest refreshes. Once the
      // original live-edge target expires, all scheduling already uses the
      // current window; readiness must check that same playable timestamp
      // or startup can remain pending forever on an obsolete range.
      target = clamp(target, Number(liveRange.start), Number(liveRange.end));
    }
  }
  return target;
}

function representationPlayableAhead(rep, target) {
  if (!rep || !rep.segments || !rep.segments.length) return null;
  var cursor = Number(target) || 0;
  var found = false;
  for (var i = 0; i < rep.segments.length; i++) {
    var segment = rep.segments[i];
    if (!segment || segment.state === 'expired' || segment.end <= cursor - 0.5) continue;
    if (segment.gap || segment.start > cursor + 0.5) break;
    found = true;
    cursor = Math.max(cursor, Number(segment.end) || cursor);
  }
  return found ? Math.max(0, cursor - target) : null;
}

function startupMediaAvailability(provider, target) {
  if (!provider) return null;
  var reps = [];
  if (provider.activeVideo) {
    reps.push(provider.activeVideo);
    if (provider.audio && provider.audioSb) reps.push(provider.audio);
  } else if (provider.audioOnly && provider.audio && provider.audioSb) {
    reps.push(provider.audio);
  } else if (provider.segments) {
    reps.push(provider);
    if (provider.activeAudio && provider.audioSb && !provider.suppressedAudioGapTrack) {
      reps.push(provider.activeAudio);
    }
  }
  if (!reps.length) return null;
  var available = Infinity;
  for (var i = 0; i < reps.length; i++) {
    var trackAvailable = representationPlayableAhead(reps[i], target);
    if (trackAvailable == null) continue;
    available = Math.min(available, trackAvailable);
  }
  return available === Infinity ? null : Math.max(0, available);
}

function startupBufferRequirement(provider, goal) {
  var bufferGoal = provider && provider._bufferAheadGoal ? provider._bufferAheadGoal() : goal;
  var required = Math.max(0, Math.min(Number(goal) || 0, Number(bufferGoal) || 0));
  if (!provider) return required;
  if (provider.live) {
    var liveRange = provider._effectiveLiveWindow
      ? provider._effectiveLiveWindow()
      : provider.liveWindow;
    if (!liveRange || !isFinite(liveRange.start) || !isFinite(liveRange.end)) return required;
    var liveTarget = startupReadinessTarget(provider);
    if (!isFinite(liveTarget)) liveTarget = liveRange.start;
    liveTarget = Math.max(liveRange.start, liveTarget);
    var liveAvailable = Math.max(0, liveRange.end - liveTarget);
    var liveMediaAvailable = startupMediaAvailability(provider, liveTarget);
    if (liveMediaAvailable != null) required = Math.min(required, liveMediaAvailable);
    return liveAvailable > 0 ? Math.min(required, liveAvailable) : required;
  }
  var duration = 0;
  var durationCandidates = [
    provider.vodFinalDuration,
    provider.videoDuration,
    provider.duration,
    provider.video && provider.video.duration
  ];
  for (var i = 0; i < durationCandidates.length; i++) {
    var candidate = Number(durationCandidates[i]);
    if (isFinite(candidate) && candidate > 0) {
      duration = candidate;
      break;
    }
  }
  if (!duration) return required;
  var target = startupReadinessTarget(provider);
  if (!isFinite(target)) target = 0;
  var mediaAvailable = startupMediaAvailability(provider, target);
  if (mediaAvailable != null) required = Math.min(required, mediaAvailable);
  return Math.max(0, Math.min(required, Math.max(0, duration - target)));
}

function startupAbrUpgradeAllowed(provider) {
  if (!provider) return true;
  // A load resolves before the page asks the media element to play.
  // Do not spend bandwidth replacing the conservative startup rendition
  // while playback is still paused; the first playing tick can promote it.
  if (
    provider.video
    && provider.video.paused
    && provider.name === 'native-dash'
    && provider.engine
    && provider.engine._startupTransaction
  ) return false;
  if (provider.startupBufferComplete || !provider.live) return true;
  var goal = provider._startupBufferGoal
    ? Math.max(0, Number(provider._startupBufferGoal()) || 0)
    : STARTUP_BUFFER_GOAL;
  return startupBufferRequirement(provider, goal) + 0.05 >= goal;
}

function markStartupBufferReady(provider) {
  if (!provider || provider.destroyed || provider.startupBufferComplete) return false;
  provider.startupBufferComplete = true;
  provider.startupBufferMs = provider.startupBufferStartedAt
    ? performance.now() - provider.startupBufferStartedAt
    : 0;
  provider.startupBufferReadyAt = performance.now();
  if (provider.engine && provider.engine._telemetry) {
    provider.engine._telemetry.record('startup-buffer-ready', { startupBufferMs: provider.startupBufferMs });
  }
  if (provider.engine && provider.engine._markStartupReady) {
    return provider.engine._markStartupReady(provider, provider.loadGeneration);
  }
  if (provider.engine && provider.engine._setState) provider.engine._setState('ready');
  return true;
}

function seekToStartTime(engine) {
  // The live-edge action clears the pending value while load is in flight.
  // Do not reapply the original function argument after that user action.
  if (engine._pendingLoadStartTime == null) return Promise.resolve();
  var target = Number(engine._pendingLoadStartTime);
  if (!isFinite(target) || target < 0) return Promise.resolve();
  try {
    var range = engine._player && engine._player.seekRange ? engine._player.seekRange() : mediaSeekRange(engine.video);
    if (range && range.end >= range.start) {
      target = clamp(target, range.start, range.end);
    }
    if (!engine._provider || !assignInternalMediaTime(engine._provider, target)) {
      engine.video.currentTime = target;
    }
  } catch (e) {}
  return Promise.resolve();
}

function mediaSeekRange(video) {
  if (!video) return { start: 0, end: 0 };
  var duration = Number(video.duration);
  if (isFinite(duration) && duration > 0) return { start: 0, end: duration };
  try {
    if (video.seekable && video.seekable.length) {
      return {
        start: video.seekable.start(0),
        end: video.seekable.end(video.seekable.length - 1)
      };
    }
  } catch (e) {}
  return { start: 0, end: 0 };
}

function seekOperationMatches(provider, target) {
  if (!provider || !(provider.activeSeekGeneration > 0)) return false;
  if (!provider.seekBufferPending && !provider.seekInteractionPending) return false;
  return Math.abs((Number(provider.lastSeekTarget) || 0) - target) <= 0.05;
}

function beginSeekOperation(provider, target) {
  target = Number(target);
  if (!isFinite(target)) target = provider && provider.video ? Number(provider.video.currentTime) || 0 : 0;
  if (!seekOperationMatches(provider, target)) {
    provider.seekGeneration = (provider.seekGeneration || 0) + 1;
    provider.activeSeekGeneration = provider.seekGeneration;
    provider.seekBufferPending = true;
    provider.seekInteractionPending = true;
    provider.lastSeekStartedAt = performance.now();
  } else {
    provider.seekInteractionPending = true;
    if (!provider.lastSeekStartedAt) provider.lastSeekStartedAt = performance.now();
  }
  provider.lastSeekTarget = target;
  if (provider.engine && provider.engine._setState) provider.engine._setState('seeking');
  return { target: target, generation: provider.activeSeekGeneration };
}

function activeSeekGeneration(provider) {
  if (provider.activeSeekGeneration > 0) return provider.activeSeekGeneration;
  provider.seekGeneration = (provider.seekGeneration || 0) + 1;
  provider.activeSeekGeneration = provider.seekGeneration;
  return provider.activeSeekGeneration;
}

function finalizeSeekOperation(provider, generation) {
  if (!provider || generation !== provider.activeSeekGeneration) return false;
  if (provider.seekBufferPending || provider.seekInteractionPending) return false;
  provider.completedSeekGeneration = generation;
  if (
    !provider.destroyed
    && provider.engine
    && provider.engine._setState
    && !provider.engine._serverDown
    && provider.engine._state !== 'error'
    && provider.engine._state !== 'destroyed'
  ) {
    provider.engine._setState('ready');
  }
  return true;
}

function completeSeekBuffer(provider, generation, buffered) {
  if (!provider) return false;
  generation = generation || activeSeekGeneration(provider);
  if (
    provider.destroyed
    || generation !== provider.activeSeekGeneration
    || !provider.seekBufferPending
  ) return false;
  provider.seekBufferPending = false;
  provider.seekBufferReadyCount = (provider.seekBufferReadyCount || 0) + 1;
  if (buffered) provider.bufferedSeekCount = (provider.bufferedSeekCount || 0) + 1;
  if (provider.engine && provider.engine._telemetry) {
    provider.engine._telemetry.record('seek-buffer-ready', buffered ? { buffered: true } : undefined);
  }
  finalizeSeekOperation(provider, generation);
  return true;
}

function finishSeekInteraction(provider, generation) {
  if (!provider) return false;
  generation = generation || provider.activeSeekGeneration;
  if (!(generation > 0) || generation !== provider.activeSeekGeneration) return false;
  if (provider.lastSeekStartedAt) provider.lastSeekMs = performance.now() - provider.lastSeekStartedAt;
  provider.lastSeekStartedAt = 0;
  provider.seekInteractionPending = false;
  finalizeSeekOperation(provider, generation);
  return true;
}

function invalidateSeekOperation(provider) {
  if (!provider) return 0;
  provider.seekGeneration = (provider.seekGeneration || 0) + 1;
  provider.activeSeekGeneration = 0;
  provider.seekBufferPending = false;
  provider.seekInteractionPending = false;
  provider.lastSeekStartedAt = 0;
  return provider.seekGeneration;
}

function cancelSeekOperation(provider) {
  invalidateSeekOperation(provider);
  if (
    !provider.destroyed
    && provider.engine
    && provider.engine._setState
    && !provider.engine._serverDown
    && provider.engine._state !== 'error'
    && provider.engine._state !== 'destroyed'
  ) {
    provider.engine._setState('ready');
  }
}

function resetProviderStallRecovery(provider, recoveryReason) {
  if (!provider) return;
  provider.stallReports = 0;
  provider.stallRecoveryStage = 0;
  clearTimeout(provider.stallRecoveryVerificationTimer);
  provider.stallRecoveryVerificationTimer = 0;
  provider.stallRecoveryVerificationAt = 0;
  if (recoveryReason && provider.nativeRecoveryReasons) {
    delete provider.nativeRecoveryReasons[recoveryReason];
  }
}

function scheduleStallRecoveryVerification(provider, minimumStage, delayMs, confirmedNoProgress) {
  minimumStage = minimumStage == null ? 2 : minimumStage;
  delayMs = delayMs == null ? 1000 : delayMs;
  clearTimeout(provider.stallRecoveryVerificationTimer);
  provider.stallRecoveryVerificationAt = performance.now() + Math.max(0, delayMs);
  provider.stallRecoveryVerificationTimer = setTimeout(function () {
    provider.stallRecoveryVerificationTimer = 0;
    provider.stallRecoveryVerificationAt = 0;
    if (
      provider.destroyed
      || provider.stallRecoveryStage < minimumStage
      || provider.video.paused
      || provider.video.seeking
      || (!confirmedNoProgress && getBufferAhead(provider.video) >= 0.5)
    ) return;
    provider.reportStall(confirmedNoProgress ? { confirmedNoProgress: true } : undefined);
  }, delayMs);
}

function sampleFramePressure(provider, now) {
  var abr = provider && provider.engine && provider.engine._player
    ? provider.engine._player.config.abr || {}
    : {};
  if (abr.capLevelOnFPSDrop === false || !provider.video || !provider.video.getVideoPlaybackQuality) return false;
  now = isFinite(now) ? now : performance.now();
  var quality;
  try { quality = provider.video.getVideoPlaybackQuality(); } catch (e) { return false; }
  if (!quality) return false;
  var dropped = Number(quality.droppedVideoFrames) || 0;
  var total = Number(quality.totalVideoFrames) || 0;
  if (!provider.lastFrameSampleAt) {
    provider.lastFrameSampleAt = now;
    provider.lastDroppedFrames = dropped;
    provider.lastTotalFrames = total;
    return false;
  }
  if (now - provider.lastFrameSampleAt < FRAME_SAMPLE_INTERVAL_MS) return false;
  var droppedDelta = Math.max(0, dropped - (provider.lastDroppedFrames || 0));
  var totalDelta = Math.max(0, total - (provider.lastTotalFrames || 0));
  provider.lastFrameSampleAt = now;
  provider.lastDroppedFrames = dropped;
  provider.lastTotalFrames = total;
  provider.lastFrameDropRatio = totalDelta ? droppedDelta / totalDelta : 0;
  return totalDelta >= 24
    && droppedDelta >= FRAME_DROP_MIN_COUNT
    && provider.lastFrameDropRatio >= FRAME_DROP_RATIO_THRESHOLD;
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
    if (provider.engine && provider.engine._telemetry) {
      provider.engine._telemetry.record('gap-jump', {
        lastGapSize: gap.size,
        manifestGap: true
      });
    }
    return true;
  } catch (e) {
    return false;
  }
}

export {
  allSegmentsDeclaredGap,
  applyLivePlaybackRatePolicy,
  applyPendingLoadStartTime,
  assignInternalMediaTime,
  beginSeekOperation,
  cancelSeekOperation,
  completeSeekBuffer,
  finishSeekInteraction,
  invalidateSeekOperation,
  isInternalMediaSeek,
  jumpDeclaredManifestGap,
  markStartupBufferReady,
  mediaSeekRange,
  pendingLoadStartTime,
  playableSegmentEnd,
  resetProviderStallRecovery,
  sampleFramePressure,
  scheduleStallRecoveryVerification,
  seekOperationMatches,
  seekToStartTime,
  startupAbrUpgradeAllowed,
  startupBufferRequirement,
  startupReadinessTarget,
};
