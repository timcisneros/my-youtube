// Serialize Media Source buffer mutations and watch for lost completion events.

import { abortError } from './media-utils.js';

var SOURCEBUFFER_WATCHDOG_MS = 1200;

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

export {
  SOURCEBUFFER_WATCHDOG_MS,
  appendBuffer,
  appendQueueDepth,
  clearSourceBuffer,
  providerSourceBuffers,
  removeBufferAfter,
  removeBufferBefore,
  removeBufferRange,
  resetSourceBuffer,
  sourceBufferHighestEnd,
  sourceBufferIdentityGuard,
  sourceBufferMutationStat,
  trimBuffer,
  waitForSourceBufferIdle,
};
