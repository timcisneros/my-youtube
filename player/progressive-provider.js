// Direct media-element playback and progressive rendition switching.

import { abortError, resolveUrl } from './media-utils.js';
import { isOnline } from './native-network.js';
import { nativeTerminalError } from './provider-errors.js';
import { codecFamily } from './provider-quality.js';
import {
  assignInternalMediaTime,
  getBufferAhead,
  getBufferedInfoFor,
  markStartupBufferReady,
  pendingLoadStartTime,
  summarizeBufferedInfo,
} from './provider-timeline.js';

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

function NativeUrlProvider(host, url, mode, variants) {
  this.host = host;
  this.video = host.video;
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
  this.assetUri = this.host.stampUri(this.url);
  // A progressive or native HLS response replaces the provisional MSE URL.
  if (this.video._watchSelection?.objectUrl) this.video._watchSelection.release();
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
      self.host?.markStartupAttached(self);
      self.host.emitPlayerEvent('loaded');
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
        var pos = self.video.currentTime || self.host.lastGoodTime || 0;
        self.video.src = self.host.stampUri(self.url);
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
  var position = Number(this.video.currentTime) || Number(this.host.lastGoodTime) || 0;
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
    self.assetUri = self.host.stampUri(self.url);
    self.retryCount = 0;
    self.variants.forEach(function (item) { item.active = item === variant; });
    self.host.emitPlayerEvent('variantchanged', self.getActiveVariantTrack());
    self.host.emitPlayerEvent('trackschanged');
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
    self.video.src = self.host.stampUri(previous.url);
    self.video.load();
  }
  this._variantSwitchCleanup = cleanup;
  this.video.addEventListener('loadedmetadata', onMetadata);
  this.video.addEventListener('loadeddata', onReady);
  this.video.addEventListener('canplay', onReady);
  this.video.addEventListener('error', onError);
  this.video.src = this.host.stampUri(variant.url);
  this.video.load();
  return true;
};

NativeUrlProvider.prototype.selectVariantTrack = function (track) {
  var variant = this.variants.find(function (item) {
    return item.id === String(track && track.id) || item.height === Number(track && track.height);
  });
  if (!variant || !variant.supported) return false;
  this.manualTrackId = variant.id;
  this.host.setAbrEnabled(false);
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
    fallbackReason: this.host ? (this.host.fallbackReason || '') : '',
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
    activeTextTrack: this.host?.getActiveTextTrack() ?? null,
    textTrackCount: this.host?.getTextTracks().length ?? 0,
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
    offlinePlayback: !!(this.host && this.host.offlinePlayback),
    manifestFromServiceWorker: !!(this.host && this.host.manifestFromServiceWorker),
    segmentCacheHitCount: 0,
    segmentCacheMissCount: 0,
    lastOfflineError: this.host ? (this.host.lastOfflineError || '') : '',
    nativeUnsupportedReason: this.nativeUnsupportedReason || '',
    fatalError: this.fatalError
  };
};

NativeUrlProvider.prototype.isLive = function () {
  if (this.mode === 'hls' && !isFinite(this.video.duration)) return true;
  return !!(this.host && this.host.live);
};

NativeUrlProvider.prototype._onWaiting = function () {
  if (this.destroyed) return;
  if (this.rebufferStartedAt || this.video.paused || this.video.seeking) return;
  this.rebufferStartedAt = performance.now();
  this.rebufferCount++;
  this.lastError = getBufferAhead(this.video) < 0.5 ? 'buffer-underrun' : this.lastError;
  this.host.recordTelemetry('rebuffer-start');
};

NativeUrlProvider.prototype._onPlaying = function () {
  if (this.destroyed) return;
  if (!this.rebufferStartedAt) return;
  this.rebufferDuration += (performance.now() - this.rebufferStartedAt) / 1000;
  this.rebufferStartedAt = 0;
  this.host.recordTelemetry('rebuffer-end');
};

NativeUrlProvider.prototype._onRuntimeError = function () {
  if (this.destroyed) return;
  if (this._variantSwitchInFlight || this._variantSwitchRollback) return;
  var mediaError = this.video.error;
  if (mediaError && mediaError.code === 2 && isOnline() && this.host && !this.host.serverDown) {
    this.lastError = 'native-url-network-error';
    this.host.reportServerDown(this.lastError);
    return;
  }
  if (this.host && this.host.serverDown) return;
  if (this.retryCount < 1) {
    this.retryCount++;
    this.recoveryCount++;
    this.lastError = 'native-url-runtime-error';
    this.host.recordTelemetry('recovery', { lastError: this.lastError });
    var pos = this.video.currentTime || this.host.lastGoodTime || 0;
    this.video.src = this.host.stampUri(this.url);
    this.video.load();
    try { if (pos > 0) this.video.currentTime = pos; } catch (e) {}
    return;
  }
  this.fatalError = 'native-url-error';
  this.lastError = 'native-url-error';
  if (this.host) {
    this.host.completeTerminalError(nativeTerminalError(this, 'native-url-error'));
  }
};

NativeUrlProvider.prototype.resumeAfterServerRecovery = function () {
  if (this.destroyed || !this.host || this.host.destroyed) return;
  var position = this.host.lastGoodTime || this.video.currentTime || 0;
  var wasLive = this.isLive();
  var shouldResume = !this.video.paused;
  var self = this;
  this.recoveryCount++;
  this.lastError = 'server-recovery';
  this.assetUri = this.host.stampUri(this.url);
  this.video.addEventListener('loadedmetadata', function restoreAfterServerRecovery() {
    if (!wasLive && position > 0) {
      try { self.video.currentTime = position; } catch (e) {}
    }
    if (shouldResume) self.video.play().catch(function () {});
  }, { once: true });
  this.video.src = this.assetUri;
  this.video.load();
};

function canPlayNativeHls(video) {
  if (!video || !video.canPlayType) return false;
  return !!(
    video.canPlayType('application/vnd.apple.mpegurl') ||
    video.canPlayType('application/x-mpegURL') ||
    video.canPlayType('audio/mpegurl')
  );
}

export { NativeUrlProvider, canPlayNativeHls };
