import {
  applyLivePlaybackRatePolicy,
  applyPendingLoadStartTime,
  assignInternalMediaTime,
  beginSeekOperation,
  cancelSeekOperation,
  completeSeekBuffer,
  finishSeekInteraction,
  invalidateSeekOperation,
  isInternalMediaSeek,
  jumpDeclaredManifestGap,
  markStartupBufferReady,
  mediaSeekRange,
  pendingLoadStartTime,
  playableSegmentEnd,
  resetProviderStallRecovery,
  sampleFramePressure,
  scheduleStallRecoveryVerification,
  seekOperationMatches,
  startupAbrUpgradeAllowed,
  startupBufferRequirement,
  startupReadinessTarget,
} from './buffer-policy.js';
import { presentedVariantTrack, videoQualityDescriptor } from './buffered-video-quality.js';
import {
  ABR_DOWNGRADE_BUFFER,
  ABR_SWITCH_COOLDOWN_MS,
  AbrController,
  abrUpgradeIsSafe,
  automaticAbrSwitchHasRunway,
  BUFFER_AHEAD,
  BUFFER_BEHIND,
  BUFFERED_SEEK_PADDING,
  DASH_MEDIA_REGROUP_DELAY_MS,
  DASH_MEDIA_REGROUP_MAX_ATTEMPTS,
  DASH_STABLE_TARGET_LATENCY,
  DEFAULT_BANDWIDTH_ESTIMATE,
  DEFAULT_TIME_TO_FIRST_BYTE_MS,
  effectiveBandwidthEstimate,
  LIVE_BUFFER_BEHIND,
  LIVE_MAX_LATENCY,
  MAX_CONCURRENT_MEDIA_REQUESTS,
  MAX_GAP_JUMP,
  SEGMENT_BUSY_WATCHDOG_MS,
  STALL_REBUILD_VERIFICATION_MS,
  STALL_REFILL_VERIFICATION_MS,
  STARTUP_BUFFER_GOAL,
} from './config.js';
import {
  advanceDynamicTemplateNumberSegments,
  annotateSegmentGeneration,
  cacheInitData,
  chooseDrmInfo,
  clearKeyJwkSet,
  dynamicTemplateLiveWindow,
  evictExpiredSegments,
  generationKeyForRep,
  mergeLiveReps,
  mergeStaticReps,
  normalizedClearKeys,
  parseMPD,
  parseSidx,
} from './dash-manifest.js';
import {
  abortError,
  dashNativeTerminalError,
  isNativeTerminalError,
  isQuotaExceeded,
  isRefreshableRequestError,
  isTransientRequestError,
  nativeTerminalError,
  rangeHttpError,
} from './failures.js';
import { nearestIFrameSegment } from './hls-playlist.js';
import {
  appendBuffer,
  appendQueueDepth,
  applyProviderPresentationState,
  bufferedContains,
  bufferedRanges,
  getBufferAhead,
  getBufferAheadAt,
  getBufferedInfoFor,
  nextBufferedGap,
  playableRangeAround,
  removeBufferBefore,
  resetSourceBuffer,
  sourceBufferIdentityGuard,
  summarizeBufferedInfo,
  trimBuffer,
  waitForVodSourceBufferQueue,
} from './media-source.js';
import { isSequenceLivePart, sequenceLiveMp4Payload } from './mp4.js';
import {
  fetchManifest,
  headerValue,
  NativeNetworkingEngine,
  nativeNetworkRequest,
  networkResponseOk,
  readServiceWorkerSource,
} from './networking.js';
import { isSegmentBusyOrDone } from './segment-identity.js';
import {
  fetchedSegments,
  markSegmentsCoveredByBuffer,
  markSegmentsForTime,
  markSegmentsUnappended,
  nextFetchedSegmentForAppend,
  pendingSegments,
  prepareSegmentsForRefill,
  reconcileDashSegmentLedgers,
  resetActiveSegmentRequests,
  segmentPriority,
  segmentsAppendedThroughEnd,
  segmentStateAtTime,
} from './segment-state.js';
import {
  clearNativeTextOverlay,
  reconcileDashTextRepresentations,
  selectNativeTextTrack,
  updateNativeTextOverlay,
} from './text-tracks.js';
import { addTimelineRegions } from './timeline.js';
import {
  clamp,
  countKeys,
  mergeUnique,
  removeItem,
  wait,
} from './utils.js';
import {
  activeAbrRestrictions,
  audioTrackForRep,
  capabilityAllowed,
  capabilityPlayable,
  capabilityPreferenceScore,
  capabilityStatus,
  codecFamily,
  compareAudioReps,
  compareVideoReps,
  defaultCapability,
  disconnectProviderViewport,
  effectiveRetryParameters,
  isBetterCandidate,
  isSupportedRepresentation,
  mediaCapabilityConfig,
  mime,
  observeProviderViewport,
  providerViewportMaxHeight,
  restrictedVariantCount,
  retryDelay,
  segmentMime,
  startupTargetVariant,
  textTrackForRep,
  variantManuallySelectable,
  variantRestricted,
  variantSelectable,
} from './variants.js';
import {
  abandonVideoQualityReplacementForSeek,
  beginVideoQualityReplacement,
  flushPendingVideoQualityReplacement,
  maybePrepareLoopQualityUpgrade,
  recordAppendedVideoQuality,
} from './video-quality.js';
import {
  clearVodEndOfStreamState,
  endedVodSchedulerIsIdle,
  finalizeVodEndOfStream,
  prepareVodStreamRefill,
  sourceBufferCoversPlayableEnd,
} from './vod-buffer.js';

function NativeDashProvider(engine, manifestUrl, manifestText) {
  this.engine = engine;
  this.video = engine.video;
  this.manifestUrl = manifestUrl;
  this.manifestText = manifestText;
  this.name = 'native-dash';
  this.isAdaptive = true;
  this._usesStartupReadiness = true;
  this.mediaSource = null;
  this.objectUrl = '';
  this.audio = null;
  this.audioReps = [];
  this.videoReps = [];
  this.activeVideo = null;
  this.audioOnly = false;
  this.blacklisted = {};
  this.abortController = null;
  this.destroyed = false;
  this._terminalQuiesced = false;
  this.fillTimer = null;
  this.bandwidth = engine._player.config.abr.defaultBandwidthEstimate || DEFAULT_BANDWIDTH_ESTIMATE;
  this.manualTrackId = null;
  this.controllers = [];
  this.requestGeneration = 0;
  this.appendFailures = 0;
  this.activeRanges = {};
  this.videoSwitchInFlight = false;
  this.pendingManualVideoSwitch = null;
  this.lastSwitchAt = 0;
  this.lastSwitchReason = 'startup';
  this.lastBandwidthSample = 0;
  this.bandwidthSamples = Math.max(0, Number(engine._player.config.abr.initialBandwidthSampleCount) || 0);
  this.bandwidthFast = 0;
  this.bandwidthSlow = 0;
  this.bandwidthFastAccumulator = 0;
  this.bandwidthSlowAccumulator = 0;
  this.bandwidthFastWeight = 0;
  this.bandwidthSlowWeight = 0;
  this.bandwidthTtfbEstimate = DEFAULT_TIME_TO_FIRST_BYTE_MS;
  this.bandwidthTtfbAccumulator = 0;
  this.bandwidthTtfbWeight = 0;
  this.lastFrameSampleAt = 0;
  this.lastDroppedFrames = 0;
  this.lastTotalFrames = 0;
  this.frameDropDownswitchCount = 0;
  this.lastFrameDropRatio = 0;
  this.recoveryCount = 0;
  this.rebufferCount = 0;
  this.rebufferStartedAt = 0;
  this.rebufferDuration = 0;
  this.lastError = '';
  this.lastHttpStatus = 0;
  this.stallReports = 0;
  this.stallRecoveryStage = 0;
  this.stallRecoveryVerificationTimer = 0;
  this.stallRecoveryVerificationAt = 0;
  this.quotaRecoveries = 0;
  this.unsupportedVideoCount = 0;
  this.unsupportedAudioCount = 0;
  this.live = false;
  this.liveWindow = null;
  this.startupLiveTarget = NaN;
  this.followLiveEdge = true;
  this.explicitDvrRewind = false;
  this.liveLatency = 0;
  this.atLiveEdge = false;
  this.liveCatchupRateResetCount = 0;
  this.liveTimelineAlignmentCount = 0;
  this.manifestRefreshCount = 0;
  this.manifestNetworkRefreshCount = 0;
  this.localManifestAdvanceCount = 0;
  this.manifestRefreshFailed = false;
  this.staleManifestResponseCount = 0;
  this.presentationEnded = false;
  this.minimumUpdatePeriod = 0;
  this.suggestedPresentationDelay = 0;
  this.manifestRefreshTimer = null;
  this.manifestRefreshPromise = null;
  this.manifestRefreshReasonInFlight = '';
  this.lastManifestRefreshStartedAt = 0;
  this.lastManifestPublishTime = NaN;
  this.gapJumpCount = 0;
  this.lastGapSize = 0;
  this.manifestGapJumpCount = 0;
  this.lastManifestGapSize = 0;
  this.capabilityProbeCount = 0;
  this.unsupportedCapabilityCount = 0;
  this.startupBufferComplete = false;
  this.startupBufferStartedAt = 0;
  this.startupBufferMs = 0;
  this.firstPlayableRange = null;
  this.seekBufferPending = false;
  this.seekInteractionPending = false;
  this.seekBufferReadyCount = 0;
  this.bufferedSeekCount = 0;
  this.seekCount = 0;
  this.seekCancelCount = 0;
  this.seekAbortCount = 0;
  this.seekGeneration = 0;
  this.activeSeekGeneration = 0;
  this.completedSeekGeneration = 0;
  this.lastSeekTarget = 0;
  this.lastSeekStartedAt = 0;
  this.lastSeekMs = 0;
  this._lastSeekHandledTarget = null;
  this._lastSeekHandledAt = 0;
  this._lastSeekHandledGeneration = 0;
  this.requestCancellationCount = 0;
  this.dashAppendTransactionCount = 0;
  this.dashStaleAppendAbortCount = 0;
  this.dashSourceBufferQueueDrainCount = 0;
  this.dashControlTransitionGeneration = 0;
  this.dashControlTransitionInFlight = null;
  this.dashControlTransitionCount = 0;
  this.dashControlTransitionCommitCount = 0;
  this.dashControlTransitionInvalidationCount = 0;
  this.dashStaleControlTransitionAbortCount = 0;
  this.dashStaleControlTransitionReleaseCount = 0;
  this.dashControlTransitionRollbackCount = 0;
  this.dashControlTransitionRollbackFailureCount = 0;
  this.dashSourceBufferConfigEpoch = 0;
  this.dashSourceBufferCommittedConfigEpoch = 0;
  this.dashSourceBufferConfigUncertain = false;
  this.dashSourceBufferReconcilePending = null;
  this.dashSourceBufferReconcileQueuedCount = 0;
  this.dashSourceBufferReconcileAttemptCount = 0;
  this.dashSourceBufferReconcileSuccessCount = 0;
  this.dashSourceBufferReconcileFailureCount = 0;
  this.lastDashSourceBufferReconcileError = '';
  this.lastDashSourceBufferRecoveryError = '';
  this.lastDashSourceBufferRebuildError = '';
  this.dashSegmentLedgerReconcileCount = 0;
  this.dashSegmentLedgerInvalidationCount = 0;
  this.videoBufferQualities = [];
  this.qualityReplacementGeneration = 0;
  this.qualityReplacementInFlight = null;
  this.pendingQualityReplacement = null;
  this.pendingLoopQualityUpgrade = false;
  this.qualityReplacementCount = 0;
  this.qualityReplacementFailureCount = 0;
  this.loopQualityPrewarmCount = 0;
  this.lastQualityReplacementReason = '';
  this.audioSwitchInFlight = false;
  this.pendingAudioSwitch = null;
  this.mediaFetchCompletedCount = 0;
  this.mediaFetchTotalMs = 0;
  this.mediaFetchRetryCount = 0;
  this.mediaUrlRefreshCount = 0;
  this.lastRecoveryReason = '';
  this.manifestRefreshReason = '';
  this.schedulerBackpressureCount = 0;
  this.lastSchedulerBackpressureAt = 0;
  this.schedulerDrainCount = 0;
  this.periodCount = 0;
  this.manifestProfile = '';
  this.manifestCompatibilityWarnings = [];
  this.textReps = [];
  this.imageReps = [];
  this.imageRepCount = 0;
  this.activeTextTrackId = '';
  this.textTrackVisibility = false;
  this.textCueCache = {};
  this.textLoadStates = {};
  this.lastTextTrackError = '';
  this.segmentCacheHitCount = 0;
  this.segmentCacheMissCount = 0;
  this.lastOfflineError = '';
  this.nativeRecoveryAttemptCount = 0;
  this.nativeRecoverySuccessCount = 0;
  this.lastNativeRecoveryReason = '';
  this.nativeRecoveryInProgress = false;
  this.nativeRecoveryReasons = {};
  this.periodTransitionCount = 0;
  this.sourceBufferRebuildAttemptCount = 0;
  this.sourceBufferRebuildSuccessCount = 0;
  this.sourceBufferRebuildRollbackCount = 0;
  this.sourceBufferRebuildRollbackFailureCount = 0;
  this.lastPeriodTransitionReason = '';
  this.lastPeriodTransitionError = '';
  this.drmInfo = null;
  this.mediaKeys = null;
  this.drmSessions = [];
  this.drmSessionCount = 0;
  this.drmLicenseRequestCount = 0;
  this.lastDrmError = '';
  this.nativeUnsupportedReason = '';
  this.fatalError = '';
  this.timelineRegions = [];
  this.timelineRegionKeys = {};
  this.lastTimelineRegion = null;
  this.manifestStartTime = null;
  this.imageSegmentCount = 0;
  this.liveToVodTransitionCount = 0;
  this.vodEndOfStreamCount = 0;
  this.vodEndOfStreamPending = false;
  this.vodEndOfStreamRetryCount = 0;
  this.vodEndOfStreamRefillPending = false;
  this.vodEndOfStreamReopenCount = 0;
  this.vodFinalDuration = 0;
  this._vodEndOfStreamRetryAttempt = 0;
  this._vodEndOfStreamScheduled = false;
  this._vodEndOfStreamRetryTimer = 0;
}

NativeDashProvider.prototype.load = function () {
  var self = this;
  var parsed = parseMPD(this.manifestText, this.manifestUrl);
  this.presentationEnded = parsed.type !== 'dynamic';
  this.lastManifestPublishTime = parsed.publishTime;
  applyProviderPresentationState(this, parsed.type === 'dynamic', parsed.duration);
  this.minimumUpdatePeriod = parsed.minimumUpdatePeriod || 0;
  this.suggestedPresentationDelay = parsed.suggestedPresentationDelay || 0;
  this.liveWindow = parsed.liveWindow || null;
  this.periodCount = parsed.periodCount || 0;
  this.manifestProfile = parsed.profile || '';
  this.manifestCompatibilityWarnings = parsed.warnings || [];
  this.textReps = parsed.text || [];
  this.imageReps = parsed.images || [];
  this.imageRepCount = this.imageReps.length;
  this.imageSegmentCount = this.imageReps.reduce(function (count, rep) { return count + ((rep.segments && rep.segments.length) || (rep.templateSegments && rep.templateSegments.length) || 0); }, 0);
  addTimelineRegions(this, parsed.timelineRegions || []);
  this.engine.setLive(this.live);
  this.unsupportedVideoCount = parsed.video.filter(function (rep) { return !isSupportedRepresentation(rep); }).length;
  this.unsupportedAudioCount = parsed.audio.filter(function (rep) { return !isSupportedRepresentation(rep); }).length;
  var supportedVideo = parsed.video.filter(function (rep) { return isSupportedRepresentation(rep); });
  var supportedAudio = parsed.audio.filter(function (rep) { return isSupportedRepresentation(rep); });
  return this._probeCapabilities(supportedVideo.concat(supportedAudio)).then(function () {
  // MediaCapabilities `smooth=false` is advice for automatic selection, not
  // proof that a rendition cannot play. Keep technically supported tracks
  // available for explicit viewer selection and let ABR prefer smooth ones.
  self.videoReps = supportedVideo.filter(function (rep) { return capabilityPlayable(self, rep); });
  self.audioReps = supportedAudio.filter(function (rep) { return capabilityPlayable(self, rep); });
  self.unsupportedCapabilityCount = supportedVideo.concat(supportedAudio).length - self.videoReps.length - self.audioReps.length;
  if (self.unsupportedCapabilityCount > 0) {
    self.engine._telemetry.record('capability-skip', { unsupportedCapabilityCount: self.unsupportedCapabilityCount });
  }
  self.audioReps.sort(function (a, b) { return compareAudioReps(a, b); });
  self.audio = self.audioReps[0] || null;
  self.audioOnly = !!self.engine._player.config.streaming.audioOnly;
  if (!self.audioOnly && !self.videoReps.length) throw nativeTerminalError(self, 'dash-no-supported-video');
  if (!self.audio) throw nativeTerminalError(self, 'dash-no-supported-audio');
  self.videoReps.sort(function (a, b) { return compareVideoReps(a, b); });
  self.activeVideo = self.audioOnly ? null : self.chooseVideoRep();
  self.startupBufferStartedAt = performance.now();
  if (self.audioOnly) {
    console.log('[native-dash] selected audio-only id=' + self.audio.id + ' codec=' + self.audio.codecs);
  } else {
    console.log('[native-dash] selected video id=' + self.activeVideo.id + ' height=' + self.activeVideo.height + ' codec=' + self.activeVideo.codecs);
  }

  self.engine._assetUri = self.manifestUrl;
  return self._ensureDrmReady().then(function () {
  return new Promise(function (resolve, reject) {
    self.mediaSource = new MediaSource();
    self.objectUrl = URL.createObjectURL(self.mediaSource);
    self.video.src = self.objectUrl;
    self.mediaSource.addEventListener('sourceopen', function () {
      self._open().then(function () {
        self.engine._player.emit('loaded');
        self.engine._player.emit('trackschanged');
        resolve();
      }).catch(reject);
    }, { once: true });
  });
  });
  });
};

NativeDashProvider.prototype._open = function () {
  var self = this;
  observeProviderViewport(this);
  this.mediaSource.duration = this.live ? Infinity : (this.duration || NaN);
  this.videoSb = this.activeVideo ? this.mediaSource.addSourceBuffer(mime(this.activeVideo)) : null;
  this.audioSb = this.mediaSource.addSourceBuffer(mime(this.audio));
  this.videoMime = this.activeVideo ? mime(this.activeVideo) : '';
  this.audioMime = mime(this.audio);
  if (this.videoSb) this.videoSb.mode = 'segments';
  this.audioSb.mode = 'segments';
  this.video.addEventListener('timeupdate', this._boundTick = function () { self._tick(); });
  this.video.addEventListener('seeking', this._boundSeek = function () {
    if (
      self._applyingInitialStart
      || (self.live && !self.startupBufferComplete)
      || (self.dashControlTransitionInFlight && self.dashControlTransitionInFlight.kind === 'recovery')
      || isInternalMediaSeek(self)
    ) return;
    self._onSeek();
  });
  this.video.addEventListener('seeked', this._boundSeeked = function () {
    if (self._applyingInitialStart || isInternalMediaSeek(self)) return;
    self.endSeek();
  });
  this.video.addEventListener('waiting', this._boundWaiting = function () { self._onWaiting(); });
  this.video.addEventListener('playing', this._boundPlaying = function () { self._onPlaying(); });
  var preparations = [this._prepareRep(this.audio)];
  if (this.activeVideo) preparations.unshift(this._prepareRep(this.activeVideo));
  return Promise.all(preparations).then(function () {
    // The SourceBuffers are independent. Append both init segments together
    // so slower devices do not pay two updateend waits before media can start.
    var initializations = [appendBuffer(
      self.audioSb,
      self.audio.initData,
      null,
      undefined,
      sourceBufferIdentityGuard(self, 'audioSb', self.audioSb)
    ).then(function () {
      self.audio._appendedInitKey = self.audio.generationKey || generationKeyForRep(self.audio);
    })];
    if (self.activeVideo) {
      initializations.unshift(appendBuffer(
        self.videoSb,
        self.activeVideo.initData,
        null,
        undefined,
        sourceBufferIdentityGuard(self, 'videoSb', self.videoSb)
      ).then(function () {
        self.activeVideo._appendedInitKey = self.activeVideo.generationKey || generationKeyForRep(self.activeVideo);
      }));
    }
    return Promise.all(initializations);
  }).then(function () {
    if (self.live) self._startNearLiveEdge();
    if (self.engine && self.engine._markStartupAttached) self.engine._markStartupAttached(self);
    self._tick(true);
    return applyPendingLoadStartTime(self).then(function () {
      self.fillTimer = setInterval(function () { self._tick(); }, 1000);
      self._scheduleManifestRefresh();
    });
  });
};

NativeDashProvider.prototype._ensureDrmReady = function () {
  var drmInfo = chooseDrmInfo([this.activeVideo, this.audio], this.engine._player.config.drm || {});
  if (!drmInfo) return Promise.resolve();
  this.drmInfo = drmInfo;
  if (!drmInfo.keySystem) {
    this.lastDrmError = 'dash-drm-unsupported';
    return Promise.reject(new Error(this.lastDrmError));
  }
  if (drmInfo.keySystem === 'com.widevine.alpha' && !drmInfo.licenseServerUrl) {
    this.lastDrmError = 'dash-widevine-license-unconfigured';
    return Promise.reject(dashNativeTerminalError(this, this.lastDrmError));
  }
  if (drmInfo.keySystem === 'com.microsoft.playready') {
    this.lastDrmError = 'dash-playready-unsupported';
    return Promise.reject(dashNativeTerminalError(this, this.lastDrmError));
  }
  if (drmInfo.keySystem !== 'org.w3.clearkey' && drmInfo.keySystem !== 'com.widevine.alpha') {
    this.lastDrmError = 'dash-drm-keysystem-unsupported';
    return Promise.reject(new Error(this.lastDrmError));
  }
  var clearKeys = normalizedClearKeys((this.engine._player.config.drm || {}).clearKeys || {});
  if (drmInfo.keySystem === 'org.w3.clearkey' && !drmInfo.licenseServerUrl && !countKeys(clearKeys)) {
    this.lastDrmError = 'dash-clearkey-license-unconfigured';
    return Promise.reject(new Error(this.lastDrmError));
  }
  if (!navigator.requestMediaKeySystemAccess) {
    this.lastDrmError = 'dash-eme-unavailable';
    return Promise.reject(new Error(this.lastDrmError));
  }
  var self = this;
  var config = {
    initDataTypes: ['cenc', 'keyids'],
    videoCapabilities: this.activeVideo ? [{ contentType: mime(this.activeVideo) }] : [],
    audioCapabilities: this.audio ? [{ contentType: mime(this.audio) }] : []
  };
  return navigator.requestMediaKeySystemAccess(drmInfo.keySystem, [config]).then(function (access) {
    return access.createMediaKeys();
  }).then(function (mediaKeys) {
    self.mediaKeys = mediaKeys;
    return self.video.setMediaKeys ? self.video.setMediaKeys(mediaKeys) : Promise.resolve();
  }).then(function () {
    self._boundEncrypted = function (event) { self._onEncrypted(event); };
    self.video.addEventListener('encrypted', self._boundEncrypted);
    self.engine._telemetry.record('drm-ready', { drmKeySystem: drmInfo.keySystem });
  }).catch(function (err) {
    self.lastDrmError = err && err.message ? err.message : 'dash-drm-setup-failed';
    throw new Error(self.lastDrmError);
  });
};

NativeDashProvider.prototype._onEncrypted = function (event) {
  if (!this.mediaKeys || !this.drmInfo) return;
  var session = this.mediaKeys.createSession();
  var self = this;
  this.drmSessions.push(session);
  this.drmSessionCount = this.drmSessions.length;
  session.addEventListener('message', function (messageEvent) {
    self._handleDrmMessage(session, messageEvent.message).catch(function (err) {
      self._completeDrmTerminalError(err && err.message ? err.message : 'dash-drm-license-failed');
    });
  });
  session.generateRequest(event.initDataType || 'cenc', event.initData).catch(function (err) {
    self._completeDrmTerminalError(err && err.message ? err.message : 'dash-drm-request-failed');
  });
};

NativeDashProvider.prototype._completeDrmTerminalError = function (reason) {
  this.lastDrmError = reason || 'dash-drm-runtime-failed';
  this.lastError = this.lastDrmError;
  this.fatalError = this.lastDrmError;
  this.nativeUnsupportedReason = this.lastDrmError;
  if (this.engine && this.engine._completeNativeTerminalError) {
    this.engine._completeNativeTerminalError(dashNativeTerminalError(this, this.lastDrmError));
  }
};

NativeDashProvider.prototype._handleDrmMessage = function (session, message) {
  var self = this;
  this.drmLicenseRequestCount++;
  if (this.drmInfo && this.drmInfo.keySystem === 'org.w3.clearkey') {
    var keys = clearKeyJwkSet((this.engine._player.config.drm || {}).clearKeys || {});
    if (!keys.keys.length) return Promise.reject(new Error('dash-clearkey-license-unconfigured'));
    return session.update(new TextEncoder().encode(JSON.stringify(keys))).then(function () {
      self.lastDrmError = '';
    });
  }
  if (!this.drmInfo || !this.drmInfo.licenseServerUrl) return Promise.reject(new Error('dash-drm-license-unconfigured'));
  return nativeNetworkRequest(this.engine, NativeNetworkingEngine.RequestType.LICENSE, {
    uris: [this.drmInfo.licenseServerUrl],
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: message
  }).then(function (resp) {
    if (!networkResponseOk(resp)) throw rangeHttpError(resp.status);
    return resp.data;
  }).then(function (license) {
    return session.update(license);
  }).then(function () {
    self.lastDrmError = '';
  });
};

NativeDashProvider.prototype._prepareRep = function (rep) {
  var self = this;
  if (rep.initData && rep.segments) return Promise.resolve(rep);
  if (rep.initUrl && rep.segments) {
    return this._fetchRange(rep.initUrl, rep.initRange || null, { measureBandwidth: false, phase: 'metadata' }).then(function (initData) {
      rep.initData = initData;
      cacheInitData(rep, rep.generationKey || generationKeyForRep(rep), initData);
      if (!rep.duration && rep.segments.length) rep.duration = rep.segments[rep.segments.length - 1].end;
      return rep;
    }).catch(function (err) {
      self.engine._enterServerDown('segmentlist-fetch');
      throw err;
    });
  }
  if (rep.initUrl && rep.templateSegments) {
    return this._fetchRange(rep.initUrl, null, { measureBandwidth: false, phase: 'metadata' }).then(function (initData) {
      if (isSequenceLivePart(rep.initUrl, 'init')) initData = sequenceLiveMp4Payload(initData, 'init');
      rep.initData = initData;
      cacheInitData(rep, rep.generationKey || generationKeyForRep(rep), initData);
      rep.segments = rep.templateSegments.slice();
      if (!rep.duration && rep.segments.length) rep.duration = rep.segments[rep.segments.length - 1].end;
      return rep;
    }).catch(function (err) {
      self.engine._enterServerDown('template-fetch');
      throw err;
    });
  }
  return Promise.all([
    this._fetchRange(rep.baseUrl, rep.initRange, { measureBandwidth: false, phase: 'metadata' }),
    this._fetchRange(rep.baseUrl, rep.indexRange, { measureBandwidth: false, phase: 'metadata' })
  ]).then(function (parts) {
    rep.initData = parts[0];
    cacheInitData(rep, rep.generationKey || generationKeyForRep(rep), parts[0]);
    rep.segments = parseSidx(parts[1], rep.indexRange.end).map(function (segment) {
      segment.url = rep.baseUrl;
      return segment;
    });
    if (!rep.segments.length) throw new Error('empty-sidx-' + rep.id);
    if (!rep.duration && rep.segments.length) rep.duration = rep.segments[rep.segments.length - 1].end;
    return rep;
  }).catch(function (err) {
    self.engine._enterServerDown('range-fetch');
    throw err;
  });
};

NativeDashProvider.prototype._fetchRange = function (url, range, opts) {
  var self = this;
  opts = opts || {};
  var generation = opts.generation || this.requestGeneration;
  var retry = effectiveRetryParameters(this);
  var attempts = opts.attempts || retry.maxAttempts;
  var attempt = opts.attempt || 1;
  var phase = opts.phase || 'media';
  var controller = new AbortController();
  this.controllers.push(controller);
  var started = performance.now();
  var headers = {};
  if (range) headers.Range = 'bytes=' + range.start + '-' + range.end;
  return nativeNetworkRequest(this.engine, NativeNetworkingEngine.RequestType.SEGMENT, {
    uris: [url],
    method: 'GET',
    headers: headers
  }, {
    signal: controller.signal,
    // Preserve the provider's retry budget before escalating a persistent
    // failure into the server-recovery hold shared by all playback traffic.
    disableNetworkHold: !opts.forceNetworkHold && attempt < attempts,
    forceNetworkHold: opts.forceNetworkHold || (attempt >= attempts && phase === 'media')
  }).then(function (resp) {
    removeItem(self.controllers, controller);
    if (generation !== self.requestGeneration) throw abortError();
    var swInfo = readServiceWorkerSource(resp);
    if (swInfo.cached) self.segmentCacheHitCount++;
    if (swInfo.offline && !swInfo.cached) {
      self.segmentCacheMissCount++;
      self.lastOfflineError = 'offline-cache-miss';
    }
    if (swInfo.cached || swInfo.offline || swInfo.source) {
      self.engine._recordOfflineSource(swInfo.source, swInfo.offline, swInfo.cached);
    }
    if (resp.status === 401 || resp.status === 403 || resp.status >= 500) {
      self.lastHttpStatus = resp.status;
      if (swInfo.offline) {
        self.lastOfflineError = 'offline-segment-http-' + resp.status;
        self.engine._recordOfflineError(new Error(self.lastOfflineError));
      }
      if (phase !== 'media') self.engine._enterServerDown(resp.status === 401 ? 'token-expired' : 'server-error');
      if (phase === 'media' && resp.status === 401) self.engine._refreshToken();
      var authFailure = rangeHttpError(resp.status);
      authFailure.sourceExhausted = headerValue(resp.headers, 'x-stream-source-exhausted') || '';
      throw authFailure;
    }
    if (resp.status === 408 || resp.status === 429) {
      self.lastHttpStatus = resp.status;
      var rangeFailure = rangeHttpError(resp.status);
      rangeFailure.sourceExhausted = headerValue(resp.headers, 'x-stream-source-exhausted') || '';
      throw rangeFailure;
    }
    if (!networkResponseOk(resp) && resp.status !== 206) {
      self.lastHttpStatus = resp.status;
      if (swInfo.offline) {
        self.lastOfflineError = 'offline-segment-http-' + resp.status;
        self.engine._recordOfflineError(new Error(self.lastOfflineError));
      }
      var mediaFailure = rangeHttpError(resp.status);
      mediaFailure.sourceExhausted = headerValue(resp.headers, 'x-stream-source-exhausted') || '';
      throw mediaFailure;
    }
    var buf = resp.data;
    if (generation !== self.requestGeneration) throw abortError();
    if (opts.measureBandwidth !== false) {
      self._recordBandwidthSample(
        buf.byteLength,
        resp.timeMs || Math.max(1, performance.now() - started),
        resp.timeToFirstByteMs
      );
    }
    return buf;
  }).catch(function (err) {
    removeItem(self.controllers, controller);
    if (err.name === 'AbortError') throw abortError();
    if (generation !== self.requestGeneration) {
      // A real HTTP or network failure on a superseded request still
      // describes the health of this URL. Surface it instead of masking it
      // as an abort — persistent URL death must reach segment recovery
      // planning even when ABR switched renditions mid-flight. Retrying a
      // dead request generation only delays the current one's recovery.
      err.staleRequestGeneration = true;
      self._recordRangeError(err);
      throw err;
    }
    if (!err.sourceExhausted && attempt < attempts && isTransientRequestError(err)) {
      var delay = retryDelay(retry, attempt);
      self._recordRangeRecovery(err);
      console.warn('[native-dash] retrying range request attempt=' + (attempt + 1) + ' reason=' + err.message);
      return wait(delay).then(function () {
        return self._fetchRange(url, range, {
          generation: generation,
          measureBandwidth: opts.measureBandwidth,
          phase: phase,
          attempts: attempts,
          attempt: attempt + 1
        });
      });
    }
    self._recordRangeError(err);
    throw err;
  });
};

NativeDashProvider.prototype._recordRangeRecovery = function (err) {
  this.recoveryCount++;
  this.mediaFetchRetryCount++;
  this.lastError = err && err.message ? err.message : 'range-retry';
  this.lastRecoveryReason = this.lastError;
  if (err && err.status) this.lastHttpStatus = err.status;
};

NativeDashProvider.prototype._recordRangeError = function (err) {
  this.lastError = err && err.message ? err.message : 'range-error';
  if (err && err.status) this.lastHttpStatus = err.status;
};

NativeDashProvider.prototype._recordBandwidthSample = function (byteLength, elapsedMs, timeToFirstByteMs) {
  AbrController.recordBandwidthSample(this, byteLength, elapsedMs, timeToFirstByteMs);
};

NativeDashProvider.prototype._probeCapabilities = function (reps) {
  var self = this;
  if (!navigator.mediaCapabilities || !navigator.mediaCapabilities.decodingInfo) {
    reps.forEach(function (rep) { rep.capability = defaultCapability(rep); });
    return Promise.resolve();
  }
  return Promise.all(reps.map(function (rep) {
    self.capabilityProbeCount++;
    return navigator.mediaCapabilities.decodingInfo(mediaCapabilityConfig(rep)).then(function (info) {
      rep.capability = {
        probed: true,
        supported: info.supported !== false,
        smooth: info.smooth !== false,
        powerEfficient: info.powerEfficient === true
      };
    }).catch(function () {
      rep.capability = defaultCapability(rep);
    });
  })).then(function () {});
};

NativeDashProvider.prototype._isCapabilityAllowed = function (rep) {
  var cap = rep.capability || defaultCapability(rep);
  rep.capability = cap;
  return cap.supported !== false && cap.smooth !== false;
};

NativeDashProvider.prototype._tick = function (force) {
  if (this.destroyed || !this.audio || (!this.audioOnly && !this.activeVideo)) return;
  if (this._jumpManifestGap && this._jumpManifestGap()) return;
  if (this._maybeEndVodStream && this._maybeEndVodStream()) return;
  if (endedVodSchedulerIsIdle(this)) return;
  if (this.live) {
    this._updateLivePositionStats();
    this._alignLiveBufferedTarget();
  }
  this._jumpSmallGap();
  if (this.dashSourceBufferConfigUncertain) {
    if (!this.dashControlTransitionInFlight) flushPendingDashControlTransition(this);
    return;
  }
  if (this.dashControlTransitionInFlight || this.videoSwitchInFlight || this.audioSwitchInFlight) return;
  var ahead = getBufferAhead(this.video);
  this._maybeSwitchAuto();
  if (this.dashControlTransitionInFlight || this.videoSwitchInFlight || this.audioSwitchInFlight) return;
  if (!force && ahead >= this._bufferAheadGoal()) return;
  if (!this.startupBufferComplete || this.seekBufferPending) {
    this._scheduleMediaRequests(this.seekBufferPending ? this._seekBufferGoal() : this._startupBufferGoal());
  } else {
    this._scheduleMediaRequests();
  }
  this._trim();
  this._checkBufferMilestones();
};

NativeDashProvider.prototype._appendNext = function (rep, sb, windowGoal) {
  if (!rep || !sb) return;
  this._scheduleMediaRequests(windowGoal, [{ rep: rep, sb: sb }]);
};

NativeDashProvider.prototype._scheduleMediaRequests = function (windowGoal, tracks) {
  if (this.destroyed || this.dashSourceBufferConfigUncertain || this.dashControlTransitionInFlight) return;
  tracks = tracks || [
    { rep: this.activeVideo, sb: this.videoSb },
    { rep: this.audio, sb: this.audioSb }
  ];
  for (var i = 0; i < tracks.length; i++) this._drainAppendQueue(tracks[i].rep, tracks[i].sb);
  var capacity = this._maxConcurrentMediaRequests() - countKeys(this.activeRanges);
  if (capacity <= 0) {
    this.schedulerBackpressureCount = (this.schedulerBackpressureCount || 0) + 1;
    var now = performance.now();
    if (this.engine && this.engine._telemetry && (!this.lastSchedulerBackpressureAt || now - this.lastSchedulerBackpressureAt > 1000)) {
      this.lastSchedulerBackpressureAt = now;
      this.engine._telemetry.record('scheduler-backpressure', {
        mediaFetchInFlightCount: countKeys(this.activeRanges)
      });
    }
    return;
  }
  var candidates = this._buildSegmentCandidates(windowGoal, tracks);
  for (var j = 0; j < candidates.length && capacity > 0; j++) {
    if (this._startSegmentFetch(candidates[j].rep, candidates[j].sb, candidates[j].seg)) capacity--;
  }
  for (var k = 0; k < tracks.length; k++) this._drainAppendQueue(tracks[k].rep, tracks[k].sb);
};

NativeDashProvider.prototype._buildSegmentCandidates = function (windowGoal, tracks) {
  if (this.dashSourceBufferConfigUncertain || this.dashControlTransitionInFlight) return [];
  var ct = !this.startupBufferComplete
    ? startupReadinessTarget(this)
    : (this.video.currentTime || 0);
  if (this.live && this.liveWindow && ct < this.liveWindow.start) ct = this.liveWindow.start;
  var target = ct + (windowGoal || this._bufferAheadGoal());
  var readyGoal = Math.min(windowGoal || this._bufferAheadGoal(), this._bufferAheadGoal());
  // A tiny tail at a resumed segment boundary is enough to prove that the
  // critical segment was appended, but not enough to satisfy startup. Let
  // the next segment enter the request window instead of filtering it out.
  var startupCriticalOnly = (!this.startupBufferComplete || this.seekBufferPending)
    && getBufferAheadAt(this.video, startupReadinessTarget(this), 0.05) < 0.001
    && getBufferAhead(this.video) < 0.1;
  var candidates = [];
  tracks = tracks || [
    { rep: this.activeVideo, sb: this.videoSb },
    { rep: this.audio, sb: this.audioSb }
  ];
  for (var i = 0; i < tracks.length; i++) {
    var rep = tracks[i].rep;
    if (!rep || !rep.segments) continue;
    for (var j = 0; j < rep.segments.length; j++) {
      var seg = rep.segments[j];
      if (seg.state === 'expired' || seg.end <= ct - 0.5 || seg.start >= target || isSegmentBusyOrDone(seg)) continue;
      var priority = segmentPriority(seg, ct, readyGoal);
      if (startupCriticalOnly && priority !== 0) continue;
      candidates.push({
        rep: rep,
        sb: tracks[i].sb,
        seg: seg,
        priority: priority
      });
    }
  }
  candidates.sort(function (a, b) {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.seg.start !== b.seg.start) return a.seg.start - b.seg.start;
    if (a.rep.kind !== b.rep.kind) return a.rep.kind === 'video' ? -1 : 1;
    return String(a.rep.id).localeCompare(String(b.rep.id));
  });
  return candidates;
};

NativeDashProvider.prototype._startSegmentFetch = function (rep, sb, next) {
  var self = this;
  if (!rep || !sb || !next) return false;
  var ct = !this.startupBufferComplete
    ? startupReadinessTarget(this)
    : (this.video.currentTime || 0);
  if (next.state === 'expired' || next.end <= ct - 0.5 || isSegmentBusyOrDone(next)) return false;
  var rangeKey = next.range
    ? rep.id + ':' + next.range.start + '-' + next.range.end
    : rep.id + ':' + next.url;
  if (this.activeRanges[rangeKey]) return false;
  this.activeRanges[rangeKey] = true;
  next.state = 'fetching';
  next._fetchStartedAt = performance.now();
  this._fetchRange(next.url || rep.baseUrl, next.range || null, {
    generation: this.requestGeneration,
    measureBandwidth: rep.kind === 'video',
    phase: 'media'
  }).then(function (data) {
    delete self.activeRanges[rangeKey];
    next.state = 'fetched';
    next._data = data;
    // Healthy streaming restores the regroup budget so later, unrelated
    // URL-death storms still receive their own bounded patience window.
    self.mediaErrorRegroupCount = 0;
    self.mediaErrorRegroupAt = 0;
    var elapsed = Math.max(1, performance.now() - (next._fetchStartedAt || performance.now()));
    self.mediaFetchCompletedCount++;
    self.mediaFetchTotalMs += elapsed;
    if (self.engine && self.engine._telemetry) self.engine._telemetry.record('media-fetch-complete', {
      mediaFetchMs: elapsed,
      mediaFetchInFlightCount: countKeys(self.activeRanges)
    });
    self._drainAppendQueue(rep, sb);
    self._tick();
  }).catch(function (err) {
    delete self.activeRanges[rangeKey];
    delete next._fetchStartedAt;
      if (err.name !== 'AbortError') {
      var refreshPlan = self._planMediaErrorRefresh(err, next);
      if (refreshPlan) {
        next._nativeRecovered = true;
        next.state = 'recovering';
        next.appended = false;
        var beginMediaRecovery = function () {
          self._recoverMediaRequest(rep, err).then(function () {
            if (self.destroyed) return;
            next.state = '';
            next.appended = false;
            self._tick(true);
          }).catch(function (refreshErr) {
            next.state = 'failed';
            next.appended = false;
            if (isNativeTerminalError(refreshErr)) {
              self._completeNativeRuntimeTerminal(refreshErr.message || 'dash-manifest-source-changed');
              return;
            }
            self._handleAppendFailure(rep, refreshErr);
          });
        };
        if (refreshPlan === 'regroup') {
          self.mediaErrorRegroupCount = (self.mediaErrorRegroupCount || 0) + 1;
          self.mediaErrorRegroupAt = Date.now();
          if (err && err.message) self.lastError = err.message;
          console.warn('[native-dash] regrouping media recovery while the server refreshes stream URLs rep=' + (rep && rep.id ? rep.id : ''));
          wait(DASH_MEDIA_REGROUP_DELAY_MS).then(beginMediaRecovery);
        } else {
          beginMediaRecovery();
        }
        return;
      }
      next.state = 'failed';
      next.appended = false;
      self._handleAppendFailure(rep, err);
    }
  });
  return true;
};

// Decides whether a failed media request should trigger a playback-manifest
// refresh ('fresh' = first recovery for this segment, 'regroup' = a delayed
// second chance once the server has had time to re-extract dying URLs) or
// null to let normal append-failure handling take over.
NativeDashProvider.prototype._planMediaErrorRefresh = function (err, seg) {
  if (!err || !seg || this.destroyed || err.name === 'AbortError') return null;
  if (this.engine && this.engine._offlinePlayback) return null;
  if (!isRefreshableRequestError(err)) return null;
  if (!seg._nativeRecovered) return 'fresh';
  if ((this.mediaErrorRegroupCount || 0) >= DASH_MEDIA_REGROUP_MAX_ATTEMPTS) return null;
  if (this.mediaErrorRegroupAt && Date.now() - this.mediaErrorRegroupAt < DASH_MEDIA_REGROUP_DELAY_MS) return null;
  return 'regroup';
};
NativeDashProvider.prototype._recoverMediaRequest = function (rep, err) {
  var reason = err && err.message ? err.message : 'media-request-failed';
  this.mediaUrlRefreshCount++;
  this.recoveryCount++;
  this.lastRecoveryReason = reason;
  this.manifestRefreshReason = 'media-error';
  this.lastError = reason;
  if (err && err.status) this.lastHttpStatus = err.status;
  if (this.engine && this.engine._telemetry) {
    this.engine._telemetry.record('recovery', {
      lastError: reason,
      mediaUrlRefreshCount: this.mediaUrlRefreshCount
    });
  }
  console.warn('[native-dash] refreshing manifest after media error rep=' + (rep && rep.id ? rep.id : '') + ' reason=' + reason);
  var self = this;
  function refresh(retriedStale) {
    return self._refreshPlaybackManifest('media-error').then(function (outcome) {
      if (outcome && outcome.stale) {
        if (!retriedStale) return refresh(true);
        throw new Error('dash-media-refresh-stale');
      }
      return outcome;
    });
  }
  return refresh(false);
};

function createDashAppendTransaction(provider, rep, seg, sb, enforceOwnership) {
  var kind = rep && rep.kind === 'audio' ? 'audio' : 'video';
  var sourceBufferField = kind === 'audio' ? 'audioSb' : 'videoSb';
  var sourceBuffer = provider && provider[sourceBufferField] || sb || null;
  var transaction = {
    generation: provider && provider.requestGeneration || 0,
    kind: kind,
    rep: rep || null,
    segment: seg || null,
    sourceBufferField: sourceBufferField,
    sourceBuffer: sourceBuffer,
    videoSourceBuffer: provider && provider.videoSb || (kind === 'video' ? sourceBuffer : null),
    audioSourceBuffer: provider && provider.audioSb || (kind === 'audio' ? sourceBuffer : null),
    activeRep: provider && (kind === 'audio' ? provider.audio : provider.activeVideo) || rep || null,
    generationKey: seg && seg.generationKey || rep && rep.generationKey || '',
    videoQuality: kind === 'video' ? videoQualityDescriptor(rep) : null,
    enforceOwnership: !!enforceOwnership,
    staleAbortRecorded: false
  };
  if (provider) {
    provider.dashAppendTransactionCount = (provider.dashAppendTransactionCount || 0) + 1;
  }
  return transaction;
}

function dashAppendTransactionIsCurrent(provider, transaction) {
  if (!provider || !transaction || provider.destroyed) return false;
  if ((provider.requestGeneration || 0) !== transaction.generation) return false;
  if (
    transaction.videoSourceBuffer
    && Object.prototype.hasOwnProperty.call(provider, 'videoSb')
    && provider.videoSb !== transaction.videoSourceBuffer
  ) return false;
  if (
    transaction.audioSourceBuffer
    && Object.prototype.hasOwnProperty.call(provider, 'audioSb')
    && provider.audioSb !== transaction.audioSourceBuffer
  ) return false;
  var activeSourceBuffer = Object.prototype.hasOwnProperty.call(provider, transaction.sourceBufferField)
    ? provider[transaction.sourceBufferField]
    : transaction.sourceBuffer;
  if (activeSourceBuffer !== transaction.sourceBuffer) return false;
  if (transaction.enforceOwnership) {
    if (!transaction.rep || transaction.rep._appendOwner !== transaction) return false;
    if (!transaction.segment || transaction.segment._appendOwner !== transaction) return false;
    var activeRep = transaction.kind === 'audio' ? provider.audio : provider.activeVideo;
    if (activeRep && activeRep !== transaction.rep) return false;
    var generationKey = transaction.segment && transaction.segment.generationKey
      || transaction.rep && transaction.rep.generationKey
      || '';
    if (transaction.generationKey && generationKey !== transaction.generationKey) return false;
  }
  return true;
}

function assertDashAppendTransactionCurrent(provider, transaction) {
  if (dashAppendTransactionIsCurrent(provider, transaction)) return;
  if (provider && transaction && !transaction.staleAbortRecorded) {
    transaction.staleAbortRecorded = true;
    provider.dashStaleAppendAbortCount = (provider.dashStaleAppendAbortCount || 0) + 1;
  }
  throw abortError();
}

function dashAppendTransactionGuard(provider, transaction) {
  return function () {
    assertDashAppendTransactionCurrent(provider, transaction);
  };
}

function updateDashTransactionSourceBuffer(provider, transaction, kind, replacement) {
  if (kind === 'audio') provider.audioSb = replacement;
  else provider.videoSb = replacement;
  if (!transaction) return;
  if (kind === 'audio') transaction.audioSourceBuffer = replacement;
  else transaction.videoSourceBuffer = replacement;
  if (
    transaction.sourceBufferField === (kind === 'audio' ? 'audioSb' : 'videoSb')
    || transaction.kind === kind
  ) transaction.sourceBuffer = replacement;
}

function dashSourceBufferTransactionIsControl(provider, transaction) {
  return !!(provider && transaction && provider.dashControlTransitionInFlight === transaction);
}

function assertDashSourceBufferTransactionCurrent(provider, transaction) {
  if (dashSourceBufferTransactionIsControl(provider, transaction)) {
    assertDashControlTransitionCurrent(provider, transaction);
    return;
  }
  assertDashAppendTransactionCurrent(provider, transaction);
}

function dashAppendWorkInFlight(provider, exceptTransaction) {
  if (!provider) return false;
  var reps = [provider.activeVideo, provider.audio];
  for (var i = 0; i < reps.length; i++) {
    if (!reps[i]) continue;
    if (reps[i]._appendOwner && reps[i]._appendOwner !== exceptTransaction) return true;
    if (reps[i]._appending && (!exceptTransaction || reps[i]._appendOwner !== exceptTransaction)) return true;
  }
  return false;
}

function waitForDashAppendTopologyPeers(provider, transaction) {
  if (!dashAppendWorkInFlight(provider, transaction)) return Promise.resolve();
  var startedAt = performance.now();
  return new Promise(function (resolve, reject) {
    function poll() {
      try {
        assertDashSourceBufferTransactionCurrent(provider, transaction);
      } catch (err) {
        reject(err);
        return;
      }
      if (!dashAppendWorkInFlight(provider, transaction)) {
        resolve();
        return;
      }
      if (performance.now() - startedAt >= SEGMENT_BUSY_WATCHDOG_MS) {
        reject(new Error('dash-sourcebuffer-topology-peer-timeout'));
        return;
      }
      setTimeout(poll, 10);
    }
    poll();
  });
}

function beginDashControlTransition(provider, kind, target, clearBuffer, reason) {
  if (!provider || provider.destroyed || provider.dashControlTransitionInFlight || dashAppendWorkInFlight(provider)) return null;
  provider.dashControlTransitionGeneration = (provider.dashControlTransitionGeneration || 0) + 1;
  var transaction = {
    generation: provider.dashControlTransitionGeneration,
    requestGeneration: provider.requestGeneration || 0,
    kind: kind,
    target: target || null,
    previousVideo: provider.activeVideo || null,
    previousAudio: provider.audio || null,
    videoSourceBuffer: provider.videoSb || null,
    audioSourceBuffer: provider.audioSb || null,
    clearBuffer: !!clearBuffer,
    reason: reason || kind,
    staleAbortRecorded: false
  };
  provider.dashControlTransitionInFlight = transaction;
  provider.dashControlTransitionCount = (provider.dashControlTransitionCount || 0) + 1;
  if (kind === 'video') provider.videoSwitchInFlight = true;
  if (kind === 'audio') provider.audioSwitchInFlight = true;
  if (kind === 'recovery') provider.nativeRecoveryInProgress = true;
  return transaction;
}

function dashControlTransitionIsCurrent(provider, transaction) {
  return !!(
    provider
    && transaction
    && !provider.destroyed
    && provider.dashControlTransitionInFlight === transaction
    && (provider.dashControlTransitionGeneration || 0) === transaction.generation
    && (provider.requestGeneration || 0) === transaction.requestGeneration
    && (provider.videoSb || null) === transaction.videoSourceBuffer
    && (provider.audioSb || null) === transaction.audioSourceBuffer
  );
}

function assertDashControlTransitionCurrent(provider, transaction) {
  if (dashControlTransitionIsCurrent(provider, transaction)) return;
  if (provider && transaction && !transaction.staleAbortRecorded) {
    transaction.staleAbortRecorded = true;
    provider.dashStaleControlTransitionAbortCount = (provider.dashStaleControlTransitionAbortCount || 0) + 1;
  }
  throw abortError();
}

function dashControlTransitionGuard(provider, transaction) {
  return function () {
    assertDashControlTransitionCurrent(provider, transaction);
  };
}

function finishDashControlTransition(provider, transaction, committed) {
  if (!dashControlTransitionIsCurrent(provider, transaction)) return false;
  provider.dashControlTransitionInFlight = null;
  if (transaction.kind === 'video') provider.videoSwitchInFlight = false;
  if (transaction.kind === 'audio') provider.audioSwitchInFlight = false;
  if (transaction.kind === 'recovery') provider.nativeRecoveryInProgress = false;
  if (committed) {
    provider.dashControlTransitionCommitCount = (provider.dashControlTransitionCommitCount || 0) + 1;
  }
  return true;
}

function releaseStaleDashControlTransition(provider, transaction, reason) {
  if (!provider || !transaction || provider.dashControlTransitionInFlight !== transaction) return false;
  queueDashSourceBufferConfigurationReconciliation(provider, transaction, reason || 'stale-control-transition');
  provider.dashControlTransitionInFlight = null;
  if (transaction.kind === 'video') provider.videoSwitchInFlight = false;
  if (transaction.kind === 'audio') provider.audioSwitchInFlight = false;
  if (transaction.kind === 'recovery') provider.nativeRecoveryInProgress = false;
  provider.dashStaleControlTransitionReleaseCount = (provider.dashStaleControlTransitionReleaseCount || 0) + 1;
  return true;
}

function handleStaleDashControlTransition(provider, transaction, reason) {
  if (provider && transaction && !transaction.staleAbortRecorded) {
    transaction.staleAbortRecorded = true;
    provider.dashStaleControlTransitionAbortCount = (provider.dashStaleControlTransitionAbortCount || 0) + 1;
  }
  var released = releaseStaleDashControlTransition(provider, transaction, reason);
  if (released && !provider.destroyed) {
    if (!flushPendingDashControlTransition(provider) && provider._tick) provider._tick(true);
  }
  return false;
}

function recordDashSourceBufferConfigurationMutation(provider, transaction, kind) {
  if (!transaction.configurationEpoch) {
    provider.dashSourceBufferConfigEpoch = (provider.dashSourceBufferConfigEpoch || 0) + 1;
    transaction.configurationEpoch = provider.dashSourceBufferConfigEpoch;
    transaction.configurationMutations = {};
  }
  transaction.configurationMutations[kind] = true;
  return transaction.configurationEpoch;
}

function markDashSourceBufferConfigurationMutation(provider, transaction, kind) {
  assertDashControlTransitionCurrent(provider, transaction);
  return recordDashSourceBufferConfigurationMutation(provider, transaction, kind);
}

function markDashAppendSourceBufferConfigurationMutation(provider, transaction, kind, generationKey) {
  assertDashAppendTransactionCurrent(provider, transaction);
  var epoch = recordDashSourceBufferConfigurationMutation(provider, transaction, kind);
  transaction.configurationGenerationKeys = transaction.configurationGenerationKeys || {};
  transaction.configurationGenerationKeys[kind] = generationKey || '';
  if (transaction.rep) transaction.rep._appendedInitKey = '';
  return epoch;
}

function dashSourceBufferReconcilePendingHasEntries(pending) {
  return !!(pending && (pending.video || pending.audio));
}

function queueDashSourceBufferConfigurationReconciliation(provider, transaction, reason) {
  if (
    !provider
    || provider.destroyed
    || !transaction
    || !transaction.configurationEpoch
    || !transaction.configurationMutations
  ) return false;
  var pending = provider.dashSourceBufferReconcilePending || {};
  if (transaction.configurationMutations.video && provider.activeVideo && provider.videoSb) {
    pending.video = {
      epoch: transaction.configurationEpoch,
      reason: reason || transaction.reason || 'control-transition-invalidated'
    };
  }
  if (transaction.configurationMutations.audio && provider.audio && provider.audioSb) {
    pending.audio = {
      epoch: transaction.configurationEpoch,
      reason: reason || transaction.reason || 'control-transition-invalidated'
    };
  }
  if (!dashSourceBufferReconcilePendingHasEntries(pending)) return false;
  provider.dashSourceBufferReconcilePending = pending;
  provider.dashSourceBufferConfigUncertain = true;
  provider.dashSourceBufferReconcileQueuedCount = (provider.dashSourceBufferReconcileQueuedCount || 0) + 1;
  return true;
}

function queueDashAppendSourceBufferConfigurationReconciliation(provider, reason) {
  if (!provider || provider.destroyed) return false;
  var queued = false;
  var seen = [];
  var reps = [provider.activeVideo, provider.audio];
  for (var i = 0; i < reps.length; i++) {
    var transaction = reps[i] && reps[i]._appendOwner;
    if (!transaction || seen.indexOf(transaction) !== -1) continue;
    seen.push(transaction);
    queued = queueDashSourceBufferConfigurationReconciliation(provider, transaction, reason) || queued;
  }
  return queued;
}

function commitDashSourceBufferConfiguration(provider, transaction) {
  if (!provider || !transaction || !transaction.configurationEpoch) return;
  provider.dashSourceBufferCommittedConfigEpoch = Math.max(
    provider.dashSourceBufferCommittedConfigEpoch || 0,
    transaction.configurationEpoch
  );
  var pending = provider.dashSourceBufferReconcilePending;
  var mutations = transaction.configurationMutations || {};
  if (pending && mutations.video) delete pending.video;
  if (pending && mutations.audio) delete pending.audio;
  if (!dashSourceBufferReconcilePendingHasEntries(pending)) pending = null;
  provider.dashSourceBufferReconcilePending = pending;
  provider.dashSourceBufferConfigUncertain = !!pending;
}

function invalidateDashControlTransition(provider, reason) {
  if (!provider) return 0;
  provider.dashControlTransitionGeneration = (provider.dashControlTransitionGeneration || 0) + 1;
  var transaction = provider.dashControlTransitionInFlight;
  if (!transaction) return provider.dashControlTransitionGeneration;
  provider.dashControlTransitionInvalidationCount = (provider.dashControlTransitionInvalidationCount || 0) + 1;
  provider.lastDashControlTransitionInvalidationReason = reason || 'request-cancel';
  queueDashSourceBufferConfigurationReconciliation(provider, transaction, reason);
  if (!provider.destroyed && transaction.kind === 'video' && transaction.reason === 'manual' && transaction.target) {
    if (!provider.pendingManualVideoSwitch) {
      provider.pendingManualVideoSwitch = {
        repId: transaction.target.id,
        clearBuffer: transaction.clearBuffer
      };
    }
  }
  if (!provider.destroyed && transaction.kind === 'audio' && transaction.target) {
    if (!provider.pendingAudioSwitch) provider.pendingAudioSwitch = { repId: transaction.target.id };
  }
  provider.dashControlTransitionInFlight = null;
  if (transaction.kind === 'video') provider.videoSwitchInFlight = false;
  if (transaction.kind === 'audio') provider.audioSwitchInFlight = false;
  if (transaction.kind === 'recovery') provider.nativeRecoveryInProgress = false;
  return provider.dashControlTransitionGeneration;
}

function flushPendingDashControlTransition(provider) {
  if (!provider || provider.destroyed || provider.dashControlTransitionInFlight) return false;
  if (NativeDashProvider.prototype._flushPendingVideoSwitch.call(provider)) return true;
  var pendingAudio = provider.pendingAudioSwitch;
  if (pendingAudio) {
    provider.pendingAudioSwitch = null;
    var audioRep = (provider.audioReps || []).find(function (item) { return item.id === pendingAudio.repId; });
    if (audioRep && (!provider.audio || audioRep.id !== provider.audio.id)) {
      var switchAudio = provider._switchAudio || NativeDashProvider.prototype._switchAudio;
      switchAudio.call(provider, audioRep);
      if (provider.dashControlTransitionInFlight || provider.audioSwitchInFlight) return true;
    }
  }
  if (provider.dashSourceBufferConfigUncertain && dashSourceBufferReconcilePendingHasEntries(provider.dashSourceBufferReconcilePending)) {
    var reconcile = provider._reconcileSourceBufferConfiguration
      || NativeDashProvider.prototype._reconcileSourceBufferConfiguration;
    reconcile.call(provider);
    return !!provider.dashControlTransitionInFlight;
  }
  return false;
}

function dashConfigurationSegmentAtTime(rep, currentTime) {
  var segments = rep && rep.segments || [];
  var fallback = null;
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    if (seg.state === 'expired') continue;
    if (seg.start <= currentTime + 0.05 && seg.end > currentTime - 0.05) return seg;
    if (!fallback && seg.end > currentTime - 0.05) fallback = seg;
  }
  return fallback || segments[segments.length - 1] || null;
}

function appendDashControlSourceBufferConfiguration(provider, transaction, kind, rep, sourceBuffer, currentTime, guard) {
  if (!rep) return Promise.resolve();
  var seg = dashConfigurationSegmentAtTime(rep, currentTime);
  var key = seg && seg.generationKey || rep.generationKey || generationKeyForRep(rep);
  var typeRep = {
    mimeType: seg && seg.mimeType || rep.mimeType,
    codecs: seg && seg.codecs || rep.codecs
  };
  var nextMime = mime(typeRep);
  var initData = seg && provider._initDataForSegment
    ? provider._initDataForSegment(rep, seg)
    : Promise.resolve(rep.initData);
  return initData.then(function (data) {
    guard();
    if (!data) throw new Error('dash-sourcebuffer-config-init-missing');
    markDashSourceBufferConfigurationMutation(provider, transaction, kind);
    rep._appendedInitKey = '';
    var rebuilt = !sourceBuffer;

    function rebuild(previousError) {
      var rebuildSourceBuffer = provider._rebuildSourceBufferConfiguration
        || NativeDashProvider.prototype._rebuildSourceBufferConfiguration;
      return rebuildSourceBuffer.call(
        provider,
        rep,
        sourceBuffer,
        seg,
        nextMime,
        previousError,
        transaction
      ).then(function (replacement) {
        provider.lastDashSourceBufferRebuildError = '';
        sourceBuffer = replacement;
        return replacement;
      });
    }

    function applyConfiguration(activeSourceBuffer) {
      guard();
      if (!activeSourceBuffer) throw new Error('dash-sourcebuffer-config-buffer-missing');
      var change = kind === 'audio'
        ? provider._changeAudioTypeIfNeeded(typeRep, activeSourceBuffer, guard)
        : provider._changeVideoTypeIfNeeded(typeRep, activeSourceBuffer, guard);
      return change.then(function () {
        guard();
        return appendBuffer(activeSourceBuffer, data, seg && seg.appendWindow, undefined, guard);
      }).then(function () { return activeSourceBuffer; });
    }

    var ready = sourceBuffer
      ? Promise.resolve(sourceBuffer)
      : rebuild(new Error('dash-sourcebuffer-config-buffer-missing'));
    return ready.then(applyConfiguration).catch(function (err) {
      if (err && err.name === 'AbortError') throw err;
      guard();
      if (rebuilt) throw err;
      // Browsers may expose changeType() but reject it after an interrupted
      // codec/init transition. Rebuild through the same guarded transaction
      // used by period boundaries instead of retrying a poisoned buffer.
      rebuilt = true;
      return rebuild(err).then(applyConfiguration).catch(function (rebuildError) {
        if (rebuildError && rebuildError.name === 'AbortError') throw rebuildError;
        provider.lastDashSourceBufferRebuildError = rebuildError && rebuildError.message
          ? rebuildError.message
          : 'dash-period-sourcebuffer-rebuild-failed';
        err.sourceBufferRebuildError = rebuildError;
        throw err;
      });
    }).then(function () {
      guard();
      rep._appendedInitKey = key;
    });
  });
}

function reconcileDashSourceBufferKind(provider, transaction, kind, guard) {
  var rep = kind === 'audio' ? provider.audio : provider.activeVideo;
  var sourceBuffer = kind === 'audio' ? transaction.audioSourceBuffer : transaction.videoSourceBuffer;
  if (!rep) return Promise.resolve();
  var currentTime = provider.video.currentTime || 0;
  var prepare = provider._prepareRep ? provider._prepareRep(rep) : Promise.resolve(rep);
  return prepare.then(function () {
    guard();
    return waitForVodSourceBufferQueue(sourceBuffer);
  }).then(function () {
    guard();
    return appendDashControlSourceBufferConfiguration(
      provider,
      transaction,
      kind,
      rep,
      sourceBuffer,
      currentTime,
      guard
    );
  });
}

NativeDashProvider.prototype._reconcileSourceBufferConfiguration = function () {
  if (
    this.destroyed
    || this.dashControlTransitionInFlight
    || !this.dashSourceBufferConfigUncertain
    || !dashSourceBufferReconcilePendingHasEntries(this.dashSourceBufferReconcilePending)
  ) return Promise.resolve(false);
  try { this._abortRequests('sourcebuffer-config-reconcile-start'); } catch (e) {}
  var transaction = beginDashControlTransition(this, 'reconcile', null, false, 'sourcebuffer-config-reconcile');
  if (!transaction) return Promise.resolve(false);
  var self = this;
  var guard = dashControlTransitionGuard(this, transaction);
  var pending = this.dashSourceBufferReconcilePending;
  this.dashSourceBufferReconcileAttemptCount = (this.dashSourceBufferReconcileAttemptCount || 0) + 1;
  var chain = Promise.resolve();
  if (pending.video) chain = chain.then(function () {
    return reconcileDashSourceBufferKind(self, transaction, 'video', guard);
  });
  if (pending.audio) chain = chain.then(function () {
    return reconcileDashSourceBufferKind(self, transaction, 'audio', guard);
  });
  return chain.then(function () {
    guard();
    commitDashSourceBufferConfiguration(self, transaction);
    self.dashSourceBufferReconcileSuccessCount = (self.dashSourceBufferReconcileSuccessCount || 0) + 1;
    self.lastDashSourceBufferReconcileError = '';
    finishDashControlTransition(self, transaction, true);
    if (!flushPendingDashControlTransition(self)) self._tick(true);
    return true;
  }).catch(function (err) {
    if (!dashControlTransitionIsCurrent(self, transaction)) {
      return handleStaleDashControlTransition(self, transaction, 'sourcebuffer-config-reconcile-stale');
    }
    self.dashSourceBufferReconcileFailureCount = (self.dashSourceBufferReconcileFailureCount || 0) + 1;
    self.lastDashSourceBufferReconcileError = err && err.message ? err.message : 'dash-sourcebuffer-config-reconcile-failed';
    self.lastError = self.lastDashSourceBufferReconcileError;
    queueDashSourceBufferConfigurationReconciliation(self, transaction, 'sourcebuffer-config-reconcile-failed');
    finishDashControlTransition(self, transaction, false);
    if (self._tryNativeRecovery) return self._tryNativeRecovery('dash-sourcebuffer-config-reconcile');
    if (self._completeNativeRuntimeTerminal) self._completeNativeRuntimeTerminal('dash-sourcebuffer-config-reconcile-failed');
    return false;
  });
};

NativeDashProvider.prototype._drainAppendQueue = function (rep, sb) {
  var self = this;
  var activeSourceBuffer = rep && rep.kind === 'audio' ? this.audioSb : this.videoSb;
  if (activeSourceBuffer) sb = activeSourceBuffer;
  if (!rep || !rep.segments || !sb || sb.updating || rep._appending || rep._appendOwner) return false;
  if (this.dashSourceBufferConfigUncertain || this.dashControlTransitionInFlight || (rep.kind === 'video' && this.videoSwitchInFlight)) return false;
  var next = nextFetchedSegmentForAppend(rep, this.video.currentTime || 0);
  if (!next) return false;
  rep._appending = true;
  next.state = 'appending';
  next._appendStartedAt = performance.now();
  var data = next._data;
  delete next._data;
  var appendTransaction = createDashAppendTransaction(this, rep, next, sb, true);
  rep._appendOwner = appendTransaction;
  next._appendOwner = appendTransaction;
  this._appendSegmentData(rep, sb, next, data, appendTransaction).then(function () {
    assertDashAppendTransactionCurrent(self, appendTransaction);
    next.state = 'appended';
    next.appended = true;
    recordAppendedVideoQuality(self, appendTransaction, next);
    delete next._fetchStartedAt;
    delete next._appendStartedAt;
    delete next._appendOwner;
    rep._appendOwner = null;
    rep._appending = false;
    self.appendFailures = 0;
    self.engine._player.emit('adaptation');
    self.schedulerDrainCount++;
    if (self.engine && self.engine._telemetry) self.engine._telemetry.record('scheduler-drain', {
      schedulerQueueDepth: self._schedulerQueueDepth()
    });
    if (self._checkBufferMilestones) self._checkBufferMilestones();
    var transitionStarted = flushPendingDashControlTransition(self);
    if (!transitionStarted) self._drainAppendQueue(rep, sb);
    if (self._maybeEndVodStream) self._maybeEndVodStream();
    if (!transitionStarted) self._tick();
  }).catch(function (err) {
    var ownsRep = rep._appendOwner === appendTransaction;
    var ownsSegment = next._appendOwner === appendTransaction;
    var configurationQueued = ownsSegment
      ? queueDashSourceBufferConfigurationReconciliation(self, appendTransaction, 'dash-append-failed')
      : false;
    if (ownsRep) {
      rep._appendOwner = null;
      rep._appending = false;
    }
    if (!ownsSegment) return;
    delete next._appendOwner;
    delete next._appendStartedAt;
    if (err.name === 'AbortError') {
      if (!self.destroyed && next.state === 'appending') {
        next.state = 'pending';
        next.appended = false;
      }
      if (!self.destroyed && !self.dashControlTransitionInFlight) {
        if (configurationQueued || self.pendingManualVideoSwitch || self.pendingAudioSwitch) {
          flushPendingDashControlTransition(self);
        }
      }
    } else {
      next.state = 'failed';
      next.appended = false;
      self._handleAppendFailure(rep, err);
    }
  });
  return true;
};

NativeDashProvider.prototype._maybeEndVodStream = function () {
  if (this.live || !this.mediaSource) return false;
  if (this.mediaSource.readyState === 'ended') {
    this.vodEndOfStreamPending = false;
    return false;
  }
  if (this.mediaSource.readyState !== 'open') return false;
  if (!this.vodEndOfStreamPending) {
    if (this.activeVideo) {
      if (!segmentsAppendedThroughEnd(this.activeVideo.segments, this.activeVideo.duration || this.duration)) return false;
      if (!sourceBufferCoversPlayableEnd(this.videoSb, playableSegmentEnd(this.activeVideo.segments))) return false;
    }
    if (
      this.audio
      && !segmentsAppendedThroughEnd(this.audio.segments, this.audio.duration || this.duration)
    ) return false;
    if (this.audio && !sourceBufferCoversPlayableEnd(this.audioSb, playableSegmentEnd(this.audio.segments))) return false;
    this.vodEndOfStreamPending = true;
  }
  return finalizeVodEndOfStream(this, [this.videoSb, this.audioSb]);
};

NativeDashProvider.prototype._selectNextSegment = function (rep, currentTime, targetTime) {
  if (!rep || !rep.segments) return null;
  var candidates = rep.segments.filter(function (seg) {
    return seg.state !== 'expired' && seg.end > currentTime - 0.5 && seg.start < targetTime && !isSegmentBusyOrDone(seg);
  });
  if (!candidates.length) return null;
  candidates.sort(function (a, b) {
    var aDistance = Math.max(0, a.start - currentTime);
    var bDistance = Math.max(0, b.start - currentTime);
    if (aDistance !== bDistance) return aDistance - bDistance;
    return a.start - b.start;
  });
  return candidates[0];
};

NativeDashProvider.prototype._appendSegmentData = function (rep, sb, seg, data, appendTransaction) {
  var self = this;
  if (seg && isSequenceLivePart(seg.url, 'media')) data = sequenceLiveMp4Payload(data, 'media');
  appendTransaction = appendTransaction || createDashAppendTransaction(this, rep, seg, sb, false);
  var guard = dashAppendTransactionGuard(this, appendTransaction);
  var prepare = this._prepareSegmentGeneration
    ? this._prepareSegmentGeneration(rep, sb, seg, appendTransaction)
    : Promise.resolve();
  return prepare.then(function () {
    assertDashAppendTransactionCurrent(self, appendTransaction);
    return appendBuffer(appendTransaction.sourceBuffer, data, seg.appendWindow, undefined, guard);
  }).catch(function (err) {
    if (!isQuotaExceeded(err)) throw err;
    assertDashAppendTransactionCurrent(self, appendTransaction);
    self.quotaRecoveries++;
    self.lastError = 'quota-exceeded';
    self.engine._telemetry.record('recovery', { lastError: 'quota-exceeded' });
    return self._recoverQuota(rep, appendTransaction.sourceBuffer, data, appendTransaction);
  }).then(function (result) {
    assertDashAppendTransactionCurrent(self, appendTransaction);
    commitDashSourceBufferConfiguration(self, appendTransaction);
    return result;
  });
};

NativeDashProvider.prototype._prepareSegmentGeneration = function (rep, sb, seg, appendTransaction) {
  if (!rep || !seg) return Promise.resolve();
  appendTransaction = appendTransaction || createDashAppendTransaction(this, rep, seg, sb, false);
  var key = seg.generationKey || rep.generationKey || generationKeyForRep(rep);
  var nextMime = segmentMime(seg, rep);
  var currentMime = rep.kind === 'audio' ? this.audioMime : this.videoMime;
  var self = this;
  var chain = Promise.resolve();
  try {
    assertDashAppendTransactionCurrent(this, appendTransaction);
  } catch (err) {
    return Promise.reject(err);
  }
  if (nextMime && nextMime !== currentMime) {
    if (!window.MediaSource || !MediaSource.isTypeSupported(nextMime)) {
      this.lastPeriodTransitionReason = 'unsupported-codec';
      this.lastPeriodTransitionError = 'dash-period-codec-change-unsupported';
      return Promise.reject(new Error('dash-period-codec-change-unsupported'));
    }
    var typeRep = {
      mimeType: seg.mimeType || rep.mimeType,
      codecs: seg.codecs || rep.codecs
    };
    chain = chain.then(function () {
      assertDashAppendTransactionCurrent(self, appendTransaction);
      markDashAppendSourceBufferConfigurationMutation(self, appendTransaction, rep.kind === 'audio' ? 'audio' : 'video', key);
      var change = rep.kind === 'audio' ? self._changeAudioTypeIfNeeded(typeRep) : self._changeVideoTypeIfNeeded(typeRep);
      return change.then(function () {
        assertDashAppendTransactionCurrent(self, appendTransaction);
        self.periodTransitionCount = (self.periodTransitionCount || 0) + 1;
        self.lastPeriodTransitionReason = 'changeType';
        self.lastPeriodTransitionError = '';
      }).catch(function (err) {
        assertDashAppendTransactionCurrent(self, appendTransaction);
        return self._rebuildSourceBufferForPeriod(rep, appendTransaction.sourceBuffer, seg, nextMime, err, appendTransaction).catch(function (rebuildErr) {
          if (rebuildErr && rebuildErr.name === 'AbortError') throw rebuildErr;
          self.lastPeriodTransitionError = rebuildErr && rebuildErr.message ? rebuildErr.message : 'dash-period-codec-change-unsupported';
          throw new Error('dash-period-codec-change-unsupported');
        });
      });
    });
  }
  return chain.then(function () {
    assertDashAppendTransactionCurrent(self, appendTransaction);
    if (rep._appendedInitKey === key) return;
    return self._initDataForSegment(rep, seg).then(function (initData) {
      assertDashAppendTransactionCurrent(self, appendTransaction);
      markDashAppendSourceBufferConfigurationMutation(self, appendTransaction, rep.kind === 'audio' ? 'audio' : 'video', key);
      return appendBuffer(
        appendTransaction.sourceBuffer,
        initData,
        seg.appendWindow,
        undefined,
        dashAppendTransactionGuard(self, appendTransaction)
      ).then(function () {
        assertDashAppendTransactionCurrent(self, appendTransaction);
        rep._appendedInitKey = key;
      });
    });
  });
};

NativeDashProvider.prototype._rebuildSourceBufferConfiguration = function (rep, sb, seg, nextMime, previousError, appendTransaction) {
  if (!rep || !nextMime) return Promise.reject(new Error('dash-period-codec-change-unsupported'));
  if (!this.mediaSource || this.mediaSource.readyState !== 'open' || !this.mediaSource.addSourceBuffer || !this.mediaSource.removeSourceBuffer) {
    return Promise.reject(new Error('dash-period-sourcebuffer-rebuild-unavailable'));
  }
  var self = this;
  var kind = rep.kind === 'audio' ? 'audio' : 'video';
  var previousMime = kind === 'audio' ? this.audioMime : this.videoMime;
  this.sourceBufferRebuildAttemptCount = (this.sourceBufferRebuildAttemptCount || 0) + 1;
  function assertCurrent() {
    if (appendTransaction) {
      assertDashSourceBufferTransactionCurrent(self, appendTransaction);
      return;
    }
    if (self.destroyed) throw abortError();
    var currentSourceBuffer = kind === 'audio' ? self.audioSb : self.videoSb;
    if (currentSourceBuffer !== sb) throw abortError();
  }

  function addSourceBuffer(type) {
    var added = self.mediaSource.addSourceBuffer(type);
    try {
      added.mode = 'segments';
    } catch (err) {
      try { self.mediaSource.removeSourceBuffer(added); } catch (e) {}
      throw err;
    }
    return added;
  }

  function install(replacement, installedMime) {
    updateDashTransactionSourceBuffer(self, appendTransaction, kind, replacement);
    if (kind === 'audio') self.audioMime = installedMime;
    else self.videoMime = installedMime;
    if (appendTransaction) assertDashSourceBufferTransactionCurrent(self, appendTransaction);
  }

  return waitForDashAppendTopologyPeers(this, appendTransaction).then(function () {
    assertCurrent();
    return sb ? waitForVodSourceBufferQueue(sb) : Promise.resolve();
  }).then(function () {
    assertCurrent();
    if (sb && (sb.updating || appendQueueDepth(sb) > 0)) {
      throw new Error('dash-period-sourcebuffer-busy');
    }
    self.dashSourceBufferQueueDrainCount = (self.dashSourceBufferQueueDrainCount || 0) + 1;
    if (sb) {
      try {
        if (sb.abort && !sb.updating) sb.abort();
      } catch (e) {}
      try {
        self.mediaSource.removeSourceBuffer(sb);
      } catch (e) {
        throw new Error('dash-period-sourcebuffer-rebuild-failed');
      }
      updateDashTransactionSourceBuffer(self, appendTransaction, kind, null);
      if (kind === 'audio') self.audioMime = '';
      else self.videoMime = '';
      if (appendTransaction) assertDashSourceBufferTransactionCurrent(self, appendTransaction);
    }
    reconcileDashSegmentLedgers(self, kind, null, rep, appendTransaction && appendTransaction.segment, true);
    rep._appendedInitKey = '';
    var replacement;
    try {
      replacement = addSourceBuffer(nextMime);
    } catch (e) {
      var rebuildError = new Error('dash-period-sourcebuffer-rebuild-failed');
      rebuildError.cause = e;
      if (!previousMime) {
        self.sourceBufferRebuildRollbackFailureCount = (self.sourceBufferRebuildRollbackFailureCount || 0) + 1;
        throw rebuildError;
      }
      try {
        // removeSourceBuffer() is irreversible. Restore a valid topology
        // immediately so recovery can reapply the authoritative init data.
        var restored = addSourceBuffer(previousMime);
        install(restored, previousMime);
        self.sourceBufferRebuildRollbackCount = (self.sourceBufferRebuildRollbackCount || 0) + 1;
        rebuildError.rollbackRestored = true;
      } catch (rollbackError) {
        self.sourceBufferRebuildRollbackFailureCount = (self.sourceBufferRebuildRollbackFailureCount || 0) + 1;
        rebuildError.rollbackError = rollbackError;
      }
      throw rebuildError;
    }
    install(replacement, nextMime);
    self.sourceBufferRebuildSuccessCount = (self.sourceBufferRebuildSuccessCount || 0) + 1;
    self.lastDashSourceBufferRebuildError = '';
    return replacement;
  }).catch(function (err) {
    self.lastDashSourceBufferRebuildError = err && err.message
      ? err.message
      : 'dash-period-sourcebuffer-rebuild-failed';
    throw err;
  });
};

NativeDashProvider.prototype._rebuildSourceBufferForPeriod = function (rep, sb, seg, nextMime, previousError, appendTransaction) {
  var self = this;
  this.periodTransitionCount = (this.periodTransitionCount || 0) + 1;
  this.lastPeriodTransitionReason = previousError && previousError.message ? previousError.message : 'sourcebuffer-rebuild';
  this.lastPeriodTransitionError = '';
  if (this.engine && this.engine._telemetry) {
    this.engine._telemetry.record('recovery', {
      lastError: 'dash-period-sourcebuffer-rebuild',
      periodTransitionReason: this.lastPeriodTransitionReason
    });
  }
  var rebuild = this._rebuildSourceBufferConfiguration
    || NativeDashProvider.prototype._rebuildSourceBufferConfiguration;
  return rebuild.call(this, rep, sb, seg, nextMime, previousError, appendTransaction).then(function (replacement) {
    self.lastPeriodTransitionReason = 'sourcebuffer-rebuild';
    self.lastPeriodTransitionError = '';
    return replacement;
  }).catch(function (err) {
    self.lastPeriodTransitionError = err && err.message ? err.message : 'dash-period-sourcebuffer-rebuild-failed';
    throw err;
  });
};

NativeDashProvider.prototype._initDataForSegment = function (rep, seg) {
  var key = seg.generationKey || rep.generationKey || generationKeyForRep(rep);
  rep._initDataByKey = rep._initDataByKey || {};
  if (rep._initDataByKey[key]) return Promise.resolve(rep._initDataByKey[key]);
  var initUrl = seg.initUrl || rep.initUrl;
  var initRange = seg.initRange || rep.initRange || null;
  if (!initUrl && rep.baseUrl && rep.initRange) initUrl = rep.baseUrl;
  if (!initUrl) return Promise.reject(new Error('dash-period-init-missing'));
  var self = this;
  return this._fetchRange(initUrl, initRange, { measureBandwidth: false, phase: 'metadata' }).then(function (initData) {
    cacheInitData(rep, key, initData);
    return initData;
  }).catch(function (err) {
    self.engine._enterServerDown('period-init-fetch');
    throw err;
  });
};

NativeDashProvider.prototype._recoverQuota = function (rep, sb, data, appendTransaction) {
  var self = this;
  appendTransaction = appendTransaction || createDashAppendTransaction(this, rep, null, sb, false);
  var guard = dashAppendTransactionGuard(this, appendTransaction);
  var removeEnd = Math.max(0, (this.video.currentTime || 0) - 5);
  try {
    assertDashAppendTransactionCurrent(this, appendTransaction);
  } catch (err) {
    return Promise.reject(err);
  }
  return waitForDashAppendTopologyPeers(this, appendTransaction).then(function () {
    assertDashAppendTransactionCurrent(self, appendTransaction);
    return Promise.all([
      removeBufferBefore(self.videoSb, removeEnd, guard),
      removeBufferBefore(self.audioSb, removeEnd, guard)
    ]);
  }).then(function (removedRanges) {
    assertDashAppendTransactionCurrent(self, appendTransaction);
    reconcileDashSegmentLedgers(
      self,
      'video',
      removedRanges[0],
      self.activeVideo,
      appendTransaction.kind === 'video' ? appendTransaction.segment : null,
      false
    );
    reconcileDashSegmentLedgers(
      self,
      'audio',
      removedRanges[1],
      self.audio,
      appendTransaction.kind === 'audio' ? appendTransaction.segment : null,
      false
    );
    var seg = appendTransaction.segment;
    var retry = seg && self._prepareSegmentGeneration
      ? self._prepareSegmentGeneration(rep, appendTransaction.sourceBuffer, seg, appendTransaction)
      : Promise.resolve();
    return retry.then(function () {
      assertDashAppendTransactionCurrent(self, appendTransaction);
      return appendBuffer(
        appendTransaction.sourceBuffer,
        data,
        seg && seg.appendWindow,
        undefined,
        guard
      );
    });
  }).catch(function (err) {
    if (!isQuotaExceeded(err) || rep.kind !== 'video') throw err;
    assertDashAppendTransactionCurrent(self, appendTransaction);
    var lower = self._lowerVideoRep();
    if (!lower) throw err;
    self.blacklisted[rep.id] = true;
    self._switchVideo(lower, true, 'quota-recovery');
    throw abortError();
  });
};

NativeDashProvider.prototype._handleAppendFailure = function (rep, err) {
  this.appendFailures++;
  this._recordRangeError(err);
  if (err && err.message === 'dash-period-codec-change-unsupported') {
    this.lastPeriodTransitionError = err.message;
    this._completeNativeRuntimeTerminal('dash-period-codec-change-unsupported');
    return;
  }
  var recoveryReason = rep.kind === 'video' ? 'native-video-append' : 'native-audio-append';
  this.nativeRecoveryReasons = this.nativeRecoveryReasons || {};
  if (this._tryNativeRecovery && !this.nativeRecoveryReasons[recoveryReason]) {
    this._tryNativeRecovery(recoveryReason).then(function () {}).catch(function () {});
    return;
  }
  if (rep.kind === 'video') {
    this.blacklisted[rep.id] = true;
    console.warn('[native-dash] append error for video id=' + rep.id + ', switching representation:', err.message);
    try {
      this._switchVideo(this.chooseVideoRep(), true);
    } catch (e) {
      this._completeNativeRuntimeTerminal('native-video-append-exhausted');
    }
    return;
  }
  if (this.appendFailures >= 2) this._completeNativeRuntimeTerminal('native-audio-append-failed');
};

NativeDashProvider.prototype._completeNativeRuntimeTerminal = function (reason) {
  this.lastError = reason || this.lastError || 'dash-runtime-exhausted';
  this.fatalError = this.lastError;
  this.nativeUnsupportedReason = this.lastError;
  if (this.engine && this.engine._completeNativeTerminalError) {
    this.engine._completeNativeTerminalError(nativeTerminalError(this, this.lastError));
  }
};

NativeDashProvider.prototype._tryNativeRecovery = function (reason) {
  if (this.destroyed || this.nativeRecoveryInProgress || this.dashControlTransitionInFlight) return Promise.resolve(false);
  reason = reason || 'native-recovery';
  try { this._abortRequests('native-recovery-start'); } catch (e) {}
  var transaction = beginDashControlTransition(this, 'recovery', null, true, reason);
  if (!transaction) return Promise.resolve(false);
  var guard = dashControlTransitionGuard(this, transaction);
  this.nativeRecoveryAttemptCount++;
  this.recoveryCount++;
  this.lastNativeRecoveryReason = reason;
  this.nativeRecoveryReasons = this.nativeRecoveryReasons || {};
  this.nativeRecoveryReasons[reason] = true;
  this.lastError = reason;
  if (this.engine && this.engine._telemetry) this.engine._telemetry.record('recovery', { lastError: reason });
  var self = this;
  var currentTime = this.video.currentTime || 0;
  var preserveLiveEdge = this.live && this.explicitDvrRewind !== true;
  var recoveryLiveRange = preserveLiveEdge && (this._effectiveLiveWindow ? this._effectiveLiveWindow() : this.liveWindow);
  if (recoveryLiveRange) {
    currentTime = Math.max(recoveryLiveRange.start, recoveryLiveRange.end - this._targetLiveLatency());
    assignInternalMediaTime(this, currentTime);
  }
  if (transaction.previousVideo) transaction.previousVideo._appendedInitKey = '';
  if (transaction.previousAudio) transaction.previousAudio._appendedInitKey = '';
  return Promise.all([
    transaction.videoSourceBuffer ? resetSourceBuffer(transaction.videoSourceBuffer, currentTime, guard) : Promise.resolve(),
    transaction.audioSourceBuffer ? resetSourceBuffer(transaction.audioSourceBuffer, currentTime, guard) : Promise.resolve()
  ]).then(function (removedRanges) {
    guard();
    reconcileDashSegmentLedgers(self, 'video', removedRanges[0], transaction.previousVideo, null, !removedRanges[0]);
    reconcileDashSegmentLedgers(self, 'audio', removedRanges[1], transaction.previousAudio, null, !removedRanges[1]);
    if (transaction.previousVideo) {
      markSegmentsForTime(transaction.previousVideo, currentTime, Math.max(2, self._bufferAheadGoal()));
    }
    if (transaction.previousAudio) {
      markSegmentsForTime(transaction.previousAudio, currentTime, Math.max(2, self._bufferAheadGoal()));
    }
    var chain = Promise.resolve();
    if (transaction.previousVideo) {
      chain = chain.then(function () {
        guard();
        return appendDashControlSourceBufferConfiguration(
          self,
          transaction,
          'video',
          transaction.previousVideo,
          transaction.videoSourceBuffer,
          currentTime,
          guard
        );
      });
    }
    if (transaction.previousAudio) {
      chain = chain.then(function () {
        guard();
        return appendDashControlSourceBufferConfiguration(
          self,
          transaction,
          'audio',
          transaction.previousAudio,
          transaction.audioSourceBuffer,
          currentTime,
          guard
        );
      });
    }
    return chain;
  }).then(function () {
    guard();
    self.nativeRecoverySuccessCount++;
    self.appendFailures = 0;
    if (preserveLiveEdge) self.followLiveEdge = true;
    if (reason === 'native-stall') scheduleStallRecoveryVerification(self, 2, STALL_REBUILD_VERIFICATION_MS, true);
    else self.stallReports = 0;
    if (reason === 'dash-sourcebuffer-config-reconcile') self.lastDashSourceBufferRecoveryError = '';
    commitDashSourceBufferConfiguration(self, transaction);
    finishDashControlTransition(self, transaction, true);
    if (flushPendingDashControlTransition(self)) return true;
    self._tick(true);
    return true;
  }).catch(function (err) {
    if (!dashControlTransitionIsCurrent(self, transaction)) {
      handleStaleDashControlTransition(self, transaction, reason + '-stale');
      if (self.nativeRecoveryReasons) delete self.nativeRecoveryReasons[reason];
      return false;
    }
    self.lastError = err && err.message ? err.message : reason + '-failed';
    if (reason === 'dash-sourcebuffer-config-reconcile') self.lastDashSourceBufferRecoveryError = self.lastError;
    queueDashSourceBufferConfigurationReconciliation(self, transaction, reason + '-failed');
    finishDashControlTransition(self, transaction, false);
    if (reason === 'dash-sourcebuffer-config-reconcile' && self.dashSourceBufferConfigUncertain) {
      if (self._completeNativeRuntimeTerminal) self._completeNativeRuntimeTerminal('dash-sourcebuffer-config-reconcile-failed');
      return false;
    }
    if (!flushPendingDashControlTransition(self)) self._tick(true);
    return false;
  });
};

NativeDashProvider.prototype._maybeSwitchAuto = function () {
  if (this.audioOnly || !this.activeVideo || this.dashSourceBufferConfigUncertain || this.qualityReplacementInFlight || !this.engine._player.config.abr.enabled || this.manualTrackId || this.videoSwitchInFlight || this.dashControlTransitionInFlight) return;
  if (!automaticAbrSwitchHasRunway(this)) return;
  var ahead = getBufferAhead(this.video);
  var current = this.activeVideo;
  var candidates = this._candidateVideos();
  if (!candidates.length) return;
  var abr = this.engine._player.config.abr || {};
  var downgradeFactor = abr.bandwidthDowngradeTarget || 0.95;
  var currentSustainable = (current.bandwidth || 0)
    <= effectiveBandwidthEstimate(this) * downgradeFactor;
  if (ahead < ABR_DOWNGRADE_BUFFER && !currentSustainable) {
    var lowBufferRep = this._lowerVideoRep();
    if (lowBufferRep) {
      this._switchVideo(lowBufferRep, false, 'low-buffer');
      return;
    }
  }
  var now = performance.now();
  if (now - this.lastSwitchAt >= ABR_SWITCH_COOLDOWN_MS && sampleFramePressure(this, now)) {
    var smootherRep = this._lowerVideoRep();
    if (smootherRep) {
      this.frameDropDownswitchCount++;
      this._switchVideo(smootherRep, false, 'dropped-frames');
      return;
    }
  }
  var upgradeFactor = this.live
    ? Math.min(0.7, abr.bandwidthUpgradeTarget || 0.85)
    : (abr.bandwidthUpgradeTarget || 0.85);
  var upgradeChoice = this._chooseForBudget(candidates, upgradeFactor);
  var sustainChoice = this._chooseForBudget(candidates, downgradeFactor);
  currentSustainable = (current.bandwidth || 0)
    <= effectiveBandwidthEstimate(this) * downgradeFactor;
  var chosen = currentSustainable
    ? ((upgradeChoice.height || 0) > (current.height || 0) ? upgradeChoice : current)
    : sustainChoice;
  var isUpgrade = (chosen.height || 0) > (current.height || 0);
  var reason = !isUpgrade && ahead < ABR_DOWNGRADE_BUFFER ? 'low-buffer' : 'bandwidth';
  // Do not replace the startup representation when the whole live window is
  // already shorter than the configured startup goal.
  var allowUpgrade = startupAbrUpgradeAllowed(this)
    && (!this.lastSwitchAt || now - this.lastSwitchAt >= ABR_SWITCH_COOLDOWN_MS)
    && abrUpgradeIsSafe(this, chosen, ahead);
  if (chosen.id !== current.id && (!isUpgrade || allowUpgrade)) {
    this._switchVideo(chosen, false, reason);
  }
};

NativeDashProvider.prototype._candidateVideos = function () {
  var playable = this.videoReps.filter(function (rep) {
    return !this.blacklisted[rep.id] && capabilityAllowed(this, rep);
  }, this);
  var filtered = playable.filter(function (rep) {
    return !variantRestricted(this, rep);
  }, this);
  if (filtered.length) return filtered;
  return playable;
};

NativeDashProvider.prototype.chooseVideoRep = function () {
  var candidates = this._candidateVideos();
  if (!candidates.length) throw new Error('no-video-representations-after-blacklist');
  if (this.manualTrackId) {
    var manual = candidates.find(function (rep) { return rep.id === this.manualTrackId; }, this);
    if (manual) return manual;
  }
  var startupTarget = startupTargetVariant(this, candidates);
  if (startupTarget) return startupTarget;
  // Startup has no measured throughput yet. Use a conservative fraction of
  // the estimate, then let normal ABR promote once playback has real samples
  // and enough buffered media.
  return this._chooseForBudget(candidates, this.bandwidthSamples ? 0.8 : 0.35);
};

NativeDashProvider.prototype._lowerVideoRep = function () {
  if (!this.activeVideo) return null;
  var currentHeight = this.activeVideo.height || 0;
  var family = codecFamily(this.activeVideo.codecs);
  var candidates = this.videoReps.filter(function (rep) {
    return !this.blacklisted[rep.id] && variantSelectable(this, rep) && rep.id !== this.activeVideo.id && (rep.height || 0) < currentHeight && codecFamily(rep.codecs) === family;
  }, this);
  if (!candidates.length) {
    candidates = this.videoReps.filter(function (rep) {
      return !this.blacklisted[rep.id] && variantSelectable(this, rep) && rep.id !== this.activeVideo.id && (rep.height || 0) < currentHeight;
    }, this);
  }
  candidates.sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
  return candidates[0] || null;
};

NativeDashProvider.prototype._chooseForBudget = function (candidates, budgetFactor) {
  var sorted = candidates.slice().sort(function (a, b) {
    var heightDiff = (a.height || 0) - (b.height || 0);
    if (heightDiff) return heightDiff;
    return capabilityPreferenceScore(a) - capabilityPreferenceScore(b);
  });
  if (this.activeVideo) {
    var family = codecFamily(this.activeVideo.codecs);
    var sameFamily = sorted.filter(function (rep) { return codecFamily(rep.codecs) === family; });
    if (sameFamily.length) sorted = sameFamily;
  }
  var budget = effectiveBandwidthEstimate(this) * budgetFactor;
  var chosen = sorted[0];
  for (var i = 0; i < sorted.length; i++) {
    if ((sorted[i].bandwidth || 0) <= budget && isBetterCandidate(sorted[i], chosen)) chosen = sorted[i];
  }
  return chosen;
};

NativeDashProvider.prototype._viewportMaxHeight = function () {
  return providerViewportMaxHeight(this);
};

NativeDashProvider.prototype._switchVideo = function (rep, clearBuffer, reason) {
  if (!rep || !this.activeVideo || rep.id === this.activeVideo.id || this.destroyed) return Promise.resolve(false);
  var switchReason = reason || (clearBuffer ? 'manual' : 'auto');
  var qualityReplacement = this.qualityReplacementInFlight;
  if (qualityReplacement) {
    this.pendingQualityReplacement = {
      target: qualityReplacement.target,
      seekGeneration: qualityReplacement.seekGeneration || 0,
      reason: qualityReplacement.reason || 'seek'
    };
    if (qualityReplacement.state === 'removing') {
      qualityReplacement.pendingSwitch = { rep: rep, clearBuffer: clearBuffer, reason: switchReason };
      return Promise.resolve(false);
    }
    this.qualityReplacementInFlight = null;
  }
  if (this.dashSourceBufferConfigUncertain && switchReason !== 'manual') {
    flushPendingDashControlTransition(this);
    return Promise.resolve(false);
  }
  if (this.videoSwitchInFlight || this.dashControlTransitionInFlight) {
    if (switchReason === 'manual') {
      this.pendingManualVideoSwitch = { repId: rep.id, clearBuffer: clearBuffer !== false };
    }
    return Promise.resolve(false);
  }
  if (!clearBuffer && dashAppendWorkInFlight(this)) {
    if (switchReason === 'manual') {
      this.pendingManualVideoSwitch = { repId: rep.id, clearBuffer: false };
    }
    return Promise.resolve(false);
  }
  if (this.live && this._advanceDynamicRepresentation) this._advanceDynamicRepresentation(rep, Date.now());
  var self = this;
  if (clearBuffer) this._abortRequests('video-switch-start');
  var transaction = beginDashControlTransition(this, 'video', rep, clearBuffer, switchReason);
  if (!transaction) return Promise.resolve(false);
  var guard = dashControlTransitionGuard(this, transaction);
  var transition = this._prepareRep(rep).then(function () {
    guard();
    var videoReady;
    if (clearBuffer) {
      transaction.bufferMutationStarted = true;
      markSegmentsUnappended(rep);
      videoReady = resetSourceBuffer(transaction.videoSourceBuffer, self.video.currentTime, guard).then(function (removedRange) {
        guard();
        reconcileDashSegmentLedgers(self, 'video', removedRange, rep, null, false);
      });
    } else {
      videoReady = waitForVodSourceBufferQueue(transaction.videoSourceBuffer).then(function () {
        guard();
        markSegmentsCoveredByBuffer(rep, self.video);
      });
    }
    return videoReady.then(function () {
      guard();
      transaction.bufferMutationStarted = true;
      return appendDashControlSourceBufferConfiguration(
        self,
        transaction,
        'video',
        rep,
        transaction.videoSourceBuffer,
        self.video.currentTime || 0,
        guard
      );
    });
  }).then(function () {
    guard();
    self.activeVideo = rep;
    self.lastSwitchAt = performance.now();
    self.lastSwitchReason = switchReason;
    commitDashSourceBufferConfiguration(self, transaction);
    finishDashControlTransition(self, transaction, true);
    self.engine._player.emit('variantchanged');
    console.log('[native-dash] selected video id=' + rep.id + ' height=' + rep.height + ' codec=' + rep.codecs + ' reason=' + self.lastSwitchReason);
    if (flushPendingDashControlTransition(self)) return true;
    if (flushPendingVideoQualityReplacement(self) || maybePrepareLoopQualityUpgrade(self)) return true;
    self._tick(true);
    return true;
  }).catch(function (err) {
    if (!dashControlTransitionIsCurrent(self, transaction)) {
      return handleStaleDashControlTransition(self, transaction, 'video-switch-stale');
    }
    var switchError = err && err.message ? err.message : 'dash-variant-switch-failed';
    self.dashControlTransitionRollbackCount = (self.dashControlTransitionRollbackCount || 0) + 1;
    // A codec change can succeed before the new initialization append fails.
    // Restore the previous SourceBuffer type before allowing its scheduler to
    // continue, and never leave the failed rendition reported as active.
    var previous = transaction.previousVideo;
    var restore = Promise.resolve();
    if (previous && transaction.bufferMutationStarted) {
      if (clearBuffer) markSegmentsUnappended(previous);
      restore = self._prepareRep(previous).then(function () {
        guard();
        return appendDashControlSourceBufferConfiguration(
          self,
          transaction,
          'video',
          previous,
          transaction.videoSourceBuffer,
          self.video.currentTime || 0,
          guard
        );
      });
    }
    return restore.then(function () {
      guard();
      self.blacklisted[rep.id] = true;
      self.lastError = switchError;
      self.activeVideo = previous;
      commitDashSourceBufferConfiguration(self, transaction);
      finishDashControlTransition(self, transaction, false);
      console.warn('[native-dash] switch failed id=' + rep.id + ': ' + self.lastError);
      if (!flushPendingDashControlTransition(self)) self._tick(true);
      return false;
    }).catch(function (restoreError) {
      if (!dashControlTransitionIsCurrent(self, transaction)) {
        return handleStaleDashControlTransition(self, transaction, 'video-switch-rollback-stale');
      }
      self.dashControlTransitionRollbackFailureCount = (self.dashControlTransitionRollbackFailureCount || 0) + 1;
      self.blacklisted[rep.id] = true;
      self.lastError = switchError + '; rollback: ' + (restoreError && restoreError.message
        ? restoreError.message
        : 'dash-variant-rollback-failed');
      self.activeVideo = previous;
      queueDashSourceBufferConfigurationReconciliation(self, transaction, 'video-switch-rollback-failed');
      finishDashControlTransition(self, transaction, false);
      console.warn('[native-dash] switch failed id=' + rep.id + ': ' + self.lastError);
      if (!flushPendingDashControlTransition(self)) self._tick(true);
      return false;
    });
  });
  return transition;
};

NativeDashProvider.prototype._flushPendingVideoSwitch = function () {
  var pending = this.pendingManualVideoSwitch;
  if (!pending || this.destroyed || this.videoSwitchInFlight || this.dashControlTransitionInFlight) return false;
  this.pendingManualVideoSwitch = null;
  var rep = this.videoReps.find(function (item) { return item.id === pending.repId; });
  if (!rep || !variantManuallySelectable(this, rep)) return false;
  if (this.activeVideo === rep) {
    this.lastSwitchReason = 'manual';
    return false;
  }
  this._switchVideo(rep, pending.clearBuffer, 'manual');
  return !!(this.videoSwitchInFlight || this.dashControlTransitionInFlight);
};

NativeDashProvider.prototype._flushPendingDashControlTransition = function () {
  return flushPendingDashControlTransition(this);
};

NativeDashProvider.prototype._changeVideoTypeIfNeeded = function (rep, sourceBuffer, guard) {
  if (guard) guard();
  sourceBuffer = sourceBuffer || this.videoSb;
  var nextMime = mime(rep);
  if (nextMime === this.videoMime) return Promise.resolve();
  if (!sourceBuffer || !sourceBuffer.changeType) return Promise.reject(new Error('sourcebuffer-changeType-unavailable'));
  try {
    sourceBuffer.changeType(nextMime);
    if (guard) guard();
    this.videoMime = nextMime;
    return Promise.resolve();
  } catch (e) {
    return Promise.reject(e);
  }
};

NativeDashProvider.prototype.configure = function () {
  if (!this.manualTrackId) this._maybeSwitchAuto();
};

NativeDashProvider.prototype.supportsAudioOnly = function () {
  return !!this.audio;
};

NativeDashProvider.prototype.isAudioOnly = function () {
  return !!this.audioOnly;
};

NativeDashProvider.prototype.getVariantTracks = function () {
  var active = this.activeVideo;
  var self = this;
  return this.videoReps.map(function (rep) {
    var cap = rep.capability || defaultCapability(rep);
    var restricted = variantRestricted(self, rep);
    return {
      id: rep.id,
      height: rep.height || 0,
      width: rep.width || 0,
      bandwidth: rep.bandwidth || 0,
      codecs: rep.codecs || '',
      codecFamily: codecFamily(rep.codecs),
      capabilityStatus: capabilityStatus(cap),
      supported: cap.supported !== false,
      restricted: restricted,
      selectable: variantManuallySelectable(self, rep),
      autoSelectable: variantSelectable(self, rep),
      smooth: cap.smooth !== false,
      powerEfficient: cap.powerEfficient === true,
      active: active && rep.id === active.id
    };
  });
};

NativeDashProvider.prototype.getActiveVariantTrack = function () {
  var rep = this.activeVideo;
  if (!rep) return null;
  return {
    id: rep.id,
    height: rep.height || 0,
    width: rep.width || 0,
    bandwidth: rep.bandwidth || 0,
    codecs: rep.codecs || '',
    codecFamily: codecFamily(rep.codecs),
    capabilityStatus: capabilityStatus(rep.capability || defaultCapability(rep)),
    supported: !(rep.capability && rep.capability.supported === false),
    restricted: variantRestricted(this, rep),
    selectable: variantManuallySelectable(this, rep),
    autoSelectable: variantSelectable(this, rep),
    smooth: !(rep.capability && rep.capability.smooth === false),
    powerEfficient: !!(rep.capability && rep.capability.powerEfficient === true),
    active: true
  };
};

NativeDashProvider.prototype.getPresentedVariantTrack = function () {
  return presentedVariantTrack(this);
};

NativeDashProvider.prototype.selectVariantTrack = function (track, clearBuffer) {
  // Same two-pass resolution as the HLS provider: exact id wins before any
  // height fallback, so same-height renditions stay individually reachable.
  var rep = this.videoReps.find(function (r) { return r.id === track.id; })
    || this.videoReps.find(function (r) { return r.height === track.height; });
  if (!rep || !variantManuallySelectable(this, rep)) return;
  this.manualTrackId = rep.id;
  this.engine._player.config.abr.enabled = false;
  if (this.videoSwitchInFlight || this.dashControlTransitionInFlight) {
    this.pendingManualVideoSwitch = {
      repId: rep.id,
      clearBuffer: clearBuffer !== false
    };
    return;
  }
  this._switchVideo(rep, clearBuffer !== false, 'manual');
};

NativeDashProvider.prototype.getAudioTracks = function () {
  var active = this.audio;
  return this.audioReps.map(function (rep) {
    return audioTrackForRep(rep, active && rep.id === active.id);
  });
};

NativeDashProvider.prototype.getActiveAudioTrack = function () {
  return this.audio ? audioTrackForRep(this.audio, true) : null;
};

NativeDashProvider.prototype.selectAudioTrack = function (track) {
  var rep = this.audioReps.find(function (r) { return r.id === track.id || r.language === track.language; });
  if (!rep || this.destroyed || this.audio && rep.id === this.audio.id) return;
  if (this.audioSwitchInFlight || this.dashControlTransitionInFlight) {
    this.pendingAudioSwitch = { repId: rep.id };
    return;
  }
  this._switchAudio(rep);
};

NativeDashProvider.prototype.getTextTracks = function () {
  var activeId = this.activeTextTrackId;
  return (this.textReps || []).map(function (rep) {
    return textTrackForRep(rep, activeId && rep.id === activeId);
  });
};

NativeDashProvider.prototype.getActiveTextTrack = function () {
  var rep = (this.textReps || []).find(function (item) { return item.id === this.activeTextTrackId; }, this);
  return rep ? textTrackForRep(rep, true) : null;
};

NativeDashProvider.prototype.selectTextTrack = function (track) {
  var rep = (this.textReps || []).find(function (item) { return item.id === track.id || item.language === track.language; });
  if (!rep || rep.supported === false) return Promise.resolve();
  return selectNativeTextTrack(this, rep, function (active) {
    this.activeTextTrackId = active ? rep.id : '';
  });
};

NativeDashProvider.prototype.syncTextTrackSelection = function (track, visible) {
  var rep = track && (this.textReps || []).find(function (item) {
    return item.id === track.id || item.language === track.language;
  });
  this.textTrackVisibility = !!visible;
  this.activeTextTrackId = visible && rep ? rep.id : '';
  return Promise.resolve();
};

NativeDashProvider.prototype.setTextTrackVisibility = function (visible) {
  this.textTrackVisibility = !!visible;
  if (!visible) {
    this.activeTextTrackId = '';
    clearNativeTextOverlay(this);
  } else {
    updateNativeTextOverlay(this);
  }
  this.engine._player.emit('texttrackchanged', this.getActiveTextTrack());
  return Promise.resolve();
};

NativeDashProvider.prototype.getIFrameTracks = function () {
  return (this.imageReps || []).map(function (rep) {
    return {
      id: rep.id,
      url: rep.baseUrl || rep.url || rep.initUrl || '',
      bandwidth: rep.bandwidth || 0,
      width: rep.width || 0,
      height: rep.height || 0,
      codecs: rep.codecs || '',
      pathwayId: '',
      iframeOnly: false,
      imageOnly: true,
      thumbnailType: 'dash-image',
      source: 'native-dash',
      loaded: true
    };
  });
};

NativeDashProvider.prototype.getIFramePreview = function (time, trackId) {
  var reps = this.imageReps || [];
  if (!reps.length) return Promise.resolve(null);
  var rep = reps[0];
  if (trackId) {
    var explicit = reps.find(function (item) { return item.id === trackId; });
    if (explicit) rep = explicit;
  }
  var segments = rep.segments || rep.templateSegments || [];
  var segment = nearestIFrameSegment(segments, Number(time) || 0);
  if (!segment) return Promise.resolve(null);
  return Promise.resolve({
    track: {
      id: rep.id,
      bandwidth: rep.bandwidth || 0,
      width: rep.width || 0,
      height: rep.height || 0,
      codecs: rep.codecs || '',
      iframeOnly: false,
      imageOnly: true,
      thumbnailType: 'dash-image',
      source: 'native-dash'
    },
    start: segment.start || 0,
    end: segment.end || segment.start || 0,
    duration: segment.duration || Math.max(0, (segment.end || 0) - (segment.start || 0)),
    url: segment.url || rep.baseUrl || rep.url || '',
    range: segment.range || null,
    tiles: segment.tiles || null,
    imageOnly: true,
    thumbnailType: 'dash-image',
    mediaSequence: segment.mediaSequence || 0
  });
};

NativeDashProvider.prototype._switchAudio = function (rep) {
  if (!rep || this.destroyed || this.audio && rep.id === this.audio.id) return Promise.resolve(false);
  if (this.audioSwitchInFlight || this.dashControlTransitionInFlight) {
    this.pendingAudioSwitch = { repId: rep.id };
    return Promise.resolve(false);
  }
  if (this.live && this._advanceDynamicRepresentation) this._advanceDynamicRepresentation(rep, Date.now());
  var self = this;
  this._abortRequests('audio-switch-start');
  var transaction = beginDashControlTransition(this, 'audio', rep, true, 'manual-audio');
  if (!transaction) return Promise.resolve(false);
  var guard = dashControlTransitionGuard(this, transaction);
  var transition = this._prepareRep(rep).then(function () {
    guard();
    transaction.bufferMutationStarted = true;
    markSegmentsUnappended(rep);
    return resetSourceBuffer(transaction.audioSourceBuffer, self.video.currentTime, guard).then(function (removedRange) {
      guard();
      reconcileDashSegmentLedgers(self, 'audio', removedRange, rep, null, false);
    });
  }).then(function () {
    guard();
    return appendDashControlSourceBufferConfiguration(
      self,
      transaction,
      'audio',
      rep,
      transaction.audioSourceBuffer,
      self.video.currentTime || 0,
      guard
    );
  }).then(function () {
    guard();
    self.audio = rep;
    commitDashSourceBufferConfiguration(self, transaction);
    finishDashControlTransition(self, transaction, true);
    self.engine._player.emit('audiotrackchanged', self.getActiveAudioTrack());
    console.log('[native-dash] selected audio id=' + rep.id + ' lang=' + (rep.language || '') + ' codec=' + rep.codecs);
    if (flushPendingDashControlTransition(self)) return true;
    self._tick(true);
    return true;
  }).catch(function (err) {
    if (!dashControlTransitionIsCurrent(self, transaction)) {
      return handleStaleDashControlTransition(self, transaction, 'audio-switch-stale');
    }
    var switchError = err && err.message ? err.message : 'audio-switch-failed';
    var previous = transaction.previousAudio;
    var restore = Promise.resolve();
    if (previous && transaction.bufferMutationStarted) {
      self.dashControlTransitionRollbackCount = (self.dashControlTransitionRollbackCount || 0) + 1;
      markSegmentsUnappended(previous);
      restore = self._prepareRep(previous).then(function () {
        guard();
        return appendDashControlSourceBufferConfiguration(
          self,
          transaction,
          'audio',
          previous,
          transaction.audioSourceBuffer,
          self.video.currentTime || 0,
          guard
        );
      });
    }
    return restore.then(function () {
      guard();
      self.audio = previous;
      self.lastError = switchError;
      commitDashSourceBufferConfiguration(self, transaction);
      finishDashControlTransition(self, transaction, false);
      console.warn('[native-dash] audio switch failed id=' + rep.id + ': ' + self.lastError);
      if (!flushPendingDashControlTransition(self)) self._tick(true);
      return false;
    }).catch(function (restoreError) {
      if (!dashControlTransitionIsCurrent(self, transaction)) {
        return handleStaleDashControlTransition(self, transaction, 'audio-switch-rollback-stale');
      }
      self.dashControlTransitionRollbackFailureCount = (self.dashControlTransitionRollbackFailureCount || 0) + 1;
      self.audio = previous;
      self.lastError = switchError + '; rollback: ' + (restoreError && restoreError.message
        ? restoreError.message
        : 'dash-audio-rollback-failed');
      queueDashSourceBufferConfigurationReconciliation(self, transaction, 'audio-switch-rollback-failed');
      finishDashControlTransition(self, transaction, false);
      console.warn('[native-dash] audio switch failed id=' + rep.id + ': ' + self.lastError);
      if (!flushPendingDashControlTransition(self)) self._tick(true);
      return false;
    });
  });
  return transition;
};

NativeDashProvider.prototype._changeAudioTypeIfNeeded = function (rep, sourceBuffer, guard) {
  if (guard) guard();
  sourceBuffer = sourceBuffer || this.audioSb;
  var nextMime = mime(rep);
  if (nextMime === this.audioMime) return Promise.resolve();
  if (!sourceBuffer || !sourceBuffer.changeType) return Promise.reject(new Error('sourcebuffer-changeType-unavailable'));
  try {
    sourceBuffer.changeType(nextMime);
    if (guard) guard();
    this.audioMime = nextMime;
    return Promise.resolve();
  } catch (e) {
    return Promise.reject(e);
  }
};

NativeDashProvider.prototype.isLive = function () {
  return !!this.live;
};

NativeDashProvider.prototype.getLiveRange = function () {
  var range = this._effectiveLiveWindow ? this._effectiveLiveWindow() : this.liveWindow;
  return this.live && range ? { start: range.start, end: range.end } : null;
};

NativeDashProvider.prototype.seekRange = function () {
  var liveRange = this.getLiveRange();
  if (liveRange) return liveRange;
  if (isFinite(this.duration) && this.duration > 0) return { start: 0, end: this.duration };
  return mediaSeekRange(this.video);
};

NativeDashProvider.prototype.getBufferedInfo = function () {
  return getBufferedInfoFor(this.video, this.audioSb, this.videoSb);
};

NativeDashProvider.prototype.seekToLiveEdge = function () {
  if (!this.live) return;
  var range = this._effectiveLiveWindow ? this._effectiveLiveWindow() : this.liveWindow;
  if (!range) return;
  this.followLiveEdge = true;
  this.explicitDvrRewind = false;
  this.commitSeek(Math.max(range.start, range.end - this._targetLiveLatency()));
  this._updateLivePositionStats();
};

NativeDashProvider.prototype.getStats = function () {
  var quality = this.video.getVideoPlaybackQuality ? this.video.getVideoPlaybackQuality() : null;
  var bufferedInfo = getBufferedInfoFor(this.video, this.audioSb, this.videoSb);
  var bufferedSummary = summarizeBufferedInfo(bufferedInfo);
  return {
    provider: this.name,
    mode: 'dash',
    audioOnly: !!this.audioOnly,
    audioOnlySupported: true,
    isLive: this.isLive ? this.isLive() : false,
    assetUri: this.manifestUrl,
    bandwidthEstimate: Math.round(this.bandwidth || 0),
    lastBandwidthSample: Math.round(this.lastBandwidthSample || 0),
    bandwidthFastEstimate: Math.round(this.bandwidthFast || 0),
    bandwidthSlowEstimate: Math.round(this.bandwidthSlow || 0),
    bandwidthTimeToFirstByteEstimateMs: Math.round(this.bandwidthTtfbEstimate || 0),
    frameDropDownswitchCount: this.frameDropDownswitchCount || 0,
    lastFrameDropRatio: this.lastFrameDropRatio || 0,
    bufferAhead: getBufferAhead(this.video),
    bufferedRangeCount: bufferedSummary.count,
    bufferedStart: bufferedSummary.start,
    bufferedEnd: bufferedSummary.end,
    videoQualityRangeCount: (this.videoBufferQualities || []).length,
    qualityReplacementInFlight: !!this.qualityReplacementInFlight,
    qualityReplacementCount: this.qualityReplacementCount || 0,
    qualityReplacementFailureCount: this.qualityReplacementFailureCount || 0,
    loopQualityPrewarmCount: this.loopQualityPrewarmCount || 0,
    lastQualityReplacementReason: this.lastQualityReplacementReason || '',
    effectiveBufferingGoal: this._bufferAheadGoal ? this._bufferAheadGoal() : BUFFER_AHEAD,
    effectiveRebufferingGoal: this._rebufferingGoal ? this._rebufferingGoal() : 0.3,
    effectiveBufferBehind: this._bufferBehindGoal ? this._bufferBehindGoal() : BUFFER_BEHIND,
    effectiveAvailabilityWindowOverride: this._availabilityWindowOverride ? this._availabilityWindowOverride() : 0,
    activeVariant: this.getActiveVariantTrack(),
    activeAudio: this.audio ? {
      id: this.audio.id,
      bandwidth: this.audio.bandwidth || 0,
      codecs: this.audio.codecs || '',
      audioSamplingRate: this.audio.asr || 0,
      language: this.audio.language || '',
      label: this.audio.label || '',
      roles: this.audio.roles || [],
      accessibility: this.audio.accessibility || [],
      channels: this.audio.channels || ''
    } : null,
    audioTrackCount: this.audioReps ? this.audioReps.length : (this.audio ? 1 : 0),
    activeTextTrack: this.engine && this.engine._player ? this.engine._player.getActiveTextTrack() : null,
    textTrackCount: this.engine && this.engine._player ? this.engine._player.getTextTracks().length : 0,
    nativeTextTrackCount: this.textReps ? this.textReps.length : 0,
    lastTextTrackError: this.lastTextTrackError || '',
    textTrackRetryCount: this.textTrackRetryCount || 0,
    timelineRegionCount: this.timelineRegions ? this.timelineRegions.length : 0,
    lastTimelineRegion: this.lastTimelineRegion || null,
    imageVariantCount: this.imageRepCount || 0,
    imageSegmentCount: this.imageSegmentCount || 0,
    iframeTracks: this.getIFrameTracks ? this.getIFrameTracks() : [],
    manifestStartTime: isFinite(this.manifestStartTime) ? this.manifestStartTime : null,
    drmKeySystem: this.drmInfo ? this.drmInfo.keySystem : '',
    drmLicenseServerConfigured: !!(this.drmInfo && this.drmInfo.licenseServerUrl),
    drmSessionCount: this.drmSessionCount || 0,
    drmLicenseRequestCount: this.drmLicenseRequestCount || 0,
    lastDrmError: this.lastDrmError || '',
    nativeUnsupportedReason: this.nativeUnsupportedReason || '',
    abrEnabled: !!(this.engine && this.engine._player && this.engine._player.config.abr.enabled),
    activeRestrictions: activeAbrRestrictions(this),
    restrictedVariantCount: restrictedVariantCount(this, this.videoReps),
    effectiveRetryMaxAttempts: effectiveRetryParameters(this).maxAttempts,
    effectiveRetryBaseDelay: effectiveRetryParameters(this).baseDelay,
    unsupportedVideoCount: this.unsupportedVideoCount,
    unsupportedAudioCount: this.unsupportedAudioCount,
    lastSwitchReason: this.lastSwitchReason,
    variantSwitchInFlight: !!this.videoSwitchInFlight,
    pendingManualVariantId: this.pendingManualVideoSwitch ? this.pendingManualVideoSwitch.repId : '',
    fallbackReason: this.engine ? (this.engine._fallbackReason || '') : '',
    rebufferCount: this.rebufferCount,
    rebufferDuration: this.rebufferDuration + (this.rebufferStartedAt ? (performance.now() - this.rebufferStartedAt) / 1000 : 0),
    recoveryCount: this.recoveryCount,
    lastError: this.lastError,
    lastHttpStatus: this.lastHttpStatus,
    stallReports: this.stallReports,
    stallRecoveryStage: this.stallRecoveryStage,
    stallRecoveryVerificationPending: !!this.stallRecoveryVerificationTimer,
    gapJumpCount: this.gapJumpCount,
    lastGapSize: this.lastGapSize,
    manifestGapJumpCount: this.manifestGapJumpCount || 0,
    lastManifestGapSize: this.lastManifestGapSize || 0,
    activeCodecFamily: this.activeVideo ? codecFamily(this.activeVideo.codecs) : '',
    capabilityProbeCount: this.capabilityProbeCount,
    unsupportedCapabilityCount: this.unsupportedCapabilityCount,
    startupBufferComplete: this.startupBufferComplete,
    startupBufferMs: this.startupBufferMs,
    firstPlayableRange: this.firstPlayableRange,
    inFlightRequestCount: countKeys(this.activeRanges),
    pendingSegmentCount: this._pendingSegmentCount ? this._pendingSegmentCount() : 0,
    activeVideoSegmentCount: this.activeVideo && this.activeVideo.segments ? this.activeVideo.segments.length : 0,
    activeAudioSegmentCount: this.audio && this.audio.segments ? this.audio.segments.length : 0,
    appendQueueDepth: appendQueueDepth(this.videoSb) + appendQueueDepth(this.audioSb),
    requestCancellationCount: this.requestCancellationCount,
    dashAppendTransactionCount: this.dashAppendTransactionCount || 0,
    dashStaleAppendAbortCount: this.dashStaleAppendAbortCount || 0,
    dashSourceBufferQueueDrainCount: this.dashSourceBufferQueueDrainCount || 0,
    dashControlTransitionCount: this.dashControlTransitionCount || 0,
    dashControlTransitionCommitCount: this.dashControlTransitionCommitCount || 0,
    dashControlTransitionInvalidationCount: this.dashControlTransitionInvalidationCount || 0,
    dashStaleControlTransitionAbortCount: this.dashStaleControlTransitionAbortCount || 0,
    dashStaleControlTransitionReleaseCount: this.dashStaleControlTransitionReleaseCount || 0,
    dashControlTransitionRollbackCount: this.dashControlTransitionRollbackCount || 0,
    dashControlTransitionRollbackFailureCount: this.dashControlTransitionRollbackFailureCount || 0,
    dashControlTransitionInFlight: !!this.dashControlTransitionInFlight,
    dashControlTransitionKind: this.dashControlTransitionInFlight ? this.dashControlTransitionInFlight.kind : '',
    dashSourceBufferConfigEpoch: this.dashSourceBufferConfigEpoch || 0,
    dashSourceBufferCommittedConfigEpoch: this.dashSourceBufferCommittedConfigEpoch || 0,
    dashSourceBufferConfigUncertain: !!this.dashSourceBufferConfigUncertain,
    dashSourceBufferReconcileVideoPending: !!(this.dashSourceBufferReconcilePending && this.dashSourceBufferReconcilePending.video),
    dashSourceBufferReconcileAudioPending: !!(this.dashSourceBufferReconcilePending && this.dashSourceBufferReconcilePending.audio),
    dashSourceBufferReconcileQueuedCount: this.dashSourceBufferReconcileQueuedCount || 0,
    dashSourceBufferReconcileAttemptCount: this.dashSourceBufferReconcileAttemptCount || 0,
    dashSourceBufferReconcileSuccessCount: this.dashSourceBufferReconcileSuccessCount || 0,
    dashSourceBufferReconcileFailureCount: this.dashSourceBufferReconcileFailureCount || 0,
    lastDashSourceBufferReconcileError: this.lastDashSourceBufferReconcileError || '',
    lastDashSourceBufferRecoveryError: this.lastDashSourceBufferRecoveryError || '',
    lastDashSourceBufferRebuildError: this.lastDashSourceBufferRebuildError || '',
    dashSegmentLedgerReconcileCount: this.dashSegmentLedgerReconcileCount || 0,
    dashSegmentLedgerInvalidationCount: this.dashSegmentLedgerInvalidationCount || 0,
    pendingAudioTrackId: this.pendingAudioSwitch ? this.pendingAudioSwitch.repId : '',
    lastDashControlTransitionInvalidationReason: this.lastDashControlTransitionInvalidationReason || '',
    seekBufferPending: !!this.seekBufferPending,
    seekInteractionPending: !!this.seekInteractionPending,
    seekBufferReadyCount: this.seekBufferReadyCount || 0,
    bufferedSeekCount: this.bufferedSeekCount || 0,
    seekCount: this.seekCount || 0,
    seekCancelCount: this.seekCancelCount || 0,
    seekAbortCount: this.seekAbortCount || 0,
    seekGeneration: this.seekGeneration || 0,
    activeSeekGeneration: this.activeSeekGeneration || 0,
    completedSeekGeneration: this.completedSeekGeneration || 0,
    lastSeekTarget: this.lastSeekTarget || 0,
    lastSeekMs: this.lastSeekMs || 0,
    effectiveSeekBufferGoal: this._seekBufferGoal ? this._seekBufferGoal() : STARTUP_BUFFER_GOAL,
    schedulerQueueDepth: this._schedulerQueueDepth ? this._schedulerQueueDepth() : 0,
    schedulerCandidateCount: this._buildSegmentCandidates ? this._buildSegmentCandidates().length : 0,
    videoAppendInFlight: !!(this.activeVideo && (this.activeVideo._appending || this.activeVideo._appendOwner)),
    audioAppendInFlight: !!(this.audio && (this.audio._appending || this.audio._appendOwner)),
    activeVideoSegmentState: segmentStateAtTime(this.activeVideo, this.video.currentTime || 0),
    activeAudioSegmentState: segmentStateAtTime(this.audio, this.video.currentTime || 0),
    mediaFetchInFlightCount: countKeys(this.activeRanges),
    mediaFetchCompletedCount: this.mediaFetchCompletedCount || 0,
    mediaFetchCancelledCount: this.requestCancellationCount || 0,
    mediaFetchRetryCount: this.mediaFetchRetryCount || 0,
    mediaUrlRefreshCount: this.mediaUrlRefreshCount || 0,
    vodEndOfStreamCount: this.vodEndOfStreamCount || 0,
    vodEndOfStreamPending: !!this.vodEndOfStreamPending,
    vodEndOfStreamRetryCount: this.vodEndOfStreamRetryCount || 0,
    vodEndOfStreamRefillPending: !!this.vodEndOfStreamRefillPending,
    vodEndOfStreamReopenCount: this.vodEndOfStreamReopenCount || 0,
    vodFinalDuration: this.vodFinalDuration || 0,
    liveToVodTransitionCount: this.liveToVodTransitionCount || 0,
    mediaFetchAverageMs: this.mediaFetchCompletedCount ? this.mediaFetchTotalMs / this.mediaFetchCompletedCount : 0,
    schedulerBackpressureCount: this.schedulerBackpressureCount || 0,
    schedulerDrainCount: this.schedulerDrainCount || 0,
    nativeRecoveryAttemptCount: this.nativeRecoveryAttemptCount || 0,
    nativeRecoverySuccessCount: this.nativeRecoverySuccessCount || 0,
    lastNativeRecoveryReason: this.lastNativeRecoveryReason || '',
    periodTransitionCount: this.periodTransitionCount || 0,
    sourceBufferRebuildAttemptCount: this.sourceBufferRebuildAttemptCount || 0,
    sourceBufferRebuildSuccessCount: this.sourceBufferRebuildSuccessCount || 0,
    sourceBufferRebuildRollbackCount: this.sourceBufferRebuildRollbackCount || 0,
    sourceBufferRebuildRollbackFailureCount: this.sourceBufferRebuildRollbackFailureCount || 0,
    lastPeriodTransitionReason: this.lastPeriodTransitionReason || '',
    lastPeriodTransitionError: this.lastPeriodTransitionError || '',
    periodCount: this.periodCount || 0,
    manifestProfile: this.manifestProfile || '',
    manifestCompatibilityWarnings: this.manifestCompatibilityWarnings || [],
    lastRecoveryReason: this.lastRecoveryReason || '',
    manifestRefreshReason: this.manifestRefreshReason || '',
    liveLatency: this.liveLatency,
    liveWindowStart: this._effectiveLiveWindow && this._effectiveLiveWindow() ? this._effectiveLiveWindow().start : (this.liveWindow ? this.liveWindow.start : 0),
    liveWindowEnd: this._effectiveLiveWindow && this._effectiveLiveWindow() ? this._effectiveLiveWindow().end : (this.liveWindow ? this.liveWindow.end : 0),
    atLiveEdge: this.atLiveEdge,
    liveCatchupRateResetCount: this.liveCatchupRateResetCount || 0,
    liveTimelineAlignmentCount: this.liveTimelineAlignmentCount || 0,
    followingLiveEdge: this.followLiveEdge !== false,
    manifestRefreshCount: this.manifestRefreshCount,
    manifestNetworkRefreshCount: this.manifestNetworkRefreshCount || 0,
    localManifestAdvanceCount: this.localManifestAdvanceCount || 0,
    manifestRefreshFailed: this.manifestRefreshFailed,
    manifestRefreshInFlight: !!this.manifestRefreshPromise,
    manifestRefreshReasonInFlight: this.manifestRefreshReasonInFlight || '',
    lastManifestPublishTime: isFinite(this.lastManifestPublishTime) ? this.lastManifestPublishTime : 0,
    staleManifestResponseCount: this.staleManifestResponseCount || 0,
    offlinePlayback: !!(this.engine && this.engine._offlinePlayback),
    manifestFromServiceWorker: !!(this.engine && this.engine._manifestFromServiceWorker),
    segmentCacheHitCount: this.segmentCacheHitCount || 0,
    segmentCacheMissCount: this.segmentCacheMissCount || 0,
    lastOfflineError: this.lastOfflineError || (this.engine ? (this.engine._lastOfflineError || '') : ''),
    fatalError: this.fatalError || '',
    droppedFrames: quality ? quality.droppedVideoFrames : 0,
    totalFrames: quality ? quality.totalVideoFrames : 0
  };
};

NativeDashProvider.prototype.handleVideoError = function () {
  try {
    var pos = this.engine.lastGoodTime || this.video.currentTime || 0;
    if (this.activeVideo) this.blacklisted[this.activeVideo.id] = true;
    var next = this.chooseVideoRep();
    this.video.currentTime = pos;
    this._switchVideo(next, true);
    return Promise.resolve();
  } catch (e) {
    return Promise.reject(e);
  }
};

NativeDashProvider.prototype._clampSeekTarget = function (targetTime) {
  var target = isFinite(Number(targetTime)) ? Number(targetTime) : (this.video.currentTime || 0);
  var range = this._effectiveLiveWindow ? this._effectiveLiveWindow() : this.liveWindow;
  if (this.live && range) target = clamp(target, range.start, range.end);
  return target;
};

NativeDashProvider.prototype.beginSeek = function (targetTime) {
  var target = this._clampSeekTarget(targetTime);
  return beginSeekOperation(this, target).target;
};

NativeDashProvider.prototype.commitSeek = function (targetTime) {
  var target = this._clampSeekTarget(targetTime);
  if (!seekOperationMatches(this, target)) this.beginSeek(target);
  var generation = this.activeSeekGeneration;
  this.seekCount++;
  try { this.video.currentTime = target; } catch (e) {}
  this._onSeek(target, generation);
  return target;
};

NativeDashProvider.prototype.cancelSeek = function () {
  this.seekCancelCount++;
  cancelSeekOperation(this);
};

NativeDashProvider.prototype.endSeek = function (generation) {
  return finishSeekInteraction(this, generation);
};

NativeDashProvider.prototype._completeSeekBuffer = function (generation, buffered) {
  return completeSeekBuffer(this, generation, buffered);
};

NativeDashProvider.prototype.seekDuringRecovery = function (targetTime) {
  this.commitSeek(targetTime);
};

NativeDashProvider.prototype._onSeek = function (targetTime, generation) {
  if (this.destroyed) return;
  var target = this._clampSeekTarget(targetTime == null ? this.video.currentTime : targetTime);
  var liveRange = this._effectiveLiveWindow ? this._effectiveLiveWindow() : this.liveWindow;
  if (this.live && liveRange) {
    var targetLiveLatency = this._targetLiveLatency ? this._targetLiveLatency() : DASH_STABLE_TARGET_LATENCY;
    this.followLiveEdge = target >= liveRange.end - targetLiveLatency - 1;
    this.explicitDvrRewind = !this.followLiveEdge;
    if (this.explicitDvrRewind) {
      var rewindReps = [this.activeVideo, this.audio];
      for (var rewindIndex = 0; rewindIndex < rewindReps.length; rewindIndex++) {
        if (rewindReps[rewindIndex] && rewindReps[rewindIndex]._dynamicTemplateInfo) {
          this._advanceDynamicRepresentation(rewindReps[rewindIndex], Date.now(), target);
        }
      }
    }
  }
  if (
    !(generation > 0)
    || generation !== this.activeSeekGeneration
    || Math.abs(target - this.lastSeekTarget) > 0.05
  ) {
    generation = beginSeekOperation(this, target).generation;
  }
  var now = performance.now();
  if (
    this._lastSeekHandledGeneration === generation
    && this._lastSeekHandledTarget !== null
    && Math.abs(target - this._lastSeekHandledTarget) <= 0.05
    && now - this._lastSeekHandledAt < 100
  ) return;
  this._lastSeekHandledTarget = target;
  this._lastSeekHandledAt = now;
  this._lastSeekHandledGeneration = generation;
  if (Math.abs(target - (this.video.currentTime || 0)) > 0.05) {
    try { this.video.currentTime = target; } catch (e) {}
  }
  this.lastSeekTarget = target;
  abandonVideoQualityReplacementForSeek(this, target);
  if (beginVideoQualityReplacement(this, target, generation, 'seek')) return;
  if (bufferedContains(this.video.buffered, target)) {
    completeSeekBuffer(this, generation, true);
    return;
  }
  var cancelled = this._abortRequests('seek');
  if (cancelled > 0) this.seekAbortCount += cancelled;
  prepareVodStreamRefill(this);
  prepareSegmentsForRefill(this.activeVideo, this.videoSb || this.video, target, Math.max(2, this._seekBufferGoal()));
  prepareSegmentsForRefill(this.audio, this.audioSb || this.video, target, Math.max(2, this._seekBufferGoal()));
  if (!flushPendingDashControlTransition(this)) this._tick(true);
};

NativeDashProvider.prototype._onWaiting = function () {
  if (this._jumpManifestGap && this._jumpManifestGap()) return;
  if (this._maybeEndVodStream && this._maybeEndVodStream()) return;
  if (endedVodSchedulerIsIdle(this)) return;
  if (this.destroyed || this.rebufferStartedAt || this.video.paused || this.video.seeking) return;
  if (this._jumpSmallGap()) return;
  this.rebufferStartedAt = performance.now();
  this.rebufferCount++;
  this.lastError = getBufferAhead(this.video) < 0.5 ? 'buffer-underrun' : this.lastError;
  this.engine._telemetry.record('rebuffer-start');
  console.debug('[native-dash] rebuffer start bufferAhead=' + getBufferAhead(this.video).toFixed(2));
  this.reportStall();
  scheduleStallRecoveryVerification(
    this,
    this.stallRecoveryStage === 1 ? 1 : 0,
    this.stallRecoveryStage === 1 ? STALL_REFILL_VERIFICATION_MS : 2000,
    true
  );
};

NativeDashProvider.prototype._onPlaying = function () {
  resetProviderStallRecovery(this, 'native-stall');
  if (!this.rebufferStartedAt) {
    if (this.lastError === 'stall' || this.lastError === 'buffer-underrun' || this.lastError === 'native-stall') this.lastError = '';
    return;
  }
  this.rebufferDuration += (performance.now() - this.rebufferStartedAt) / 1000;
  this.rebufferStartedAt = 0;
  this.stallReports = 0;
  this.stallRecoveryStage = 0;
  if (this.lastError === 'stall' || this.lastError === 'buffer-underrun' || this.lastError === 'native-stall') this.lastError = '';
  this.engine._telemetry.record('rebuffer-end');
  console.debug('[native-dash] rebuffer end bufferAhead=' + getBufferAhead(this.video).toFixed(2));
};

NativeDashProvider.prototype._addTimelineRegions = function (regions) {
  addTimelineRegions(this, regions);
};

NativeDashProvider.prototype._abortRequests = function (reason) {
  queueDashAppendSourceBufferConfigurationReconciliation(this, reason || 'request-cancel');
  invalidateDashControlTransition(this, reason || 'request-cancel');
  var cancelled = this.controllers.length + countKeys(this.activeRanges)
    + (this.activeVideo && (this.activeVideo._appendOwner || this.activeVideo._appending) ? 1 : 0)
    + (this.audio && (this.audio._appendOwner || this.audio._appending) ? 1 : 0);
  if (cancelled > 0) {
    this.requestCancellationCount += cancelled;
    if (this.engine && this.engine._telemetry) this.engine._telemetry.record('request-cancel', { cancelledRequests: cancelled });
  }
  this.requestGeneration++;
  resetActiveSegmentRequests(this.activeVideo);
  resetActiveSegmentRequests(this.audio);
  this.activeRanges = {};
  for (var i = 0; i < this.controllers.length; i++) {
    try { this.controllers[i].abort(); } catch (e) {}
  }
  this.controllers = [];
  return cancelled;
};

NativeDashProvider.prototype._bufferAheadGoal = function () {
  var cfg = this.engine._player.config.streaming || {};
  return Math.max(1, cfg.bufferingGoal || BUFFER_AHEAD);
};

NativeDashProvider.prototype._rebufferingGoal = function () {
  var cfg = this.engine._player.config.streaming || {};
  if (cfg.rebufferingGoal == null) return 0.3;
  return Math.max(0, cfg.rebufferingGoal);
};

NativeDashProvider.prototype._startupBufferGoal = function () {
  var cfg = this.engine._player.config.streaming || {};
  return Math.max(1, cfg.startupBufferGoal || STARTUP_BUFFER_GOAL);
};

NativeDashProvider.prototype._seekBufferGoal = function () {
  var cfg = this.engine._player.config.streaming || {};
  return Math.max(1, cfg.seekBufferGoal || STARTUP_BUFFER_GOAL);
};

NativeDashProvider.prototype._maxConcurrentMediaRequests = function () {
  var cfg = this.engine._player.config.streaming || {};
  return Math.max(1, cfg.maxConcurrentRequests || MAX_CONCURRENT_MEDIA_REQUESTS);
};

NativeDashProvider.prototype._bufferBehindGoal = function () {
  var cfg = this.engine._player.config.streaming || {};
  var goal = Math.max(0, cfg.bufferBehind == null ? BUFFER_BEHIND : cfg.bufferBehind);
  return this.live && goal === BUFFER_BEHIND ? LIVE_BUFFER_BEHIND : goal;
};

NativeDashProvider.prototype._targetLiveLatency = function () {
  var advertised = Number(this.suggestedPresentationDelay);
  return isFinite(advertised) && advertised > 0
    ? Math.max(advertised, DASH_STABLE_TARGET_LATENCY)
    : DASH_STABLE_TARGET_LATENCY;
};

NativeDashProvider.prototype._availabilityWindowOverride = function () {
  var cfg = this.engine._player.config.manifest || {};
  var value = cfg.availabilityWindowOverride;
  if (value == null) return 0;
  value = Number(value);
  return value > 0 || value === Infinity ? value : 0;
};

NativeDashProvider.prototype._effectiveLiveWindow = function () {
  if (!this.liveWindow) return null;
  var override = this._availabilityWindowOverride();
  if (!override || override === Infinity) return { start: this.liveWindow.start, end: this.liveWindow.end };
  return {
    start: Math.max(0, this.liveWindow.end - override),
    end: this.liveWindow.end
  };
};

NativeDashProvider.prototype._trim = function () {
  var behind = this._bufferBehindGoal();
  if (!behind || (this.videoSb && this.videoSb.updating) || (this.audioSb && this.audioSb.updating)) return;
  var removeEnd = (this.video.currentTime || 0) - behind;
  if (removeEnd <= 0) return;
  if (this.videoSb) trimBuffer(this.videoSb, removeEnd);
  if (this.audioSb) trimBuffer(this.audioSb, removeEnd);
};

NativeDashProvider.prototype._checkBufferMilestones = function () {
  var range = playableRangeAround(this.video);
  if (range && !this.firstPlayableRange) this.firstPlayableRange = range;
  var readyGoal = this.seekBufferPending
    ? (this._seekBufferGoal ? this._seekBufferGoal() : STARTUP_BUFFER_GOAL)
    : (this._startupBufferGoal ? this._startupBufferGoal() : STARTUP_BUFFER_GOAL);
  var readinessTarget = startupReadinessTarget(this);
  var bufferedAhead = getBufferAheadAt(this.video, readinessTarget, 0.5);
  var ready = bufferedAhead > 0 && bufferedAhead + 0.05 >= startupBufferRequirement(this, readyGoal);
  if (ready && !this.startupBufferComplete) {
    markStartupBufferReady(this);
  }
  if (ready && this.seekBufferPending) {
    completeSeekBuffer(this, this.activeSeekGeneration, false);
  }
};

NativeDashProvider.prototype._pendingSegmentCount = function () {
  var count = 0;
  count += pendingSegments(this.activeVideo);
  count += pendingSegments(this.audio);
  return count;
};

NativeDashProvider.prototype._schedulerQueueDepth = function () {
  var count = 0;
  count += fetchedSegments(this.activeVideo);
  count += fetchedSegments(this.audio);
  return count;
};

NativeDashProvider.prototype._jumpSmallGap = function () {
  var gap = nextBufferedGap(this.video);
  if (!gap || gap.size <= 0 || gap.size > MAX_GAP_JUMP) return false;
  try {
    assignInternalMediaTime(this, gap.start + 0.01);
    this.gapJumpCount++;
    this.lastGapSize = gap.size;
    this.lastError = 'gap-jump';
    this.engine._telemetry.record('gap-jump', { lastGapSize: gap.size });
    this._tick(true);
    return true;
  } catch (e) {
    return false;
  }
};

NativeDashProvider.prototype._jumpManifestGap = function () {
  return jumpDeclaredManifestGap(this, 'dash');
};

NativeDashProvider.prototype._startNearLiveEdge = function () {
  this._updateLiveWindowFromReps();
  if (!this.liveWindow) return;
  var targetLatency = this._targetLiveLatency();
  var start = Math.max(this.liveWindow.start, this.liveWindow.end - targetLatency);
  this.startupLiveTarget = start;
  var pendingStart = pendingLoadStartTime(this);
  this.followLiveEdge = pendingStart == null || pendingStart >= this.liveWindow.end - targetLatency - 1;
  this.explicitDvrRewind = !this.followLiveEdge;
  if (!this.video.currentTime || this.video.currentTime < this.liveWindow.start || this.video.currentTime > this.liveWindow.end) {
    assignInternalMediaTime(this, start);
  }
  this._updateLivePositionStats();
};

NativeDashProvider.prototype._updateLiveWindowFromReps = function () {
  var reps = [];
  if (this.activeVideo) reps.push(this.activeVideo);
  if (this.audio) reps.push(this.audio);
  // Playback requires both active A/V tracks. The usable edge is their
  // intersection, not the union: using the newer audio edge when video is
  // still unpublished makes the scheduler chase unavailable video and
  // repeatedly underrun near live edge.
  var start = -Infinity;
  var end = Infinity;
  var trackCount = 0;
  for (var i = 0; i < reps.length; i++) {
    var dynamicWindow = dynamicTemplateLiveWindow(reps[i] && reps[i]._dynamicTemplateInfo, Date.now());
    if (dynamicWindow) {
      start = Math.max(start, dynamicWindow.start);
      end = Math.min(end, dynamicWindow.end);
      trackCount++;
      continue;
    }
    var segs = reps[i].segments || reps[i].templateSegments || [];
    if (!segs.length) continue;
    start = Math.max(start, segs[0].start || 0);
    end = Math.min(end, segs[segs.length - 1].end || 0);
    trackCount++;
  }
  if (trackCount && isFinite(start) && isFinite(end) && end > start) this.liveWindow = { start: start, end: end };
};

NativeDashProvider.prototype._updateLivePositionStats = function () {
  this._updateLiveWindowFromReps();
  var liveRange = this._effectiveLiveWindow();
  if (!liveRange) return;
  var edge = liveRange.end;
  var startupTarget = !this.startupBufferComplete ? startupReadinessTarget(this) : NaN;
  // The startup target is a lower bound, not a clock to reapply on every
  // manifest refresh. On slow links startupBufferComplete can remain false
  // while playback is already advancing; seeking backward to the original
  // target each second nearly cancels playback progress.
  if (isFinite(startupTarget) && (this.video.currentTime || 0) < startupTarget - 0.5) {
    assignInternalMediaTime(this, clamp(startupTarget, liveRange.start, liveRange.end));
  }
  this.liveLatency = Math.max(0, edge - (this.video.currentTime || 0));
  var targetLatency = this._targetLiveLatency();
  this.atLiveEdge = this.liveLatency <= targetLatency + 1;
  if (this.atLiveEdge) {
    this.followLiveEdge = true;
    this.explicitDvrRewind = false;
  }
  if (!isFinite(startupTarget) && (this.video.currentTime || 0) < liveRange.start - 0.1) {
    assignInternalMediaTime(this, liveRange.start);
  }
  if (this.followLiveEdge !== false && !this.video.seeking && getBufferAhead(this.video) > 2 && this.liveLatency > Math.max(LIVE_MAX_LATENCY, targetLatency * 2)) {
    try {
      assignInternalMediaTime(this, Math.max(liveRange.start, edge - targetLatency));
      this.liveLatency = Math.max(0, edge - (this.video.currentTime || 0));
      this.atLiveEdge = true;
      this.engine._telemetry.record('recovery', { lastError: 'live-edge-drift' });
    } catch (e) {}
  }
  applyLivePlaybackRatePolicy(this);
};

NativeDashProvider.prototype._alignLiveBufferedTarget = function () {
  if (!this.live || !this.video || !this.video.buffered || !this.video.buffered.length) return false;
  var target = this.video.currentTime || 0;
  if (bufferedContains(this.video.buffered, target)) return false;
  var ranges = bufferedRanges(this.video.buffered);
  var nextRange = null;
  for (var i = 0; i < ranges.length; i++) {
    if (ranges[i].start > target) {
      nextRange = ranges[i];
      break;
    }
  }
  if (!nextRange) return false;
  var info = (this.activeVideo && this.activeVideo._dynamicTemplateInfo)
    || (this.audio && this.audio._dynamicTemplateInfo);
  if (!info || !(Number(info.segmentDuration) > 0) || !(Number(info.timescale) > 0)) return false;
  var segmentSeconds = Number(info.segmentDuration) / Number(info.timescale);
  // Number templates expose a stable average duration, while live CMAF tfdt
  // timestamps remain authoritative and can vary within one interval. Only
  // reconcile that bounded clock difference; larger holes are real gaps.
  if (nextRange.start - target > segmentSeconds + 0.25) return false;
  var padding = Math.min(BUFFERED_SEEK_PADDING, Math.max(0, (nextRange.end - nextRange.start) / 4));
  var alignedTarget = Math.min(nextRange.start + padding, Math.max(nextRange.start, nextRange.end - 0.001));
  if (!assignInternalMediaTime(this, alignedTarget)) return false;
  if (!this.startupBufferComplete) this.startupLiveTarget = alignedTarget;
  if (this.seekBufferPending || this.seekInteractionPending) this.lastSeekTarget = alignedTarget;
  this.liveTimelineAlignmentCount = (this.liveTimelineAlignmentCount || 0) + 1;
  if (this.engine && this.engine._telemetry) {
    this.engine._telemetry.record('live-timeline-alignment', { gap: nextRange.start - target });
  }
  return true;
};

NativeDashProvider.prototype._scheduleManifestRefresh = function (delayMs) {
  var self = this;
  if (!this.live || this.destroyed || !this.minimumUpdatePeriod) return;
  if (this.manifestRefreshTimer) clearTimeout(this.manifestRefreshTimer);
  var intervalMs = Math.max(1000, this.minimumUpdatePeriod * 1000);
  var delay = isFinite(delayMs) ? Math.max(0, delayMs) : intervalMs;
  this.manifestRefreshTimer = setTimeout(function () {
    var refreshStartedAt = performance.now();
    self.lastManifestRefreshStartedAt = refreshStartedAt;
    function scheduleNextRefresh() {
      var nextInterval = Math.max(1000, self.minimumUpdatePeriod * 1000);
      self._scheduleManifestRefresh(Math.max(0, nextInterval - (performance.now() - refreshStartedAt)));
    }
    // Sequence-addressed live MPDs use a stable number template. The
    // server intentionally caches that XML while the playable sequence
    // window advances with wall time, so downloading and DOM-parsing the
    // identical document every second only blocks playback. Advance those
    // templates locally and reserve network refreshes for manifests that
    // actually publish changing XML or for explicit recovery.
    if (self._advanceDynamicManifest && self._advanceDynamicManifest()) {
      scheduleNextRefresh();
      return;
    }
    self._refreshManifest().then(scheduleNextRefresh).catch(scheduleNextRefresh);
  }, delay);
};

NativeDashProvider.prototype._advanceDynamicManifest = function () {
  if (!this.live || this.destroyed) return false;
  var reps = [];
  if (this.activeVideo) reps.push(this.activeVideo);
  if (this.audio) reps.push(this.audio);
  if (!reps.length || reps.some(function (rep) { return !rep._dynamicTemplateInfo; })) return false;
  var now = Date.now();
  var advanceRepresentation = this._advanceDynamicRepresentation
    || NativeDashProvider.prototype._advanceDynamicRepresentation;
  var focusTime = this.explicitDvrRewind && this.video ? this.video.currentTime : undefined;
  for (var i = 0; i < reps.length; i++) {
    advanceRepresentation.call(this, reps[i], now, focusTime);
  }
  this._updateLiveWindowFromReps();
  this._evictExpiredLiveSegmentState();
  this.manifestRefreshCount++;
  this.localManifestAdvanceCount++;
  this.manifestRefreshReason = 'local-template';
  this.manifestRefreshFailed = false;
  if (this.engine && this.engine._telemetry) {
    this.engine._telemetry.record('manifest-refresh', {
      manifestRefreshReason: this.manifestRefreshReason,
      liveLatency: this.liveLatency,
      liveWindowStart: this.liveWindow ? this.liveWindow.start : 0,
      liveWindowEnd: this.liveWindow ? this.liveWindow.end : 0
    });
  }
  this._tick(true);
  return true;
};

NativeDashProvider.prototype._advanceDynamicRepresentation = function (rep, now, focusTime) {
  if (!rep || !rep._dynamicTemplateInfo) return false;
  var info = rep._dynamicTemplateInfo;
  var segments = advanceDynamicTemplateNumberSegments(rep, info, now || Date.now(), focusTime);
  annotateSegmentGeneration(rep, segments, rep.initUrl, rep.initRange || null);
  // Reuse the existing segment objects directly. In addition to avoiding a
  // full URL/object rebuild every second, this preserves request and append
  // ownership without a reconciliation map on the hot playback timer.
  rep.templateSegments = segments;
  rep.segments = segments;
  return true;
};

NativeDashProvider.prototype._refreshPlaybackManifest = function (reason, swallowErrors) {
  var self = this;
  if (this.destroyed) return Promise.resolve();
  if (this.manifestRefreshPromise) {
    if (reason === 'media-error' && this.manifestRefreshReasonInFlight !== 'media-error') {
      var causalRefresh = this.manifestRefreshPromise.catch(function () {}).then(function () {
        return NativeDashProvider.prototype._refreshPlaybackManifest.call(self, reason, false);
      });
      return swallowErrors ? causalRefresh.catch(function () {}) : causalRefresh;
    }
    return swallowErrors ? this.manifestRefreshPromise.catch(function () {}) : this.manifestRefreshPromise;
  }
  var refreshPromise = fetchManifest(this.engine, this.manifestUrl).then(function (manifest) {
    if (self.destroyed) return;
    // Extraction can legitimately change playback protocols after a stale
    // DASH media URL is refreshed (for example DASH -> progressive JSON).
    // Do not feed that JSON, or the old exhausted MPD, back through the DASH
    // parser. Surface an explicit source migration so the page can reload
    // the new provider at the preserved playback position.
    if (manifest.json) throw nativeTerminalError(self, 'dash-manifest-source-changed');
    var parsed;
    try {
      parsed = parseMPD(manifest.text || self.manifestText, manifest.url || self.manifestUrl);
    } catch (parseError) {
      if (parseError && parseError.message === 'mpd-parse-failed') {
        throw nativeTerminalError(self, 'mpd-parse-failed');
      }
      throw parseError;
    }
    if (self.presentationEnded && parsed.type === 'dynamic') {
      self.staleManifestResponseCount = (self.staleManifestResponseCount || 0) + 1;
      self.engine._telemetry.record('manifest-refresh', {
        manifestRefreshReason: 'stale-dynamic-after-static'
      });
      return { applied: false, stale: true, advanced: false, reason: 'stale-dynamic-after-static' };
    }
    var stalePublishTime = parsed.type === 'dynamic'
      && isFinite(parsed.publishTime)
      && isFinite(self.lastManifestPublishTime)
      && parsed.publishTime < self.lastManifestPublishTime;
    var staleLiveWindow = parsed.type === 'dynamic'
      && self.live
      && parsed.liveWindow
      && self.liveWindow
      && parsed.liveWindow.end < self.liveWindow.end - 0.001;
    if (stalePublishTime || staleLiveWindow) {
      self.staleManifestResponseCount = (self.staleManifestResponseCount || 0) + 1;
      self.engine._telemetry.record('manifest-refresh', {
        manifestRefreshReason: stalePublishTime ? 'stale-publish-time' : 'stale-live-window'
      });
      return {
        applied: false,
        stale: true,
        advanced: false,
        reason: stalePublishTime ? 'stale-publish-time' : 'stale-live-window'
      };
    }
    if (parsed.type !== 'dynamic') self.presentationEnded = true;
    if (isFinite(parsed.publishTime)) {
      self.lastManifestPublishTime = isFinite(self.lastManifestPublishTime)
        ? Math.max(self.lastManifestPublishTime, parsed.publishTime)
        : parsed.publishTime;
    }
    self.manifestText = manifest.text || self.manifestText;
    self.manifestRefreshReason = reason || (parsed.type === 'dynamic' ? 'live' : 'manual');
    var nextLive = parsed.type === 'dynamic';
    self.minimumUpdatePeriod = nextLive ? (parsed.minimumUpdatePeriod || self.minimumUpdatePeriod) : 0;
    self.suggestedPresentationDelay = nextLive
      ? (parsed.suggestedPresentationDelay || self.suggestedPresentationDelay)
      : 0;
    self.liveWindow = nextLive ? (parsed.liveWindow || self.liveWindow) : null;
    self.manifestCompatibilityWarnings = mergeUnique(self.manifestCompatibilityWarnings || [], parsed.warnings || []);
    addTimelineRegions(self, parsed.timelineRegions || []);
    var textTracksChanged = reconcileDashTextRepresentations(self, parsed.text || []);
    if (parsed.type === 'dynamic') {
      mergeLiveReps(self.videoReps, parsed.video);
      mergeLiveReps(self.audioReps, parsed.audio);
    } else {
      mergeStaticReps(self.videoReps, parsed.video);
      mergeStaticReps(self.audioReps, parsed.audio);
    }
    applyProviderPresentationState(self, nextLive, parsed.duration);
    if (self.live) {
      self._updateLiveWindowFromReps();
      self._evictExpiredLiveSegmentState();
    }
    self.manifestRefreshCount++;
    self.manifestNetworkRefreshCount++;
    self.manifestRefreshFailed = false;
    if (textTracksChanged) self.engine._player.emit('trackschanged');
    self.engine._telemetry.record('manifest-refresh', {
      manifestRefreshReason: self.manifestRefreshReason,
      liveLatency: self.liveLatency,
      liveWindowStart: self.liveWindow ? self.liveWindow.start : 0,
      liveWindowEnd: self.liveWindow ? self.liveWindow.end : 0
    });
    self._tick(true);
    return {
      applied: true,
      stale: false,
      advanced: parsed.type === 'dynamic',
      reason: self.manifestRefreshReason
    };
  }).catch(function (err) {
    self.manifestRefreshFailed = true;
    self.recoveryCount++;
    self.lastError = err && err.message ? err.message : 'manifest-refresh-failed';
    self.engine._telemetry.record('recovery', { lastError: self.lastError });
    console.warn('[native-dash] manifest refresh failed: ' + self.lastError);
    throw err;
  });
  var trackedPromise = refreshPromise.then(function (value) {
    if (self.manifestRefreshPromise === trackedPromise) {
      self.manifestRefreshPromise = null;
      self.manifestRefreshReasonInFlight = '';
    }
    return value;
  }, function (err) {
    if (self.manifestRefreshPromise === trackedPromise) {
      self.manifestRefreshPromise = null;
      self.manifestRefreshReasonInFlight = '';
    }
    throw err;
  });
  this.manifestRefreshReasonInFlight = reason || 'manual';
  this.manifestRefreshPromise = trackedPromise;
  return swallowErrors ? trackedPromise.catch(function () {}) : trackedPromise;
};

NativeDashProvider.prototype._refreshManifest = function () {
  if (!this.live) return Promise.resolve();
  return NativeDashProvider.prototype._refreshPlaybackManifest.call(this, 'live', true);
};

NativeDashProvider.prototype._evictExpiredLiveSegmentState = function () {
  if (!this.liveWindow) return;
  evictExpiredSegments(this.videoReps, this.liveWindow.start);
  evictExpiredSegments(this.audioReps, this.liveWindow.start);
};

NativeDashProvider.prototype.resumeAfterServerRecovery = function () {
  if (this.destroyed || !this.engine || this.engine.destroyed) return false;
  var currentTime = Math.max(
    Number(this.video.currentTime) || 0,
    Number(this.engine.lastGoodTime) || 0
  );
  this.recoveryCount++;
  this.lastError = 'server-recovery';
  this.nativeRecoveryReasons = this.nativeRecoveryReasons || {};
  delete this.nativeRecoveryReasons['native-stall'];
  prepareVodStreamRefill(this);
  markSegmentsForTime(this.activeVideo, currentTime, Math.max(2, this._bufferAheadGoal()));
  markSegmentsForTime(this.audio, currentTime, Math.max(2, this._bufferAheadGoal()));
  this._tick(true);
  if (this.live && this._refreshPlaybackManifest) {
    this._refreshPlaybackManifest('server-recovery', true).then(function () {}).catch(function () {});
  }
  return true;
};

NativeDashProvider.prototype.reportStall = function (options) {
  var confirmedNoProgress = !!(options && options.confirmedNoProgress);
  if (
    this.stallRecoveryStage > 0
    && this.stallRecoveryVerificationAt
    && performance.now() < this.stallRecoveryVerificationAt
  ) return;
  if (this._jumpManifestGap && this._jumpManifestGap()) return;
  var reopeningEndedVod = prepareVodStreamRefill(this);
  this._tick(true);
  if (getBufferAhead(this.video) < 0.5 || confirmedNoProgress) {
    if (this._jumpSmallGap && this._jumpSmallGap()) return;
    this.stallReports++;
    this.lastError = 'stall';
    this.engine._telemetry.record('recovery', { lastError: 'stall' });
    if (this.stallRecoveryStage === 0) {
      this.stallRecoveryStage = 1;
      if (this.live && this._refreshPlaybackManifest) {
        this._refreshPlaybackManifest('stall', true).then(function () {}).catch(function () {});
      }
      if (reopeningEndedVod) {
        prepareSegmentsForRefill(this.activeVideo, this.videoSb || this.video, this.video.currentTime, Math.max(2, this._bufferAheadGoal()));
        prepareSegmentsForRefill(this.audio, this.audioSb || this.video, this.video.currentTime, Math.max(2, this._bufferAheadGoal()));
      } else {
        markSegmentsForTime(this.activeVideo, this.video.currentTime, Math.max(2, this._bufferAheadGoal()));
        markSegmentsForTime(this.audio, this.video.currentTime, Math.max(2, this._bufferAheadGoal()));
      }
      this._tick(true);
      if (confirmedNoProgress) scheduleStallRecoveryVerification(this, 1, STALL_REFILL_VERIFICATION_MS, true);
      return;
    }
    if (this.stallRecoveryStage === 1 && (this.activeVideo || this.audioOnly)) {
      this.nativeRecoveryReasons = this.nativeRecoveryReasons || {};
      if (this._tryNativeRecovery && !this.nativeRecoveryReasons['native-stall']) {
        this.stallRecoveryStage = 2;
        var self = this;
        this._tryNativeRecovery('native-stall').then(function (recovered) {
          if (!recovered && !self.destroyed) scheduleStallRecoveryVerification(self, 2, 0, true);
        }).catch(function () {
          if (!self.destroyed) scheduleStallRecoveryVerification(self, 2, 0, true);
        });
        return;
      }
      this.stallRecoveryStage = 2;
      scheduleStallRecoveryVerification(this, 2, STALL_REBUILD_VERIFICATION_MS, true);
      return;
    }
    if (this.stallRecoveryStage >= 2) {
      if (this.nativeRecoveryInProgress) return;
      this.stallRecoveryStage = 3;
      this._completeNativeRuntimeTerminal('native-stall-exhausted');
    }
  }
};

NativeDashProvider.prototype.quiesce = function (reason) {
  if (this._terminalQuiesced) return false;
  this._terminalQuiesced = true;
  this.destroyed = true;
  invalidateSeekOperation(this);
  this.manifestRefreshPromise = null;
  this.manifestRefreshReasonInFlight = '';
  clearVodEndOfStreamState(this);
  if (this.fillTimer) clearInterval(this.fillTimer);
  this.fillTimer = null;
  if (this.manifestRefreshTimer) clearTimeout(this.manifestRefreshTimer);
  this.manifestRefreshTimer = null;
  clearTimeout(this.stallRecoveryVerificationTimer);
  this.stallRecoveryVerificationTimer = 0;
  this.stallRecoveryVerificationAt = 0;
  disconnectProviderViewport(this);
  try { this._abortRequests(reason || 'terminal'); } catch (e) {}
  this.dashControlTransitionInFlight = null;
  this.videoSwitchInFlight = false;
  this.audioSwitchInFlight = false;
  this.nativeRecoveryInProgress = false;
  this.pendingManualVideoSwitch = null;
  this.pendingAudioSwitch = null;
  this.activeRanges = {};
  if (this._boundTick) this.video.removeEventListener('timeupdate', this._boundTick);
  if (this._boundSeek) this.video.removeEventListener('seeking', this._boundSeek);
  if (this._boundSeeked) this.video.removeEventListener('seeked', this._boundSeeked);
  if (this._boundNativeTextCueUpdate) {
    this.video.removeEventListener('timeupdate', this._boundNativeTextCueUpdate);
    this.video.removeEventListener('seeking', this._boundNativeTextCueUpdate);
  }
  if (this._boundEncrypted) this.video.removeEventListener('encrypted', this._boundEncrypted);
  for (var i = 0; i < this.drmSessions.length; i++) {
    try { this.drmSessions[i].close(); } catch (e) {}
  }
  this.drmSessions = [];
  if (this._boundWaiting) this.video.removeEventListener('waiting', this._boundWaiting);
  if (this._boundPlaying) this.video.removeEventListener('playing', this._boundPlaying);
  return true;
};

NativeDashProvider.prototype.destroy = function () {
  this.quiesce('destroy');
  try {
    if (this.mediaSource && this.mediaSource.readyState === 'open') this.mediaSource.endOfStream();
  } catch (e) {}
  if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
};

export {
  assertDashAppendTransactionCurrent,
  assertDashControlTransitionCurrent,
  beginDashControlTransition,
  commitDashSourceBufferConfiguration,
  createDashAppendTransaction,
  dashAppendTransactionIsCurrent,
  dashControlTransitionIsCurrent,
  invalidateDashControlTransition,
  markDashSourceBufferConfigurationMutation,
  NativeDashProvider,
  queueDashSourceBufferConfigurationReconciliation,
};
