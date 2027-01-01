import { loadPlaybackSource, playbackSourceFromResponse, playbackSourceVia } from './playback-source.js';
import { manifestExtractionRetryMs, manifestPlaybackError } from '../manifest-retry.js';

export function isStartupTimeoutError(error) {
  return !!(error && /^startup-(?:load|buffer)-timeout$/.test(String(error.code || error.message || '')));
}

export function activePlaybackSourceType(player, error) {
  var provider = String(error && (error.exhaustedSource || error.provider) || '');
  var mode = '';
  try {
    var stats = player.getStats ? player.getStats() : {};
    provider = provider || String(stats.provider || '');
    mode = String(stats.mode || '');
  } catch (e) {}
  if (/dash/i.test(provider) || mode === 'dash') return 'dash';
  if (/hls/i.test(provider) || mode === 'hls') return 'hls';
  if (/url|progressive/i.test(provider) || mode === 'progressive') return 'progressive';
  return '';
}

function clearWatchStallTimer() {
  if (window._stallTimer) {
    clearInterval(window._stallTimer);
    window._stallTimer = null;
  }
}

export function createWatchRecovery({
  video, container, engine, player, playbackSession, manifestBaseUrl, manifestRequestTimeoutMs = 0, expectedDuration,
  isLivePlayback, safePlayerCall, listen, setPlayerGlobal,
  startStatusEvents, setStreamVia, fetchWithPlayerTimeout,
  beginPlayerLoadTransaction, requireCurrentPlayerLoadTransaction, boundPlayerLoadTransaction,
  isPlayerLoadAbort, playerLoadAbortError,
  setLoadStartTime, setFinalVia, onPlaybackEnded, onSourceRecovered, onRuntimeRecovered, onPlayerFailure
}) {
  clearWatchStallTimer();
  function sourceRecoveryDetail(error, phase, ticket) {
    var provider = ticket && ticket.selectedSource === 'hls' ? 'native-hls'
      : ticket && ticket.selectedSource === 'dash' ? 'native-dash'
        : ticket && ticket.selectedSource === 'progressive' ? 'native-url'
          : (error && error.provider) || engine._providerName || activePlaybackSourceType(player, error);
    return {
      error: error,
      reason: error && error.message || 'Native playback failed',
      phase: phase || error && error.phase || 'runtime',
      loadGeneration: engine._loadGeneration,
      provider: provider,
      failure: error && error.playbackFailure
    };
  }

  // Execute source commands chosen by the engine coordinator. Startup and
  // runtime use this same path, so failed sources and retry budgets cannot
  // diverge across the first playable frame.
  function executeSourceRecovery(detail, terminalError) {
    if (engine.destroyed || !video.isConnected || !container.contains(video)) return null;
    if (!engine.requestSourceRecovery || !engine.completeSourceRecovery || !engine.selectSourceRecovery) return null;
    var recoveryTicket = engine.requestSourceRecovery(detail);
    if (!recoveryTicket) return null;
    if (recoveryTicket.alreadyActive) return Promise.resolve({ alreadyActive: true });

    if (playbackSession) {
      if (recoveryTicket.avoidSource) {
        playbackSession.markSourceFailed(recoveryTicket.avoidSource,
          terminalError && terminalError.message || 'source-failed');
      }
      playbackSession.beginSource('alternate', {
        attempt: recoveryTicket.attempt,
        avoidedSources: recoveryTicket.avoidSources.slice()
      });
    }
    var resumeTime = isLivePlayback() ? undefined : Number(recoveryTicket.resumeTime);
    if (!(resumeTime > 0)) resumeTime = undefined;
    setLoadStartTime(resumeTime);
    var fallbackUrl = manifestBaseUrl + '&refresh=1';
    var refreshCurrentSource = recoveryTicket.sourceRetryPolicy === 'refresh-current'
      && recoveryTicket.attempt === 1;
    if (!refreshCurrentSource) {
      fallbackUrl += '&avoid=' + encodeURIComponent(recoveryTicket.avoidSources.join(','));
    }
    var transaction = beginPlayerLoadTransaction();

    container.classList.remove('player-fallback');
    container.classList.add('player-buffering');
    setStreamVia('switching stream...');
    startStatusEvents();

    var recovery = fetchWithPlayerTimeout(fallbackUrl, Math.max(30000, manifestRequestTimeoutMs), transaction.signal).then(function (result) {
      requireCurrentPlayerLoadTransaction(transaction);
      var response = result.response;
      if ((response.headers.get('content-type') || '').includes('json')) {
        var data = result.data || {};
        var source = playbackSourceFromResponse(data);
        if (!source) {
          throw manifestPlaybackError(data, manifestExtractionRetryMs(response));
        }
        engine.selectSourceRecovery(recoveryTicket, source.type);
        setFinalVia(playbackSourceVia(source));
        setStreamVia('buffering...');
        return loadPlaybackSource(player, source, resumeTime);
      }
      engine.selectSourceRecovery(recoveryTicket, 'dash');
      setFinalVia(response.headers.get('X-Stream-Via') || '');
      setStreamVia('buffering...');
      return player.load(fallbackUrl, resumeTime);
    }).then(function (value) {
      requireCurrentPlayerLoadTransaction(transaction);
      engine.completeSourceRecovery(recoveryTicket, true);
      onSourceRecovered();
      return value;
    });

    return boundPlayerLoadTransaction(recovery, transaction).catch(function (recoveryError) {
      engine.completeSourceRecovery(recoveryTicket, false, recoveryError);
      if (recoveryError !== transaction.timeoutError && isPlayerLoadAbort(recoveryError, transaction)) {
        throw playerLoadAbortError();
      }
      recoveryError = recoveryError || terminalError || new Error('Native playback recovery failed');
      if (recoveryError.loadGeneration == null) recoveryError.loadGeneration = engine._loadGeneration;
      if (recoveryError.manualRetrySeconds) throw recoveryError;
      var nextRecovery = executeSourceRecovery(
        sourceRecoveryDetail(recoveryError, detail && detail.phase || 'runtime', recoveryTicket),
        recoveryError
      );
      if (nextRecovery) return nextRecovery;
      throw recoveryError;
    });
  }

  function recoverStartupSource(error) {
    if (!isStartupTimeoutError(error)) return Promise.reject(error);
    if (playbackSession && playbackSession.terminal) return Promise.reject(error);
    var recovery = executeSourceRecovery(sourceRecoveryDetail(error, 'load'), error);
    return recovery || Promise.reject(error);
  }

  // Stall watchdog
  var stallLastTime = -1;
  var stallLastCheck = 0;
  var stallTimer = null;

  function checkStall() {
    if (video.paused || video.ended || engine.isRecovering()) {
      stallLastTime = -1;
      return;
    }
    var now = Date.now();
    var ct = video.currentTime;
    if (stallLastTime >= 0 && Math.abs(ct - stallLastTime) < 0.1 && now - stallLastCheck > 14000) {
      var buf = video.buffered;
      var ranges = [];
      for (var i = 0; i < buf.length; i++) ranges.push(buf.start(i).toFixed(1) + '-' + buf.end(i).toFixed(1));
      console.warn('[player] stall detected at ' + ct.toFixed(1) + 's, buffered: [' + ranges.join(', ') + '], readyState=' + video.readyState);
      stallLastTime = -1;
      engine.reportStall();
      return;
    }
    if (Math.abs(ct - stallLastTime) >= 0.1) {
      stallLastTime = ct;
      stallLastCheck = now;
    }
  }

  function startStallWatch() {
    // Current native engines own startup and playback stall recovery so a
    // freeze before the first `playing` event is covered too. Retain this
    // timer only as a compatibility fallback for older cached engines.
    if (!engine._internalStallWatch && !stallTimer) stallTimer = setInterval(checkStall, 3000);
    if (window._stallTimer && window._stallTimer !== stallTimer) clearWatchStallTimer();
    setPlayerGlobal('_stallTimer', stallTimer);
  }

  function stopStallWatch() {
    if (window._stallTimer === stallTimer) clearWatchStallTimer();
    else if (stallTimer) clearInterval(stallTimer);
    stallTimer = null;
  }

  listen(video, 'waiting', function () {
    if (engine.isRecovering()) return;
    var buf = video.buffered;
    var ranges = [];
    for (var i = 0; i < buf.length; i++) ranges.push(buf.start(i).toFixed(1) + '-' + buf.end(i).toFixed(1));
    console.log('[player] waiting at ' + video.currentTime.toFixed(1) + 's, buffered: [' + ranges.join(', ') + ']');
  });

  listen(video, 'ended', function () {
    var stats = safePlayerCall(function () { return player.getStats ? player.getStats() : null; }) || {};
    var providerFinalDuration = Number(stats.vodFinalDuration) || 0;
    var providerEndedCleanly = Number(stats.vodEndOfStreamCount) > 0
      && providerFinalDuration > 0
      && video.currentTime >= providerFinalDuration - 1;
    var realDur = providerEndedCleanly ? providerFinalDuration : (expectedDuration || video.duration);
    console.log('[player] ended at ' + video.currentTime.toFixed(1) + 's, video.duration=' + video.duration + ', expected=' + expectedDuration);
    if (!realDur || !isFinite(realDur)) {
      onPlaybackEnded();
      return;
    }
    if (video.currentTime < realDur - 5) {
      if (!engine.isRecovering()) engine.reportStall();
      return;
    }
    onPlaybackEnded();
  });

  listen(video, 'pause', function () { stallLastTime = -1; });

  listen(video, 'error', function () {
    if (engine.isRecovering()) return;
    var e = video.error;
    if (e) console.error('[video element] code=' + e.code + ' message=' + e.message);
  });

  function onPlayerTerminalError(event) {
    var detail = event && event.detail ? event.detail : {};
    // Load-time terminal errors reject player.load() and are handled after
    // native alternate-format and extraction retries are exhausted.
    if (detail.phase === 'load') return;
    var err = detail.error || new Error(detail.reason || 'Native playback failed');
    if (detail.loadGeneration != null) err.loadGeneration = detail.loadGeneration;
    if (recoverRuntimeSource(detail, err)) return;
    onPlayerFailure(err);
  }
  if (player.addEventListener) listen(player, 'error', onPlayerTerminalError);

  function recoverRuntimeSource(detail, terminalError) {
    var recovery = executeSourceRecovery(detail, terminalError);
    if (!recovery) return false;
    recovery.then(function (result) {
      if (result && result.alreadyActive) return;
      onRuntimeRecovered();
    }).catch(onPlayerFailure);
    return true;
  }

  return { recoverStartupSource, startStallWatch, stopStallWatch };
}
