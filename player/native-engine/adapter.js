import { mediaSeekRange } from './buffer-policy.js';
import {
  BUFFER_AHEAD,
  BUFFER_BEHIND,
  DEFAULT_BANDWIDTH_ESTIMATE,
  MAX_CONCURRENT_MEDIA_REQUESTS,
  STARTUP_BUFFER_GOAL,
} from './config.js';
import { getBufferedInfoFor } from './media-source.js';
import { mergeNetworkStats } from './networking.js';
import { clonePlain } from './timeline.js';
import { clamp, merge, setPath } from './utils.js';
import { maybePrepareLoopQualityUpgrade } from './video-quality.js';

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

export {
  PlayerAdapter,
  PlayerTelemetry,
};
