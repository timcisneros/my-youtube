import { safePlayerCall } from './lifecycle.js';
import { manifestExtractionRetryMs } from '../manifest-retry.js';
import { createWatchLoadTransactions } from './load-transactions.js';
import { activePlaybackSourceType, createWatchRecovery, isStartupTimeoutError } from './recovery.js';
import { loadPlaybackSource, playbackSourceFromResponse, playbackSourceVia } from './playback-source.js';

export function createWatchPlayback({
  bootstrap, videoId, video, container, engine, player, playbackSession, adoptedPlaybackHandoff,
  audioOnlyEnabled, startupTimeouts, status, signal, listen, setPlayerGlobal,
  addPlayerCleanup, setPlayerTimeout, clearPlayerTimeout, withPlayerRequestDeadline
}) {
  var finalVia = adoptedPlaybackHandoff && engine.getVia ? engine.getVia() : '';
  var streamToken = String(bootstrap.streamToken || '');
  var playbackAttemptQuery = playbackSession && playbackSession.attemptId
    ? '&attempt=' + encodeURIComponent(playbackSession.attemptId)
    : '';

  var retryCount = parseInt((window.location.search.match(/[?&]retry=(\d+)/) || [])[1] || '0', 10);
  var manifestBaseUrl = '/api/stream/' + videoId + '/dash.mpd?token=' + streamToken + playbackAttemptQuery;
  var manifestUrl = manifestBaseUrl + (retryCount > 0 ? '&refresh=1' : '');
  var isServerLive = bootstrap.liveStatus === 'is_live';

  var { setStreamVia, startStatusEvents, stopStatusEvents } = status;
  var {
    beginPlayerLoadTransaction, requireCurrentPlayerLoadTransaction, boundPlayerLoadTransaction,
    abortCurrentLoad, isPlayerLoadAbort, playerLoadAbortError, waitForPlayerLoadDelay,
    fetchWithPlayerTimeout, waitForExtractionCompletion
  } = createWatchLoadTransactions({
    engine, player, video, container, playbackSession, onExtractionDone: status.onExtractionDone,
    sourceLoadTimeoutMs: startupTimeouts.sourceLoadMs,
    addPlayerCleanup, setPlayerTimeout, clearPlayerTimeout
  });

  function onEngine(name, listener) {
    engine.on(name, listener);
    addPlayerCleanup(function () { if (engine.off) engine.off(name, listener); });
  }

  // Engine events -> UI updates
  var _playerReady = false;
  onEngine('via', function (via) {
    stopStatusEvents();
    finalVia = via;
    // During initial load show "buffering..." until video starts.
    // After initial load, show the value directly (reconnection path).
    setStreamVia(_playerReady ? via : 'buffering...');
  });

  // --- Server down/up events (simple model) ---
  onEngine('server-down', function (reason) {
    setStreamVia('reconnecting...');
  });

  onEngine('server-down-elapsed', function (elapsed) {
    setStreamVia('reconnecting... (' + elapsed + 's)');
  });

  onEngine('server-up', function () {
    setStreamVia('buffering...');
  });

  onEngine('recovery-end', function () {
    if (finalVia) setStreamVia(finalVia);
    if (window._updateQualityState) window._updateQualityState();
  });


  // Downloaded video available — pin ABR to that resolution so playback
  // is instant from disk instead of streaming lower qualities from YouTube
  onEngine('downloaded-height', function (height) {
    if (height > 0) {
      player.configure('abr.restrictions.minHeight', height);
      player.configure('abr.restrictions.maxHeight', height);
    }
  });
  // Server-side detection also covers the inline MPD path.
  var downloadedHeight = Number(bootstrap.downloadedHeight) || 0;
  if (downloadedHeight > 0) {
    player.configure('abr.restrictions.minHeight', downloadedHeight);
    player.configure('abr.restrictions.maxHeight', downloadedHeight);
  }

  // Token refreshed — update local token references.
  // The probe will confirm the server is up on the next iteration.
  onEngine('token-refreshed', function (newToken) {
    streamToken = newToken;
    manifestBaseUrl = '/api/stream/' + videoId + '/dash.mpd?token=' + newToken + playbackAttemptQuery;
    manifestUrl = manifestBaseUrl;
    console.log('[player] stream token refreshed');
  });

  // Token refresh failed (session also expired) — last resort page reload,
  // preserving playback position so the user can resume
  onEngine('auth-expired', function () {
    var url = new URL(window.location);
    var pos = engine.lastGoodTime || video.currentTime || 0;
    if (pos > 5 && !engine.isLive) url.searchParams.set('t', Math.floor(pos));
    url.searchParams.delete('retry');
    window.location.href = url.toString();
  });

  if (adoptedPlaybackHandoff) player.configure('streaming.bufferingGoal', 30);
  if (startupTimeouts.manifestMs) player.configure('manifest.requestTimeoutMs', startupTimeouts.manifestMs);
  player.configure('streaming.audioOnly', audioOnlyEnabled);
  var playerDrmServers = bootstrap.playerDrmServers || {};
  if (playerDrmServers && Object.keys(playerDrmServers).length) {
    player.configure({ drm: { servers: playerDrmServers } });
  }
  var attachPromise = engine.init();
  // Installation yields to the browser before the startup chain takes over.
  attachPromise.catch(function () {});

  function isLivePlayback() {
    if (isServerLive || engine.isLive) return true;
    try { if (player.isLive && player.isLive()) return true; } catch {}
    return !isFinite(video.duration) && video.duration > 0;
  }

  function prepareVideo() {
    // Startup has one owner: activateSuccessfulLoad() requests playback only
    // after the final load generation has a playable audio/video range.
    // Native autoplay can fire as soon as an audio buffer exists, which is
    // earlier than video readiness and can fire again across source retries.
    video.autoplay = false;
    video.removeAttribute('autoplay');
    video.playsInline = true;
    video.setAttribute('playsinline', '');

    // Show spinner during rebuffering (debounced to avoid flash on quick seeks)
    var bufferTimer = 0;
    function clearBufferingIndicator(force) {
      clearPlayerTimeout(bufferTimer);
      bufferTimer = 0;
      if (force || !engine.isRecovering()) container.classList.remove('player-buffering');
    }
    listen(video, 'waiting', function () {
      if (video.ended) return;
      if (engine.isRecovering()) {
        var buf = video.buffered;
        var ct = video.currentTime;
        var hasBuffer = false;
        for (var i = 0; i < buf.length; i++) {
          if (ct >= buf.start(i) && ct < buf.end(i) - 0.5) { hasBuffer = true; break; }
        }
        if (!hasBuffer) container.classList.add('player-buffering');
        return;
      }
      if (!bufferTimer) bufferTimer = setPlayerTimeout(function () { container.classList.add('player-buffering'); }, 300);
    });
    listen(video, 'playing', function () {
      clearBufferingIndicator(false);
    });
    listen(video, 'canplay', function () {
      clearBufferingIndicator(false);
    });
    listen(video, 'seeked', function () {
      if (!video.paused) clearBufferingIndicator(false);
    });
    listen(video, 'pause', function () { clearBufferingIndicator(true); });
    listen(video, 'emptied', function () { clearBufferingIndicator(true); });
    listen(video, 'ended', function () { clearBufferingIndicator(true); });
  }

  function start({ progress, queue, loadChapters, loadDetails, onPlaybackReady }) {
    var startupPlaybackRetryAttached = false;
    var startupPlaybackRetryTimer = 0;
    var startupPlaybackRequestPending = false;
    var startupPlaybackSettled = false;
    var handledPlayerFailureGeneration = -1;

    var playerLoadStartTime = progress.playerLoadStartTime;

    var supplementalLoadStarted = false;
    var supplementalLoadTimer = 0;
    var supplementalIdleCallback = 0;
    function startSupplementalPlayerData() {
      if (supplementalLoadStarted) return;
      supplementalLoadStarted = true;
      if (supplementalLoadTimer) {
        clearPlayerTimeout(supplementalLoadTimer);
        supplementalLoadTimer = 0;
      }
      function loadSupplementalData() {
        supplementalIdleCallback = 0;
        if (signal.aborted || window._playerEngine !== engine) return;
        queue.loadPlaylistContext();
        loadDetails();
      }
      if (window.requestIdleCallback) {
        supplementalIdleCallback = window.requestIdleCallback(
          loadSupplementalData,
          { timeout: 1000 }
        );
      } else {
        setPlayerTimeout(loadSupplementalData, 100);
      }
    }

    function scheduleSupplementalPlayerDataFallback() {
      if (supplementalLoadStarted || supplementalLoadTimer) return;
      supplementalLoadTimer = setPlayerTimeout(function () {
        supplementalLoadTimer = 0;
        startSupplementalPlayerData();
      }, 1500);
    }
    addPlayerCleanup(function () {
      if (supplementalIdleCallback && window.cancelIdleCallback) {
        window.cancelIdleCallback(supplementalIdleCallback);
      }
      supplementalIdleCallback = 0;
    });

    function scheduleStartupPlaybackRetry() {
      if (signal.aborted || startupPlaybackSettled || startupPlaybackRetryAttached) return;
      startupPlaybackRetryAttached = true;
      var retry = function () {
        video.removeEventListener('loadedmetadata', retry);
        video.removeEventListener('canplay', retry);
        video.removeEventListener('loadeddata', retry);
        video.removeEventListener('playing', retry);
        if (startupPlaybackRetryTimer) {
          clearPlayerTimeout(startupPlaybackRetryTimer);
          startupPlaybackRetryTimer = 0;
        }
        startupPlaybackRetryAttached = false;
        requestStartupPlayback('media-ready');
      };
      video.addEventListener('loadedmetadata', retry, { once: true });
      video.addEventListener('canplay', retry, { once: true });
      video.addEventListener('loadeddata', retry, { once: true });
      video.addEventListener('playing', retry, { once: true });
      // A play() request can be aborted after all readiness events have
      // already fired (for example while MSE finishes attaching). Do not
      // leave autoplay waiting for an event that will never fire.
      startupPlaybackRetryTimer = setPlayerTimeout(retry, 250);
      addPlayerCleanup(function () {
        video.removeEventListener('loadedmetadata', retry);
        video.removeEventListener('canplay', retry);
        video.removeEventListener('loadeddata', retry);
        video.removeEventListener('playing', retry);
        if (startupPlaybackRetryTimer) {
          clearPlayerTimeout(startupPlaybackRetryTimer);
          startupPlaybackRetryTimer = 0;
        }
      });
    }

    function requestStartupPlayback(reason) {
      if (signal.aborted || startupPlaybackSettled || startupPlaybackRequestPending || !video.paused) return Promise.resolve();
      startupPlaybackRequestPending = true;
      try {
        var playPromise = video.play();
        return Promise.resolve(playPromise).then(function () {
          startupPlaybackRequestPending = false;
          if (!video.paused) startupPlaybackSettled = true;
          else scheduleStartupPlaybackRetry();
        }).catch(function (err) {
          startupPlaybackRequestPending = false;
          // AbortError means the media request changed while play() was
          // pending. It is transient, not an autoplay-policy rejection.
          var blocked = err && err.name === 'NotAllowedError';
          if (blocked) {
            // Respect browser policy and leave the selected video paused for
            // an explicit Play action. Never force a hidden policy mute.
            startupPlaybackSettled = true;
            return;
          }
          if (reason !== 'media-ready') scheduleStartupPlaybackRetry();
        });
      } catch {
        startupPlaybackRequestPending = false;
        scheduleStartupPlaybackRetry();
        return Promise.resolve();
      }
    }

    function loadVideo(retries, transaction) {
      retries = retries || 0;
      var rootTransaction = !transaction;
      transaction = transaction || beginPlayerLoadTransaction();
      if (rootTransaction && playbackSession) playbackSession.beginSource('dash');
      try { requireCurrentPlayerLoadTransaction(transaction); } catch (err) { return Promise.reject(err); }
      // Only use ?refresh=1 on the very first attempt -- retries reuse cached extraction
      var loadUrl = (retries === 0) ? manifestUrl : manifestBaseUrl;
      // If an inline MPD was embedded in the HTML, use it as a data URI to
      // skip the manifest fetch (BaseURLs are already fully qualified server-side)
      if (retries === 0 && window.__inlineMPD) {
        var inlineMpd = window.__inlineMPD;
        window.__inlineMPDConsumedAt = performance.now();
        window.__inlineMPD = null;
        loadUrl = 'data:application/dash+xml;base64,' + btoa(inlineMpd);
        // Inline MPD means extraction already completed — set via directly
        stopStatusEvents();
        status.markExtractionDone();
        if (bootstrap.inlineVia) finalVia = bootstrap.inlineVia;
        setStreamVia('buffering...');
      } else {
        startStatusEvents();
      }
      var loadPromise = player.load(loadUrl, playerLoadStartTime).then(function (value) {
        requireCurrentPlayerLoadTransaction(transaction);
        return value;
      }).catch(function (dashErr) {
        if (isPlayerLoadAbort(dashErr, transaction)) throw playerLoadAbortError();
        if (isStartupTimeoutError(dashErr)) throw dashErr;
        if (dashErr.serverError) throw dashErr;
        // Check if server returned HLS/progressive JSON (don't use ?refresh=1 here --
        // caches were just populated by the player.load above)
        return fetchWithPlayerTimeout(manifestBaseUrl, startupTimeouts.manifestMs || 15000, transaction.signal).then(function (result) {
          requireCurrentPlayerLoadTransaction(transaction);
          var resp = result.response;
          var ct = resp.headers.get('content-type') || '';
          if (ct.includes('json')) {
            return Promise.resolve(result.data).then(function (data) {
              requireCurrentPlayerLoadTransaction(transaction);
              var source = playbackSourceFromResponse(data);
              if (source) {
                stopStatusEvents();
                finalVia = playbackSourceVia(source);
                setStreamVia('buffering...');
                return loadPlaybackSource(player, source, playerLoadStartTime).then(function (value) {
                  requireCurrentPlayerLoadTransaction(transaction);
                  return value;
                });
              }
              stopStatusEvents();
              var err = new Error(data.error || 'No suitable formats found');
              err.serverError = true;
              err.extractionRetryMs = manifestExtractionRetryMs(resp);
              // Only mark as permanent for truly unavailable content (premieres, etc.)
              err.permanent = /live event|Premieres in|not currently live/i.test(data.error);
              if (data.scheduledStart) err.scheduledStart = data.scheduledStart;
              throw err;
            });
          }
          throw dashErr;
        });
      }).catch(function (err) {
        if (isPlayerLoadAbort(err, transaction)) throw playerLoadAbortError();
        if (err.permanent) throw err;
        if (isStartupTimeoutError(err)) throw err;
        if (retries < 2 && err.extractionRetryMs > 0) {
          stopStatusEvents();
          setStreamVia('retrying extraction...');
          return waitForPlayerLoadDelay(err.extractionRetryMs, transaction)
            .then(function () { return loadVideo(retries + 1, transaction); });
        }
        // Only retry player load failures (not server extraction errors)
        if (retries < 2 && !err.serverError) {
          // If extraction is still in progress, wait for it to finish before retrying
          if (!status.extractionDone()) {
            return waitForExtractionCompletion(transaction)
              .then(function () { return loadVideo(retries + 1, transaction); });
          }
          return waitForPlayerLoadDelay(1000 * (retries + 1), transaction)
            .then(function () { return loadVideo(retries + 1, transaction); });
        }
        throw err;
      });
      return rootTransaction ? boundPlayerLoadTransaction(loadPromise, transaction) : loadPromise;
    }

    progress.bindExitCheckpoint();
    var recovery = createWatchRecovery({
      video, container, engine, player, playbackSession, manifestBaseUrl,
      manifestRequestTimeoutMs: startupTimeouts.manifestMs,
      expectedDuration: Number(bootstrap.duration) || 0,
      isLivePlayback, safePlayerCall, listen, setPlayerGlobal,
      startStatusEvents, setStreamVia, fetchWithPlayerTimeout,
      beginPlayerLoadTransaction, requireCurrentPlayerLoadTransaction, boundPlayerLoadTransaction,
      isPlayerLoadAbort, playerLoadAbortError,
      setLoadStartTime: function (time) { playerLoadStartTime = time; },
      setFinalVia: function (via) { finalVia = via; },
      onPlaybackEnded: function () {
        progress.saveWatchTimeOnExit();
        queue.requestAutoplayAdvance();
      },
      onSourceRecovered: function () { handledPlayerFailureGeneration = -1; },
      onRuntimeRecovered: function () { activateSuccessfulLoad({ reconnect: true }); },
      onPlayerFailure: handlePlayerFailure
    });
    listen(video, 'playing', function () {
      queue.onPlaybackStarted();
      startupPlaybackSettled = true;
      startupPlaybackRetryAttached = false;
      recovery.startStallWatch();
      startSupplementalPlayerData();
    });
    addPlayerCleanup(recovery.stopStallWatch);
    var activatedLoadGeneration = -1;
    function activateSuccessfulLoad(options) {
      options = options || {};
      var successfulLoadGeneration = engine._loadGeneration;
      stopStatusEvents();
      // Clean retry param from URL after successful load
      if (retryCount > 0) {
        manifestUrl = manifestBaseUrl;
        var cleanUrl = new URL(window.location);
        cleanUrl.searchParams.delete('retry');
        history.replaceState({}, '', cleanUrl.toString());
      }
      var revealed = false;
      function reveal() {
        if (
          revealed
        || signal.aborted
          || activatedLoadGeneration === successfulLoadGeneration
          || engine._state === 'error'
          || engine._loadGeneration !== successfulLoadGeneration
          || handledPlayerFailureGeneration === successfulLoadGeneration
          || !video.isConnected
          || !container.contains(video)
        ) return;
        revealed = true;
        activatedLoadGeneration = successfulLoadGeneration;
        if (playbackSession) playbackSession.markReady({
          loadGeneration: successfulLoadGeneration,
          provider: activePlaybackSourceType(player) || engine._providerName || ''
        });
        if (window._clearVisiblePlayerDeadline) window._clearVisiblePlayerDeadline();
        _playerReady = true;
        engine.videoUnavailable = false;
        container.classList.remove('player-fallback');
        container.classList.add('player-ready');
        if (finalVia) setStreamVia(finalVia);
        if (window._stopLoadTimer) window._stopLoadTimer();
        if (window._finishLoadingBar) window._finishLoadingBar();
        onPlaybackReady();
        if (!isLivePlayback()) {
          if (window.requestIdleCallback) {
            var chapterTask = window.requestIdleCallback(function () {
              if (!signal.aborted) loadChapters();
            }, { timeout: 1000 });
            addPlayerCleanup(function () {
              if (window.cancelIdleCallback) window.cancelIdleCallback(chapterTask);
            });
          } else {
            setPlayerTimeout(loadChapters, 100);
          }
        }
        progress.startPeriodicSave();
        if (options.reconnect) {
          startupPlaybackSettled = false;
          startupPlaybackRequestPending = false;
          startupPlaybackRetryAttached = false;
        }
        requestStartupPlayback('reveal');
        scheduleSupplementalPlayerDataFallback();
        if (typeof options.onReveal === 'function') options.onReveal();
      }
      // player.load() now resolves only after the current generation has a
      // real playable startup range (or a native media-readiness event).
      reveal();
    }

    attachPromise.then(function () {
      // A queue successor already owns a playable MediaSource. Loading here
      // would discard precisely the buffer that made the handoff seamless.
      if (signal.aborted) return;
      return adoptedPlaybackHandoff ? undefined : loadVideo();
    }).catch(function (error) {
      return recovery.recoverStartupSource(error);
    }).then(function () {
      activateSuccessfulLoad();
    }).catch(handlePlayerFailure);

    function replacePlayerWithError(message) {
      var errorDiv = document.createElement('div');
      errorDiv.className = 'player-error';
      errorDiv.textContent = String(message || 'Failed to load video');
      while (container.firstChild) container.removeChild(container.firstChild);
      container.appendChild(errorDiv);
      return errorDiv;
    }

    function handlePlayerFailure(err) {
      err = err || new Error('Native playback failed');
      if (signal.aborted || err.name === 'AbortError' || engine.destroyed || !video.isConnected || !container.contains(video)) return;
      var failureGeneration = err.loadGeneration == null ? engine._loadGeneration : err.loadGeneration;
      if (failureGeneration !== engine._loadGeneration) return;
      if (handledPlayerFailureGeneration === failureGeneration) return;
      handledPlayerFailureGeneration = failureGeneration;
      if (engine._telemetry && isStartupTimeoutError(err)) {
        engine._telemetry.record('startup-load-timeout', {
          loadGeneration: failureGeneration,
          phase: playbackSession ? playbackSession.phase : 'page-load'
        });
      }
      var scheduledRecovery = !!(err.permanent && err.scheduledStart);
      if (playbackSession) {
        if (scheduledRecovery && playbackSession.pauseDeadline) {
          playbackSession.pauseDeadline('scheduled-wait', { scheduledStart: err.scheduledStart });
        } else {
          playbackSession.fail(err);
        }
      }
      if (window._clearVisiblePlayerDeadline) window._clearVisiblePlayerDeadline();
      startupPlaybackSettled = true;
      startupPlaybackRequestPending = false;
      startupPlaybackRetryAttached = false;
      if (startupPlaybackRetryTimer) {
        clearPlayerTimeout(startupPlaybackRetryTimer);
        startupPlaybackRetryTimer = 0;
      }
      console.error('Player load error:', err);
      stopStatusEvents();
      setStreamVia('');
      if (err.permanent) engine.videoUnavailable = true;
      if (window._stopLoadTimer) window._stopLoadTimer();
      if (window._finishLoadingBar) {
        window._finishLoadingBar();
      }
      _playerReady = false;
      container.classList.remove('player-ready');
      container.classList.remove('player-buffering');
      container.classList.add('player-fallback');
      // Upcoming live event / premiere — show poster with countdown
      if (err.permanent && err.scheduledStart) {
        var countdownEnd = new Date(err.scheduledStart).getTime();
        if (!isFinite(countdownEnd)) {
          replacePlayerWithError('Failed to load video: ' + (err.message || err));
          return;
        }
        var oldRecoverySurface = container.querySelector('.player-recovery-surface');
        if (oldRecoverySurface) oldRecoverySurface.remove();
        var recoverySurface = document.createElement('div');
        recoverySurface.className = 'player-recovery-surface';
        var posterImg = document.createElement('img');
        posterImg.className = 'player-recovery-poster';
        posterImg.src = '/api/stream/' + videoId + '/poster';
        recoverySurface.appendChild(posterImg);
        var overlay = document.createElement('div');
        overlay.className = 'player-recovery-overlay';
        var countdownLabel = document.createElement('div');
        countdownLabel.className = 'player-recovery-label';
        countdownLabel.textContent = 'Live in';
        overlay.appendChild(countdownLabel);
        var countdownEl = document.createElement('div');
        countdownEl.className = 'player-recovery-countdown';
        overlay.appendChild(countdownEl);
        recoverySurface.appendChild(overlay);
        container.appendChild(recoverySurface);
        function fmtCountdown(sec) {
          var h = Math.floor(sec / 3600);
          var m = Math.floor((sec % 3600) / 60);
          var s = sec % 60;
          if (h > 0) return h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
          return m + ':' + (s < 10 ? '0' : '') + s;
        }
        var connectAttempts = 0;
        var scheduledConnectSessionStarted = false;
        function tryConnect() {
          connectAttempts++;
          if (!scheduledConnectSessionStarted && playbackSession && playbackSession.resumeDeadline) {
            scheduledConnectSessionStarted = true;
            playbackSession.resumeDeadline(
              startupTimeouts.sessionMs,
              'scheduled-connect',
              { scheduledStart: err.scheduledStart }
            );
          }
          countdownLabel.textContent = 'Connecting...';
          countdownEl.textContent = '';
          // Force fresh extraction by using ?refresh=1
          manifestUrl = manifestBaseUrl + '&refresh=1';
          engine.videoUnavailable = false;
          if (window._resetLoadTimer) window._resetLoadTimer();
          if (window._startLoadTimer) window._startLoadTimer();
          if (window._startLoadBar) window._startLoadBar();
          withPlayerRequestDeadline(function (signal) {
            signal.addEventListener('abort', abortCurrentLoad, { once: true });
            return loadVideo();
          }, startupTimeouts.manifestMs ? startupTimeouts.sourceLoadMs : 45000, 'Stream connection timed out').then(function () {
            activateSuccessfulLoad({
              reconnect: true,
              onReveal: function () {
                if (recoverySurface.parentElement) recoverySurface.parentElement.removeChild(recoverySurface);
              }
            });
          }).catch(function () {
            if (signal.aborted) return;
            stopStatusEvents();
            if (window._stopLoadTimer) window._stopLoadTimer();
            if (window._finishLoadingBar) window._finishLoadingBar();
            container.classList.add('player-fallback');
            if (connectAttempts < 5) {
              // Stream not ready yet — wait and retry
              countdownLabel.textContent = 'Waiting for stream...';
              var retryDelay = Math.min(10, connectAttempts * 3);
              countdownEl.textContent = '';
              setPlayerTimeout(tryConnect, retryDelay * 1000);
            } else {
              // Give up — show error with manual retry
              countdownLabel.textContent = 'Stream not available yet';
              countdownEl.textContent = '';
              var manualBtn = document.createElement('button');
              manualBtn.textContent = 'Retry';
              manualBtn.className = 'player-recovery-retry';
              manualBtn.addEventListener('click', function () {
                manualBtn.remove();
                connectAttempts = 0;
                tryConnect();
              });
              overlay.appendChild(manualBtn);
            }
          });
        }
        function tickCountdown() {
          var remaining = Math.max(0, Math.round((countdownEnd - Date.now()) / 1000));
          countdownEl.textContent = fmtCountdown(remaining);
          if (remaining <= 0) {
            tryConnect();
            return;
          }
          setPlayerTimeout(tickCountdown, 1000);
        }
        tickCountdown();
      } else if (err.permanent) {
        replacePlayerWithError('Failed to load video: ' + (err.message || err));
      } else if (retryCount === 0) {
        var retryDiv = replacePlayerWithError('Failed to load video: ' + (err.message || err));
        var retryBtn = document.createElement('button');
        retryBtn.textContent = 'Retry';
        retryBtn.style.cssText = 'margin-top:12px;padding:6px 18px;background:#333;color:#fff;border:1px solid #555;border-radius:4px;cursor:pointer';
        retryBtn.addEventListener('click', function () {
          retryBtn.disabled = true;
          retryBtn.textContent = 'Retrying...';
          var url = new URL(window.location);
          url.searchParams.set('retry', '1');
          window.location.href = url.toString();
        });
        retryDiv.appendChild(retryBtn);
      } else if (retryCount === 1) {
        replacePlayerWithError(bootstrap.cookieOperator ? 'Refreshing cookies and retrying...' : 'Retrying playback...');
        var refreshCookies = bootstrap.cookieOperator
          ? withPlayerRequestDeadline(function (signal) {
            return fetch('/api/cookies/refresh-auto', { method: 'POST', signal: signal });
          }, 15000, 'Cookie refresh timed out')
          : Promise.resolve();
        refreshCookies
          .catch(function () {})
          .then(function () {
            if (signal.aborted) return;
            var url = new URL(window.location);
            url.searchParams.set('retry', '2');
            window.location.href = url.toString();
          });
      } else {
        replacePlayerWithError('Failed to load video: ' + (err.message || err));
      }
    }
  }

  return { start, prepareVideo, isServerLive, isLivePlayback, getStreamToken: () => streamToken };
}
