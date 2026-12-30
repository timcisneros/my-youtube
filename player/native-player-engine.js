import { NativeDashProvider } from './dash-provider.js';
import { NativeHlsProvider } from './hls-provider.js';
import { mediaSourceClass } from './media-source.js';
import { abortError, clamp, clonePlain } from './media-utils.js';
import {
  NativeNetworkingEngine,
  fetchManifest,
  isOnline,
  mergeNetworkStats,
  stampUri,
} from './native-network.js';
import { exposeNativePlayerTestHooks } from './native-test-hooks.js';
import {
  BUFFER_AHEAD,
  BUFFER_BEHIND,
  DEFAULT_BANDWIDTH_ESTIMATE,
  LIVE_PLAYBACK_STALL_RECOVERY_MS,
  MAX_CONCURRENT_MEDIA_REQUESTS,
  PLAYBACK_STALL_RECOVERY_MS,
  STARTUP_BUFFER_GOAL,
  STARTUP_READY_TIMEOUT_MS,
  STARTUP_STALL_RECOVERY_MS,
} from './playback-config.js';
import {
  MAX_RECOVERY_TRACE_ENTRIES,
  MAX_SOURCE_FAILOVER_ATTEMPTS,
  PlaybackRecoveryCoordinator,
  RECOVERY_STABLE_RESET_MS,
  attachPlaybackFailure,
  createPlaybackFailure,
} from './playback-recovery.js';
import { NativeUrlProvider, canPlayNativeHls } from './progressive-provider.js';
import { isNativeTerminalError, nativeTerminalError } from './provider-errors.js';
import { createProviderHost } from './provider-host.js';
import { maybePrepareLoopQualityUpgrade } from './provider-quality.js';
import {
  assignInternalMediaTime,
  clearMediaElement,
  getBufferAhead,
  getBufferedInfoFor,
  mediaSeekRange,
} from './provider-timeline.js';
import { merge } from './runtime-utils.js';

/**
 * PlayerEngine — native-first playback engine.
 *
 * The public API intentionally preserves the old player adapter shape so the
 * player UI can migrate without a redesign.
 */
(function () {
  'use strict';

  function inferPlaybackSourceType(url, mimeType) {
    url = String(url || '');
    if (isHlsMimeType(mimeType) || /\.m3u8(?:\?|$)/i.test(url)) return 'hls';
    if (isNativeMediaMimeType(mimeType) || isLikelyNativeUrl(url)) return 'progressive';
    return 'manifest';
  }

  function normalizePlaybackSource(source, fallbackUrl, fallbackMimeType) {
    if (typeof source === 'string') source = { url: source, mimeType: fallbackMimeType };
    source = source && typeof source === 'object' ? source : {};
    var url = String(source.url || fallbackUrl || '');
    var mimeType = String(source.mimeType || fallbackMimeType || '');
    var type = String(source.type || inferPlaybackSourceType(url, mimeType)).toLowerCase();
    if (type !== 'hls' && type !== 'progressive' && type !== 'dash' && type !== 'manifest') {
      type = inferPlaybackSourceType(url, mimeType);
    }
    if (!mimeType) {
      if (type === 'hls') mimeType = 'application/x-mpegurl';
      else if (type === 'progressive') mimeType = 'video/mp4';
      else if (type === 'dash') mimeType = 'application/dash+xml';
    }
    return {
      type: type,
      url: url,
      mimeType: mimeType,
      variants: Array.isArray(source.variants) ? source.variants.slice(0, 20) : [],
      selectedVariantId: source.selectedVariantId == null ? '' : String(source.selectedVariantId),
      via: String(source.via || '')
    };
  }

  function playbackSourceFromManifestJson(data) {
    data = data || {};
    if (data.source && data.source.url) return normalizePlaybackSource(data.source);
    if (data.hls) {
      return normalizePlaybackSource({
        type: 'hls',
        url: data.hls,
        mimeType: 'application/x-mpegurl',
        via: data.via
      });
    }
    if (data.progressive) {
      return normalizePlaybackSource({
        type: 'progressive',
        url: data.progressive,
        mimeType: 'video/mp4',
        variants: data.progressiveFormats,
        via: data.via
      });
    }
    return null;
  }

  function PlayerEngine(videoElement, opts) {
    this.video = videoElement;
    this.videoId = opts.videoId;
    this.background = opts.background === true;
    this.streamToken = opts.streamToken || '';
    this._playbackSession = opts.playbackSession || null;
    this.tokenRefreshUrl = opts.tokenRefreshUrl || ('/watch/token?v=' + encodeURIComponent(this.videoId));
    this.manifestUrl = '/api/stream/' + opts.videoId + '/dash.mpd?token=' + this.streamToken
      + (this._playbackSession && this._playbackSession.attemptId
        ? '&attempt=' + encodeURIComponent(this._playbackSession.attemptId) : '');
    this.isLive = false;
    this.videoUnavailable = false;
    this.destroyed = false;
    this.lastGoodTime = 0;

    this._listeners = {};
    this._serverDown = false;
    this._recovering = false;
    this._heldRequests = [];
    this._networkHoldStartedAt = 0;
    this._serverProbeController = null;
    this._serverProbeTimeoutMs = Math.max(100, Number(opts.serverProbeTimeoutMs) || 5000);
    this._refreshTokenPromise = null;
    this._cleanups = [];
    this._initialized = false;
    this._provider = null;
    this._providerName = '';
    this._finalVia = '';
    this._state = 'idle';
    this._fallbackReason = '';
    this._nativeTerminalReason = '';
    this._terminalError = null;
    this._terminalErrorGeneration = -1;
    this._terminalErrorPhase = '';
    this._terminalErrorCount = 0;
    this._loadStartedAt = 0;
    this._loadGeneration = 0;
    this._loadedUrl = '';
    this._loadedMimeType = '';
    this._loadedSource = null;
    this._activeLoadPromise = null;
    this._audioOnlyTransition = null;
    this._startupTransaction = null;
    this._startupReadyGeneration = -1;
    this._startupReadyTimeoutMs = Math.max(250, Number(opts.startupReadyTimeoutMs) || STARTUP_READY_TIMEOUT_MS);
    var configuredLoadDeadline = Number(opts.loadDeadlineTimeoutMs);
    this._loadDeadlineTimeoutMs = isFinite(configuredLoadDeadline) && configuredLoadDeadline > 0
      ? Math.max(250, configuredLoadDeadline)
      : Math.max(90000, this._startupReadyTimeoutMs + 1000);
    this._offlinePlayback = false;
    this._manifestFromServiceWorker = false;
    this._lastOfflineError = '';
    this._internalStallWatch = true;
    this._stallWatchTimer = 0;
    this._stallWatchLastTime = -1;
    this._stallWatchLastProgressAt = 0;
    this._stallWatchWaiting = false;
    this._stallWatchReportCount = 0;
    var configuredStallRecoveryDelay = Number(opts.stallRecoveryDelayMs) || 0;
    this._stallRecoveryDelayMs = configuredStallRecoveryDelay > 0
      ? Math.max(100, configuredStallRecoveryDelay)
      : 0;
    this.recovering = false;
    this.recoveryTransition = false;
    this.networkTrouble = false;
    var RecoveryCoordinator = window.PlayerRecoveryCoordinator || PlaybackRecoveryCoordinator;
    this._recoveryCoordinator = new RecoveryCoordinator(this, opts.recovery, {
      createFailure: createPlaybackFailure,
      maxSourceFailoverAttempts: MAX_SOURCE_FAILOVER_ATTEMPTS,
      stableResetMs: RECOVERY_STABLE_RESET_MS,
      maxTraceEntries: MAX_RECOVERY_TRACE_ENTRIES
    });
    this._networkingEngine = new NativeNetworkingEngine(this);
    this._player = new PlayerAdapter(this);
    this._providerHost = createProviderHost(this);
    if (this._playbackSession && this._playbackSession.controller) {
      var playbackSessionSignal = this._playbackSession.controller.signal;
      var engineForSession = this;
      var abortSessionWork = function () {
        engineForSession._networkingEngine.abortAll();
        engineForSession._cancelStartupReadiness(
          engineForSession._playbackSession.error || abortError()
        );
      };
      playbackSessionSignal.addEventListener('abort', abortSessionWork);
      this._cleanups.push(function () {
        playbackSessionSignal.removeEventListener('abort', abortSessionWork);
      });
    }
    // Production builds split telemetry out of the critical playback bundle.
    // The source build remains self-contained for debugging and direct use.
    this._telemetry = new (window.PlayerTelemetry || PlayerTelemetry)(this);
  }

  PlayerEngine.prototype.on = function (event, fn) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(fn);
    return this;
  };

  PlayerEngine.prototype.off = function (event, fn) {
    var list = this._listeners[event];
    if (!list) return this;
    if (!fn) { this._listeners[event] = []; return this; }
    this._listeners[event] = list.filter(function (f) { return f !== fn; });
    return this;
  };

  PlayerEngine.prototype.emit = function (event, data) {
    var list = this._listeners[event];
    if (!list) return;
    for (var i = 0; i < list.length; i++) {
      try { list[i](data); } catch (e) { console.error('[player-engine] listener error:', e); }
    }
  };

  PlayerEngine.prototype._addCleanup = function (fn) {
    if (typeof fn === 'function') this._cleanups.push(fn);
    return fn;
  };

  PlayerEngine.prototype._runCleanups = function () {
    var cleanups = this._cleanups.splice(0);
    for (var i = cleanups.length - 1; i >= 0; i--) {
      try { cleanups[i](); } catch (e) {}
    }
  };

  PlayerEngine.prototype._listen = function (target, event, fn, opts) {
    if (!target || !target.addEventListener || !target.removeEventListener) return fn;
    target.addEventListener(event, fn, opts);
    this._addCleanup(function () { target.removeEventListener(event, fn, opts); });
    return fn;
  };

  PlayerEngine.prototype._clearHeldRequests = function (reason) {
    var held = this._heldRequests.splice(0);
    if (this._networkingEngine && this._networkingEngine.stats) this._networkingEngine.stats.networkHeldRequestCount = 0;
    var err = new Error(reason || 'player-unloaded');
    for (var i = 0; i < held.length; i++) held[i](err);
  };

  PlayerEngine.prototype.init = function () {
    var self = this;
    if (this._initialized) return Promise.resolve();
    this._initialized = true;
    this._telemetry.attach();
    this._startInternalStallWatch();
    this._listen(this.video, 'timeupdate', function () {
      if (!self.video.seeking && !self.video.paused && isFinite(self.video.currentTime)) {
        self.lastGoodTime = self.video.currentTime;
        self._recoveryCoordinator.noteProgress(self.video.currentTime);
      }
    });
    this._listen(this.video, 'waiting', function () {
      if (self.video.ended || self.destroyed) return;
      var currentTime = Number(self.video.currentTime) || 0;
      var waitingStarted = !self._stallWatchWaiting;
      self._stallWatchWaiting = true;
      // Some media stacks emit repeated `waiting` events while remaining in
      // the same stalled state. Only the edge into waiting (or real clock
      // movement) starts a new watchdog window; repeated events must not keep
      // postponing recovery forever.
      if (waitingStarted || self._stallWatchLastTime < 0 || Math.abs(currentTime - self._stallWatchLastTime) >= 0.1) {
        self._stallWatchLastTime = currentTime;
        self._stallWatchLastProgressAt = Date.now();
      }
    });
    this._listen(this.video, 'playing', function () {
      self._stallWatchWaiting = false;
      self._stallWatchLastTime = Number(self.video.currentTime) || 0;
      self._stallWatchLastProgressAt = Date.now();
      self._recoveryCoordinator.notePlaying();
    });
    this._listen(this.video, 'pause', function () { self._resetInternalStallWatch(); });
    this._listen(this.video, 'ended', function () { self._resetInternalStallWatch(); });
    this._listen(this.video, 'error', function () {
      var e = self.video.error;
      if (!e || self.destroyed || self._serverDown || self._recovering) return;
      console.warn('[player-engine] video error code=' + e.code + ' provider=' + self._providerName);
      self._telemetry.record('video-error', { lastError: 'video-error-' + e.code });
      if (self._providerName === 'native-hls' && e.code === MediaError.MEDIA_ERR_DECODE) {
        // Appends and rendition changes cannot clear the media element's decode
        // error. Let source recovery attach a fresh MediaSource.
        self._completeNativeTerminalError(nativeTerminalError(self._provider, 'hls-video-decode-error'));
        return;
      }
      if (self._provider && self._provider.handleVideoError) {
        self._setRecovering(true);
        self._provider.handleVideoError(e).then(function () {
          if (self.destroyed) return;
          self._setRecovering(false);
          self._telemetry.record('recovery', { lastError: 'video-error-' + e.code });
          self.emit('recovery-end', { method: 'native', time: self.video.currentTime, via: self._finalVia });
        }).catch(function () {
          if (self.destroyed) return;
          self._setRecovering(false);
          self._completeNativeTerminalError(
            nativeTerminalError(self._provider, 'video-error-' + e.code),
            { phase: 'runtime' }
          );
        });
      }
    });
    return Promise.resolve();
  };

  PlayerEngine.prototype._startInternalStallWatch = function () {
    if (this._stallWatchTimer) return;
    var self = this;
    var intervalMs = this._stallRecoveryDelayMs
      ? Math.max(50, Math.min(1000, this._stallRecoveryDelayMs / 2))
      : 1000;
    this._stallWatchTimer = setInterval(function () {
      var provider = self._provider;
      if (
        self.destroyed
        || !provider
        || self._state === 'error'
        || self.video.ended
        || self.video.seeking
        || self.isRecovering()
        || (self.video.paused && !self._stallWatchWaiting)
      ) {
        // Play can emit waiting while the manifest is still selecting a provider.
        if (!provider || !self._stallWatchWaiting) self._resetInternalStallWatch();
        return;
      }
      var now = Date.now();
      var currentTime = Number(self.video.currentTime) || 0;
      if (self._stallWatchLastTime < 0 || Math.abs(currentTime - self._stallWatchLastTime) >= 0.1) {
        self._stallWatchLastTime = currentTime;
        self._stallWatchLastProgressAt = now;
        return;
      }
      var providerStarted = !!provider.startupBufferComplete;
      var liveProvider = !!provider.live;
      var threshold = self._stallRecoveryDelayMs
        || (providerStarted
          ? (liveProvider ? LIVE_PLAYBACK_STALL_RECOVERY_MS : PLAYBACK_STALL_RECOVERY_MS)
          : STARTUP_STALL_RECOVERY_MS);
      if (!self._stallWatchLastProgressAt) self._stallWatchLastProgressAt = now;
      if (now - self._stallWatchLastProgressAt < threshold) return;
      self._stallWatchLastProgressAt = now;
      self._stallWatchReportCount++;
      self._telemetry.record('stall-watchdog', {
        startup: !providerStarted,
        currentTime: currentTime
      });
      self.reportStall({ confirmedNoProgress: true });
    }, intervalMs);
  };

  PlayerEngine.prototype._resetInternalStallWatch = function () {
    this._stallWatchWaiting = false;
    this._stallWatchLastTime = -1;
    this._stallWatchLastProgressAt = 0;
  };

  PlayerEngine.prototype._stopInternalStallWatch = function () {
    if (this._stallWatchTimer) clearInterval(this._stallWatchTimer);
    this._stallWatchTimer = 0;
    this._resetInternalStallWatch();
  };

  PlayerEngine.prototype.getPlayer = function () { return this._player; };
  PlayerEngine.prototype.getVia = function () { return this._finalVia; };
  PlayerEngine.prototype.configure = function () { return this._player.configure.apply(this._player, arguments); };
  PlayerEngine.prototype.setTextController = function (controller) { this._textController = controller; };
  PlayerEngine.prototype.setLive = function (live) { this.isLive = live; };
  PlayerEngine.prototype.isRecovering = function () { return this._serverDown || this._recovering; };

  PlayerEngine.prototype.getRecoveryState = function () {
    return this._recoveryCoordinator.snapshot();
  };

  PlayerEngine.prototype.requestSourceRecovery = function (detail) {
    detail = detail || {};
    var generation = detail.loadGeneration == null ? this._loadGeneration : detail.loadGeneration;
    // Startup and runtime failures share one recovery budget and failed-source
    // ledger. The caller may execute the returned source command differently,
    // but it must never maintain a second source-selection state machine.
    if (this.destroyed || generation !== this._loadGeneration) return null;
    var error = detail.error || new Error(detail.reason || 'native-playback-failed');
    var failure = createPlaybackFailure(error, Object.assign({}, detail.failure || {}, {
      code: detail.failure && detail.failure.code ? detail.failure.code : (detail.reason || error.message),
      source: detail.provider || (detail.failure && detail.failure.source) || this._providerName,
      provider: detail.provider || (detail.failure && detail.failure.provider) || this._providerName,
      phase: detail.phase || (detail.failure && detail.failure.phase) || 'runtime',
      generation: generation,
      at: Math.max(Number(this.video.currentTime) || 0, Number(this.lastGoodTime) || 0)
    }));
    return this._recoveryCoordinator.requestSourceFailover(failure);
  };

  PlayerEngine.prototype.completeSourceRecovery = function (ticket, success, error) {
    return this._recoveryCoordinator.completeSourceFailover(ticket, success, error);
  };

  PlayerEngine.prototype.selectSourceRecovery = function (ticket, source) {
    return this._recoveryCoordinator.selectSource(ticket, source);
  };

  PlayerEngine.prototype._cancelStartupReadiness = function (err) {
    var transaction = this._startupTransaction;
    if (!transaction || transaction.settled) return false;
    transaction.settled = true;
    transaction.error = err || abortError();
    if (transaction.timer) clearTimeout(transaction.timer);
    transaction.timer = 0;
    var waiters = transaction.waiters.splice(0);
    for (var i = 0; i < waiters.length; i++) waiters[i].reject(transaction.error);
    return true;
  };

  PlayerEngine.prototype._beginStartupReadiness = function (generation) {
    this._cancelStartupReadiness(abortError());
    this._startupTransaction = {
      generation: generation,
      provider: null,
      attached: false,
      settled: false,
      ready: false,
      error: null,
      timer: 0,
      waiters: []
    };
    return this._startupTransaction;
  };

  PlayerEngine.prototype._markStartupAttached = function (provider, generation) {
    generation = generation == null ? this._loadGeneration : generation;
    var transaction = this._startupTransaction;
    if (
      !transaction
      || transaction.settled
      || transaction.generation !== generation
      || generation !== this._loadGeneration
      || this.destroyed
      || (provider && this._provider !== provider)
    ) return false;
    if (transaction.provider && transaction.provider !== provider) return false;
    transaction.provider = provider || this._provider;
    transaction.attached = true;
    if (this._playbackSession) this._playbackSession.transition('provider-attached', {
      loadGeneration: generation,
      provider: this._providerName || ''
    });
    if (transaction.provider) transaction.provider.loadGeneration = generation;
    if (this._state === 'loading') this._setState('buffering');
    if (!transaction.timer) {
      var self = this;
      var fireStartupDeadline = function () {
        if (self._startupTransaction !== transaction || transaction.settled) return;
        // A stalled media request can eat the whole window through retries.
        // Give it one 30s window (healthy YouTube throttle holds normally
        // release within ~20-25s), then perform one clean recovery with fresh
        // URLs. A second consecutive expiry is a real source failure; the
        // watch page can then move to HLS/progressive instead of displaying a
        // spinner through a third full window.
        var recoveryCycle = transaction.recoveryCycles || (transaction.recoveryCycles = 0);
        if (recoveryCycle < 1) {
          transaction.recoveryCycles = recoveryCycle + 1;
          self._telemetry.record('startup-recovery-granted', { loadGeneration: generation, cycle: recoveryCycle + 1 });
          var recoveryProvider = transaction.provider;
          // Upstream hangs (timeouts, not 403s) never trip the server's own
          // per-request healing, so recovery must mint a different URL set.
          var forcedRefresh = recoveryProvider && recoveryProvider.manifestUrl;
          if (forcedRefresh) {
            recoveryProvider.manifestUrl += (recoveryProvider.manifestUrl.indexOf('?') === -1 ? '?' : '&') + 'refresh=1';
          }
          var refresh = recoveryProvider && recoveryProvider._refreshPlaybackManifest
            ? Promise.resolve(recoveryProvider._refreshPlaybackManifest('startup-recovery', true))
            : Promise.resolve();
          // Fresh URLs must exist before the requeue, or the resumed fetches
          // reuse the same doomed set. Cap the wait so a hung manifest fetch
          // cannot silently eat the entire next window.
          var settleCap = new Promise(function (resolve) { setTimeout(resolve, 6000); });
          Promise.race([refresh.catch(function () {}), settleCap]).then(function () {
            if (forcedRefresh && recoveryProvider) {
              recoveryProvider.manifestUrl = recoveryProvider.manifestUrl.replace(/([?&])refresh=1/, '$1').replace(/[?&]$/, '');
            }
            if (self._startupTransaction !== transaction || transaction.settled || self.destroyed) return;
            // Install the forced-fresh URL set on a clean request slate.
            if (forcedRefresh) {
              try {
                if (recoveryProvider && recoveryProvider._abortRequests) {
                  recoveryProvider._abortRequests('startup-recovery');
                }
              } catch (recoveryError) {}
            }
            try {
              if (recoveryProvider && recoveryProvider.resumeAfterServerRecovery) {
                recoveryProvider.resumeAfterServerRecovery();
              }
            } catch (recoveryError) {}
            transaction.timer = setTimeout(fireStartupDeadline, self._startupReadyTimeoutMs);
          });
          return;
        }
        var err = nativeTerminalError(transaction.provider, 'startup-buffer-timeout');
        err.name = 'TimeoutError';
        self._telemetry.record('startup-buffer-timeout', { loadGeneration: generation });
        self._setRecovering(true);
        self._rejectStartupReadiness(transaction, err);
      };
      transaction.timer = setTimeout(fireStartupDeadline, this._startupReadyTimeoutMs);
    }
    return true;
  };

  PlayerEngine.prototype._rejectStartupReadiness = function (transaction, err) {
    if (!transaction || transaction !== this._startupTransaction || transaction.settled) return false;
    transaction.settled = true;
    transaction.error = err || nativeTerminalError(transaction.provider, 'startup-buffer-failed');
    if (transaction.timer) clearTimeout(transaction.timer);
    transaction.timer = 0;
    var waiters = transaction.waiters.splice(0);
    for (var i = 0; i < waiters.length; i++) waiters[i].reject(transaction.error);
    return true;
  };

  PlayerEngine.prototype._markStartupReady = function (provider, generation) {
    generation = generation == null ? this._loadGeneration : generation;
    var transaction = this._startupTransaction;
    if (
      !transaction
      || transaction.settled
      || transaction.generation !== generation
      || generation !== this._loadGeneration
      || this.destroyed
      || (provider && this._provider !== provider)
    ) return false;
    if (!transaction.attached && !this._markStartupAttached(provider, generation)) return false;
    if (transaction.provider && provider && transaction.provider !== provider) return false;
    transaction.settled = true;
    transaction.ready = true;
    if (transaction.timer) clearTimeout(transaction.timer);
    transaction.timer = 0;
    this._startupReadyGeneration = generation;
    if (this._playbackSession) this._playbackSession.transition('provider-ready', {
      loadGeneration: generation,
      provider: this._providerName || ''
    });
    this._recovering = false;
    var seekInProgress = !!(provider && (provider.seekBufferPending || provider.seekInteractionPending));
    if (!this._serverDown && !seekInProgress) this._setState('ready');
    var detail = { loadGeneration: generation, provider: this._providerName || '' };
    this.emit('startup-ready', detail);
    if (this._player) this._player.emit('startupready', detail);
    var waiters = transaction.waiters.splice(0);
    for (var i = 0; i < waiters.length; i++) waiters[i].resolve(detail);
    return true;
  };

  PlayerEngine.prototype.waitForStartupReady = function (generation) {
    generation = generation == null ? this._loadGeneration : generation;
    var transaction = this._startupTransaction;
    if (generation !== this._loadGeneration || this.destroyed) return Promise.reject(abortError());
    if (this._startupReadyGeneration === generation) {
      return Promise.resolve({ loadGeneration: generation, provider: this._providerName || '' });
    }
    if (!transaction || transaction.generation !== generation) {
      return Promise.reject(abortError());
    }
    if (transaction.ready) return Promise.resolve({ loadGeneration: generation, provider: this._providerName || '' });
    if (transaction.error) return Promise.reject(transaction.error);
    return new Promise(function (resolve, reject) {
      transaction.waiters.push({ resolve: resolve, reject: reject });
    });
  };

  PlayerEngine.prototype._withLoadDeadline = function (promise, generation) {
    if (this._playbackSession) return this._playbackSession.bound(promise, 'engine-load');
    var self = this;
    var timer = 0;
    var deadline = new Promise(function (_resolve, reject) {
      timer = setTimeout(function () {
        if (generation !== self._loadGeneration || self.destroyed) {
          reject(abortError());
          return;
        }
        var err = nativeTerminalError(self._provider, 'startup-load-timeout');
        err.name = 'TimeoutError';
        self._telemetry.record('startup-load-timeout', { loadGeneration: generation });
        reject(err);
      }, self._loadDeadlineTimeoutMs);
    });
    return Promise.race([promise, deadline]).then(function (value) {
      if (timer) clearTimeout(timer);
      return value;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  };

  PlayerEngine.prototype.load = function (url, startTime, mimeType) {
    return this.loadSource(normalizePlaybackSource({
      url: url || this.manifestUrl,
      mimeType: mimeType || ''
    }), startTime);
  };

  PlayerEngine.prototype.loadSource = function (source, startTime) {
    var self = this;
    if (this.destroyed) return Promise.reject(new Error('player-destroyed'));
    source = normalizePlaybackSource(source, this.manifestUrl);
    if (!source.url) return Promise.reject(new Error('playback-source-url-required'));
    var generation = ++this._loadGeneration;
    this._networkingEngine.abortAll();
    this._beginStartupReadiness(generation);
    this._resetInternalStallWatch();
    this._loadedSource = source;
    if (this._playbackSession) this._playbackSession.transition('engine-source-selected', {
      loadGeneration: generation,
      type: source.type || '',
      mimeType: source.mimeType || ''
    });
    this._loadedUrl = source.url;
    this._loadedMimeType = source.mimeType;
    this._pendingLoadStartTime = startTime != null && isFinite(Number(startTime)) && Number(startTime) >= 0
      ? Number(startTime)
      : null;
    this.setLive(false);
    this._loadStartedAt = performance.now();
    this._nativeTerminalReason = '';
    this._terminalError = null;
    this._terminalErrorGeneration = -1;
    this._terminalErrorPhase = '';
    this._telemetry.record('load-start');
    this._setState('loading');
    var loadWork = Promise.resolve().then(function () {
      return self._loadNative(source, generation);
    }).then(function () {
      if (generation !== self._loadGeneration) throw abortError();
      if (self._terminalError && self._terminalErrorGeneration === generation) throw self._terminalError;
      return seekToStartTime(self);
    }).then(function (value) {
      if (generation !== self._loadGeneration) throw abortError();
      // Test and extension providers opt into the readiness contract
      // explicitly; all built-in providers do so below.
      if (!self._provider || !self._provider._usesStartupReadiness) return value;
      return self.waitForStartupReady(generation).then(function () { return value; });
    });
    var trackedLoad = this._withLoadDeadline(loadWork, generation).catch(function (err) {
      if (generation !== self._loadGeneration || err && err.name === 'AbortError') throw abortError();
      if (self._playbackSession && err === self._playbackSession.error) throw err;
      if (err && err.serverError) throw err;
      self._recordOfflineLoadFailure(err);
      var terminalError = isNativeTerminalError(err)
        ? err
        : nativeTerminalError(self._provider, err && err.message ? err.message : 'native-load-failed');
      throw self._completeNativeTerminalError(terminalError, { phase: 'load', generation: generation });
    }).then(function (value) {
      if (generation === self._loadGeneration) self._pendingLoadStartTime = null;
      return value;
    }, function (err) {
      if (generation === self._loadGeneration) self._pendingLoadStartTime = null;
      throw err;
    });
    this._activeLoadPromise = trackedLoad;
    return trackedLoad.then(function (value) {
      if (self._activeLoadPromise === trackedLoad) self._activeLoadPromise = null;
      return value;
    }, function (err) {
      if (self._activeLoadPromise === trackedLoad) self._activeLoadPromise = null;
      throw err;
    });
  };

  PlayerEngine.prototype.getAudioOnlyState = function () {
    var configured = !!(
      this._player
      && this._player.config
      && this._player.config.streaming
      && this._player.config.streaming.audioOnly
    );
    var provider = this._provider;
    var supported = provider && provider.supportsAudioOnly
      ? provider.supportsAudioOnly()
      : (provider ? false : null);
    var active = provider && provider.isAudioOnly
      ? provider.isAudioOnly()
      : false;
    return {
      enabled: configured,
      active: !!active,
      supported: supported == null ? null : !!supported,
      provider: this._providerName || ''
    };
  };

  PlayerEngine.prototype.setAudioOnly = function (enabled) {
    var self = this;
    enabled = !!enabled;

    if (this.destroyed) return Promise.reject(new Error('player-destroyed'));
    if (this._audioOnlyTransition) {
      return this._audioOnlyTransition.catch(function () {}).then(function () {
        return self.setAudioOnly(enabled);
      });
    }
    if (this._activeLoadPromise) {
      return this._activeLoadPromise.catch(function () {}).then(function () {
        return self.setAudioOnly(enabled);
      });
    }

    // Do not mutate the provider-facing preference while another load is
    // choosing its topology. Queue the mode change behind that transaction so
    // the current generation finishes with the configuration it started with,
    // then perform one explicit audio/video reload at the preserved position.
    var previousEnabled = !!this._player.config.streaming.audioOnly;
    this._player.config.streaming.audioOnly = enabled;

    var provider = this._provider;
    var currentState = this.getAudioOnlyState();
    if (!provider || currentState.active === enabled || (enabled && currentState.supported === false)) {
      if (this._player) this._player.emit('audioonlychanged', currentState);
      return Promise.resolve(currentState);
    }

    var loadSource = this._loadedSource || normalizePlaybackSource({
      url: this._loadedUrl || this.manifestUrl,
      mimeType: this._loadedMimeType || ''
    });
    var position = Number(this.video.currentTime) || Number(this.lastGoodTime) || 0;
    var shouldResume = !this.video.paused && !this.video.ended;

    function restorePlayback() {
      if (shouldResume) return self.video.play().catch(function () {});
    }

    var transition = this.loadSource(loadSource, position).then(function () {
      return restorePlayback();
    }).then(function () {
      var state = self.getAudioOnlyState();
      self._telemetry.record('audio-only-change', state);
      self._player.emit('audioonlychanged', state);
      return state;
    }).catch(function (modeError) {
      // Changing playback mode is transactional. If the alternate topology
      // cannot start, restore the previous mode and playback position instead
      // of leaving the media element in a terminal half-loaded state.
      self._player.config.streaming.audioOnly = previousEnabled;
      return self.loadSource(loadSource, position).then(function () {
        return restorePlayback();
      }).then(function () {
        var restoredState = self.getAudioOnlyState();
        self._player.emit('audioonlychanged', restoredState);
        modeError.audioOnlyState = restoredState;
        throw modeError;
      });
    });
    this._audioOnlyTransition = transition;
    return transition.then(function (state) {
      if (self._audioOnlyTransition === transition) self._audioOnlyTransition = null;
      return state;
    }, function (err) {
      if (self._audioOnlyTransition === transition) self._audioOnlyTransition = null;
      throw err;
    });
  };

  PlayerEngine.prototype._loadResolvedSource = function (source) {
    source = normalizePlaybackSource(source);
    var url = source.url;
    if (source.via) {
      this._finalVia = source.via + (source.via.slice(-source.type.length - 1) === '/' + source.type ? '' : '/' + source.type);
      this.emit('via', this._finalVia);
    }
    if (source.type === 'hls') {
      var hlsUrl = stampUri(this, url);
      if (shouldUseFirstPartyHls(hlsUrl) || !canPlayNativeHls(this.video)) {
        if (!mediaSourceClass()) throw new Error('mse-unavailable');
        this._provider = new NativeHlsProvider(this._providerHost, hlsUrl);
      } else {
        this._provider = new NativeUrlProvider(this._providerHost, hlsUrl, 'hls', []);
      }
    } else if (source.type === 'progressive') {
      var variants = source.variants.map(function (variant) {
        if (!variant || typeof variant !== 'object') return variant;
        var copy = Object.assign({}, variant);
        if (source.selectedVariantId) copy.selected = String(copy.id) === source.selectedVariantId;
        return copy;
      });
      this._provider = new NativeUrlProvider(this._providerHost, url, 'progressive', variants);
    } else {
      throw new Error('playback-source-provider-required');
    }
    this._providerName = this._provider.name;
    if (!this.background) window._playerProvider = this._providerName;
    console.log('[player-engine] provider=' + this._providerName + ' mode=' + source.type);
    return this._provider.load();
  };

  PlayerEngine.prototype._loadNative = function (source, generation) {
    var self = this;
    source = normalizePlaybackSource(source, this.manifestUrl);
    if (generation != null && generation !== this._loadGeneration) return Promise.reject(abortError());
    this._destroyProvider();
    if (source.type === 'hls' || source.type === 'progressive') {
      return this._loadResolvedSource(source);
    }
    return fetchManifest(self, source.url).then(function (manifest) {
      if (generation != null && generation !== self._loadGeneration) throw abortError();
      self._recordManifestSource(manifest);
      self._finalVia = manifest.via || self._finalVia;
      if (manifest.via) self.emit('via', manifest.via);
      if (manifest.downloadedHeight) self.emit('downloaded-height', manifest.downloadedHeight);
      if (manifest.json) {
        var resolvedSource = playbackSourceFromManifestJson(manifest.json);
        if (resolvedSource) return self._loadResolvedSource(resolvedSource);
        var jsonErr = new Error(manifest.json.error || 'No suitable formats found');
        jsonErr.serverError = true;
        jsonErr.extractionRetryMs = manifest.extractionRetryMs;
        jsonErr.permanent = /live event|Premieres in|not currently live/i.test(jsonErr.message);
        if (manifest.json.scheduledStart) jsonErr.scheduledStart = manifest.json.scheduledStart;
        throw jsonErr;
      }
      if (!mediaSourceClass()) {
        // A warm watch page embeds the same manifest as a data URL. Only
        // substitute streams for this video's own manifest, never external MPDs.
        var streamPath = '/api/stream/' + encodeURIComponent(self.videoId) + '/';
        var target = new URL(source.url, window.location.href);
        var inline = source.url.indexOf('data:application/dash+xml;base64,') === 0;
        if (inline || (target.origin === window.location.origin && target.pathname === streamPath + 'dash.mpd')) {
          if (/<MPD\b[^>]*\btype=["']dynamic["']/i.test(manifest.text)) {
            if (canPlayNativeHls(self.video)) return self._loadResolvedSource({ type: 'hls', url: streamPath + 'hls.m3u8' });
          } else {
            // A bare container probe can be inconclusive without codecs.
            // Give the actual file a chance before retrying the same MPD.
            return self._loadResolvedSource({ type: 'progressive', url: streamPath + 'progressive' });
          }
        }
        throw new Error('mse-unavailable');
      }
      self._provider = new NativeDashProvider(self._providerHost, manifest.url, manifest.text);
      self._providerName = self._provider.name;
      if (!self.background) window._playerProvider = self._providerName;
      console.log('[player-engine] provider=native-dash');
      return self._provider.load();
    });
  };

  PlayerEngine.prototype._completeNativeTerminalError = function (err, options) {
    options = options || {};
    var generation = options.generation == null ? this._loadGeneration : options.generation;
    if (generation !== this._loadGeneration) return abortError();
    if (this._terminalError && this._terminalErrorGeneration === generation) return this._terminalError;
    var reason = err && err.message ? err.message : 'native-unsupported';
    if (!isNativeTerminalError(err)) err = nativeTerminalError(this._provider, reason);
    var phase = options.phase || (this._state === 'loading' ? 'load' : 'runtime');
    err.nativeTerminal = true;
    err.phase = phase;
    err.loadGeneration = generation;
    err.provider = this._providerName || 'native-terminal';
    err = attachPlaybackFailure(err, {
      code: reason,
      source: err.provider,
      provider: err.provider,
      phase: phase,
      generation: generation,
      at: Math.max(Number(this.video.currentTime) || 0, Number(this.lastGoodTime) || 0),
      permanent: !!err.permanent
    });
    var failure = err.playbackFailure;
    // Network requests already received bounded hold/retry treatment before a
    // provider can make them terminal. At that point the same URL is the
    // exhausted source, so the next coherent action is source failover rather
    // than entering another unbounded network wait.
    if (phase === 'runtime'
      && (failure.recoveryAction === 'wait-network' || failure.recoveryAction === 'refresh-auth')
      && failure.retryable) {
      failure = Object.assign({}, failure, {
        scope: 'source',
        recoveryAction: 'source-failover'
      });
      err.playbackFailure = failure;
    }
    this._nativeTerminalReason = reason;
    this._terminalError = err;
    this._terminalErrorGeneration = generation;
    this._terminalErrorPhase = phase;
    this._terminalErrorCount++;
    if (this._startupTransaction && this._startupTransaction.generation === generation) {
      this._rejectStartupReadiness(this._startupTransaction, err);
    }
    if (this._provider) {
      this._provider.lastError = reason;
      this._provider.fatalError = reason;
      this._provider.nativeUnsupportedReason = reason;
    } else {
      this._providerName = this._providerName || 'native-terminal';
      if (!this.background) window._playerProvider = this._providerName;
    }
    if (this._provider && this._provider.quiesce) {
      try { this._provider.quiesce('terminal-' + phase); } catch (quiesceError) {
        console.warn('[player-engine] provider terminal quiesce failed:', quiesceError);
      }
    }
    this._networkingEngine.abortAll();
    this._recovering = false;
    this._serverDown = false;
    this._stopServerProbe();
    this._clearHeldRequests('player-terminal');
    try { if (!this.video.paused) this.video.pause(); } catch (pauseError) {}
    this._setState('error');
    this._recoveryCoordinator.noteTerminalCandidate(failure);
    this._telemetry.record('native-unsupported', {
      lastError: reason,
      hlsEncryptionMethod: err && err.hlsEncryptionMethod ? err.hlsEncryptionMethod : '',
      hlsKeyFormat: err && err.hlsKeyFormat ? err.hlsKeyFormat : ''
    });
    var detail = {
      error: err,
      reason: reason,
      phase: phase,
      loadGeneration: generation,
      provider: err.provider,
      failure: failure
    };
    this.emit('terminal-error', detail);
    if (this._player) this._player.emit('error', detail);
    return err;
  };

  PlayerEngine.prototype._recordManifestSource = function (manifest) {
    var fromSw = !!(manifest && (manifest.swCached || manifest.swOffline || manifest.swSource));
    if (!fromSw) return;
    this._manifestFromServiceWorker = true;
    this._offlinePlayback = !!(manifest.swOffline || !isOnline());
  };

  PlayerEngine.prototype._recordOfflineSource = function (source, offline, cached) {
    if (cached) this._offlinePlayback = true;
    if (offline) this._offlinePlayback = true;
    if (source === 'miss') this._lastOfflineError = 'offline-cache-miss';
  };

  PlayerEngine.prototype._recordOfflineError = function (err) {
    this._offlinePlayback = true;
    this._lastOfflineError = err && err.message ? err.message : 'offline-native-playback-error';
  };

  PlayerEngine.prototype._recordOfflineLoadFailure = function (err) {
    if (this._offlinePlayback || this._manifestFromServiceWorker || !isOnline()) {
      this._recordOfflineError(err);
    }
  };

  PlayerEngine.prototype._setState = function (state) {
    if (this._state === state) return;
    var previousState = this._state;
    this._state = state;
    this.recovering = state === 'recovering';
    this.recoveryTransition = state === 'recovering' || state === 'seeking';
    this.networkTrouble = this._serverDown;
    console.debug('[player-engine] state=' + state + ' provider=' + (this._providerName || 'none'));
    var detail = { state: state, previousState: previousState, loadGeneration: this._loadGeneration };
    this.emit('state-change', detail);
    if (this._player) this._player.emit('statechanged', detail);
  };

  PlayerEngine.prototype._setRecovering = function (recovering) {
    this._recovering = recovering;
    var startupPending = !!(this._startupTransaction && !this._startupTransaction.settled);
    this._setState(recovering ? 'recovering' : (startupPending ? 'buffering' : 'ready'));
  };

  PlayerEngine.prototype.seekDuringRecovery = function (targetTime) {
    this.lastGoodTime = targetTime;
    if (this._provider && this._provider.seekDuringRecovery) {
      this._provider.seekDuringRecovery(targetTime);
    } else {
      this.video.currentTime = targetTime;
    }
  };

  PlayerEngine.prototype._destroyProvider = function () {
    if (this._provider) {
      try { this._provider.destroy(); } catch (e) {}
      this._provider = null;
    }
  };

  PlayerEngine.prototype._enterServerDown = function (reason) {
    if (this._serverDown || this.destroyed) return;
    this._serverDown = true;
    this.networkTrouble = true;
    this.lastGoodTime = this.video.currentTime || this.lastGoodTime || 0;
    this._recoveryCoordinator.beginNetworkHold(createPlaybackFailure(reason, {
      code: reason || 'network-error',
      kind: 'network',
      scope: 'request',
      source: this._providerName,
      provider: this._providerName,
      recoveryAction: 'wait-network',
      generation: this._loadGeneration,
      at: this.lastGoodTime
    }));
    console.log('[player-engine] server down (' + reason + '), lastGoodTime=' + this.lastGoodTime.toFixed(1));
    this.emit('server-down', reason);
    this._startServerProbe();
  };

  PlayerEngine.prototype._startServerProbe = function () {
    if (this._serverProbeTimer) return;
    var self = this;
    var startTime = Date.now();
    this._serverElapsedTimer = setInterval(function () {
      if (!self._serverDown) { clearInterval(self._serverElapsedTimer); return; }
      self.emit('server-down-elapsed', Math.floor((Date.now() - startTime) / 1000));
    }, 1000);
    function probe() {
      if (!self._serverDown || self.destroyed) return;
      var controller = new AbortController();
      self._serverProbeController = controller;
      var probeTimeout = setTimeout(function () { controller.abort(); }, self._serverProbeTimeoutMs);
      fetch(self.manifestUrl, { method: 'HEAD', signal: controller.signal })
        .then(function (r) {
          if (!self._serverDown) return;
          if (r.status === 401) {
            self._refreshToken();
          } else if (r.ok && !r.headers.get('X-SW-Cache')) {
            self._exitServerDown();
          }
        })
        .catch(function () {})
        .then(function () {
          clearTimeout(probeTimeout);
          if (self._serverProbeController === controller) self._serverProbeController = null;
          if (!self._serverDown || self.destroyed) return;
          self._serverProbeTimer = setTimeout(probe, 3000 + Math.random() * 2000);
        });
    }
    probe();
  };

  PlayerEngine.prototype._stopServerProbe = function () {
    if (this._serverProbeTimer) { clearTimeout(this._serverProbeTimer); this._serverProbeTimer = null; }
    if (this._serverElapsedTimer) { clearInterval(this._serverElapsedTimer); this._serverElapsedTimer = null; }
    if (this._serverProbeController) {
      try { this._serverProbeController.abort(); } catch (e) {}
      this._serverProbeController = null;
    }
  };

  PlayerEngine.prototype._exitServerDown = function () {
    if (!this._serverDown) return;
    this._serverDown = false;
    this.networkTrouble = false;
    this._stopServerProbe();
    this.lastGoodTime = Math.max(this.lastGoodTime, this.video.currentTime || 0);
    this._recoveryCoordinator.endNetworkHold();
    console.log('[player-engine] server back, releasing ' + this._heldRequests.length + ' held requests');
    if (this._provider && this._provider.resumeAfterServerRecovery) {
      try { this._provider.resumeAfterServerRecovery(); } catch (e) {
        console.warn('[player-engine] provider server recovery failed:', e);
      }
    }
    var held = this._heldRequests;
    this._heldRequests = [];
    for (var i = 0; i < held.length; i++) held[i]();
    this.emit('server-up');
    this.emit('recovery-end', { method: 'seamless', time: this.video.currentTime, via: this._finalVia });
  };

  PlayerEngine.prototype._waitForServerRecovery = function () {
    var self = this;
    if (!this._serverDown) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      self._heldRequests.push(function (err) {
        if (err) {
          reject(err);
          return;
        }
        if (self.destroyed) {
          reject(new Error('player-destroyed'));
          return;
        }
        resolve();
      });
    });
  };

  PlayerEngine.prototype._refreshToken = function () {
    if (this._refreshingToken) return this._refreshTokenPromise || Promise.resolve();
    this._refreshingToken = true;
    var self = this;
    var authFailure = false;
    this._refreshTokenPromise = fetch(this.tokenRefreshUrl)
      .then(function (r) {
        var contentType = r.headers.get('Content-Type') || '';
        var redirectedToLogin = r.redirected && /\/auth\/login(?:\?|$)/.test(r.url || '');
        if (r.status === 401 || r.status === 403 || redirectedToLogin || (r.ok && contentType.indexOf('json') === -1)) {
          authFailure = true;
        }
        if (!r.ok) throw new Error('Token refresh failed: ' + r.status);
        if (authFailure) throw new Error('Token refresh requires authentication');
        return r.json();
      })
      .then(function (data) {
        if (!data.token) throw new Error('No token in response');
        self._refreshingToken = false;
        self.streamToken = data.token;
        self.manifestUrl = '/api/stream/' + self.videoId + '/dash.mpd?token=' + data.token
          + (self._playbackSession && self._playbackSession.attemptId
            ? '&attempt=' + encodeURIComponent(self._playbackSession.attemptId) : '');
        self.emit('token-refreshed', data.token);
        if (self._serverDown) self._exitServerDown();
      })
      .catch(function (err) {
        self._refreshingToken = false;
        if (self.destroyed) return;
        if (authFailure) {
          self._stopServerProbe();
          self._serverDown = false;
          self.networkTrouble = false;
          self._clearHeldRequests('auth-expired');
          self.emit('auth-expired');
          return;
        }
        // A restarting or temporarily unavailable server is not an expired
        // browser session. Keep the request held and let the probe retry.
        console.warn('[player-engine] token refresh deferred:', err && err.message ? err.message : err);
      })
      .then(function () {
        self._refreshTokenPromise = null;
      });
    return this._refreshTokenPromise;
  };

  PlayerEngine.prototype._getBufferAhead = function () {
    return getBufferAhead(this.video);
  };

  PlayerEngine.prototype.unload = function () {
    this._loadGeneration++;
    this._networkingEngine.abortAll();
    this._cancelStartupReadiness(abortError());
    this._pendingLoadStartTime = null;
    this._resetInternalStallWatch();
    this._stopServerProbe();
    this._clearHeldRequests('player-unloaded');
    this._serverDown = false;
    this._recovering = false;
    this.recovering = false;
    this.recoveryTransition = false;
    this.networkTrouble = false;
    this._networkHoldStartedAt = 0;
    this._fallbackReason = '';
    this._nativeTerminalReason = '';
    this._terminalError = null;
    this._terminalErrorGeneration = -1;
    this._terminalErrorPhase = '';
    this._destroyProvider();
    this._providerName = '';
    if (!this.background) window._playerProvider = '';
    if (this._textController) {
      try { this._textController.setTextTrackVisibility(false); } catch (e) {}
      if ('activeTrackId' in this._textController) this._textController.activeTrackId = '';
    }
    clearMediaElement(this.video);
    this._setState('idle');
    return Promise.resolve();
  };

  PlayerEngine.prototype.destroy = function () {
    if (this.destroyed) return;
    this._loadGeneration++;
    this._networkingEngine.abortAll();
    this._cancelStartupReadiness(abortError());
    this._pendingLoadStartTime = null;
    this._stopInternalStallWatch();
    this._telemetry.record('unload-summary');
    this._telemetry.flush();
    this.destroyed = true;
    this._setState('destroyed');
    this._serverDown = false;
    this._recovering = false;
    this.recovering = false;
    this.recoveryTransition = false;
    this.networkTrouble = false;
    this._recoveryCoordinator.reset();
    this._stopServerProbe();
    this._clearHeldRequests('player-destroyed');
    this._networkHoldStartedAt = 0;
    this._destroyProvider();
    // Provider teardown aborts network/MSE work, but a detached media element
    // can continue playing already-buffered audio. Destruction is terminal:
    // pause and detach the source before a replacement player is initialized.
    clearMediaElement(this.video);
    this._runCleanups();
    this._telemetry.destroy();
    this._listeners = {};
  };

  PlayerEngine.prototype.reportStall = function (options) {
    if (this._serverDown) return;
    this._recoveryCoordinator.noteProviderRepair(createPlaybackFailure('playback-stall', {
      code: 'playback-stall',
      kind: 'stall',
      scope: 'provider',
      source: this._providerName,
      provider: this._providerName,
      recoveryAction: 'repair-provider',
      generation: this._loadGeneration,
      at: Number(this.video.currentTime) || 0
    }));
    this._telemetry.record('stall-report');
    if (this._provider && this._provider.reportStall) {
      this._provider.reportStall(options);
      return;
    }
    this._enterServerDown('stall');
  };

  var PlayerTelemetry = window.PlayerTelemetry || function PlayerTelemetryFallback(engine) {
    this.engine = engine;
    this.events = [];
    this.destroyed = false;
  };
  if (!window.PlayerTelemetry) {
    PlayerTelemetry.prototype.attach = function () {};
    PlayerTelemetry.prototype.record = function () {};
    PlayerTelemetry.prototype.scheduleFlush = function () {};
    PlayerTelemetry.prototype.flush = function () {};
    PlayerTelemetry.prototype.destroy = function () { this.destroyed = true; this.events = []; };
  }
  function PlayerAdapter(engine) {
    this.engine = engine;
    this.events = {};
    this.config = {
      abr: {
        enabled: true,
        // Use the browser's connection estimate only for the cold start. Real
        // media samples replace it immediately, but a known-fast connection
        // should not be forced through a visibly soft startup rendition.
        useNetworkInformation: true,
        // Match the mature Hls.js cold-start prior: a slow first connection is
        // much more expensive than one early conservative rendition, and real
        // segment samples promote quality immediately after playback begins.
        defaultBandwidthEstimate: DEFAULT_BANDWIDTH_ESTIMATE,
        // A queued player may inherit a measured estimate from the playback
        // session already using this connection. The successor's first real
        // segment sample replaces this warm-start prior normally.
        initialBandwidthSampleCount: 0,
        startupTargetHeight: 0,
        startupTargetIsManual: false,
        bandwidthUpgradeTarget: 0.85,
        bandwidthDowngradeTarget: 0.95,
        capLevelOnFPSDrop: true,
        restrictions: {}
      },
      streaming: {
        audioOnly: false,
        // Faster live rates are a catch-up policy. Once the provider reaches
        // its safe edge, real-time playback becomes the authoritative rate.
        resetCatchupRateAtLiveEdge: true,
        maxConcurrentRequests: MAX_CONCURRENT_MEDIA_REQUESTS,
        bufferingGoal: BUFFER_AHEAD,
        rebufferingGoal: 0.3,
        bufferBehind: BUFFER_BEHIND,
        startupBufferGoal: STARTUP_BUFFER_GOAL,
        seekBufferGoal: STARTUP_BUFFER_GOAL,
        retryParameters: {
          maxAttempts: 3,
          baseDelay: 250,
          backoffFactor: 2
        }
      },
      manifest: { availabilityWindowOverride: null },
      drm: { servers: {}, clearKeys: {} }
    };
    this.playbackRateChangeCount = 0;
    this.lastPlaybackRate = engine && engine.video && isFinite(engine.video.playbackRate) ? engine.video.playbackRate : 1;
    this.iframePreviewRequestCount = 0;
    this.iframePreviewSuccessCount = 0;
    this.iframePreviewMissCount = 0;
    this.lastIFramePreviewTime = -1;
    this.lastIFramePreviewTrackId = '';
  }

  PlayerAdapter.prototype.load = function (url, startTime, mimeType) {
    return this.engine.load(url, startTime, mimeType);
  };

  PlayerAdapter.prototype.loadSource = function (source, startTime) {
    return this.engine.loadSource(source, startTime);
  };

  PlayerAdapter.prototype.configure = function (keyOrConfig, value) {
    if (typeof keyOrConfig === 'string') {
      setPath(this.config, keyOrConfig, value);
    } else if (keyOrConfig) {
      merge(this.config, keyOrConfig);
    }
    if (this.engine._provider && this.engine._provider.configure) {
      this.engine._provider.configure(this.config);
    }
  };

  PlayerAdapter.prototype.getConfiguration = function () {
    return clonePlain(this.config);
  };

  PlayerAdapter.prototype.getAudioOnlyState = function () {
    return this.engine.getAudioOnlyState();
  };

  PlayerAdapter.prototype.setAudioOnly = function (enabled) {
    return this.engine.setAudioOnly(enabled);
  };

  PlayerAdapter.prototype.getNetworkingEngine = function () {
    return this.engine._networkingEngine;
  };

  PlayerAdapter.prototype.getPlaybackRate = function () {
    var rate = this.engine && this.engine.video ? Number(this.engine.video.playbackRate) : 1;
    return isFinite(rate) && rate > 0 ? rate : 1;
  };

  PlayerAdapter.prototype.setPlaybackRate = function (rate) {
    rate = Number(rate);
    if (!isFinite(rate)) return this.getPlaybackRate();
    rate = clamp(rate, 0.25, 2);
    var previous = this.getPlaybackRate();
    try { this.engine.video.playbackRate = rate; } catch (e) {}
    var current = this.getPlaybackRate();
    if (Math.abs(current - previous) > 0.001) {
      this.playbackRateChangeCount++;
      this.lastPlaybackRate = current;
      if (this.engine && this.engine._telemetry) this.engine._telemetry.record('playback-rate-change', { playbackRate: current });
      this.emit('ratechange', { playbackRate: current });
    }
    return current;
  };

  PlayerAdapter.prototype.trickPlay = function (rate) {
    return this.setPlaybackRate(rate);
  };

  PlayerAdapter.prototype.cancelTrickPlay = function () {
    return this.setPlaybackRate(1);
  };

  PlayerAdapter.prototype.getVariantTracks = function () {
    return this.engine._provider && this.engine._provider.getVariantTracks
      ? this.engine._provider.getVariantTracks()
      : [];
  };

  PlayerAdapter.prototype.getActiveVariantTrack = function () {
    return this.engine._provider && this.engine._provider.getActiveVariantTrack
      ? this.engine._provider.getActiveVariantTrack()
      : null;
  };

  PlayerAdapter.prototype.getPresentedVariantTrack = function () {
    return this.engine._provider && this.engine._provider.getPresentedVariantTrack
      ? this.engine._provider.getPresentedVariantTrack()
      : this.getActiveVariantTrack();
  };

  PlayerAdapter.prototype.getAudioTracks = function () {
    return this.engine._provider && this.engine._provider.getAudioTracks
      ? this.engine._provider.getAudioTracks()
      : [];
  };

  PlayerAdapter.prototype.getActiveAudioTrack = function () {
    return this.engine._provider && this.engine._provider.getActiveAudioTrack
      ? this.engine._provider.getActiveAudioTrack()
      : null;
  };

  PlayerAdapter.prototype.selectAudioTrack = function (track) {
    if (this.engine._provider && this.engine._provider.selectAudioTrack) {
      this.engine._provider.selectAudioTrack(track);
    }
  };

  PlayerAdapter.prototype.getTextTracks = function () {
    var tracks = this.engine._textController ? this.engine._textController.getTextTracks() : [];
    if (this.engine._textController && this.engine._textController.includesProviderTracks) return tracks;
    if (this.engine._provider && this.engine._provider.getTextTracks) {
      tracks = tracks.concat(this.engine._provider.getTextTracks());
    }
    return tracks;
  };

  PlayerAdapter.prototype.getActiveTextTrack = function () {
    var active = this.engine._textController ? this.engine._textController.getActiveTextTrack() : null;
    if (active) return active;
    return this.engine._provider && this.engine._provider.getActiveTextTrack ? this.engine._provider.getActiveTextTrack() : null;
  };

  PlayerAdapter.prototype.selectTextTrack = function (track) {
    if (this.engine._textController) {
      var controllerTracks = this.engine._textController.getTextTracks();
      var controllerMatch = controllerTracks.find(function (item) { return item.id === track.id; });
      if (controllerMatch) return this.engine._textController.selectTextTrack(track);
    }
    return this.engine._provider && this.engine._provider.selectTextTrack
      ? this.engine._provider.selectTextTrack(track)
      : Promise.resolve();
  };

  PlayerAdapter.prototype.setTextTrackVisibility = function (visible) {
    var controller = this.engine._textController;
    var provider = this.engine._provider;
    if (controller && controller.ownsTextRendering) {
      return Promise.resolve(controller.setTextTrackVisibility(visible)).then(function () {
        if (provider && provider.syncTextTrackSelection) {
          return provider.syncTextTrackSelection(controller.getActiveTextTrack(), visible);
        }
      });
    }
    var providerPromise = this.engine._provider && this.engine._provider.setTextTrackVisibility
      ? this.engine._provider.setTextTrackVisibility(visible)
      : Promise.resolve();
    if (this.engine._textController) {
      return Promise.resolve(this.engine._textController.setTextTrackVisibility(visible)).then(function () { return providerPromise; });
    }
    return providerPromise;
  };

  PlayerAdapter.prototype.getStats = function () {
    var stats = this.engine._provider && this.engine._provider.getStats
      ? this.engine._provider.getStats()
      : {};
    if (!this.engine._provider && this.engine._nativeTerminalReason) {
      stats.provider = this.engine._providerName || 'native-terminal';
      stats.mode = 'native-terminal';
      stats.fallbackReason = '';
      stats.lastError = this.engine._nativeTerminalReason;
      stats.fatalError = this.engine._nativeTerminalReason;
      stats.nativeUnsupportedReason = this.engine._nativeTerminalReason;
    }
    stats = mergeNetworkStats(this.engine, stats || {});
    stats.playbackRate = this.getPlaybackRate();
    stats.playbackRateChangeCount = this.playbackRateChangeCount || 0;
    stats.lastPlaybackRate = this.lastPlaybackRate || stats.playbackRate;
    stats.iframePreviewRequestCount = this.iframePreviewRequestCount || 0;
    stats.iframePreviewSuccessCount = this.iframePreviewSuccessCount || 0;
    stats.iframePreviewMissCount = this.iframePreviewMissCount || 0;
    stats.lastIFramePreviewTime = isFinite(this.lastIFramePreviewTime) ? this.lastIFramePreviewTime : -1;
    stats.lastIFramePreviewTrackId = this.lastIFramePreviewTrackId || '';
    var audioOnlyState = this.getAudioOnlyState();
    stats.audioOnlyEnabled = audioOnlyState.enabled;
    stats.audioOnly = audioOnlyState.active;
    stats.audioOnlySupported = audioOnlyState.supported;
    var recoveryState = this.engine._recoveryCoordinator.snapshot();
    stats.recoveryState = recoveryState.recoveryState;
    stats.sourceFailoverAttempts = recoveryState.sourceFailoverAttempts;
    stats.providerRepairAttempts = recoveryState.providerRepairAttempts;
    stats.networkHoldCount = recoveryState.networkHoldCount;
    stats.recoveryExhaustedCount = recoveryState.recoveryExhaustedCount;
    stats.failedSources = recoveryState.failedSources;
    stats.recoveryTrace = recoveryState.recoveryTrace;
    return stats;
  };

  PlayerAdapter.prototype.getIFrameTracks = function () {
    return this.engine._provider && this.engine._provider.getIFrameTracks
      ? this.engine._provider.getIFrameTracks()
      : [];
  };

  PlayerAdapter.prototype.getIFramePreview = function (time, trackId) {
    var self = this;
    this.iframePreviewRequestCount++;
    this.lastIFramePreviewTime = isFinite(Number(time)) ? Number(time) : -1;
    this.lastIFramePreviewTrackId = trackId || '';
    var promise = this.engine._provider && this.engine._provider.getIFramePreview
      ? this.engine._provider.getIFramePreview(time, trackId)
      : Promise.resolve(null);
    return Promise.resolve(promise).then(function (preview) {
      if (preview) self.iframePreviewSuccessCount++;
      else self.iframePreviewMissCount++;
      return preview;
    }, function (err) {
      self.iframePreviewMissCount++;
      throw err;
    });
  };

  PlayerAdapter.prototype.getBufferedInfo = function () {
    if (this.engine._provider && this.engine._provider.getBufferedInfo) {
      return this.engine._provider.getBufferedInfo();
    }
    return getBufferedInfoFor(this.engine.video, null, null);
  };

  PlayerAdapter.prototype.getPlayheadTime = function () {
    return this.engine && this.engine.video && isFinite(this.engine.video.currentTime)
      ? this.engine.video.currentTime
      : 0;
  };

  PlayerAdapter.prototype.getPresentationStartTime = function () {
    var range = this.getLiveRange();
    return range && isFinite(range.start) ? range.start : 0;
  };

  PlayerAdapter.prototype.seekRange = function () {
    if (this.engine._provider && this.engine._provider.seekRange) {
      return this.engine._provider.seekRange();
    }
    var range = this.getLiveRange();
    if (range && range.end > range.start) return range;
    return mediaSeekRange(this.engine.video);
  };

  PlayerAdapter.prototype.beginSeek = function (targetTime) {
    if (this.engine._provider && this.engine._provider.beginSeek) {
      return this.engine._provider.beginSeek(targetTime);
    }
    if (this.engine && this.engine._setState) this.engine._setState('seeking');
    return isFinite(Number(targetTime)) ? Number(targetTime) : (this.engine.video.currentTime || 0);
  };

  PlayerAdapter.prototype.commitSeek = function (targetTime) {
    if (this.engine._provider && this.engine._provider.commitSeek) {
      return this.engine._provider.commitSeek(targetTime);
    }
    var target = isFinite(Number(targetTime)) ? Number(targetTime) : (this.engine.video.currentTime || 0);
    try { this.engine.video.currentTime = target; } catch (e) {}
    return this.engine.video.currentTime || target;
  };

  PlayerAdapter.prototype.cancelSeek = function () {
    if (this.engine._provider && this.engine._provider.cancelSeek) {
      return this.engine._provider.cancelSeek();
    }
    if (this.engine && this.engine._setState && !this.engine._serverDown) this.engine._setState('ready');
  };

  PlayerAdapter.prototype.endSeek = function () {
    if (this.engine._provider && this.engine._provider.endSeek) {
      return this.engine._provider.endSeek();
    }
    if (this.engine && this.engine._setState && !this.engine._serverDown) this.engine._setState('ready');
  };

  PlayerAdapter.prototype.prepareLoopPlayback = function () {
    return maybePrepareLoopQualityUpgrade(this.engine && this.engine._provider);
  };

  PlayerAdapter.prototype.selectVariantTrack = function (track, clearBuffer) {
    if (this.engine._provider && this.engine._provider.selectVariantTrack) {
      this.engine._provider.selectVariantTrack(track, clearBuffer);
    }
  };

  PlayerAdapter.prototype.getAssetUri = function () {
    return this.engine._provider && this.engine._provider.isAdaptive ? this.engine._assetUri : null;
  };

  PlayerAdapter.prototype.isAbrSupported = function () {
    var provider = this.engine && this.engine._provider;
    if (!provider) return false;
    if (provider.supportsAbr) return provider.supportsAbr();
    return provider.isAdaptive === true;
  };

  PlayerAdapter.prototype.isLive = function () {
    return this.engine._provider && this.engine._provider.isLive ? this.engine._provider.isLive() : false;
  };

  PlayerAdapter.prototype.getLiveRange = function () {
    return this.engine._provider && this.engine._provider.getLiveRange ? this.engine._provider.getLiveRange() : null;
  };

  PlayerAdapter.prototype.seekToLiveEdge = function () {
    // An explicit live-edge action must win over a saved startup position even
    // if the provider is still completing its asynchronous initial load.
    if (this.engine) this.engine._pendingLoadStartTime = null;
    if (this.engine._provider && this.engine._provider.seekToLiveEdge) {
      this.engine._provider.seekToLiveEdge();
    }
  };

  PlayerAdapter.prototype.addEventListener = function (event, fn) {
    if (!this.events[event]) this.events[event] = [];
    this.events[event].push(fn);
  };

  PlayerAdapter.prototype.removeEventListener = function (event, fn) {
    var list = this.events[event];
    if (!list) return;
    this.events[event] = list.filter(function (f) { return f !== fn; });
  };

  PlayerAdapter.prototype.emit = function (event, detail) {
    if (this.engine && this.engine._telemetry) {
      if (event === 'loaded') this.engine._telemetry.record('loaded');
      if (event === 'variantchanged') this.engine._telemetry.record('quality-switch');
      if (event === 'audiotrackchanged') this.engine._telemetry.record('audio-switch');
      if (event === 'texttrackchanged') this.engine._telemetry.record('caption-switch');
    }
    var list = this.events[event] || [];
    for (var i = 0; i < list.length; i++) {
      try { list[i]({ type: event, detail: detail }); } catch (e) {}
    }
  };

  PlayerAdapter.prototype.destroy = function () {
    this.engine.destroy();
    return Promise.resolve();
  };

  PlayerAdapter.prototype.unload = function () {
    return this.engine.unload();
  };

  function isLikelyNativeUrl(url) {
    return /\.(m3u8|mp4|m4v|webm)(\?|$)/i.test(url);
  }

  function shouldUseFirstPartyHls(url) {
    return !!(mediaSourceClass() && url && url.indexOf('/api/stream/') !== -1 && /\.m3u8(\?|$)/i.test(url));
  }

  function isHlsMimeType(mimeType) {
    return /mpegurl|vnd\.apple\.mpegurl/i.test(mimeType || '');
  }

  function isNativeMediaMimeType(mimeType) {
    return /^(?:video|audio)\//i.test(mimeType || '');
  }

  function setPath(obj, path, value) {
    var parts = path.split('.');
    var cur = obj;
    for (var i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]]) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
  }

  function seekToStartTime(engine) {
    // A live-edge action can clear the pending value while load is in flight.
    if (engine._pendingLoadStartTime == null) return Promise.resolve();
    var target = Number(engine._pendingLoadStartTime);
    if (!isFinite(target) || target < 0) return Promise.resolve();
    try {
      var range = engine._player && engine._player.seekRange ? engine._player.seekRange() : mediaSeekRange(engine.video);
      if (range && range.end >= range.start) target = clamp(target, range.start, range.end);
      if (!engine._provider || !assignInternalMediaTime(engine._provider, target)) {
        engine.video.currentTime = target;
      }
    } catch (e) {}
    return Promise.resolve();
  }

  window.PlayerEngine = PlayerEngine;
  exposeNativePlayerTestHooks(seekToStartTime);
})();
