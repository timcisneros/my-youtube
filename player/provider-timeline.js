// Shared startup and seek operations, timeline events, and stall progression.

import { clamp } from './media-utils.js';
import { AbrController, STARTUP_BUFFER_GOAL } from './playback-config.js';

function addTimelineRegions(provider, regions) {
  if (!provider.timelineRegions) provider.timelineRegions = [];
  if (!provider.timelineRegionKeys) provider.timelineRegionKeys = {};
  regions = regions || [];
  for (var i = 0; i < regions.length; i++) {
    var region = normalizeTimelineRegion(regions[i]);
    if (!region) continue;
    var key = timelineRegionKey(region);
    if (provider.timelineRegionKeys[key]) continue;
    provider.timelineRegionKeys[key] = true;
    provider.timelineRegions.push(region);
    provider.lastTimelineRegion = region;
    provider.host?.emitPlayerEvent('timelineregionadded', region);
  }
}

function normalizeTimelineRegion(region) {
  if (!region) return null;
  var start = Number(region.startTime);
  if (!isFinite(start)) start = 0;
  var end = Number(region.endTime);
  if (!isFinite(end) || end < start) end = start;
  return {
    id: region.id || '',
    schemeIdUri: region.schemeIdUri || '',
    value: region.value || '',
    startTime: start,
    endTime: end,
    eventElement: region.eventElement || '',
    customAttributes: region.customAttributes || {},
    source: region.source || ''
  };
}

function timelineRegionKey(region) {
  return [region.source, region.schemeIdUri, region.value, region.id, region.startTime, region.endTime].join('|');
}

function hlsProgramDateOrigin(segments) {
  for (var i = 0; i < segments.length; i++) {
    if (isFinite(segments[i].programDateTimeMs)) return { ms: segments[i].programDateTimeMs, time: segments[i].start || 0 };
  }
  return null;
}

function manifestStartTimeFor(startInfo, range, duration) {
  if (!startInfo || !range) return null;
  var offset = Number(startInfo.timeOffset);
  if (!isFinite(offset)) return null;
  var start = offset >= 0 ? range.start + offset : range.end + offset;
  if (!isFinite(start) && isFinite(duration)) start = offset >= 0 ? offset : duration + offset;
  if (!isFinite(start)) return null;
  return clamp(start, range.start || 0, range.end || Math.max(0, duration || 0));
}

function hlsInitialPlaybackTime(provider) {
  if (!provider) return null;
  var target = null;
  if (provider.live && provider.liveWindow) {
    target = provider._defaultLiveStartTime();
    provider.startupLiveTarget = target;
  }
  if (provider.host && provider.host.pendingStartTime != null) return target;
  if (provider.manifestStartTime == null || !isFinite(provider.manifestStartTime)) return target;
  // EXT-X-START is useful for VOD and may request an even fresher live
  // position, but it must never rewind a live startup behind the provider's
  // latency-aware safe edge.
  target = isFinite(target)
    ? Math.max(target, provider.manifestStartTime)
    : provider.manifestStartTime;
  if (provider.live) provider.startupLiveTarget = target;
  return target;
}

function pendingLoadStartTime(provider) {
  if (!provider || !provider.host) return null;
  var pending = provider.host.pendingStartTime;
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

function startupBufferRequirement(provider, goal, bufferedAhead) {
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
  // Use the actual overlapping, playable range and its delivery time. A
  // short first segment suffices when both tracks arrived at twice playback
  // speed. Keep fetching toward the normal goal while the decoder starts.
  if (!provider.startupBufferComplete && !provider.seekBufferPending
      && goal === STARTUP_BUFFER_GOAL && provider.startupBufferStartedAt > 0
      && !provider.mediaFetchRetryCount && !provider.host?.background) {
    var network = window.navigator.connection;
    var constrained = network && (network.saveData || /^(slow-2g|2g|3g)$/.test(network.effectiveType));
    var elapsed = (performance.now() - provider.startupBufferStartedAt) / 1000;
    var rate = Math.max(1, Number(provider.video?.playbackRate) || 1);
    if (!constrained && elapsed >= 0 && bufferedAhead >= rate * Math.max(1, 2 * elapsed)) {
      required = Math.min(required, rate);
    }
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
    && provider.host
    && provider.host.startupPending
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
  if (provider.host) {
    provider.host.recordTelemetry('startup-buffer-ready', { startupBufferMs: provider.startupBufferMs });
  }
  return provider.host ? provider.host.markStartupReady(provider, provider.loadGeneration) : true;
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
  provider.host?.setState('seeking');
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
    && provider.host
    && !provider.host.serverDown
    && provider.host.state !== 'error'
    && provider.host.state !== 'destroyed'
  ) {
    provider.host.setState('ready');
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
  if (provider.host) {
    provider.host.recordTelemetry('seek-buffer-ready', buffered ? { buffered: true } : undefined);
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
    && provider.host
    && !provider.host.serverDown
    && provider.host.state !== 'error'
    && provider.host.state !== 'destroyed'
  ) {
    provider.host.setState('ready');
  }
}

function clearMediaElement(video) {
  if (!video) return;
  try { video.pause(); } catch (e) {}
  try { video.removeAttribute('src'); } catch (e) {}
  try { video.load(); } catch (e) {}
}

function getBufferedInfoFor(video, audioSb, videoSb) {
  var total = bufferedRanges(video && video.buffered);
  var audio = audioSb ? bufferedRanges(audioSb.buffered) : total.slice();
  var videoRanges = videoSb ? bufferedRanges(videoSb.buffered) : total.slice();
  return {
    total: total,
    audio: audio,
    video: videoRanges,
    text: []
  };
}

function bufferedRanges(timeRanges) {
  var ranges = [];
  if (!timeRanges) return ranges;
  try {
    for (var i = 0; i < timeRanges.length; i++) {
      var start = timeRanges.start(i);
      var end = timeRanges.end(i);
      if (!isFinite(start) || !isFinite(end) || end <= start) continue;
      ranges.push({ start: start, end: end });
    }
  } catch (e) {}
  ranges.sort(function (a, b) { return a.start - b.start; });
  return mergeBufferedRanges(ranges);
}

function mergeBufferedRanges(ranges) {
  var merged = [];
  for (var i = 0; i < ranges.length; i++) {
    var range = ranges[i];
    var last = merged[merged.length - 1];
    if (last && range.start <= last.end + 0.05) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

function summarizeBufferedInfo(info) {
  var ranges = info && info.total ? info.total : [];
  if (!ranges.length) return { count: 0, start: 0, end: 0 };
  return {
    count: ranges.length,
    start: ranges[0].start,
    end: ranges[ranges.length - 1].end
  };
}

function getBufferAheadAt(video, currentTime, startTolerance) {
  if (!video || !video.buffered) return 0;
  var buf = video.buffered;
  var ct = Number(currentTime) || 0;
  var tolerance = startTolerance == null ? 0.5 : Math.max(0, Number(startTolerance) || 0);
  for (var i = 0; i < buf.length; i++) {
    if (ct >= buf.start(i) - tolerance && ct <= buf.end(i)) return Math.max(0, buf.end(i) - ct);
  }
  return 0;
}

function getBufferAhead(video) {
  return getBufferAheadAt(video, video ? video.currentTime : 0, 0.5);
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

function automaticAbrSwitchHasRunway(provider) {
  // Do not replace the first viable VOD track on a speculative bandwidth
  // estimate. A retry or a stalled initial segment can still downgrade.
  if (!provider.live && !provider.mediaFetchRetryCount && provider.startupBufferStartedAt > 0) {
    if (!provider.startupBufferComplete && performance.now() - provider.startupBufferStartedAt < 2000) return false;
    if (provider.host?.waitingForFirstFrame && provider.startupBufferReadyAt
        && performance.now() - provider.startupBufferReadyAt < 1500) return false;
  }
  return AbrController.automaticSwitchHasRunway(provider);
}
var abrUpgradeIsSafe = AbrController.upgradeIsSafe;

export {
  abrUpgradeIsSafe,
  addTimelineRegions,
  applyPendingLoadStartTime,
  assignInternalMediaTime,
  automaticAbrSwitchHasRunway,
  beginSeekOperation,
  bufferedRanges,
  cancelSeekOperation,
  clearMediaElement,
  completeSeekBuffer,
  finishSeekInteraction,
  getBufferAhead,
  getBufferAheadAt,
  getBufferedInfoFor,
  hlsInitialPlaybackTime,
  hlsProgramDateOrigin,
  invalidateSeekOperation,
  isInternalMediaSeek,
  manifestStartTimeFor,
  markStartupBufferReady,
  mediaSeekRange,
  pendingLoadStartTime,
  resetProviderStallRecovery,
  scheduleStallRecoveryVerification,
  seekOperationMatches,
  startupAbrUpgradeAllowed,
  startupBufferRequirement,
  startupReadinessTarget,
  summarizeBufferedInfo,
};
