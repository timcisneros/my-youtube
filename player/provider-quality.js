// Adaptive rendition selection and buffered video quality tracking.

import {
  mergeVideoQualityRanges,
  replaceBufferedVideoQualityRange,
  sameVideoQuality,
} from './buffered-quality.js';
import { abortError, isRenderableTextMime } from './media-utils.js';
import {
  AbrController,
  FRAME_DROP_MIN_COUNT,
  FRAME_DROP_RATIO_THRESHOLD,
  FRAME_SAMPLE_INTERVAL_MS,
  STARTUP_BUFFER_GOAL,
} from './playback-config.js';
import {
  bufferedContains,
  invalidateHlsAppendTransactions,
  prepareVodStreamRefill,
  reconcileDashSegmentLedgers,
  reconcileHlsSegmentLedgers,
} from './provider-buffering.js';
import {
  completeSeekBuffer,
  getBufferAhead,
  getBufferAheadAt,
  mediaSeekRange,
  startupBufferRequirement,
} from './provider-timeline.js';
import { removeBufferRange } from './source-buffer.js';

function sampleFramePressure(provider, now) {
  var abr = provider && provider.host?.abrConfig || {};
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

function videoQualityDescriptor(rep) {
  if (!rep) return null;
  return {
    id: String(rep.id || rep.url || rep.baseUrl || ''),
    height: Math.max(0, Number(rep.height) || 0),
    bandwidth: Math.max(0, Number(rep.bandwidth) || 0),
    codecs: String(rep.codecs || rep.rawCodecs || '')
  };
}

function presentedVariantTrack(provider) {
  if (!provider || provider.audioOnly || provider.suppressedVideoGapTrack || !provider.video) return null;
  pruneBufferedVideoQuality(provider);
  var target = Number(provider.video.currentTime);
  if (!isFinite(target)) return null;
  var quality = null;
  var ranges = provider.videoBufferQualities || [];
  for (var i = ranges.length - 1; i >= 0; i--) {
    if (target >= ranges[i].start - 0.01 && target < ranges[i].end - 0.001) {
      quality = ranges[i].quality;
      break;
    }
  }
  if (!quality || !provider.getVariantTracks) return null;
  var tracks = provider.getVariantTracks();
  var track = tracks.find(function (item) { return String(item.id) === quality.id; });
  if (!track) {
    track = tracks.find(function (item) {
      return (Number(item.height) || 0) === quality.height
        && (Number(item.bandwidth) || 0) === quality.bandwidth;
    });
  }
  if (!track) return null;
  return Object.assign({}, track, { active: true, presented: true, selected: !!track.active });
}

function inferiorVideoQuality(actual, desired) {
  if (!actual || !desired || sameVideoQuality(actual, desired)) return false;
  if (actual.height > 0 && desired.height > 0) return actual.height < desired.height;
  if (actual.bandwidth > 0 && desired.bandwidth > 0) {
    return actual.bandwidth < desired.bandwidth * 0.95;
  }
  return false;
}

function recordAppendedVideoQuality(provider, appendTransaction, seg) {
  if (!provider || !appendTransaction || appendTransaction.kind !== 'video' || !appendTransaction.videoQuality || !seg) return;
  var range = { start: Number(seg.start), end: Number(seg.end) };
  if (!isFinite(range.start) || !isFinite(range.end) || range.end <= range.start) return;
  replaceBufferedVideoQualityRange(provider, range, appendTransaction.videoQuality);
  pruneBufferedVideoQuality(provider);
  completeVideoQualityReplacementIfReady(provider);
  queueLoopQualityUpgradeCheck(provider);
}

function queueLoopQualityUpgradeCheck(provider) {
  if (!provider || provider.loopQualityUpgradeCheckQueued) return;
  provider.loopQualityUpgradeCheckQueued = true;
  Promise.resolve().then(function () {
    provider.loopQualityUpgradeCheckQueued = false;
    maybePrepareLoopQualityUpgrade(provider);
  });
}

function bufferedRangeContaining(source, time) {
  var buffered = source && source.buffered;
  if (!buffered) return null;
  for (var i = 0; i < buffered.length; i++) {
    if (time >= buffered.start(i) - 0.01 && time < buffered.end(i) - 0.001) {
      return { start: buffered.start(i), end: buffered.end(i) };
    }
  }
  return null;
}

function pruneBufferedVideoQuality(provider) {
  if (!provider) return;
  var sourceBuffer = provider.name === 'native-dash' ? provider.videoSb : provider.sb;
  var buffered = sourceBuffer && sourceBuffer.buffered;
  if (!buffered) return;
  var ranges = provider.videoBufferQualities || [];
  var retained = [];
  for (var rangeIndex = 0; rangeIndex < ranges.length; rangeIndex++) {
    var range = ranges[rangeIndex];
    for (var bufferedIndex = 0; bufferedIndex < buffered.length; bufferedIndex++) {
      var start = Math.max(range.start, buffered.start(bufferedIndex));
      var end = Math.min(range.end, buffered.end(bufferedIndex));
      if (end > start + 0.001) retained.push({ start: start, end: end, quality: range.quality });
    }
  }
  provider.videoBufferQualities = mergeVideoQualityRanges(retained);
}

function desiredVideoRepresentation(provider) {
  return provider && (provider.activeVideo || provider.activeVariant || null);
}

function desiredVideoSegments(provider) {
  if (!provider) return [];
  var rep = desiredVideoRepresentation(provider);
  return rep && rep.segments || provider.segments || [];
}

function inferiorBufferedVideoRangeAt(provider, target, desiredQuality) {
  if (!provider || !desiredQuality) return null;
  pruneBufferedVideoQuality(provider);
  var physicalRange = bufferedRangeContaining(provider.name === 'native-dash' ? provider.videoSb : provider.sb, target)
    || bufferedRangeContaining(provider.video, target);
  if (!physicalRange) return null;
  var ranges = provider.videoBufferQualities || [];
  var found = -1;
  for (var i = 0; i < ranges.length; i++) {
    if (
      target >= ranges[i].start - 0.01
      && target < ranges[i].end - 0.001
      && inferiorVideoQuality(ranges[i].quality, desiredQuality)
    ) {
      found = i;
      break;
    }
  }
  if (found === -1) return null;
  var start = ranges[found].start;
  var end = ranges[found].end;
  for (var left = found - 1; left >= 0; left--) {
    if (ranges[left].end < start - 0.05 || !inferiorVideoQuality(ranges[left].quality, desiredQuality)) break;
    start = Math.min(start, ranges[left].start);
  }
  for (var right = found + 1; right < ranges.length; right++) {
    if (ranges[right].start > end + 0.05 || !inferiorVideoQuality(ranges[right].quality, desiredQuality)) break;
    end = Math.max(end, ranges[right].end);
  }
  var segments = desiredVideoSegments(provider);
  var alignedStart = Infinity;
  var alignedEnd = -Infinity;
  for (var segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
    var segment = segments[segmentIndex];
    if (segment.gap || segment.end <= start + 0.001 || segment.start >= end - 0.001) continue;
    alignedStart = Math.min(alignedStart, segment.start);
    alignedEnd = Math.max(alignedEnd, segment.end);
  }
  if (alignedStart !== Infinity && alignedEnd !== -Infinity) {
    start = alignedStart;
    end = alignedEnd;
  }
  start = Math.max(start, physicalRange.start);
  end = Math.min(end, physicalRange.end);
  return end > start + 0.001 ? { start: start, end: end } : null;
}

function qualityReplacementSourceBufferGuard(provider, field, sourceBuffer) {
  return function () {
    if (!provider || provider.destroyed || provider[field] !== sourceBuffer) throw abortError();
  };
}

function abandonVideoQualityReplacementForSeek(provider, target) {
  var transaction = provider && provider.qualityReplacementInFlight;
  if (!transaction) return false;
  if (target >= transaction.range.start - 0.01 && target < transaction.range.end + 0.01) return false;
  if (transaction.state === 'removing') {
    transaction.abandoned = true;
  } else {
    provider.qualityReplacementInFlight = null;
  }
  return true;
}

function flushPendingVideoQualityReplacement(provider) {
  if (!provider || provider.destroyed || provider.qualityReplacementInFlight) return false;
  var pending = provider.pendingQualityReplacement;
  provider.pendingQualityReplacement = null;
  if (pending) {
    var started = beginVideoQualityReplacement(provider, pending.target, pending.seekGeneration, pending.reason);
    if (!started && pending.seekGeneration > 0 && bufferedContains(provider.video && provider.video.buffered, pending.target)) {
      completeSeekBuffer(provider, pending.seekGeneration, true);
    }
    return started;
  }
  if (provider.pendingLoopQualityUpgrade) return maybePrepareLoopQualityUpgrade(provider);
  return false;
}

function completeVideoQualityReplacementIfReady(provider) {
  var transaction = provider && provider.qualityReplacementInFlight;
  if (!transaction || transaction.state !== 'refilling') return false;
  var targetRange = inferiorBufferedVideoRangeAt(provider, transaction.target, transaction.desiredQuality);
  if (targetRange) return false;
  var bufferedAhead = getBufferAheadAt(provider.video, transaction.target, 0.05);
  var goal = provider._seekBufferGoal ? provider._seekBufferGoal() : STARTUP_BUFFER_GOAL;
  if (bufferedAhead + 0.05 < startupBufferRequirement(provider, goal)) return false;
  provider.qualityReplacementInFlight = null;
  provider.qualityReplacementCount = (provider.qualityReplacementCount || 0) + 1;
  if (transaction.reason === 'loop-prewarm') {
    provider.loopQualityPrewarmCount = (provider.loopQualityPrewarmCount || 0) + 1;
  }
  Promise.resolve().then(function () { flushPendingVideoQualityReplacement(provider); });
  return true;
}

function beginVideoQualityReplacement(provider, target, seekGeneration, reason) {
  if (!provider || provider.destroyed) return false;
  target = Number(target);
  if (!isFinite(target)) return false;
  var desiredRep = desiredVideoRepresentation(provider);
  var desiredQuality = videoQualityDescriptor(desiredRep);
  var range = inferiorBufferedVideoRangeAt(provider, target, desiredQuality);
  if (!range) return false;
  var current = provider.qualityReplacementInFlight;
  if (current) {
    if (
      sameVideoQuality(current.desiredQuality, desiredQuality)
      && target >= current.range.start - 0.01
      && target < current.range.end + 0.01
    ) {
      if (seekGeneration > 0) current.seekGeneration = seekGeneration;
      return true;
    }
    provider.pendingQualityReplacement = {
      target: target,
      seekGeneration: seekGeneration || 0,
      reason: reason || 'seek'
    };
    return true;
  }
  if (provider.variantSwitchInFlight || provider.videoSwitchInFlight || provider.trackTransitionInFlight || provider.dashControlTransitionInFlight) {
    provider.pendingQualityReplacement = {
      target: target,
      seekGeneration: seekGeneration || 0,
      reason: reason || 'seek'
    };
    return true;
  }
  var field = provider.name === 'native-dash' ? 'videoSb' : 'sb';
  var sourceBuffer = provider[field];
  if (!sourceBuffer) return false;
  var transaction = {
    generation: (provider.qualityReplacementGeneration || 0) + 1,
    target: target,
    range: range,
    desiredRep: desiredRep,
    desiredQuality: desiredQuality,
    seekGeneration: seekGeneration || 0,
    reason: reason || 'seek',
    state: 'removing',
    sourceBuffer: sourceBuffer
  };
  provider.qualityReplacementGeneration = transaction.generation;
  provider.qualityReplacementInFlight = transaction;
  provider.lastQualityReplacementReason = transaction.reason;
  provider.pendingLoopQualityUpgrade = false;
  prepareVodStreamRefill(provider);
  if (provider.name === 'native-hls') invalidateHlsAppendTransactions(provider, 'quality-replacement');
  if (provider._abortRequests) provider._abortRequests('quality-replacement');
  var removal = removeBufferRange(
    sourceBuffer,
    range.start,
    range.end,
    qualityReplacementSourceBufferGuard(provider, field, sourceBuffer)
  );
  var removeMuxedAudio = !!(provider.name === 'native-hls' && provider.muxedTsAudio && provider.audioSb);
  var audioSourceBuffer = removeMuxedAudio ? provider.audioSb : null;
  var audioRemoval = audioSourceBuffer
    ? removeBufferRange(
      audioSourceBuffer,
      range.start,
      range.end,
      qualityReplacementSourceBufferGuard(provider, 'audioSb', audioSourceBuffer)
    )
    : Promise.resolve(null);
  Promise.all([removal, audioRemoval]).then(function (removedRanges) {
    if (provider.destroyed || provider.qualityReplacementInFlight !== transaction) return;
    var removedVideoRange = removedRanges[0] || range;
    if (provider.name === 'native-dash') {
      reconcileDashSegmentLedgers(provider, 'video', removedVideoRange, desiredRep, null, false);
    } else {
      reconcileHlsSegmentLedgers(provider, 'video', removedVideoRange, provider, null, false);
      if (audioSourceBuffer) {
        reconcileHlsSegmentLedgers(provider, 'audio', removedRanges[1] || range, provider._muxedAudioTrack, null, false);
      }
    }
    if (transaction.pendingSwitch) {
      var pendingSwitch = transaction.pendingSwitch;
      provider.qualityReplacementInFlight = null;
      Promise.resolve().then(function () {
        if (provider.destroyed) return;
        if (provider.name === 'native-dash') {
          provider._switchVideo(pendingSwitch.rep, pendingSwitch.clearBuffer, pendingSwitch.reason);
        } else {
          provider._switchVariant(pendingSwitch.rep, pendingSwitch.clearBuffer, pendingSwitch.reason);
        }
      });
      return;
    }
    if (transaction.abandoned) {
      provider.qualityReplacementInFlight = null;
      if (!flushPendingVideoQualityReplacement(provider) && provider._tick) provider._tick(true);
      return;
    }
    transaction.state = 'refilling';
    if (provider._tick) provider._tick(true);
  }).catch(function (err) {
    if (provider.qualityReplacementInFlight !== transaction) return;
    provider.qualityReplacementInFlight = null;
    provider.qualityReplacementFailureCount = (provider.qualityReplacementFailureCount || 0) + 1;
    provider.lastError = err && err.message ? err.message : 'quality-replacement-failed';
    if (transaction.pendingSwitch) {
      var pendingSwitch = transaction.pendingSwitch;
      Promise.resolve().then(function () {
        if (provider.destroyed) return;
        if (provider.name === 'native-dash') {
          provider._switchVideo(pendingSwitch.rep, pendingSwitch.clearBuffer, pendingSwitch.reason);
        } else {
          provider._switchVariant(pendingSwitch.rep, pendingSwitch.clearBuffer, pendingSwitch.reason);
        }
      });
      return;
    }
    if (bufferedContains(provider.video && provider.video.buffered, target) && seekGeneration > 0) {
      completeSeekBuffer(provider, seekGeneration, true);
    }
    flushPendingVideoQualityReplacement(provider);
  });
  return true;
}

function maybePrepareLoopQualityUpgrade(provider) {
  if (!provider || provider.destroyed || !provider.video || !provider.video.loop) {
    if (provider) provider.pendingLoopQualityUpgrade = false;
    return false;
  }
  var seekRange = provider.seekRange ? provider.seekRange() : mediaSeekRange(provider.video);
  var target = seekRange && isFinite(seekRange.start) ? seekRange.start : 0;
  var desiredQuality = videoQualityDescriptor(desiredVideoRepresentation(provider));
  var range = inferiorBufferedVideoRangeAt(provider, target, desiredQuality);
  if (!range) {
    provider.pendingLoopQualityUpgrade = false;
    return false;
  }
  var currentTime = Number(provider.video.currentTime) || 0;
  var safeAhead = Math.min(2, provider._bufferAheadGoal ? provider._bufferAheadGoal() : 2);
  if (currentTime <= range.end + 0.25 || getBufferAhead(provider.video) + 0.05 < safeAhead) {
    provider.pendingLoopQualityUpgrade = true;
    return false;
  }
  provider.pendingLoopQualityUpgrade = false;
  return beginVideoQualityReplacement(provider, target, 0, 'loop-prewarm');
}

function chooseIFrameTrack(provider, trackId) {
  var tracks = [];
  if (provider && provider.iframeVariants) tracks = tracks.concat(provider.iframeVariants);
  if (provider && provider.imageVariants) tracks = tracks.concat(provider.imageVariants);
  if (!tracks.length) return null;
  if (trackId) {
    var explicit = tracks.find(function (track) { return track.id === trackId; });
    if (explicit) return explicit;
  }
  var pathwayId = provider.contentSteeringPathwayId || (provider.activeVariant && provider.activeVariant.pathwayId) || '';
  var candidates = pathwayId ? tracks.filter(function (track) { return !track.pathwayId || track.pathwayId === pathwayId; }) : tracks.slice();
  if (!candidates.length) candidates = tracks.slice();
  candidates.sort(function (a, b) {
    var ah = a.height || 0;
    var bh = b.height || 0;
    if (ah !== bh) return bh - ah;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });
  return candidates[0] || null;
}

function nearestIFrameSegment(segments, time) {
  if (!segments || !segments.length) return null;
  var best = null;
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    if (seg.start <= time && (seg.end > time || !best)) best = seg;
    if (seg.start > time) return best || seg;
  }
  return best || segments[segments.length - 1];
}

function filterVariantsForContentSteering(provider, variants) {
  if (!variants || !variants.length || !provider || !provider.contentSteeringPathwayId) return variants || [];
  var steered = variants.filter(function (variant) { return variant.pathwayId === provider.contentSteeringPathwayId; });
  return steered.length ? steered : variants;
}

function mime(rep) {
  return rep.mimeType + '; codecs="' + rep.codecs + '"';
}

function segmentMime(seg, rep) {
  return (seg.mimeType || rep.mimeType) + '; codecs="' + (seg.codecs || rep.codecs) + '"';
}

function codecFamily(codecs) {
  return String(codecs || '').split('.')[0].toLowerCase();
}

function defaultCapability(rep) {
  return {
    probed: false,
    supported: true,
    smooth: true,
    powerEfficient: codecFamily(rep.codecs) === 'avc1' || codecFamily(rep.codecs) === 'mp4a'
  };
}

function capabilityAllowed(provider, rep) {
  if (provider && provider._isCapabilityAllowed) return provider._isCapabilityAllowed(rep);
  var cap = rep.capability || defaultCapability(rep);
  rep.capability = cap;
  return cap.supported !== false && cap.smooth !== false;
}

function capabilityPlayable(provider, rep) {
  if (!rep) return false;
  if (provider && provider.name === 'native-hls') {
    if (!window.MediaSource || !rep.mimeType || !rep.codecs || !window.MediaSource.isTypeSupported(mime(rep))) return false;
  }
  var cap = rep.capability || defaultCapability(rep);
  rep.capability = cap;
  return cap.supported !== false;
}

function variantManuallySelectable(provider, rep) {
  if (!capabilityPlayable(provider, rep)) return false;
  return !(provider && provider.blacklisted && provider.blacklisted[rep.id]);
}

function activeAbrRestrictions(provider) {
  var abr = provider && provider.host?.abrConfig || {};
  var cfg = abr.restrictions || {};
  return {
    minHeight: cfg.minHeight || 0,
    maxHeight: cfg.maxHeight == null ? 0 : cfg.maxHeight,
    minBandwidth: cfg.minBandwidth || 0,
    maxBandwidth: cfg.maxBandwidth == null ? 0 : cfg.maxBandwidth,
    ignoreViewportSize: !!(abr.ignoreViewportSize || cfg.ignoreViewportSize)
  };
}

function variantRestricted(provider, rep) {
  if (!rep) return false;
  var cfg = activeAbrRestrictions(provider);
  var maxHeight = cfg.maxHeight || Infinity;
  var viewportMax = provider && provider._viewportMaxHeight ? provider._viewportMaxHeight() : Infinity;
  maxHeight = Math.min(maxHeight, viewportMax);
  if (rep.height && cfg.minHeight && rep.height < cfg.minHeight) return true;
  if (rep.height && isFinite(maxHeight) && rep.height > maxHeight) return true;
  if (rep.bandwidth && cfg.minBandwidth && rep.bandwidth < cfg.minBandwidth) return true;
  if (rep.bandwidth && cfg.maxBandwidth && rep.bandwidth > cfg.maxBandwidth) return true;
  return false;
}

function viewportHeightCap(cssHeight) {
  if (!cssHeight || cssHeight < 1) return Infinity;
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  var target = cssHeight * dpr * 1.25;
  if (target <= 360) return 360;
  if (target <= 480) return 480;
  if (target <= 720) return 720;
  if (target <= 1080) return 1080;
  return Infinity;
}

function observeProviderViewport(provider) {
  if (!provider || !provider.video || provider._viewportObserver || typeof ResizeObserver !== 'function') return;
  provider._viewportObserver = new ResizeObserver(function (entries) {
    var entry = entries && entries[0];
    var height = entry && entry.contentRect ? Number(entry.contentRect.height) : 0;
    if (height > 0) provider._viewportCssHeight = height;
  });
  provider._viewportObserver.observe(provider.video);
}

function disconnectProviderViewport(provider) {
  if (!provider || !provider._viewportObserver) return;
  try { provider._viewportObserver.disconnect(); } catch (e) {}
  provider._viewportObserver = null;
}

function providerViewportMaxHeight(provider) {
  var abr = provider.host.abrConfig || {};
  var restrictions = abr.restrictions || {};
  if (abr.ignoreViewportSize || restrictions.ignoreViewportSize) return Infinity;
  var cssHeight = Number(provider._viewportCssHeight) || 0;
  if (!cssHeight) {
    var rect = provider.video.getBoundingClientRect ? provider.video.getBoundingClientRect() : null;
    cssHeight = rect && rect.height ? rect.height : provider.video.clientHeight;
    if (cssHeight > 0) provider._viewportCssHeight = cssHeight;
  }
  return viewportHeightCap(cssHeight);
}

function variantSelectable(provider, rep) {
  return capabilityAllowed(provider, rep) && !variantRestricted(provider, rep);
}

function startupTargetVariant(provider, candidates) {
  var abr = provider && provider.host?.abrConfig || {};
  var targetHeight = Math.max(0, Number(abr.startupTargetHeight) || 0);
  if (!abr.startupTargetIsManual || !targetHeight || !candidates || !candidates.length) return null;
  var exact = candidates.filter(function (candidate) {
    return Number(candidate.height) === targetHeight;
  });
  if (!exact.length) return null;
  return exact.reduce(function (best, candidate) {
    return isBetterCandidate(candidate, best) ? candidate : best;
  }, null);
}

function restrictedVariantCount(provider, reps) {
  var count = 0;
  (reps || []).forEach(function (rep) { if (variantRestricted(provider, rep)) count++; });
  return count;
}

function capabilityStatus(cap) {
  if (!cap) return 'unknown';
  if (cap.supported === false) return 'unsupported';
  if (cap.smooth === false) return 'not-smooth';
  if (cap.powerEfficient === true) return 'power-efficient';
  return cap.probed ? 'supported' : 'unknown';
}

function capabilityPreferenceScore(rep) {
  var cap = rep.capability || defaultCapability(rep);
  var score = 0;
  if (cap.supported === false || cap.smooth === false) return -1000;
  if (cap.smooth === true) score += 20;
  if (cap.powerEfficient === true) score += 10;
  var family = codecFamily(rep.codecs);
  if (family === 'avc1') score += 5;
  if (family === 'av01') score -= cap.probed ? 0 : 2;
  return score;
}

var effectiveBandwidthEstimate = AbrController.effectiveBandwidthEstimate;

function effectiveRetryParameters(provider) {
  var streaming = provider && provider.host?.streamingConfig || {};
  var retry = streaming.retryParameters || {};
  return {
    maxAttempts: Math.max(1, retry.maxAttempts == null ? 3 : retry.maxAttempts),
    baseDelay: Math.max(0, retry.baseDelay == null ? 250 : retry.baseDelay),
    backoffFactor: Math.max(1, retry.backoffFactor == null ? 2 : retry.backoffFactor)
  };
}

function retryDelay(retry, attempt) {
  return retry.baseDelay * Math.pow(retry.backoffFactor, Math.max(0, attempt - 1));
}

function isBetterCandidate(next, current) {
  if (!current) return true;
  var nextHeight = next.height || 0;
  var currentHeight = current.height || 0;
  if (nextHeight !== currentHeight) return nextHeight > currentHeight;
  var scoreDiff = capabilityPreferenceScore(next) - capabilityPreferenceScore(current);
  if (scoreDiff !== 0) return scoreDiff > 0;
  return (next.bandwidth || 0) > (current.bandwidth || 0);
}

function compareVideoReps(a, b) {
  var heightDiff = (a.height || 0) - (b.height || 0);
  if (heightDiff) return heightDiff;
  var scoreDiff = capabilityPreferenceScore(a) - capabilityPreferenceScore(b);
  if (scoreDiff) return scoreDiff;
  return (a.bandwidth || 0) - (b.bandwidth || 0);
}

function mediaCapabilityConfig(rep) {
  var cfg = { type: 'media-source' };
  if (rep.kind === 'audio') {
    cfg.audio = {
      contentType: mime(rep),
      channels: '2',
      bitrate: rep.bandwidth || 128000,
      samplerate: rep.asr || 44100
    };
  } else {
    cfg.video = {
      contentType: mime(rep),
      width: rep.width || 640,
      height: rep.height || 360,
      bitrate: rep.bandwidth || 1000000,
      framerate: 30
    };
  }
  return cfg;
}

function compareAudioReps(a, b) {
  var aMain = hasRole(a, 'main') && !hasAnyRole(a, ['commentary', 'description', 'alternate']);
  var bMain = hasRole(b, 'main') && !hasAnyRole(b, ['commentary', 'description', 'alternate']);
  if (aMain !== bMain) return aMain ? -1 : 1;
  var aSecondary = hasAnyRole(a, ['commentary', 'description', 'alternate']);
  var bSecondary = hasAnyRole(b, ['commentary', 'description', 'alternate']);
  if (aSecondary !== bSecondary) return aSecondary ? 1 : -1;
  var aDefault = /^(en|eng)$/i.test(a.language || '') || /english/i.test(a.label || '');
  var bDefault = /^(en|eng)$/i.test(b.language || '') || /english/i.test(b.label || '');
  if (aDefault !== bDefault) return aDefault ? -1 : 1;
  return (b.bandwidth || 0) - (a.bandwidth || 0);
}

function audioTrackForRep(rep, active) {
  return {
    id: rep.id,
    active: !!active,
    language: rep.language || '',
    label: rep.label || rep.language || rep.id,
    bandwidth: rep.bandwidth || 0,
    codecs: rep.codecs || '',
    audioSamplingRate: rep.asr || 0,
    roles: rep.roles || [],
    accessibility: rep.accessibility || [],
    channels: rep.channels || ''
  };
}

function textTrackForRep(rep, active) {
  return {
    id: rep.id,
    active: !!active,
    source: rep.source || 'native-dash',
    language: rep.language || '',
    label: rep.label || rep.language || rep.id,
    mimeType: rep.mimeType || '',
    roles: rep.roles || [],
    accessibility: rep.accessibility || [],
    kind: rep.roles && rep.roles.length ? rep.roles[0] : 'subtitles',
    url: rep.url || '',
    embedded: !!rep.embedded,
    instreamId: rep.instreamId || '',
    supported: rep.supported !== false,
    renderSupported: rep.renderSupported !== false && isRenderableTextMime(rep.mimeType || ''),
    error: rep.error || '',
    loadState: rep.loadState || 'idle'
  };
}

function hasRole(rep, role) {
  role = String(role || '').toLowerCase();
  return (rep.roles || []).some(function (value) { return String(value).toLowerCase() === role; });
}

function hasAnyRole(rep, roles) {
  for (var i = 0; i < roles.length; i++) {
    if (hasRole(rep, roles[i])) return true;
  }
  return false;
}

function isSupported(mimeType, codecs) {
  return !!(mimeType && codecs && window.MediaSource && MediaSource.isTypeSupported(mimeType + '; codecs="' + codecs + '"'));
}

function isSupportedRepresentation(rep) {
  if (!isSupported(rep.mimeType, rep.codecs)) return false;
  var generations = rep.periodGenerations || [];
  for (var i = 0; i < generations.length; i++) {
    if (!isSupported(generations[i].mimeType || rep.mimeType, generations[i].codecs || rep.codecs)) return false;
  }
  return true;
}

export {
  abandonVideoQualityReplacementForSeek,
  activeAbrRestrictions,
  audioTrackForRep,
  beginVideoQualityReplacement,
  capabilityAllowed,
  capabilityPlayable,
  capabilityPreferenceScore,
  capabilityStatus,
  chooseIFrameTrack,
  codecFamily,
  compareAudioReps,
  compareVideoReps,
  defaultCapability,
  disconnectProviderViewport,
  effectiveBandwidthEstimate,
  effectiveRetryParameters,
  filterVariantsForContentSteering,
  flushPendingVideoQualityReplacement,
  inferiorBufferedVideoRangeAt,
  isBetterCandidate,
  isSupportedRepresentation,
  maybePrepareLoopQualityUpgrade,
  mediaCapabilityConfig,
  mime,
  nearestIFrameSegment,
  observeProviderViewport,
  presentedVariantTrack,
  providerViewportMaxHeight,
  recordAppendedVideoQuality,
  restrictedVariantCount,
  retryDelay,
  sampleFramePressure,
  segmentMime,
  startupTargetVariant,
  textTrackForRep,
  variantManuallySelectable,
  variantRestricted,
  variantSelectable,
  videoQualityDescriptor,
};
