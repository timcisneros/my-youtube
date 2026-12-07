import {
  completeSeekBuffer,
  mediaSeekRange,
  startupBufferRequirement,
} from './buffer-policy.js';
import {
  bufferedRangeContaining,
  inferiorVideoQuality,
  pruneBufferedVideoQuality,
  replaceBufferedVideoQualityRange,
  sameVideoQuality,
  videoQualityDescriptor,
} from './buffered-video-quality.js';
import { STARTUP_BUFFER_GOAL } from './config.js';
import { abortError } from './failures.js';
import { invalidateHlsAppendTransactions } from './hls-append-transactions.js';
import {
  bufferedContains,
  getBufferAhead,
  getBufferAheadAt,
  removeBufferRange,
} from './media-source.js';
import { reconcileDashSegmentLedgers, reconcileHlsSegmentLedgers } from './segment-state.js';
import { prepareVodStreamRefill } from './vod-buffer.js';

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

export {
  abandonVideoQualityReplacementForSeek,
  beginVideoQualityReplacement,
  flushPendingVideoQualityReplacement,
  inferiorBufferedVideoRangeAt,
  maybePrepareLoopQualityUpgrade,
  recordAppendedVideoQuality,
};
