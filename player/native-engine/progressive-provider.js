import {
  assignInternalMediaTime,
  markStartupBufferReady,
  pendingLoadStartTime,
} from './buffer-policy.js';
import { abortError, nativeTerminalError } from './failures.js';
import { getBufferAhead, getBufferedInfoFor, summarizeBufferedInfo } from './media-source.js';
import { isOnline, stampUri } from './networking.js';
import { canPlayNativeHls } from './playback-source.js';
import { resolveUrl } from './utils.js';
import { codecFamily } from './variants.js';

function progressiveVariantPlayable(video, variant) {
  if (!variant || !variant.url) return false;
  if (!video || typeof video.canPlayType !== 'function' || !variant.mimeType) return true;
  var contentType = variant.mimeType;
  if (variant.codecs) contentType += '; codecs="' + variant.codecs + '"';
  try { return video.canPlayType(contentType) !== ''; } catch (e) { return true; }
}

function normalizeProgressiveVariants(video, url, variants) {
  var normalized = [];
  var ids = {};
  (Array.isArray(variants) ? variants : []).slice(0, 20).forEach(function (variant, index) {
    if (!variant || !variant.url) return;
    var id = String(variant.id == null ? index : variant.id);
    if (ids[id]) return;
    ids[id] = true;
    var item = {
      id: id,
      url: String(variant.url),
      width: Math.max(0, Number(variant.width) || 0),
      height: Math.max(0, Number(variant.height) || 0),
      bandwidth: Math.max(0, Number(variant.bandwidth) || 0),
      codecs: String(variant.codecs || ''),
      mimeType: String(variant.mimeType || 'video/mp4'),
      selected: variant.selected === true
    };
    item.supported = progressiveVariantPlayable(video, item);
    normalized.push(item);
  });
  if (!normalized.length) return normalized;
  var absoluteUrl = resolveUrl(url, window.location.href);
  var matched = normalized.find(function (variant) {
    return resolveUrl(variant.url, window.location.href) === absoluteUrl;
  });
  var active = (matched && matched.supported ? matched : null)
    || normalized.find(function (variant) { return variant.selected && variant.supported; })
    || normalized.find(function (variant) { return variant.supported; })
    || matched
    || normalized[0];
  normalized.forEach(function (variant) { variant.active = variant === active; });
  return normalized;
}

function NativeUrlProvider(engine, url, mode, variants) {
  this.engine = engine;
  this.video = engine.video;
  this.mode = mode || (url.indexOf('.m3u8') !== -1 ? 'hls' : 'progressive');
  this.variants = this.mode === 'progressive'
    ? normalizeProgressiveVariants(this.video, url, variants)
    : [];
  this.activeVariant = this.variants.find(function (variant) { return variant.active; }) || null;
  this.url = this.activeVariant ? this.activeVariant.url : url;
  this.name = 'native-url';
  // Multiple standalone muxed files are selectable, but they are not an
  // adaptive stream. Source changes require a transactional media reload.
  this.isAdaptive = false;
  this._usesStartupReadiness = true;
  this.retryCount = 0;
  this.recoveryCount = 0;
  this.rebufferCount = 0;
  this.rebufferStartedAt = 0;
  this.rebufferDuration = 0;
  this.lastError = '';
  this.fatalError = '';
  this.nativeUnsupportedReason = '';
  this.assetUri = '';
  this.startupBufferComplete = false;
  this.startupBufferStartedAt = 0;
  this.startupBufferMs = 0;
  this.destroyed = false;
  this._terminalQuiesced = false;
  this._loadCleanup = null;
  this._rejectLoad = null;
  this._variantSwitchInFlight = false;
  this._variantSwitchCleanup = null;
  this._variantRollbackCleanup = null;
  this._pendingProgressiveVariant = null;
  this._variantSwitchRollback = false;
  this.manualTrackId = '';
}

NativeUrlProvider.prototype.load = function () {
  var self = this;
  if (this.mode === 'hls' && !canPlayNativeHls(this.video)) return Promise.reject(new Error('hls-unsupported'));
  this.assetUri = stampUri(this.engine, this.url);
  this.video.src = this.assetUri;
  this.video.load();
  return new Promise(function (resolve, reject) {
    function cleanup() {
      self.video.removeEventListener('loadedmetadata', onLoaded);
      self.video.removeEventListener('error', onError);
      if (self._loadCleanup === cleanup) self._loadCleanup = null;
      self._rejectLoad = null;
    }
    function onLoaded() {
      if (self.destroyed) {
        cleanup();
        reject(abortError());
        return;
      }
      cleanup();
      self.video.addEventListener('waiting', self._boundWaiting = function () { self._onWaiting(); });
      self.video.addEventListener('playing', self._boundPlaying = function () { self._onPlaying(); });
      self.video.addEventListener('error', self._boundRuntimeError = function () { self._onRuntimeError(); });
      var initialTarget = pendingLoadStartTime(self);
      if (initialTarget != null) assignInternalMediaTime(self, initialTarget);
      self.startupBufferStartedAt = performance.now();
      self._boundStartupReady = function () { self._checkStartupReady(); };
      self.video.addEventListener('loadeddata', self._boundStartupReady);
      self.video.addEventListener('canplay', self._boundStartupReady);
      self.video.addEventListener('playing', self._boundStartupReady);
      if (self.engine && self.engine._markStartupAttached) self.engine._markStartupAttached(self);
      self.engine._player.emit('loaded');
      resolve();
      self._checkStartupReady();
    }
    function onError() {
      if (self.destroyed) {
        cleanup();
        reject(abortError());
        return;
      }
      if (self.retryCount < 1) {
        self.retryCount++;
        self.recoveryCount++;
        self.lastError = 'native-url-load-error';
        var pos = self.video.currentTime || self.engine.lastGoodTime || 0;
        self.video.src = stampUri(self.engine, self.url);
        self.video.load();
        if (pos > 0) {
          self.video.addEventListener('loadedmetadata', function restoreTime() {
            try { self.video.currentTime = pos; } catch (e) {}
          }, { once: true });
        }
        return;
      }
      cleanup();
      self.lastError = 'native-url-error';
      self.fatalError = 'native-url-error';
      reject(nativeTerminalError(self, 'native-url-error'));
    }
    self._loadCleanup = cleanup;
    self._rejectLoad = reject;
    self.video.addEventListener('loadedmetadata', onLoaded);
    self.video.addEventListener('error', onError);
  });
};

NativeUrlProvider.prototype._checkStartupReady = function () {
  if (this.destroyed || this.startupBufferComplete) return false;
  if (!this.video || this.video.readyState < 2) return false;
  var ready = markStartupBufferReady(this);
  if (this.startupBufferComplete) this._clearStartupReadyListeners();
  return ready;
};

NativeUrlProvider.prototype._clearStartupReadyListeners = function () {
  if (!this._boundStartupReady) return;
  this.video.removeEventListener('loadeddata', this._boundStartupReady);
  this.video.removeEventListener('canplay', this._boundStartupReady);
  this.video.removeEventListener('playing', this._boundStartupReady);
  this._boundStartupReady = null;
};

NativeUrlProvider.prototype.quiesce = function () {
  if (this._terminalQuiesced) return false;
  this._terminalQuiesced = true;
  this.destroyed = true;
  var rejectLoad = this._rejectLoad;
  if (this._loadCleanup) this._loadCleanup();
  if (rejectLoad) {
    try { rejectLoad(abortError()); } catch (e) {}
  }
  if (this._boundWaiting) this.video.removeEventListener('waiting', this._boundWaiting);
  if (this._boundPlaying) this.video.removeEventListener('playing', this._boundPlaying);
  if (this._boundRuntimeError) this.video.removeEventListener('error', this._boundRuntimeError);
  if (this._variantSwitchCleanup) this._variantSwitchCleanup();
  if (this._variantRollbackCleanup) this._variantRollbackCleanup();
  this._pendingProgressiveVariant = null;
  this._variantSwitchInFlight = false;
  this._variantSwitchRollback = false;
  this._clearStartupReadyListeners();
  return true;
};

NativeUrlProvider.prototype.destroy = function () {
  this.quiesce('destroy');
  this.video.removeAttribute('src');
  this.video.load();
};

NativeUrlProvider.prototype.getVariantTracks = function () {
  if (this.variants.length) {
    var activeId = this.activeVariant && this.activeVariant.id;
    return this.variants.map(function (variant) {
      return {
        id: variant.id,
        height: variant.height,
        width: variant.width,
        bandwidth: variant.bandwidth,
        codecs: variant.codecs,
        codecFamily: codecFamily(variant.codecs),
        capabilityStatus: variant.supported ? 'supported' : 'unsupported',
        supported: variant.supported,
        restricted: false,
        selectable: variant.supported,
        autoSelectable: false,
        smooth: true,
        powerEfficient: false,
        active: variant.id === activeId
      };
    });
  }
  var h = this.video.videoHeight || 0;
  return h ? [{ id: 'native', height: h, supported: true, selectable: true, autoSelectable: false, active: true }] : [];
};

NativeUrlProvider.prototype.getActiveVariantTrack = function () {
  var tracks = this.getVariantTracks();
  for (var i = 0; i < tracks.length; i++) if (tracks[i].active) return tracks[i];
  return tracks[0] || null;
};

NativeUrlProvider.prototype.getPresentedVariantTrack = function () {
  return this.getActiveVariantTrack();
};

NativeUrlProvider.prototype._flushProgressiveVariantSwitch = function () {
  var pending = this._pendingProgressiveVariant;
  this._pendingProgressiveVariant = null;
  if (pending && pending !== this.activeVariant && !this.destroyed) this._switchProgressiveVariant(pending);
};

NativeUrlProvider.prototype._switchProgressiveVariant = function (variant) {
  if (!variant || !variant.supported || variant === this.activeVariant || this.destroyed) return false;
  if (this._variantSwitchInFlight) {
    this._pendingProgressiveVariant = variant;
    return true;
  }
  var self = this;
  var previous = this.activeVariant;
  var position = Number(this.video.currentTime) || Number(this.engine.lastGoodTime) || 0;
  var shouldResume = !this.video.paused && !this.video.ended;
  this._variantSwitchInFlight = true;

  function cleanup() {
    self.video.removeEventListener('loadedmetadata', onMetadata);
    self.video.removeEventListener('loadeddata', onReady);
    self.video.removeEventListener('canplay', onReady);
    self.video.removeEventListener('error', onError);
    if (self._variantSwitchCleanup === cleanup) self._variantSwitchCleanup = null;
  }
  function onMetadata() {
    if (position > 0) assignInternalMediaTime(self, position);
  }
  function onReady() {
    cleanup();
    self._variantSwitchInFlight = false;
    self.activeVariant = variant;
    self.url = variant.url;
    self.assetUri = stampUri(self.engine, self.url);
    self.retryCount = 0;
    self.variants.forEach(function (item) { item.active = item === variant; });
    self.engine._player.emit('variantchanged', self.getActiveVariantTrack());
    self.engine._player.emit('trackschanged');
    if (shouldResume) self.video.play().catch(function () {});
    self._flushProgressiveVariantSwitch();
  }
  function onError() {
    cleanup();
    self._variantSwitchInFlight = false;
    self.lastError = 'progressive-quality-switch-failed';
    if (!previous) {
      self._onRuntimeError();
      return;
    }
    self._variantSwitchRollback = true;
    function cleanupRollback() {
      self.video.removeEventListener('loadedmetadata', restorePreviousVariant);
      self.video.removeEventListener('error', failedToRestoreVariant);
      if (self._variantRollbackCleanup === cleanupRollback) self._variantRollbackCleanup = null;
    }
    function restorePreviousVariant() {
      cleanupRollback();
      self._variantSwitchRollback = false;
      if (position > 0) assignInternalMediaTime(self, position);
      if (shouldResume) self.video.play().catch(function () {});
      self._flushProgressiveVariantSwitch();
    }
    function failedToRestoreVariant() {
      cleanupRollback();
      self._variantSwitchRollback = false;
      self._onRuntimeError();
    }
    self._variantRollbackCleanup = cleanupRollback;
    self.video.addEventListener('loadedmetadata', restorePreviousVariant);
    self.video.addEventListener('error', failedToRestoreVariant);
    self.video.src = stampUri(self.engine, previous.url);
    self.video.load();
  }
  this._variantSwitchCleanup = cleanup;
  this.video.addEventListener('loadedmetadata', onMetadata);
  this.video.addEventListener('loadeddata', onReady);
  this.video.addEventListener('canplay', onReady);
  this.video.addEventListener('error', onError);
  this.video.src = stampUri(this.engine, variant.url);
  this.video.load();
  return true;
};

NativeUrlProvider.prototype.selectVariantTrack = function (track) {
  var variant = this.variants.find(function (item) {
    return item.id === String(track && track.id) || item.height === Number(track && track.height);
  });
  if (!variant || !variant.supported) return false;
  this.manualTrackId = variant.id;
  this.engine._player.config.abr.enabled = false;
  return this._switchProgressiveVariant(variant);
};

NativeUrlProvider.prototype.configure = function () {
  // Progressive renditions are discrete files, so ABR configuration is not
  // applied. The quality menu exposes explicit manual choices only.
};

NativeUrlProvider.prototype.supportsAbr = function () { return false; };

NativeUrlProvider.prototype.getAudioTracks = function () {
  return [{ id: 'native', active: true, language: '', label: 'Default', bandwidth: 0, codecs: '', audioSamplingRate: 0 }];
};

NativeUrlProvider.prototype.getActiveAudioTrack = function () {
  return this.getAudioTracks()[0];
};

NativeUrlProvider.prototype.supportsAudioOnly = function () {
  return false;
};

NativeUrlProvider.prototype.isAudioOnly = function () {
  return false;
};

NativeUrlProvider.prototype.getBufferedInfo = function () {
  return getBufferedInfoFor(this.video, null, null);
};

NativeUrlProvider.prototype.getStats = function () {
  var quality = this.video.getVideoPlaybackQuality ? this.video.getVideoPlaybackQuality() : null;
  var bufferedInfo = this.getBufferedInfo();
  var bufferedSummary = summarizeBufferedInfo(bufferedInfo);
  return {
    provider: this.name,
    mode: this.mode,
    audioOnly: false,
    audioOnlySupported: false,
    isLive: this.isLive(),
    assetUri: this.assetUri || this.url,
    fallbackReason: this.engine ? (this.engine._fallbackReason || '') : '',
    bufferAhead: getBufferAhead(this.video),
    bufferedRangeCount: bufferedSummary.count,
    bufferedStart: bufferedSummary.start,
    bufferedEnd: bufferedSummary.end,
    activeVariant: this.getActiveVariantTrack(),
    activeAudio: this.getActiveAudioTrack(),
    audioTrackCount: this.getAudioTracks().length,
    variantCount: this.getVariantTracks().length,
    abrEnabled: false,
    abrSupported: false,
    activeTextTrack: this.engine && this.engine._player ? this.engine._player.getActiveTextTrack() : null,
    textTrackCount: this.engine && this.engine._player ? this.engine._player.getTextTracks().length : 0,
    droppedFrames: quality ? quality.droppedVideoFrames : 0,
    totalFrames: quality ? quality.totalVideoFrames : 0,
    rebufferCount: this.rebufferCount,
    rebufferDuration: this.rebufferDuration + (this.rebufferStartedAt ? (performance.now() - this.rebufferStartedAt) / 1000 : 0),
    startupBufferComplete: this.startupBufferComplete,
    startupBufferMs: this.startupBufferMs,
    recoveryCount: this.recoveryCount,
    quotaRecoveries: this.quotaRecoveries,
    lastError: this.lastError,
    lastHttpStatus: 0,
    offlinePlayback: !!(this.engine && this.engine._offlinePlayback),
    manifestFromServiceWorker: !!(this.engine && this.engine._manifestFromServiceWorker),
    segmentCacheHitCount: 0,
    segmentCacheMissCount: 0,
    lastOfflineError: this.engine ? (this.engine._lastOfflineError || '') : '',
    nativeUnsupportedReason: this.nativeUnsupportedReason || '',
    fatalError: this.fatalError
  };
};

NativeUrlProvider.prototype.isLive = function () {
  if (this.mode === 'hls' && !isFinite(this.video.duration)) return true;
  return !!(this.engine && this.engine.isLive);
};

NativeUrlProvider.prototype._onWaiting = function () {
  if (this.destroyed) return;
  if (this.rebufferStartedAt || this.video.paused || this.video.seeking) return;
  this.rebufferStartedAt = performance.now();
  this.rebufferCount++;
  this.lastError = getBufferAhead(this.video) < 0.5 ? 'buffer-underrun' : this.lastError;
  this.engine._telemetry.record('rebuffer-start');
};

NativeUrlProvider.prototype._onPlaying = function () {
  if (this.destroyed) return;
  if (!this.rebufferStartedAt) return;
  this.rebufferDuration += (performance.now() - this.rebufferStartedAt) / 1000;
  this.rebufferStartedAt = 0;
  this.engine._telemetry.record('rebuffer-end');
};

NativeUrlProvider.prototype._onRuntimeError = function () {
  if (this.destroyed) return;
  if (this._variantSwitchInFlight || this._variantSwitchRollback) return;
  var mediaError = this.video.error;
  if (mediaError && mediaError.code === 2 && isOnline() && this.engine && !this.engine._serverDown) {
    this.lastError = 'native-url-network-error';
    this.engine._enterServerDown(this.lastError);
    return;
  }
  if (this.engine && this.engine._serverDown) return;
  if (this.retryCount < 1) {
    this.retryCount++;
    this.recoveryCount++;
    this.lastError = 'native-url-runtime-error';
    this.engine._telemetry.record('recovery', { lastError: this.lastError });
    var pos = this.video.currentTime || this.engine.lastGoodTime || 0;
    this.video.src = stampUri(this.engine, this.url);
    this.video.load();
    try { if (pos > 0) this.video.currentTime = pos; } catch (e) {}
    return;
  }
  this.fatalError = 'native-url-error';
  this.lastError = 'native-url-error';
  if (this.engine && this.engine._completeNativeTerminalError) {
    this.engine._completeNativeTerminalError(nativeTerminalError(this, 'native-url-error'));
  }
};

NativeUrlProvider.prototype.resumeAfterServerRecovery = function () {
  if (this.destroyed || !this.engine || this.engine.destroyed) return;
  var position = this.engine.lastGoodTime || this.video.currentTime || 0;
  var wasLive = this.isLive();
  var shouldResume = !this.video.paused;
  var self = this;
  this.recoveryCount++;
  this.lastError = 'server-recovery';
  this.assetUri = stampUri(this.engine, this.url);
  this.video.addEventListener('loadedmetadata', function restoreAfterServerRecovery() {
    if (!wasLive && position > 0) {
      try { self.video.currentTime = position; } catch (e) {}
    }
    if (shouldResume) self.video.play().catch(function () {});
  }, { once: true });
  this.video.src = this.assetUri;
  this.video.load();
};

export {
  NativeUrlProvider,
};
