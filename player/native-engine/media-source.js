import { SOURCEBUFFER_WATCHDOG_MS } from './config.js';
import { abortError } from './failures.js';

function mutateSourceBuffer(sb, mutation, options) {
  options = options || {};
  if (!sb) return Promise.reject(new Error(options.errorMessage || 'sourcebuffer-unavailable'));
  return queueSourceBuffer(sb, function () {
    return waitForSourceBufferIdle(sb).then(function () {
      if (options.guard) options.guard();
      return new Promise(function (resolve, reject) {
        var settled = false;
        var timeoutId = 0;
        function cleanup() {
          if (timeoutId) clearTimeout(timeoutId);
          sb.removeEventListener('updateend', onEnd);
          sb.removeEventListener('error', onError);
          sb.removeEventListener('abort', onAbort);
        }
        function finish(err) {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) {
            reject(err);
            return;
          }
          try {
            if (options.guard) options.guard();
            resolve();
          } catch (guardError) {
            reject(guardError);
          }
        }
        function onEnd() { finish(); }
        function onError() { finish(new Error(options.errorMessage || 'sourcebuffer-error')); }
        function onAbort() { finish(abortError()); }
        sb.addEventListener('updateend', onEnd);
        sb.addEventListener('error', onError);
        sb.addEventListener('abort', onAbort);
        try {
          if (mutation() === false) {
            finish();
            return;
          }
          timeoutId = setTimeout(function () {
            if (settled) return;
            if (!sb.updating) {
              sb._nativeMutationMissedUpdateEndCount = (sb._nativeMutationMissedUpdateEndCount || 0) + 1;
              finish();
              return;
            }
            sb._nativeMutationTimeoutCount = (sb._nativeMutationTimeoutCount || 0) + 1;
            var timeoutError = new Error(options.timeoutMessage || 'sourcebuffer-timeout');
            cleanup();
            if (sb.abort) {
              try {
                sb.abort();
                sb._nativeMutationAbortCount = (sb._nativeMutationAbortCount || 0) + 1;
              } catch (e) {}
            }
            finish(timeoutError);
          }, options.timeoutMs || SOURCEBUFFER_WATCHDOG_MS);
        } catch (err) {
          finish(err);
        }
      });
    });
  });
}

function appendBuffer(sb, data, appendWindow, timestampOffset, guard) {
  return mutateSourceBuffer(sb, function () {
    if (appendWindow) {
      if (appendWindow.end > sb.appendWindowStart) sb.appendWindowEnd = appendWindow.end;
      sb.appendWindowStart = appendWindow.start;
      sb.appendWindowEnd = appendWindow.end;
    }
    if (isFinite(timestampOffset) && Math.abs((sb.timestampOffset || 0) - timestampOffset) > 0.001) {
      sb.timestampOffset = timestampOffset;
    }
    sb.appendBuffer(data);
  }, {
    guard: guard,
    errorMessage: 'sourcebuffer-error',
    timeoutMessage: 'sourcebuffer-timeout'
  });
}

function sourceBufferIdentityGuard(provider, field, sourceBuffer) {
  return function () {
    if (!provider || provider.destroyed || provider[field] !== sourceBuffer) throw abortError();
  };
}

function resetSourceBuffer(sb, currentTime, guard) {
  if (!sb || !sb.buffered || !sb.buffered.length) return Promise.resolve(null);
  var removedRange = null;
  return mutateSourceBuffer(sb, function () {
    if (!sb.buffered.length) return false;
    var end = Math.min(Math.max(0, currentTime + 1), sb.buffered.end(sb.buffered.length - 1));
    if (!isFinite(end) || end <= 0) return false;
    removedRange = { start: 0, end: end };
    sb.remove(0, end);
  }, {
    guard: guard,
    errorMessage: 'sourcebuffer-reset-failed',
    timeoutMessage: 'sourcebuffer-reset-timeout'
  }).then(function () { return removedRange; });
}

function clearSourceBuffer(sb) {
  if (!sb || !sb.buffered || !sb.buffered.length) return Promise.resolve(null);
  var removedRange = null;
  return mutateSourceBuffer(sb, function () {
    if (!sb.buffered.length) return false;
    var start = sb.buffered.start(0);
    var end = sb.buffered.end(sb.buffered.length - 1);
    if (!isFinite(start) || !isFinite(end) || end <= start) return false;
    removedRange = { start: start, end: end };
    sb.remove(start, end);
  }, {
    errorMessage: 'sourcebuffer-clear-failed',
    timeoutMessage: 'sourcebuffer-clear-timeout'
  }).then(function () { return removedRange; });
}

function trimBuffer(sb, removeEnd) {
  removeBufferBefore(sb, removeEnd).catch(function () {});
}

function removeBufferBefore(sb, removeEnd, guard) {
  if (!sb || !sb.buffered || !sb.buffered.length || removeEnd <= 0) return Promise.resolve(null);
  var removedRange = null;
  return mutateSourceBuffer(sb, function () {
    if (!sb.buffered.length || sb.buffered.start(0) >= removeEnd) return false;
    var end = Math.min(removeEnd, sb.buffered.end(0));
    if (!isFinite(end) || end <= sb.buffered.start(0)) return false;
    removedRange = { start: sb.buffered.start(0), end: end };
    sb.remove(removedRange.start, end);
  }, {
    guard: guard,
    errorMessage: 'sourcebuffer-remove-failed',
    timeoutMessage: 'sourcebuffer-remove-timeout'
  }).then(function () { return removedRange; });
}

function removeBufferAfter(sb, removeStart, guard) {
  if (!sb || !sb.buffered || !sb.buffered.length || !isFinite(removeStart)) return Promise.resolve(null);
  var removedRange = null;
  return mutateSourceBuffer(sb, function () {
    if (!sb.buffered.length) return false;
    var lastEnd = sb.buffered.end(sb.buffered.length - 1);
    if (!isFinite(lastEnd) || lastEnd <= removeStart) return false;
    removedRange = { start: removeStart, end: lastEnd };
    sb.remove(removeStart, lastEnd);
  }, {
    guard: guard,
    errorMessage: 'sourcebuffer-remove-failed',
    timeoutMessage: 'sourcebuffer-remove-timeout'
  }).then(function () { return removedRange; });
}

function removeBufferRange(sb, removeStart, removeEnd, guard) {
  if (
    !sb
    || !sb.buffered
    || !sb.buffered.length
    || !isFinite(removeStart)
    || !isFinite(removeEnd)
    || removeEnd <= removeStart
  ) return Promise.resolve(null);
  var removedRange = null;
  return mutateSourceBuffer(sb, function () {
    if (!sb.buffered.length) return false;
    var firstStart = sb.buffered.start(0);
    var lastEnd = sb.buffered.end(sb.buffered.length - 1);
    var start = Math.max(removeStart, firstStart);
    var end = Math.min(removeEnd, lastEnd);
    if (!isFinite(start) || !isFinite(end) || end <= start) return false;
    removedRange = { start: start, end: end };
    sb.remove(start, end);
  }, {
    guard: guard,
    errorMessage: 'sourcebuffer-remove-failed',
    timeoutMessage: 'sourcebuffer-remove-timeout'
  }).then(function () { return removedRange; });
}

function queueSourceBuffer(sb, op) {
  var previous = sb._nativeQueue || Promise.resolve();
  sb._nativeQueueDepth = (sb._nativeQueueDepth || 0) + 1;
  var next = previous.catch(function () {}).then(op);
  sb._nativeQueue = next.catch(function () {}).then(function () {
    sb._nativeQueueDepth = Math.max(0, (sb._nativeQueueDepth || 1) - 1);
  });
  return next;
}

function appendQueueDepth(sb) {
  return sb && sb._nativeQueueDepth ? sb._nativeQueueDepth : 0;
}

function providerSourceBuffers(provider) {
  if (!provider) return [];
  return [provider.sb, provider.videoSb, provider.audioSb].filter(function (sb, index, list) {
    return !!sb && list.indexOf(sb) === index;
  });
}

function sourceBufferMutationStat(provider, field) {
  return providerSourceBuffers(provider).reduce(function (total, sourceBuffer) {
    return total + (sourceBuffer[field] || 0);
  }, 0);
}

function sourceBufferHighestEnd(sb) {
  if (!sb || !sb.buffered || !sb.buffered.length) return 0;
  var end = 0;
  for (var i = 0; i < sb.buffered.length; i++) end = Math.max(end, sb.buffered.end(i));
  return end;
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
  if (provider.engine && provider.engine.setLive) provider.engine.setLive(provider.live);
  if (wasLive && !provider.live) {
    provider.liveToVodTransitionCount = (provider.liveToVodTransitionCount || 0) + 1;
    if (provider.manifestRefreshTimer) {
      clearTimeout(provider.manifestRefreshTimer);
      provider.manifestRefreshTimer = 0;
    }
  }
  synchronizeMediaSourceDuration(provider);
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

function waitForSourceBufferIdle(sb) {
  if (!sb.updating) return Promise.resolve();
  return new Promise(function (resolve) {
    var timeoutId = 0;
    function done() {
      if (timeoutId) clearTimeout(timeoutId);
      sb.removeEventListener('updateend', done);
      resolve();
    }
    sb.addEventListener('updateend', done);
    timeoutId = setTimeout(done, SOURCEBUFFER_WATCHDOG_MS);
  });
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

function sourceBufferContainsSegment(sb, seg) {
  if (!sb || !sb.buffered || !seg || !isFinite(seg.start) || !isFinite(seg.end)) return false;
  var probe = Math.max(seg.start, seg.end - 0.1);
  return bufferedContains(sb.buffered, probe);
}

function sourceBufferCoversSegment(sb, seg) {
  if (!sb || !sb.buffered || !seg || !isFinite(seg.start) || !isFinite(seg.end)) return false;
  for (var i = 0; i < sb.buffered.length; i++) {
    if (
      sb.buffered.start(i) <= seg.start + 0.05
      && sb.buffered.end(i) >= seg.end - 0.05
    ) return true;
  }
  return false;
}

export {
  appendBuffer,
  appendQueueDepth,
  applyProviderPresentationState,
  bufferedContains,
  bufferedRanges,
  bufferedRangeStartAtOrAfter,
  clearMediaElement,
  clearSourceBuffer,
  getBufferAhead,
  getBufferAheadAt,
  getBufferedInfoFor,
  nextBufferedGap,
  playableRangeAround,
  removeBufferAfter,
  removeBufferBefore,
  removeBufferRange,
  resetSourceBuffer,
  sourceBufferContainsSegment,
  sourceBufferCoversSegment,
  sourceBufferIdentityGuard,
  sourceBufferMutationStat,
  summarizeBufferedInfo,
  trimBuffer,
  vodSourceBufferBusy,
  waitForSourceBufferIdle,
  waitForVodSourceBufferQueue,
};
