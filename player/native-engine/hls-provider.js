import {
  allSegmentsDeclaredGap,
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
import { presentedVariantTrack } from './buffered-video-quality.js';
import {
  ABR_DOWNGRADE_BUFFER,
  ABR_SWITCH_COOLDOWN_MS,
  AbrController,
  abrUpgradeIsSafe,
  automaticAbrSwitchHasRunway,
  BUFFER_AHEAD,
  BUFFER_BEHIND,
  BUFFERED_SEEK_PADDING,
  DEFAULT_BANDWIDTH_ESTIMATE,
  DEFAULT_TIME_TO_FIRST_BYTE_MS,
  effectiveBandwidthEstimate,
  LIVE_BUFFER_AHEAD,
  LIVE_BUFFER_BEHIND,
  LIVE_TARGET_LATENCY,
  LOW_LATENCY_BUFFER_AHEAD,
  MAX_CONCURRENT_MEDIA_REQUESTS,
  MAX_GAP_JUMP,
  MIN_BUFFER_AHEAD,
  STALL_REBUILD_VERIFICATION_MS,
  STALL_REFILL_VERIFICATION_MS,
  STARTUP_BUFFER_GOAL,
  TS_STARTUP_ALIGNMENT_MIN_GAP,
} from './config.js';
import {
  abortError,
  hlsUnsupportedEncryptionError,
  isHlsTsSegmentDataError,
  isHlsTsTerminalError,
  isQuotaExceeded,
  isRefreshableRequestError,
  isTransientRequestError,
  nativeTerminalError,
  rangeHttpError,
} from './failures.js';
import {
  appendHlsMuxedTsOutputs,
  assertHlsAppendTransactionCurrent,
  createHlsAppendTransaction,
  createHlsRecoveryTransaction,
  hlsAppendTransactionGuard,
  hlsRecoveryTransactionGuard,
  hlsRecoveryTransactionIsCurrent,
  invalidateHlsAppendTransactions,
} from './hls-append-transactions.js';
import {
  appendHlsInitBuffer,
  hlsAppendSegmentWithWatchdog,
  hlsFmp4TimestampOffset,
  hlsInitTimescaleKey,
  hlsLiveTimestampOffset,
  hlsSeekTargetInsideSegment,
  hlsTrackInitialTimestampGenerationKey,
  hlsTrackKind,
  recoverStuckSourceBuffer,
} from './hls-mse.js';
import {
  acceptHlsPlaylistCursor,
  alignHlsPlaylistTimeline,
  applyHlsPlaylistEpoch,
  assignHlsTimestampGenerations,
  bindHlsGenerationContainer,
  chooseIFrameTrack,
  clearHlsPreloadHintEpochState,
  cloneHlsRefreshValue,
  createHlsPlaylistRefreshDraft,
  detectHlsMediaContainer,
  filterVariantsForContentSteering,
  hasMpegTsSegments,
  hlsBlockingReloadUrl,
  hlsChapterSessionData,
  hlsCursorAdvanced,
  hlsDefaultIv,
  hlsDeliveryCursor,
  hlsEpochTrackWindowsCompatible,
  hlsIndependentPartStart,
  hlsInitialPlaybackTime,
  hlsNextPlayableStart,
  hlsPlayableSegments,
  hlsRegionsForDateRanges,
  hlsSegmentContainerHint,
  hlsSegmentInitSegment,
  hlsTrackRefreshOutcome,
  hlsTrackSignature,
  manifestStartTimeFor,
  nearestIFrameSegment,
  parseHlsChapterRegions,
  parseHlsPlaylist,
  pruneHlsTimestampGenerations,
  reconcileHlsPreloadHints,
  settleHlsPlaylistApplication,
  settleHlsPlaylistFetch,
} from './hls-playlist.js';
import {
  assertHlsTrackTransitionCurrent,
  captureHlsTrackSourceBufferState,
  captureHlsTrackTransitionState,
  removeHlsGapSourceBuffer,
  restoreHlsTrackTransitionState,
} from './hls-track-transitions.js';
import { copyHlsMediaBytes, hlsMediaBytesEqual } from './media-bytes.js';
import {
  appendBuffer,
  appendQueueDepth,
  applyProviderPresentationState,
  bufferedContains,
  bufferedRanges,
  clearSourceBuffer,
  getBufferAhead,
  getBufferAheadAt,
  getBufferedInfoFor,
  nextBufferedGap,
  removeBufferAfter,
  removeBufferBefore,
  removeBufferRange,
  resetSourceBuffer,
  sourceBufferCoversSegment,
  sourceBufferIdentityGuard,
  sourceBufferMutationStat,
  summarizeBufferedInfo,
  trimBuffer,
  waitForSourceBufferIdle,
  waitForVodSourceBufferQueue,
} from './media-source.js';
import { parseMp4FragmentTimestamp, parseMp4InitTrackInfo } from './mp4.js';
import {
  createTsTransmuxerAdapter,
  hlsFiniteTimestamp,
  normalizeTransmuxOutput,
  prepareHlsTsTransmuxContext,
} from './mpeg-ts.js';
import {
  arrayBufferToString,
  fetchText,
  NativeNetworkingEngine,
  nativeNetworkRequest,
  networkResponseOk,
  readServiceWorkerSource,
} from './networking.js';
import { hlsInitSegmentKey, isSegmentBusyOrDone, segmentKey } from './segment-identity.js';
import {
  markCompletedHlsParent,
  markSegmentsCoveredByBuffer,
  markSegmentsForTime,
  markSegmentsUnappended,
  mergeSegmentState,
  nextFetchedSegmentForAppend,
  prepareSegmentsForRefill,
  reconcileHlsSegmentLedgers,
  resetActiveSegmentRequests,
  segmentPriority,
  segmentsAppendedThroughEnd,
} from './segment-state.js';
import {
  clearNativeTextOverlay,
  selectNativeTextTrack,
  updateNativeTextOverlay,
} from './text-tracks.js';
import { addTimelineRegions, clonePlain } from './timeline.js';
import {
  clamp,
  countKeys,
  mergeUnique,
  removeItem,
  resolveUrl,
  wait,
} from './utils.js';
import {
  activeAbrRestrictions,
  audioCodecsOnly,
  capabilityAllowed,
  capabilityPlayable,
  capabilityPreferenceScore,
  capabilityStatus,
  codecFamily,
  compareVideoReps,
  defaultCapability,
  disconnectProviderViewport,
  effectiveRetryParameters,
  isBetterCandidate,
  isRenderableTextMime,
  isSupportedTextMime,
  mediaCapabilityConfig,
  mime,
  observeProviderViewport,
  providerViewportMaxHeight,
  restrictedVariantCount,
  retryDelay,
  startupTargetVariant,
  textTrackForRep,
  variantManuallySelectable,
  variantRestricted,
  variantSelectable,
  videoCodecsOnly,
} from './variants.js';
import {
  abandonVideoQualityReplacementForSeek,
  beginVideoQualityReplacement,
  flushPendingVideoQualityReplacement,
  maybePrepareLoopQualityUpgrade,
  recordAppendedVideoQuality,
} from './video-quality.js';
import {
  bufferedVodTailCoversSegment,
  clearVodEndOfStreamState,
  endedVodSchedulerIsIdle,
  finalizeVodEndOfStream,
  prepareVodStreamRefill,
  sourceBufferCoversPlayableEnd,
} from './vod-buffer.js';

function NativeHlsProvider(engine, playlistUrl) {
  this.engine = engine;
  this.video = engine.video;
  this.playlistUrl = playlistUrl;
  this.name = 'native-hls';
  this.isAdaptive = true;
  this._usesStartupReadiness = true;
  this.mediaSource = null;
  this.objectUrl = '';
  this.sb = null;
  this.audioSb = null;
  this.mimeType = '';
  this.audioMimeType = '';
  this.variants = [];
  this.activeVariant = null;
  this.audioRenditions = [];
  this.subtitleRenditions = [];
  this.activeAudio = null;
  this.audioOnly = false;
  this.audioOnlySupported = false;
  this.segments = [];
  this.initSegment = null;
  this.audioSegments = [];
  this.audioInitSegment = null;
  this.activeRanges = {};
  this.controllers = [];
  this.destroyed = false;
  this._terminalQuiesced = false;
  this.bandwidth = engine._player.config.abr.defaultBandwidthEstimate || DEFAULT_BANDWIDTH_ESTIMATE;
  this.bandwidthSamples = Math.max(0, Number(engine._player.config.abr.initialBandwidthSampleCount) || 0);
  this.lastBandwidthSample = 0;
  this.bandwidthFast = 0;
  this.bandwidthSlow = 0;
  this.bandwidthFastAccumulator = 0;
  this.bandwidthSlowAccumulator = 0;
  this.bandwidthFastWeight = 0;
  this.bandwidthSlowWeight = 0;
  this.bandwidthTtfbEstimate = DEFAULT_TIME_TO_FIRST_BYTE_MS;
  this.bandwidthTtfbAccumulator = 0;
  this.bandwidthTtfbWeight = 0;
  this.lastSwitchAt = 0;
  this.variantSwitchInFlight = false;
  this.pendingManualVariantSwitch = null;
  this.pendingAudioTrackSwitch = null;
  this.trackTransitionGeneration = 0;
  this.trackTransitionInFlight = null;
  this.trackTransitionCommitCount = 0;
  this.trackTransitionRollbackCount = 0;
  this.trackTransitionRollbackFailureCount = 0;
  this.lastFrameSampleAt = 0;
  this.lastDroppedFrames = 0;
  this.lastTotalFrames = 0;
  this.frameDropDownswitchCount = 0;
  this.lastFrameDropRatio = 0;
  this.rebufferCount = 0;
  this.rebufferStartedAt = 0;
  this.rebufferDuration = 0;
  this.recoveryCount = 0;
  this.appendFailures = 0;
  this.quotaRecoveries = 0;
  this.stallReports = 0;
  this.stallRecoveryStage = 0;
  this.stallRecoveryVerificationTimer = 0;
  this.stallRecoveryVerificationAt = 0;
  this.gapJumpCount = 0;
  this.lastGapSize = 0;
  this.manifestGapJumpCount = 0;
  this.lastManifestGapSize = 0;
  this.blacklisted = {};
  this.capabilityProbeCount = 0;
  this.unsupportedCapabilityCount = 0;
  this.unsupportedVideoCount = 0;
  this.unsupportedAudioCount = 0;
  this.lastError = '';
  this.lastHttpStatus = 0;
  this.playlistRefreshCount = 0;
  this.liveLowBufferRefreshCount = 0;
  this.liveRefreshInFlight = false;
  this.lastLiveRefreshStartedAt = 0;
  this.lastPlaylistRefreshAdvanced = false;
  this.blockingReloadRequestCount = 0;
  this.blockingReloadResponseCount = 0;
  this.blockingReloadFallbackCount = 0;
  this.mediaFetchCompletedCount = 0;
  this.mediaFetchRetryCount = 0;
  this.mediaFetchTotalMs = 0;
  this.mediaUrlRefreshCount = 0;
  this.segmentCacheHitCount = 0;
  this.segmentCacheMissCount = 0;
  this.lastOfflineError = '';
  this.lastServiceWorkerSource = '';
  this.schedulerDrainCount = 0;
  this.schedulerBackpressureCount = 0;
  this.sourceBufferAbortCount = 0;
  this.hlsSegmentLedgerReconcileCount = 0;
  this.hlsSegmentLedgerInvalidationCount = 0;
  this.videoBufferQualities = [];
  this.qualityReplacementGeneration = 0;
  this.qualityReplacementInFlight = null;
  this.pendingQualityReplacement = null;
  this.pendingLoopQualityUpgrade = false;
  this.qualityReplacementCount = 0;
  this.qualityReplacementFailureCount = 0;
  this.loopQualityPrewarmCount = 0;
  this.lastQualityReplacementReason = '';
  this.startupBufferComplete = false;
  this.startupBufferStartedAt = 0;
  this.startupBufferMs = 0;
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
  this.lastSwitchReason = 'startup';
  this.liveWindow = null;
  this.liveLatency = 0;
  this.atLiveEdge = false;
  this.liveCatchupRateResetCount = 0;
  this.startupLiveTarget = null;
  this.liveWindowDriftRecoveryCount = 0;
  this.videoDuration = 0;
  this.videoEndList = false;
  this.audioEndList = null;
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
  this.mediaSequence = 0;
  this.discontinuitySequence = 0;
  this.discontinuityCount = 0;
  this.playlistRefreshFailed = false;
  this.staleManifestResponseCount = 0;
  this.playlistCursorByUrl = {};
  this.playlistResetCandidateByUrl = {};
  this.playlistEpochByUrl = {};
  this.playlistEpochResetCount = 0;
  this.lastPlaylistEpochResetTrack = '';
  this.lastPlaylistEpochResetOffset = 0;
  this.playlistEpochHoldCount = 0;
  this.lastPlaylistEpochHoldReason = '';
  this.hlsInitTimescaleByKey = {};
  this.hlsInitTrackInfoByKey = {};
  this.hlsInitTimescaleParseFailureCount = 0;
  this.hlsFragmentTimestampParseCount = 0;
  this.hlsFragmentTimestampFallbackCount = 0;
  this.hlsTimestampResolutionRetryCount = 0;
  this.hlsTimestampResolutionFailureCount = 0;
  this.lastHlsFragmentDecodeTime = 0;
  this.lastHlsFragmentTimestampOffset = 0;
  this.hlsTimestampGenerationByKey = {};
  this.hlsTimestampGenerationResolutionCount = 0;
  this.hlsDiscontinuityTimestampResolutionCount = 0;
  this.hlsDiscontinuityTimestampFallbackCount = 0;
  this.hlsInitMapSwitchCount = 0;
  this.hlsInitGenerationRefreshCount = 0;
  this.hlsContainerDetectionCount = 0;
  this.hlsContainerMismatchCount = 0;
  this.hlsTransmuxedTimestampResolutionCount = 0;
  this.hlsTimestampGenerationPruneCount = 0;
  this.hlsTsTimelineByGeneration = {};
  this.hlsTsProgramByGeneration = {};
  this.hlsTsProgramMapReuseCount = 0;
  this.hlsTsSharedDemuxCount = 0;
  this.hlsTsTimestampRolloverCount = 0;
  this.hlsTsOutOfOrderSegmentCount = 0;
  this.hlsTsCompositionOffsetSampleCount = 0;
  this.hlsTsMaxCompositionOffsetMs = 0;
  this.hlsTsMuxedAvStartOffsetMs = 0;
  this.hlsTsInitAppendCount = 0;
  this.hlsTsInitSkipCount = 0;
  this.hlsTsMuxedQuotaRetryCount = 0;
  this.hlsTsMuxedQuotaAudioResumeCount = 0;
  this.hlsTsMuxedQuotaVideoResumeCount = 0;
  this.hlsAppendEpoch = 0;
  this.hlsAppendInvalidationCount = 0;
  this.hlsStaleAppendAbortCount = 0;
  this.hlsStaleRecoveryAbortCount = 0;
  this.lastHlsAppendInvalidationReason = '';
  this.hlsQuotaForwardEvictionCount = 0;
  this.hlsQuotaDownswitchCount = 0;
  this.hlsMuxedWatchdogCompletionCount = 0;
  this.hlsMuxedAppendLedger = {};
  this.hlsMuxedPartialCarryCount = 0;
  this.hlsMuxedLedgerResumeCount = 0;
  this.hlsMuxedLedgerCompletionCount = 0;
  this.encryptedInitSegmentCount = 0;
  this.lastHlsTimestampGenerationKey = '';
  this.playlistRefreshGeneration = 0;
  this.playlistManifestCommitGeneration = 0;
  this.playlistManifestStageCount = 0;
  this.playlistManifestCommitCount = 0;
  this.playlistManifestDiscardCount = 0;
  this.playlistManifestCommitInProgress = false;
  this.playlistRefreshPromise = null;
  this.playlistRefreshKey = '';
  this.playlistRefreshReasonInFlight = '';
  this.trackLifecyclePromise = null;
  this._sourceBufferVideoInitSegment = null;
  this._sourceBufferAudioInitSegment = null;
  this._appendedVideoInitGenerationKey = '';
  this._appendedAudioInitGenerationKey = '';
  this.videoSourceBufferMime = '';
  this.audioSourceBufferMime = '';
  this.trackActivationCount = 0;
  this.trackSuppressionCount = 0;
  this.sourceBufferTypeChangeCount = 0;
  this.sourceBufferTypeRebuildCount = 0;
  this.sourceBufferTypeRollbackCount = 0;
  this.suppressedAudioGapTrack = false;
  this.suppressedVideoGapTrack = false;
  this.suppressedGapTrackCount = 0;
  this.lastManifestGapTrack = '';
  this.manifestCompatibilityWarnings = [];
  this.tsTransmuxer = null;
  this.tsVideoTransmuxer = null;
  this.tsAudioTransmuxer = null;
  this.tsTransmuxers = { video: null, audio: null };
  this.tsTransmuxerProvider = '';
  this.tsTransmuxerLoadMs = 0;
  this.transmuxedSegmentCount = 0;
  this.transmuxedVideoSegmentCount = 0;
  this.transmuxedAudioSegmentCount = 0;
  this.isTsPlaylist = false;
  this.muxedTsAudio = false;
  this.hlsKeyCache = {};
  this.encryptedSegmentCount = 0;
  this.keyFetchCount = 0;
  this.keyCacheHitCount = 0;
  this.lastDecryptionError = '';
  this.hlsEncryptionMethod = '';
  this.hlsKeyFormat = '';
  this.nativeUnsupportedReason = '';
  this.fatalError = '';
  this.nativeRecoveryAttemptCount = 0;
  this.nativeRecoverySuccessCount = 0;
  this.lastNativeRecoveryReason = '';
  this.nativeRecoveryInProgress = false;
  this.nativeRecoveryReasons = {};
  this.activeTextTrackId = '';
  this.textTrackVisibility = false;
  this.textCueCache = {};
  this.textLoadStates = {};
  this.lastTextTrackError = '';
  this.timelineRegions = [];
  this.timelineRegionKeys = {};
  this.lastTimelineRegion = null;
  this.sessionData = [];
  this.sessionDataCount = 0;
  this.hlsChapterCount = 0;
  this.lastHlsChapterError = '';
  this.manifestStartTime = null;
  this.lowLatencyPlaylist = false;
  this.partialSegmentCount = 0;
  this.partialSegmentRequestCount = 0;
  this.partialSegmentAppendCount = 0;
  this.partialSegmentFallbackCount = 0;
  this.partialSegmentGapCount = 0;
  this.preloadHintRequestCount = 0;
  this.preloadHintCount = 0;
  this.preloadHintReuseCount = 0;
  this.preloadHintDiscardCount = 0;
  this.renditionReportCount = 0;
  this.skippedSegmentCount = 0;
  this.iframeVariantCount = 0;
  this.iframePlaylists = {};
  this.iframePlaylistRequestCount = 0;
  this.iframeSegmentCount = 0;
  this.lastIFramePlaylistError = '';
  this.imageVariants = [];
  this.imageVariantCount = 0;
  this.imagePlaylists = {};
  this.imagePlaylistRequestCount = 0;
  this.imageSegmentCount = 0;
  this.lastImagePlaylistError = '';
  this.contentSteeringUri = '';
  this.contentSteeringReloadUri = '';
  this.contentSteeringPathwayId = '';
  this.contentSteeringPriority = [];
  this.contentSteeringTtl = 0;
  this.contentSteeringExpiresAt = 0;
  this.contentSteeringRequestCount = 0;
  this.contentSteeringSwitchCount = 0;
  this.lastContentSteeringError = '';
}

NativeHlsProvider.prototype.load = function () {
  var self = this;
  this.engine._assetUri = this.playlistUrl;
  return this._fetchPlaylistText(this.playlistUrl).then(function (text) {
    var parsed = parseHlsPlaylist(text, self.playlistUrl);
    if (parsed.unsupportedEncryption) throw hlsUnsupportedEncryptionError(self, parsed);
    self.iframeVariants = parsed.iframeVariants || [];
    self.iframeVariantCount = self.iframeVariants.length;
    self.imageVariants = parsed.imageVariants || [];
    self.imageVariantCount = self.imageVariants.length;
    self.sessionData = parsed.sessionData || [];
    self.sessionDataCount = self.sessionData.length;
    self.contentSteeringUri = parsed.contentSteeringUri || '';
    self.contentSteeringPathwayId = parsed.contentSteeringPathwayId || '';
    self.manifestCompatibilityWarnings = mergeUnique(self.manifestCompatibilityWarnings, parsed.warnings || []);
    var chapterPromise = self._loadHlsChapters(parsed);
    if (parsed.variants.length) {
      self.audioRenditions = parsed.audioRenditions;
      self.subtitleRenditions = parsed.subtitleRenditions.concat(parsed.closedCaptionRenditions || []);
      self.variants = parsed.variants.map(function (variant) {
        var rawCodecs = variant.codecs || '';
        variant.kind = 'video';
        variant.mimeType = 'video/mp4';
        variant.rawCodecs = rawCodecs;
        variant.audioCodecs = audioCodecsOnly(rawCodecs);
        variant.codecs = videoCodecsOnly(rawCodecs) || rawCodecs;
        return variant;
      }).sort(compareVideoReps);
      self.audioRenditions.forEach(function (rendition) {
        var rawCodecs = rendition.codecs || parsed.codecs || '';
        rendition.kind = 'audio';
        rendition.mimeType = 'audio/mp4';
        rendition.rawCodecs = rawCodecs;
        rendition.codecs = audioCodecsOnly(rawCodecs) || rawCodecs || 'mp4a.40.2';
        rendition.asr = 44100;
      });
      return chapterPromise.then(function () {
        return self._probeCapabilities(self.variants.concat(self.audioRenditions));
      }).then(function () {
        self.unsupportedVideoCount = self.variants.filter(function (variant) { return !MediaSource.isTypeSupported(mime(variant)); }).length;
        self.unsupportedAudioCount = self.audioRenditions.filter(function (rendition) { return !MediaSource.isTypeSupported(mime(rendition)); }).length;
        self.unsupportedCapabilityCount = self.variants.concat(self.audioRenditions).filter(function (rep) { return !capabilityAllowed(self, rep); }).length;
        return self._refreshContentSteering('initial');
      }).then(function () {
        self.activeVariant = self.chooseVariant();
        if (!self.activeVariant) throw nativeTerminalError(self, 'hls-no-supported-video');
        self.activeAudio = self._chooseAudioRendition(self.activeVariant);
        if (self.activeVariant.audioGroup && !self.activeAudio) throw nativeTerminalError(self, 'hls-no-supported-audio');
        self.audioOnlySupported = !!(self.activeAudio && self.activeAudio.url);
        self.audioOnly = !!self.engine._player.config.streaming.audioOnly && self.audioOnlySupported;
        return self._loadStartupMediaPlaylists();
      });
    }
    self.variants = [{ id: 'hls', url: self.playlistUrl, bandwidth: 0, height: 0, codecs: parsed.codecs || 'avc1.42c01f,mp4a.40.2' }];
    self.variants[0].kind = 'video';
    self.variants[0].mimeType = 'video/mp4';
    self.variants[0].rawCodecs = self.variants[0].codecs;
    self.variants[0].audioCodecs = audioCodecsOnly(self.variants[0].rawCodecs);
    self.variants[0].codecs = videoCodecsOnly(self.variants[0].rawCodecs) || self.variants[0].codecs;
    self.activeVariant = self.variants[0];
    self.audioOnly = false;
    self.audioOnlySupported = false;
    self.subtitleRenditions = (parsed.subtitleRenditions || []).concat(parsed.closedCaptionRenditions || []);
    return chapterPromise.then(function () {
      return self._loadMediaPlaylist(text, self.playlistUrl);
    });
  }).then(function () {
    return new Promise(function (resolve, reject) {
      self.mediaSource = new MediaSource();
      self.objectUrl = URL.createObjectURL(self.mediaSource);
      self.video.src = self.objectUrl;
      self.mediaSource.addEventListener('sourceopen', function () {
        self._open().then(resolve).catch(reject);
      }, { once: true });
    });
  });
};

NativeHlsProvider.prototype._loadMediaPlaylist = function (text, url, expectedVariant, preparedPlaylist) {
  var previousCursor = hlsDeliveryCursor(this);
  var previousSignature = hlsTrackSignature(this);
  var parsed = preparedPlaylist || parseHlsPlaylist(text, url);
  if (parsed.unsupportedEncryption) throw hlsUnsupportedEncryptionError(this, parsed);
  var isTs = hasMpegTsSegments(parsed.segments) || !parsed.map;
  if (!parsed.map && !isTs) throw new Error('hls-playlist-unsupported');
  if (!parsed.segments.length) throw new Error('hls-playlist-unsupported');
  if (expectedVariant && expectedVariant !== this.activeVariant) {
    this.staleManifestResponseCount = (this.staleManifestResponseCount || 0) + 1;
    return hlsTrackRefreshOutcome('video', false, true, false, false);
  }
  if (this.videoEndList && !parsed.endList) {
    this.staleManifestResponseCount = (this.staleManifestResponseCount || 0) + 1;
    return hlsTrackRefreshOutcome('video', false, true, false, false);
  }
  if (!acceptHlsPlaylistCursor(this, url, parsed, 'video')) {
    this.staleManifestResponseCount = (this.staleManifestResponseCount || 0) + 1;
    return hlsTrackRefreshOutcome('video', false, true, false, false);
  }
  applyHlsPlaylistEpoch(this, url, parsed, this.segments, 'video');
  if (!parsed._hlsEpochReset) alignHlsPlaylistTimeline(parsed, this.segments);
  assignHlsTimestampGenerations(this, url, parsed, 'video');
  if (parsed._hlsEpochReset) clearHlsPreloadHintEpochState(this);
  else reconcileHlsPreloadHints(this, this, parsed);
  this.segments = parsed._hlsEpochReset
    ? parsed.segments
    : (mergeSegmentState(this.segments, parsed.segments) || parsed.segments);
  pruneHlsTimestampGenerations(this);
  this.initSegment = parsed.map;
  this.isTsPlaylist = isTs;
  this.lowLatencyPlaylist = !!parsed.lowLatencyPlaylist;
  this.partialSegmentCount = parsed.partialSegmentCount || 0;
  this.partialSegmentGapCount = parsed.partialSegmentGapCount || 0;
  this.partTargetDuration = parsed.partTargetDuration || 0;
  this.preloadHints = parsed.preloadHints || [];
  this.serverControl = parsed.serverControl || null;
  this.preloadHintCount = parsed.preloadHints ? parsed.preloadHints.length : 0;
  this.renditionReportCount = parsed.renditionReports ? parsed.renditionReports.length : 0;
  this.skippedSegmentCount = parsed.skippedSegmentCount || 0;
  this.manifestCompatibilityWarnings = mergeUnique(this.manifestCompatibilityWarnings, parsed.warnings || []);
  this.videoDuration = parsed.duration || 0;
  this.videoEndList = this.videoEndList || !!parsed.endList;
  this._syncPresentationState();
  this.manifestStartTime = manifestStartTimeFor(parsed.start, this.liveWindow || (parsed.segments.length ? { start: parsed.segments[0].start, end: parsed.segments[parsed.segments.length - 1].end } : null), parsed.duration);
  this.mediaSequence = parsed.mediaSequence || 0;
  this.discontinuitySequence = parsed.discontinuitySequence || 0;
  this.discontinuityCount = parsed.discontinuityCount || 0;
  this.targetDuration = parsed.targetDuration || this.targetDuration || 2;
  this.mediaPlaylistUrl = url;
  this.liveWindow = this.segments.length ? {
    start: this.segments[0].start,
    end: this.segments[this.segments.length - 1].end
  } : null;
  this.manifestStartTime = manifestStartTimeFor(parsed.start, this.liveWindow, parsed.duration);
  this._addTimelineRegions(hlsRegionsForDateRanges(parsed.dateRanges || [], this.segments));
  if (this.playlistRefreshCount === 0) this.lastPlaylistRefreshAdvanced = true;
  this.playlistRefreshCount++;
  this.playlistRefreshFailed = false;
  var rawCodecs = (this.activeVariant && (this.activeVariant.rawCodecs || this.activeVariant.codecs)) || parsed.codecs || 'avc1.42c01f';
  var codecs = videoCodecsOnly(rawCodecs) || rawCodecs;
  this.mimeType = 'video/mp4; codecs="' + codecs + '"';
  if (!MediaSource.isTypeSupported(this.mimeType)) throw new Error('hls-codec-unsupported');
  this.muxedTsAudio = !!(isTs && this.activeVariant && !this.activeVariant.audioGroup && (this.activeVariant.audioCodecs || audioCodecsOnly(rawCodecs)));
  if (this.muxedTsAudio) {
    var audioCodecs = this.activeVariant.audioCodecs || audioCodecsOnly(rawCodecs) || 'mp4a.40.2';
    this.audioMimeType = 'audio/mp4; codecs="' + audioCodecs + '"';
    if (!MediaSource.isTypeSupported(this.audioMimeType)) throw new Error('hls-audio-codec-unsupported');
  }
  if (isTs) {
    return Promise.all([
      this._ensureTsTransmuxer('video', codecs),
      this.muxedTsAudio
        ? this._ensureTsTransmuxer('audio', this.activeVariant.audioCodecs || audioCodecsOnly(rawCodecs) || 'mp4a.40.2')
        : Promise.resolve()
    ]).then(function () {
      var outcome = hlsTrackRefreshOutcome(
        'video',
        true,
        false,
        !!parsed._hlsEpochReset || hlsCursorAdvanced(previousCursor, hlsDeliveryCursor(this)),
        previousSignature !== hlsTrackSignature(this)
      );
      outcome.epochReset = !!parsed._hlsEpochReset;
      outcome.playlistEpoch = parsed._hlsPlaylistEpoch || 0;
      return outcome;
    }.bind(this));
  }
  var outcome = hlsTrackRefreshOutcome(
    'video',
    true,
    false,
    !!parsed._hlsEpochReset || hlsCursorAdvanced(previousCursor, hlsDeliveryCursor(this)),
    previousSignature !== hlsTrackSignature(this)
  );
  outcome.epochReset = !!parsed._hlsEpochReset;
  outcome.playlistEpoch = parsed._hlsPlaylistEpoch || 0;
  return outcome;
};

NativeHlsProvider.prototype._loadAudioPlaylist = function (text, url, expectedAudio, preparedPlaylist) {
  var previousCursor = hlsDeliveryCursor(this.activeAudio);
  var previousSignature = hlsTrackSignature(this.activeAudio);
  var parsed = preparedPlaylist || parseHlsPlaylist(text, url);
  if (parsed.unsupportedEncryption) throw hlsUnsupportedEncryptionError(this, parsed);
  var isTs = hasMpegTsSegments(parsed.segments) || !parsed.map;
  if ((!parsed.map && !isTs) || !parsed.segments.length) throw new Error(isTs ? 'hls-mpegts-unsupported' : 'hls-audio-playlist-unsupported');
  if (!this.activeAudio) throw new Error('hls-audio-unavailable');
  if (expectedAudio && expectedAudio !== this.activeAudio) {
    this.staleManifestResponseCount = (this.staleManifestResponseCount || 0) + 1;
    return hlsTrackRefreshOutcome('audio', false, true, false, false);
  }
  if (this.activeAudio.endList === true && !parsed.endList) {
    this.staleManifestResponseCount = (this.staleManifestResponseCount || 0) + 1;
    return hlsTrackRefreshOutcome('audio', false, true, false, false);
  }
  if (!acceptHlsPlaylistCursor(this, url, parsed, 'audio')) {
    this.staleManifestResponseCount = (this.staleManifestResponseCount || 0) + 1;
    return hlsTrackRefreshOutcome('audio', false, true, false, false);
  }
  applyHlsPlaylistEpoch(this, url, parsed, this.activeAudio.segments, 'audio');
  if (!parsed._hlsEpochReset) {
    alignHlsPlaylistTimeline(parsed, this.activeAudio.segments, this.live ? this.segments : null);
  }
  assignHlsTimestampGenerations(this, url, parsed, 'audio');
  if (parsed._hlsEpochReset) clearHlsPreloadHintEpochState(this);
  else reconcileHlsPreloadHints(this, this.activeAudio, parsed);
  this.activeAudio.segments = parsed._hlsEpochReset
    ? parsed.segments
    : (mergeSegmentState(this.activeAudio.segments, parsed.segments) || parsed.segments);
  pruneHlsTimestampGenerations(this);
  this.activeAudio.initSegment = parsed.map;
  this.activeAudio.isTsPlaylist = isTs;
  this.activeAudio.lowLatencyPlaylist = !!parsed.lowLatencyPlaylist;
  this.activeAudio.partialSegmentCount = parsed.partialSegmentCount || 0;
  this.activeAudio.partialSegmentGapCount = parsed.partialSegmentGapCount || 0;
  this.activeAudio.partTargetDuration = parsed.partTargetDuration || 0;
  this.activeAudio.preloadHints = parsed.preloadHints || [];
  this.activeAudio.serverControl = parsed.serverControl || null;
  this.activeAudio.preloadHintCount = parsed.preloadHints ? parsed.preloadHints.length : 0;
  this.activeAudio.renditionReportCount = parsed.renditionReports ? parsed.renditionReports.length : 0;
  this.activeAudio.skippedSegmentCount = parsed.skippedSegmentCount || 0;
  this.manifestCompatibilityWarnings = mergeUnique(this.manifestCompatibilityWarnings, parsed.warnings || []);
  this.activeAudio.targetDuration = parsed.targetDuration || this.targetDuration || 2;
  this.activeAudio.mediaSequence = parsed.mediaSequence || 0;
  this.activeAudio.discontinuitySequence = parsed.discontinuitySequence || 0;
  this.activeAudio.discontinuityCount = parsed.discontinuityCount || 0;
  this.activeAudio.duration = parsed.duration || 0;
  this.activeAudio.endList = this.activeAudio.endList === true || !!parsed.endList;
  this.audioEndList = this.activeAudio.endList;
  this.activeAudio.playlistUrl = url;
  this.audioSegments = this.activeAudio.segments;
  this.audioInitSegment = this.activeAudio.initSegment;
  if (this.audioOnly && this.audioSegments.length) {
    this.liveWindow = {
      start: this.audioSegments[0].start,
      end: this.audioSegments[this.audioSegments.length - 1].end
    };
    this.targetDuration = this.activeAudio.targetDuration || this.targetDuration || 2;
    this.lowLatencyPlaylist = !!this.activeAudio.lowLatencyPlaylist;
    this.partTargetDuration = this.activeAudio.partTargetDuration || 0;
    this.preloadHints = this.activeAudio.preloadHints || [];
    this.serverControl = this.activeAudio.serverControl || null;
    this.partialSegmentCount = this.activeAudio.partialSegmentCount || 0;
    this.partialSegmentGapCount = this.activeAudio.partialSegmentGapCount || 0;
    this.manifestStartTime = manifestStartTimeFor(parsed.start, this.liveWindow, parsed.duration);
    this._addTimelineRegions(hlsRegionsForDateRanges(parsed.dateRanges || [], this.audioSegments));
    if (this.playlistRefreshCount === 0) this.lastPlaylistRefreshAdvanced = true;
    this.playlistRefreshCount++;
    this.playlistRefreshFailed = false;
  }
  var codecs = this.activeAudio.codecs || audioCodecsOnly((this.activeVariant && this.activeVariant.codecs) || '') || 'mp4a.40.2';
  this.audioMimeType = 'audio/mp4; codecs="' + codecs + '"';
  if (!MediaSource.isTypeSupported(this.audioMimeType)) throw new Error('hls-audio-codec-unsupported');
  this._syncPresentationState();
  var outcome = hlsTrackRefreshOutcome(
    'audio',
    true,
    false,
    !!parsed._hlsEpochReset || hlsCursorAdvanced(previousCursor, hlsDeliveryCursor(this.activeAudio)),
    previousSignature !== hlsTrackSignature(this.activeAudio)
  );
  outcome.epochReset = !!parsed._hlsEpochReset;
  outcome.playlistEpoch = parsed._hlsPlaylistEpoch || 0;
  if (isTs) return this._ensureTsTransmuxer('audio', codecs).then(function () { return outcome; });
  return outcome;
};

NativeHlsProvider.prototype._syncPresentationState = function () {
  if (this.audioOnly && this.activeAudio) {
    applyProviderPresentationState(this, this.audioEndList !== true, this.activeAudio.duration || 0);
    return;
  }
  var separateAudioPendingEnd = !!(this.activeAudio && this.audioEndList === false);
  var live = !this.videoEndList || separateAudioPendingEnd;
  var duration = Math.max(
    this.videoDuration || 0,
    this.activeAudio && this.activeAudio.duration ? this.activeAudio.duration : 0
  );
  applyProviderPresentationState(this, live, duration);
};

NativeHlsProvider.prototype._loadStartupMediaPlaylists = function () {
  var self = this;
  var attempts = 0;
  var maxAttempts = Math.max(1, (this.variants || []).length);
  function attempt() {
    if (!self.activeVariant) throw nativeTerminalError(self, 'hls-no-supported-video');
    attempts++;
    var selectedVariant = self.activeVariant;
    var selectedAudio = self.activeAudio;
    if (self.audioOnly) {
      if (!selectedAudio || !selectedAudio.url) throw nativeTerminalError(self, 'hls-audio-only-unavailable');
      return self._fetchPlaylistText(selectedAudio.url).then(function (audioText) {
        return self._loadAudioPlaylist(audioText, selectedAudio.url, selectedAudio);
      }).catch(function (err) {
        if (!isRefreshableRequestError(err)) throw err;
        if (attempts >= maxAttempts) {
          if (self.startupMasterReloaded) throw err;
          self.startupMasterReloaded = true;
          return self._reloadMasterPlaylist().then(function () {
            attempts = 0;
            maxAttempts = Math.max(1, (self.variants || []).length);
            self.activeVariant = self.chooseVariant();
            if (!self.activeVariant) throw err;
            self.activeAudio = self._chooseAudioRendition(self.activeVariant);
            if (!self.activeAudio || !self.activeAudio.url) throw nativeTerminalError(self, 'hls-audio-only-unavailable');
            self.lastSwitchReason = 'startup-master-refresh';
            return attempt();
          });
        }
        if (self.activeVariant) self.blacklisted[self.activeVariant.id] = true;
        self.lastError = err && err.message ? err.message : 'hls-audio-only-startup-failed';
        self.lastSwitchReason = 'startup-playlist-fallback';
        self.activeVariant = self.chooseVariant();
        if (!self.activeVariant) throw err;
        self.activeAudio = self._chooseAudioRendition(self.activeVariant);
        if (!self.activeAudio || !self.activeAudio.url) throw nativeTerminalError(self, 'hls-audio-only-unavailable');
        return attempt();
      });
    }
    var videoPlaylist = self._fetchPlaylistText(selectedVariant.url);
    var audioPlaylist = selectedAudio && selectedAudio.url
      ? self._fetchPlaylistText(selectedAudio.url)
      : Promise.resolve(null);
    return Promise.all([videoPlaylist, audioPlaylist]).then(function (playlists) {
      return Promise.resolve(self._loadMediaPlaylist(playlists[0], selectedVariant.url, selectedVariant)).then(function () {
        if (playlists[1] == null) return;
        return self._loadAudioPlaylist(playlists[1], selectedAudio.url, selectedAudio);
      });
    }).catch(function (err) {
      if (!isRefreshableRequestError(err)) throw err;
      if (attempts >= maxAttempts) {
        if (self.startupMasterReloaded) throw err;
        self.startupMasterReloaded = true;
        return self._reloadMasterPlaylist().then(function () {
          attempts = 0;
          maxAttempts = Math.max(1, (self.variants || []).length);
          self.activeVariant = self.chooseVariant();
          if (!self.activeVariant) throw err;
          self.activeAudio = self._chooseAudioRendition(self.activeVariant);
          self.lastSwitchReason = 'startup-master-refresh';
          return attempt();
        });
      }
      if (self.activeVariant) self.blacklisted[self.activeVariant.id] = true;
      self.lastError = err && err.message ? err.message : 'hls-startup-playlist-failed';
      self.lastSwitchReason = 'startup-playlist-fallback';
      self.activeVariant = self.chooseVariant();
      if (!self.activeVariant) throw err;
      self.activeAudio = self._chooseAudioRendition(self.activeVariant);
      if (self.activeVariant.audioGroup && !self.activeAudio) throw nativeTerminalError(self, 'hls-no-supported-audio');
      return attempt();
    });
  }
  return attempt();
};

NativeHlsProvider.prototype._reloadMasterPlaylist = function () {
  var self = this;
  return this._fetchPlaylistText(this.playlistUrl).then(function (text) {
    var parsed = parseHlsPlaylist(text, self.playlistUrl);
    if (parsed.unsupportedEncryption) throw hlsUnsupportedEncryptionError(self, parsed);
    if (!parsed.variants.length) throw new Error('hls-master-refresh-no-variants');
    self.iframeVariants = parsed.iframeVariants || [];
    self.iframeVariantCount = self.iframeVariants.length;
    self.imageVariants = parsed.imageVariants || [];
    self.imageVariantCount = self.imageVariants.length;
    self.sessionData = parsed.sessionData || [];
    self.sessionDataCount = self.sessionData.length;
    self.contentSteeringUri = parsed.contentSteeringUri || '';
    self.contentSteeringPathwayId = parsed.contentSteeringPathwayId || '';
    self.manifestCompatibilityWarnings = mergeUnique(self.manifestCompatibilityWarnings, parsed.warnings || []);
    self.audioRenditions = parsed.audioRenditions;
    self.subtitleRenditions = parsed.subtitleRenditions.concat(parsed.closedCaptionRenditions || []);
    self.variants = parsed.variants.map(function (variant) {
      var rawCodecs = variant.codecs || '';
      variant.kind = 'video';
      variant.mimeType = 'video/mp4';
      variant.rawCodecs = rawCodecs;
      variant.audioCodecs = audioCodecsOnly(rawCodecs);
      variant.codecs = videoCodecsOnly(rawCodecs) || rawCodecs;
      return variant;
    }).sort(compareVideoReps);
    // Master reloads recreate every variant object. Re-point the active
    // pointer onto the fresh instance by id, or the provider would keep
    // reading an orphaned rendition while the new ladder reads inactive.
    if (self.activeVariant) {
      var refreshedActive = null;
      for (var rv = 0; rv < self.variants.length; rv++) {
        if (self.variants[rv].id === self.activeVariant.id) { refreshedActive = self.variants[rv]; break; }
      }
      if (refreshedActive) self.activeVariant = refreshedActive;
    }
    self.audioRenditions.forEach(function (rendition) {
      var rawCodecs = rendition.codecs || parsed.codecs || '';
      rendition.kind = 'audio';
      rendition.mimeType = 'audio/mp4';
      rendition.rawCodecs = rawCodecs;
      rendition.codecs = audioCodecsOnly(rawCodecs) || rawCodecs || 'mp4a.40.2';
      rendition.asr = 44100;
    });
    self.blacklisted = {};
    return self._probeCapabilities(self.variants.concat(self.audioRenditions)).then(function () {
      self.unsupportedVideoCount = self.variants.filter(function (variant) { return !MediaSource.isTypeSupported(mime(variant)); }).length;
      self.unsupportedAudioCount = self.audioRenditions.filter(function (rendition) { return !MediaSource.isTypeSupported(mime(rendition)); }).length;
      self.unsupportedCapabilityCount = self.variants.concat(self.audioRenditions).filter(function (rep) { return !capabilityAllowed(self, rep); }).length;
      return self._refreshContentSteering('master-refresh');
    });
  });
};

NativeHlsProvider.prototype._open = function () {
  var self = this;
  observeProviderViewport(this);
  this.mediaSource.duration = this.live ? Infinity : (this.duration || NaN);
  var videoOnlyGaps = allSegmentsDeclaredGap(this.segments);
  var audioOnlyGaps = !!(this.activeAudio && allSegmentsDeclaredGap(this.audioSegments));
  this.suppressedVideoGapTrack = !!(this.audioOnly || (videoOnlyGaps && this.activeAudio && !audioOnlyGaps));
  this.suppressedAudioGapTrack = audioOnlyGaps;
  this.suppressedGapTrackCount = (!this.audioOnly && this.suppressedVideoGapTrack ? 1 : 0) + (this.suppressedAudioGapTrack ? 1 : 0);
  if (!this.suppressedVideoGapTrack) {
    this.sb = this.mediaSource.addSourceBuffer(this.mimeType);
    this.sb.mode = 'segments';
    this.videoSourceBufferMime = this.mimeType;
  }
  if (!this.suppressedAudioGapTrack && (this.audioInitSegment || this.muxedTsAudio || (this.activeAudio && this.activeAudio.isTsPlaylist))) {
    this.audioSb = this.mediaSource.addSourceBuffer(this.audioMimeType);
    this.audioSb.mode = 'segments';
    this.audioSourceBufferMime = this.audioMimeType;
  }
  this.video.addEventListener('waiting', this._boundWaiting = function () { self._onWaiting(); });
  this.video.addEventListener('playing', this._boundPlaying = function () { self._onPlaying(); });
  this.video.addEventListener('timeupdate', this._boundTick = function () { self._tick(); });
  this.video.addEventListener('seeking', this._boundSeeking = function () {
    if (self._applyingInitialStart || self.nativeRecoveryInProgress || isInternalMediaSeek(self)) return;
    self._onSeek();
  });
  this.video.addEventListener('seeked', this._boundSeeked = function () {
    if (self._applyingInitialStart || isInternalMediaSeek(self)) return;
    self.endSeek();
  });
  // Video and audio have independent SourceBuffers, so their init requests and
  // appends do not need to sit on the same startup critical path.
  var videoInitPromise = this.initSegment && this.sb
    ? this._fetchRange(this.initSegment.url, this.initSegment.range, { phase: 'metadata' }).then(function (initData) {
      var generationKey = hlsTrackInitialTimestampGenerationKey(self, self);
      var sourceBuffer = self.sb;
      return appendHlsInitBuffer(
        self,
        self,
        sourceBuffer,
        self.initSegment,
        initData,
        generationKey,
        sourceBufferIdentityGuard(self, 'sb', sourceBuffer)
      ).then(function () {
        self._appendedVideoInitKey = hlsInitSegmentKey(self.initSegment);
        self._appendedVideoInitGenerationKey = generationKey;
        self._sourceBufferVideoInitSegment = self.initSegment;
      });
    })
    : Promise.resolve();
  var audioInitPromise = this.audioInitSegment && this.audioSb
    ? this._fetchRange(this.audioInitSegment.url, this.audioInitSegment.range, { phase: 'metadata' }).then(function (initData) {
      var generationKey = hlsTrackInitialTimestampGenerationKey(self, self.activeAudio);
      var sourceBuffer = self.audioSb;
      return appendHlsInitBuffer(
        self,
        self.activeAudio,
        sourceBuffer,
        self.audioInitSegment,
        initData,
        generationKey,
        sourceBufferIdentityGuard(self, 'audioSb', sourceBuffer)
      ).then(function () {
        self._appendedAudioInitKey = hlsInitSegmentKey(self.audioInitSegment);
        self._appendedAudioInitGenerationKey = generationKey;
        self._sourceBufferAudioInitSegment = self.audioInitSegment;
      });
    })
    : Promise.resolve();
  return Promise.all([videoInitPromise, audioInitPromise]).then(function () {
    var initialPlaybackTime = hlsInitialPlaybackTime(self);
    if (self.live && self.liveWindow) {
      if (self.video.currentTime < self.liveWindow.start || self.video.currentTime < initialPlaybackTime - 0.5) {
        assignInternalMediaTime(self, initialPlaybackTime);
      }
    } else if (initialPlaybackTime != null && isFinite(initialPlaybackTime)) {
      assignInternalMediaTime(self, initialPlaybackTime);
    }
    self.startupBufferStartedAt = performance.now();
    if (self.engine && self.engine._markStartupAttached) self.engine._markStartupAttached(self);
    if (self.live) self._schedulePlaylistRefresh();
    self._tick(true);
    return applyPendingLoadStartTime(self).then(function () {
      self.engine._player.emit('loaded');
      self.engine._player.emit('trackschanged');
    });
  });
};

NativeHlsProvider.prototype._appendTrackInitIfNeeded = function (kind, force) {
  var self = this;
  var isAudio = kind === 'audio';
  var generation = arguments.length > 2 && arguments[2] != null
    ? arguments[2]
    : (this.trackTransitionGeneration || 0);
  var sb = isAudio ? this.audioSb : this.sb;
  var initSegment = isAudio ? this.audioInitSegment : this.initSegment;
  var keyField = isAudio ? '_appendedAudioInitKey' : '_appendedVideoInitKey';
  var generationKeyField = isAudio ? '_appendedAudioInitGenerationKey' : '_appendedVideoInitGenerationKey';
  var initField = isAudio ? '_sourceBufferAudioInitSegment' : '_sourceBufferVideoInitSegment';
  var bufferField = isAudio ? 'audioSb' : 'sb';
  if (!sb || !initSegment) return Promise.resolve(false);
  var initKey = hlsInitSegmentKey(initSegment);
  var timestampGenerationKey = hlsTrackInitialTimestampGenerationKey(this, isAudio ? this.activeAudio : this);
  if (!force && initKey && this[keyField] === initKey && this[generationKeyField] === timestampGenerationKey) return Promise.resolve(false);
  assertHlsTrackTransitionCurrent(this, generation);
  return this._fetchRange(initSegment.url, initSegment.range, { phase: 'metadata' }).then(function (initData) {
    assertHlsTrackTransitionCurrent(self, generation);
    if (self[bufferField] !== sb) throw abortError();
    return appendHlsInitBuffer(self, isAudio ? self.activeAudio : self, sb, initSegment, initData, timestampGenerationKey);
  }).then(function () {
    assertHlsTrackTransitionCurrent(self, generation);
    if (self[bufferField] !== sb) throw abortError();
    self[keyField] = initKey;
    self[generationKeyField] = timestampGenerationKey;
    self[initField] = initSegment;
    return true;
  });
};

NativeHlsProvider.prototype._restoreTrackSourceBuffer = function (kind, desired, generation) {
  var self = this;
  var isAudio = kind === 'audio';
  var field = isAudio ? 'audioSb' : 'sb';
  var mimeField = isAudio ? 'audioSourceBufferMime' : 'videoSourceBufferMime';
  var keyField = isAudio ? '_appendedAudioInitKey' : '_appendedVideoInitKey';
  var generationKeyField = isAudio ? '_appendedAudioInitGenerationKey' : '_appendedVideoInitGenerationKey';
  var initField = isAudio ? '_sourceBufferAudioInitSegment' : '_sourceBufferVideoInitSegment';
  desired = desired || { exists: false, sourceBuffer: null, mime: '', initKey: '', initGenerationKey: '', initSegment: null };
  generation = generation == null ? (this.trackTransitionGeneration || 0) : generation;

  function assertCurrent() {
    assertHlsTrackTransitionCurrent(self, generation);
  }

  function removeCurrent() {
    var current = self[field];
    if (!current) return Promise.resolve();
    return waitForVodSourceBufferQueue(current).then(function () {
      assertCurrent();
      if (self[field] !== current) return;
      self.mediaSource.removeSourceBuffer(current);
      self[field] = null;
      self[mimeField] = '';
      self[keyField] = '';
      self[generationKeyField] = '';
      self[initField] = null;
    });
  }

  function addDesired() {
    assertCurrent();
    var replacement = self.mediaSource.addSourceBuffer(desired.mime);
    replacement.mode = 'segments';
    self[field] = replacement;
    self[mimeField] = desired.mime;
    self[keyField] = '';
    self[generationKeyField] = '';
    self[initField] = null;
    reconcileHlsSegmentLedgers(self, kind, null, isAudio ? self.activeAudio : self, null, true);
    if (!desired.initSegment) {
      self[keyField] = desired.initKey || '';
      self[generationKeyField] = desired.initGenerationKey || '';
      return Promise.resolve(replacement);
    }
    return self._fetchRange(desired.initSegment.url, desired.initSegment.range, { phase: 'metadata' }).then(function (initData) {
      assertCurrent();
      if (self[field] !== replacement) throw abortError();
      return appendHlsInitBuffer(self, isAudio ? self.activeAudio : self, replacement, desired.initSegment, initData, desired.initGenerationKey || '');
    }).then(function () {
      assertCurrent();
      if (self[field] !== replacement) throw abortError();
      self[keyField] = desired.initKey || hlsInitSegmentKey(desired.initSegment);
      self[generationKeyField] = desired.initGenerationKey || '';
      self[initField] = desired.initSegment;
      return replacement;
    });
  }

  assertCurrent();
  if (!desired.exists) {
    return removeCurrent().then(function () {
      self[field] = null;
      self[mimeField] = '';
      self[keyField] = '';
      self[generationKeyField] = '';
      self[initField] = null;
      return false;
    });
  }
  if (!desired.mime) return Promise.reject(new Error('hls-' + kind + '-rollback-mime-unavailable'));
  var current = this[field];
  if (current === desired.sourceBuffer && (this[mimeField] || desired.mime) === desired.mime) {
    this[mimeField] = desired.mime;
    if (
      !desired.initSegment
      || (this[keyField] || '') === (desired.initKey || '')
        && (this[generationKeyField] || '') === (desired.initGenerationKey || '')
        && this[initField] === desired.initSegment
    ) {
      this[keyField] = desired.initKey || '';
      this[generationKeyField] = desired.initGenerationKey || '';
      this[initField] = desired.initSegment || null;
      return Promise.resolve(false);
    }
    return this._fetchRange(desired.initSegment.url, desired.initSegment.range, { phase: 'metadata' }).then(function (initData) {
      assertCurrent();
      if (self[field] !== current) throw abortError();
      return appendHlsInitBuffer(self, isAudio ? self.activeAudio : self, current, desired.initSegment, initData, desired.initGenerationKey || '');
    }).then(function () {
      self[keyField] = desired.initKey || hlsInitSegmentKey(desired.initSegment);
      self[generationKeyField] = desired.initGenerationKey || '';
      self[initField] = desired.initSegment;
      return current;
    });
  }
  if (current && current.changeType) {
    return waitForVodSourceBufferQueue(current).then(function () {
      assertCurrent();
      if (self[field] !== current) throw abortError();
      current.changeType(desired.mime);
      self[mimeField] = desired.mime;
      self[keyField] = '';
      self[generationKeyField] = '';
      self[initField] = null;
      if (!desired.initSegment) return current;
      return self._fetchRange(desired.initSegment.url, desired.initSegment.range, { phase: 'metadata' }).then(function (initData) {
        assertCurrent();
        if (self[field] !== current) throw abortError();
        return appendHlsInitBuffer(self, isAudio ? self.activeAudio : self, current, desired.initSegment, initData, desired.initGenerationKey || '');
      }).then(function () {
        self[keyField] = desired.initKey || hlsInitSegmentKey(desired.initSegment);
        self[generationKeyField] = desired.initGenerationKey || '';
        self[initField] = desired.initSegment;
        return current;
      });
    }).catch(function (err) {
      if (err && err.name === 'AbortError') throw err;
      return removeCurrent().then(addDesired);
    });
  }
  return removeCurrent().then(addDesired);
};

NativeHlsProvider.prototype._transitionTrackSourceBuffer = function (kind, suppress, generation) {
  var self = this;
  var isAudio = kind === 'audio';
  var field = isAudio ? 'audioSb' : 'sb';
  var mimeType = isAudio ? this.audioMimeType : this.mimeType;
  var mimeField = isAudio ? 'audioSourceBufferMime' : 'videoSourceBufferMime';
  var keyField = isAudio ? '_appendedAudioInitKey' : '_appendedVideoInitKey';
  var generationKeyField = isAudio ? '_appendedAudioInitGenerationKey' : '_appendedVideoInitGenerationKey';
  var initField = isAudio ? '_sourceBufferAudioInitSegment' : '_sourceBufferVideoInitSegment';
  generation = generation == null ? (this.trackTransitionGeneration || 0) : generation;
  var previousState = captureHlsTrackSourceBufferState(this, kind);
  var sourceBuffer = this[field];

  function assertCurrent() {
    assertHlsTrackTransitionCurrent(self, generation);
  }

  function rollback(err) {
    if (self.destroyed || generation !== (self.trackTransitionGeneration || 0)) return Promise.reject(err);
    return self._restoreTrackSourceBuffer(kind, previousState, generation).then(function () {
      self.sourceBufferTypeRollbackCount = (self.sourceBufferTypeRollbackCount || 0) + 1;
      throw err;
    }, function (rollbackErr) {
      var terminal = new Error('hls-' + kind + '-sourcebuffer-rollback-failed');
      terminal.originalError = err;
      terminal.rollbackError = rollbackErr;
      throw terminal;
    });
  }

  try {
    assertCurrent();
  } catch (err) {
    return Promise.reject(err);
  }
  if (suppress) {
    if (!sourceBuffer) return Promise.resolve(false);
    return removeHlsGapSourceBuffer(this, kind, generation).then(function () {
      assertCurrent();
      if (!self[field]) {
        self[mimeField] = '';
        self[keyField] = '';
        self[generationKeyField] = '';
        self[initField] = null;
        self.trackSuppressionCount++;
        return true;
      }
      return false;
    });
  }
  if (!mimeType) return Promise.reject(new Error('hls-' + kind + '-mime-unavailable'));
  if (!sourceBuffer) {
    try {
      assertCurrent();
      sourceBuffer = this.mediaSource.addSourceBuffer(mimeType);
      sourceBuffer.mode = 'segments';
      this[field] = sourceBuffer;
      this[mimeField] = mimeType;
      this[keyField] = '';
      this[generationKeyField] = '';
      this[initField] = null;
      this.trackActivationCount++;
      reconcileHlsSegmentLedgers(this, kind, null, isAudio ? this.activeAudio : this, null, true);
    } catch (err) {
      return Promise.reject(err);
    }
    return this._appendTrackInitIfNeeded(kind, true, generation).then(function () { return true; }).catch(rollback);
  }
  var previousMime = this[mimeField] || mimeType;
  if (previousMime === mimeType) return this._appendTrackInitIfNeeded(kind, false, generation);
  return waitForVodSourceBufferQueue(sourceBuffer).then(function () {
    assertCurrent();
    return waitForSourceBufferIdle(sourceBuffer);
  }).then(function () {
    assertCurrent();
    if (self[field] !== sourceBuffer) throw abortError();
    if (sourceBuffer.changeType) {
      try {
        sourceBuffer.changeType(mimeType);
        self[mimeField] = mimeType;
        self[keyField] = '';
        self[generationKeyField] = '';
        self[initField] = null;
        self.sourceBufferTypeChangeCount++;
        return self._appendTrackInitIfNeeded(kind, true, generation);
      } catch (err) {
        // Browsers can expose changeType while rejecting a particular codec
        // transition. Rebuild the buffer through the same controlled path
        // used when changeType is absent.
      }
    }
    try {
      self.mediaSource.removeSourceBuffer(sourceBuffer);
      self[field] = null;
      self[mimeField] = '';
      self[keyField] = '';
      self[generationKeyField] = '';
      self[initField] = null;
    } catch (err) {
      throw new Error('hls-' + kind + '-sourcebuffer-rebuild-failed');
    }
    var replacement;
    try {
      replacement = self.mediaSource.addSourceBuffer(mimeType);
      replacement.mode = 'segments';
    } catch (err) {
      throw new Error('hls-' + kind + '-sourcebuffer-rebuild-failed');
    }
    self[field] = replacement;
    self[mimeField] = mimeType;
    self[keyField] = '';
    self[generationKeyField] = '';
    self[initField] = null;
    self.sourceBufferTypeRebuildCount++;
    reconcileHlsSegmentLedgers(self, kind, null, isAudio ? self.activeAudio : self, null, true);
    return self._appendTrackInitIfNeeded(kind, true, generation);
  }).catch(function (err) {
    if (err && err.name === 'AbortError') throw err;
    return rollback(err);
  });
};

NativeHlsProvider.prototype._applyTrackLifecycle = function (generation) {
  if (this.destroyed || !this.mediaSource || this.mediaSource.readyState !== 'open') return Promise.resolve();
  var self = this;
  generation = generation == null ? (this.trackTransitionGeneration || 0) : generation;
  try {
    assertHlsTrackTransitionCurrent(this, generation);
  } catch (err) {
    return Promise.reject(err);
  }
  var videoOnlyGaps = allSegmentsDeclaredGap(this.segments);
  var audioOnlyGaps = !!(this.activeAudio && allSegmentsDeclaredGap(this.audioSegments));
  var suppressVideo = !!(this.audioOnly || (videoOnlyGaps && this.activeAudio && !audioOnlyGaps));
  var suppressAudio = audioOnlyGaps;
  var lifecycleChanged = suppressVideo !== !!this.suppressedVideoGapTrack
    || suppressAudio !== !!this.suppressedAudioGapTrack
    || (!suppressVideo && !this.sb)
    || (!suppressAudio && (this.activeAudio || this.muxedTsAudio) && !this.audioSb)
    || (!suppressVideo && this.sb && this.videoSourceBufferMime && this.videoSourceBufferMime !== this.mimeType)
    || (!suppressAudio && this.audioSb && this.audioSourceBufferMime && this.audioSourceBufferMime !== this.audioMimeType);
  if (lifecycleChanged) this._abortRequests();
  return this._transitionTrackSourceBuffer('video', suppressVideo, generation).then(function () {
    assertHlsTrackTransitionCurrent(self, generation);
    if (!self.activeAudio && !self.muxedTsAudio) return false;
    return self._transitionTrackSourceBuffer('audio', suppressAudio, generation);
  }).then(function () {
    assertHlsTrackTransitionCurrent(self, generation);
    self.suppressedVideoGapTrack = !!(suppressVideo && !self.sb);
    self.suppressedAudioGapTrack = !!(suppressAudio && !self.audioSb);
    self.suppressedGapTrackCount = (!self.audioOnly && self.suppressedVideoGapTrack ? 1 : 0) + (self.suppressedAudioGapTrack ? 1 : 0);
  });
};

NativeHlsProvider.prototype._reconcileTrackLifecycle = function (generation) {
  var self = this;
  generation = generation == null ? (this.trackTransitionGeneration || 0) : generation;
  var previous = this.trackLifecyclePromise || Promise.resolve();
  var lifecycle = previous.catch(function () {}).then(function () {
    assertHlsTrackTransitionCurrent(self, generation);
    return self._applyTrackLifecycle(generation);
  });
  var tracked = lifecycle.then(function (value) {
    if (self.trackLifecyclePromise === tracked) self.trackLifecyclePromise = null;
    return value;
  }, function (err) {
    if (self.trackLifecyclePromise === tracked) self.trackLifecyclePromise = null;
    throw err;
  });
  this.trackLifecyclePromise = tracked;
  return tracked;
};

NativeHlsProvider.prototype._beginTrackTransition = function (reason) {
  if (this.destroyed || this.trackTransitionInFlight) return null;
  invalidateHlsAppendTransactions(this, reason || 'track-transition');
  var transaction = {
    generation: (this.trackTransitionGeneration || 0) + 1,
    reason: reason || 'track-transition',
    controller: new AbortController(),
    cancelled: false,
    snapshot: captureHlsTrackTransitionState(this)
  };
  this.trackTransitionGeneration = transaction.generation;
  this.trackTransitionInFlight = transaction;
  return transaction;
};

NativeHlsProvider.prototype._isTrackTransitionCurrent = function (transaction) {
  return this._ownsTrackTransition(transaction) && !transaction.cancelled;
};

NativeHlsProvider.prototype._ownsTrackTransition = function (transaction) {
  return !!(
    transaction
    && !this.destroyed
    && this.trackTransitionInFlight === transaction
    && this.trackTransitionGeneration === transaction.generation
  );
};

NativeHlsProvider.prototype._finishTrackTransition = function (transaction, committed) {
  if (!transaction || this.trackTransitionInFlight !== transaction) return false;
  if (committed) this.trackTransitionCommitCount = (this.trackTransitionCommitCount || 0) + 1;
  this.trackTransitionInFlight = null;
  return true;
};

NativeHlsProvider.prototype._cancelTrackTransitionForViewerIntent = function () {
  var transaction = this.trackTransitionInFlight;
  if (!transaction || transaction.cancelled) return false;
  transaction.cancelled = true;
  this.playlistRefreshGeneration = (this.playlistRefreshGeneration || 0) + 1;
  if (transaction.controller) {
    try { transaction.controller.abort(); } catch (e) {}
  }
  this._abortRequests();
  return true;
};

NativeHlsProvider.prototype._rollbackTrackTransition = function (transaction) {
  var self = this;
  if (!this._ownsTrackTransition(transaction)) return Promise.resolve(false);
  this._abortRequests();
  restoreHlsTrackTransitionState(this, transaction.snapshot);
  return this._restoreTrackSourceBuffer('video', transaction.snapshot.videoSourceBuffer, transaction.generation).then(function () {
    return self._restoreTrackSourceBuffer('audio', transaction.snapshot.audioSourceBuffer, transaction.generation);
  }).then(function () {
    if (!self._ownsTrackTransition(transaction)) throw abortError();
    markSegmentsUnappended(self);
    markSegmentsCoveredByBuffer(self, self.video);
    if (self.activeAudio) {
      markSegmentsUnappended(self.activeAudio);
      markSegmentsCoveredByBuffer(self.activeAudio, self.video);
    }
    self.trackTransitionRollbackCount = (self.trackTransitionRollbackCount || 0) + 1;
    return true;
  }).catch(function (err) {
    if (self.destroyed || (err && err.name === 'AbortError')) return false;
    self.trackTransitionRollbackFailureCount = (self.trackTransitionRollbackFailureCount || 0) + 1;
    self._completeNativeRuntimeTerminal('hls-track-transition-rollback-failed');
    throw err;
  });
};

NativeHlsProvider.prototype._flushPendingTrackSwitch = function () {
  if (this.destroyed || this.trackTransitionInFlight) return false;
  if (this._flushPendingVariantSwitch()) return true;
  var pendingAudio = this.pendingAudioTrackSwitch;
  if (!pendingAudio) return false;
  this.pendingAudioTrackSwitch = null;
  var rendition = this.audioRenditions.find(function (item) {
    return item.id === pendingAudio.id || item.language === pendingAudio.language;
  });
  if (!rendition || rendition === this.activeAudio) return false;
  this.selectAudioTrack(pendingAudio);
  return !!this.trackTransitionInFlight;
};

NativeHlsProvider.prototype._tick = function (force) {
  var hasScheduledMedia = this.audioOnly ? this.audioSegments.length : this.segments.length;
  if (this.destroyed || (!this.sb && !this.audioSb) || !hasScheduledMedia) return;
  if (this.playlistManifestCommitInProgress) return;
  if (this._jumpManifestGap && this._jumpManifestGap()) return;
  if (this._maybeEndVodStream && this._maybeEndVodStream()) return;
  if (endedVodSchedulerIsIdle(this)) return;
  this._updateLivePositionStats();
  this._jumpSmallGap();
  var ahead = getBufferAhead(this.video);
  this._maybeRefreshLiveLowBuffer(ahead);
  if (this._recoverLiveWindowDrift(ahead)) return;
  if (this.variantSwitchInFlight || this.trackTransitionInFlight) return;
  if (!this.manualTrackId) this._maybeSwitchAuto();
  if (this.variantSwitchInFlight || this.trackTransitionInFlight) return;
  if (!force && ahead >= this._bufferAheadGoal()) return;
  var schedulingGoal = this.seekBufferPending
    ? this._seekBufferGoal()
    : (!this.startupBufferComplete ? this._startupBufferGoal() : this._bufferAheadGoal());
  this._scheduleMediaRequests(schedulingGoal);
  this._trim();
  this._checkBufferMilestones();
};

NativeHlsProvider.prototype._scheduleMediaRequests = function (windowGoal) {
  if (this.destroyed || this.playlistManifestCommitInProgress) return;
  var tracks = this._mediaTracks();
  for (var t = 0; t < tracks.length; t++) this._drainAppendQueue(tracks[t]);
  var capacity = this._maxConcurrentMediaRequests() - countKeys(this.activeRanges);
  if (capacity <= 0) {
    this.schedulerBackpressureCount++;
    return;
  }
  var candidates = this._buildSegmentCandidates(windowGoal, tracks);
  for (var i = 0; i < candidates.length && capacity > 0; i++) {
    if (this._startSegmentFetch(candidates[i].track, candidates[i].seg)) capacity--;
  }
  for (var j = 0; j < tracks.length; j++) this._drainAppendQueue(tracks[j]);
};

NativeHlsProvider.prototype._mediaTracks = function () {
  this._videoTrack = this._videoTrack || { id: 'video', kind: 'video', segments: [], sb: null };
  this._videoTrack.segments = hlsPlayableSegments(this, this, this.segments);
  this._videoTrack.sb = this.sb;
  var tracks = this.sb ? [this._videoTrack] : [];
  if (this.activeAudio && this.audioSb && this.audioSegments.length) {
    this.activeAudio.kind = 'audio';
    this.activeAudio.segments = hlsPlayableSegments(this, this.activeAudio, this.audioSegments);
    this.activeAudio.sb = this.audioSb;
    tracks.push(this.activeAudio);
  }
  return tracks;
};

NativeHlsProvider.prototype._buildSegmentCandidates = function (windowGoal, tracks) {
  var ct = this._schedulerTime();
  if (this.live && this.liveWindow && ct < this.liveWindow.start) ct = this.liveWindow.start;
  var goal = windowGoal || this._bufferAheadGoal();
  var readyGoal = Math.min(goal, this._bufferAheadGoal());
  // Do not let future media divide the connection with the only video/audio
  // fragments capable of producing the first frame. Once any media covers
  // the startup target, allow the following segment through: a resume point
  // near the end of a segment may otherwise leave less than 100ms ahead and
  // keep the scheduler pinned to an already-appended segment forever.
  var startupCriticalOnly = (!this.startupBufferComplete || this.seekBufferPending)
    && getBufferAheadAt(this.video, startupReadinessTarget(this), 0.05) < 0.001
    && getBufferAhead(this.video) < 0.1;
  var candidates = [];
  tracks = tracks || this._mediaTracks();
  for (var i = 0; i < tracks.length; i++) {
    var track = tracks[i];
    // LL-HLS parts after the selected playhead can depend on the nearest
    // preceding independent part. Keep that dependency in the request
    // window even when PART-HOLD-BACK places it more than 500ms behind.
    var trackStart = this.live && this.lowLatencyPlaylist
      ? hlsIndependentPartStart(track.segments, ct)
      : ct;
    trackStart = hlsNextPlayableStart(track.segments, trackStart);
    var trackTarget = trackStart + goal;
    for (var j = 0; j < track.segments.length; j++) {
      var seg = track.segments[j];
      if (seg.gap || seg.state === 'expired' || seg.end <= trackStart - 0.05 || seg.start >= trackTarget || isSegmentBusyOrDone(seg)) continue;
      var priority = segmentPriority(seg, trackStart, readyGoal);
      var startupDependency = this.live && this.lowLatencyPlaylist
        ? seg.start <= ct + 0.05 && seg.end > trackStart - 0.05
        : priority === 0;
      if (startupCriticalOnly && !startupDependency) continue;
      candidates.push({ track: track, seg: seg, priority: priority });
    }
  }
  return candidates.sort(function (a, b) {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.seg.start !== b.seg.start) return a.seg.start - b.seg.start;
    return a.track.kind === 'video' ? -1 : 1;
  });
};

NativeHlsProvider.prototype._startSegmentFetch = function (track, seg) {
  var self = this;
  if (this.playlistManifestCommitInProgress || !track || !seg || isSegmentBusyOrDone(seg)) return false;
  var rangeKey = track.id + ':' + segmentKey(seg);
  if (this.activeRanges[rangeKey]) return false;
  this.activeRanges[rangeKey] = true;
  seg.state = 'fetching';
  seg._fetchStartedAt = performance.now();
  var networkTiming = null;
  if (seg._hlsPart) this.partialSegmentRequestCount++;
  if (seg._hlsPreloadHint) this.preloadHintRequestCount++;
  this._fetchRange(seg.url, seg.range, {
    phase: 'media',
    onTiming: function (timing) { networkTiming = timing; }
  }).then(function (data) {
    return self._decryptSegmentIfNeeded(seg, data).then(function (plainData) {
      delete self.activeRanges[rangeKey];
      if (seg._hlsPreloadHintStale) {
        seg.state = 'expired';
        seg.appended = false;
        delete seg._data;
        return;
      }
      seg.state = 'fetched';
      seg._data = plainData;
      var elapsed = Math.max(1, performance.now() - (seg._fetchStartedAt || performance.now()));
      self.mediaFetchCompletedCount++;
      self.mediaFetchTotalMs += elapsed;
      // Match mature HLS ABR semantics: alternate-audio requests do not
      // influence the video rendition estimator, and request latency is
      // separated from transfer time before throughput is sampled.
      if (track.kind === 'video' && seg.duration > 0 && networkTiming) {
        self._recordBandwidthSample(
          networkTiming.byteLength || plainData.byteLength || 0,
          networkTiming.timeMs,
          networkTiming.timeToFirstByteMs
        );
      }
      self._drainAppendQueue(track);
      self._tick();
    });
  }).catch(function (err) {
    delete self.activeRanges[rangeKey];
    delete seg._fetchStartedAt;
    if (err.name === 'AbortError') return;
    if (seg._hlsPart || seg._hlsPreloadHint) {
      seg.state = 'failed';
      seg.appended = false;
      self.partialSegmentFallbackCount++;
      if (seg._parentSegment) {
        seg._parentSegment.state = 'pending';
        seg._parentSegment.appended = false;
      }
      self._tick(true);
      return;
    }
    if (!seg._nativeRecovered && isRefreshableRequestError(err)) {
      seg._nativeRecovered = true;
      seg.state = 'recovering';
      self._recoverMediaRequest(err, track).then(function () {
        if (self.destroyed) return;
        seg.state = '';
        seg.appended = false;
        self._tick(true);
      }).catch(function (refreshErr) {
        seg.state = 'failed';
        self._handleFatal(refreshErr);
      });
      return;
    }
    seg.state = 'failed';
    self._handleFatal(err);
  });
  return true;
};

NativeHlsProvider.prototype._decryptSegmentIfNeeded = function (seg, data) {
  return this._decryptHlsResourceIfNeeded(seg, data, false);
};

NativeHlsProvider.prototype._decryptHlsInitIfNeeded = function (initSegment, data) {
  return this._decryptHlsResourceIfNeeded(initSegment, data, true);
};

NativeHlsProvider.prototype._decryptHlsResourceIfNeeded = function (resource, data, isInit) {
  if (!resource || !resource.key || resource.key.method !== 'AES-128') return Promise.resolve(data);
  var self = this;
  return this._fetchHlsKey(resource.key).then(function (rawKey) {
    var iv = resource.key.iv || (!isInit ? hlsDefaultIv(resource.mediaSequence || 0) : null);
    if (!iv) throw new Error('hls-map-iv-required');
    return crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']).then(function (key) {
      return crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv }, key, data);
    });
  }).then(function (plain) {
    if (isInit) self.encryptedInitSegmentCount = (self.encryptedInitSegmentCount || 0) + 1;
    else self.encryptedSegmentCount++;
    self.lastDecryptionError = '';
    return plain;
  }).catch(function (err) {
    var fallbackReason = isInit ? 'hls-init-decrypt-failed' : 'hls-decrypt-failed';
    self.lastDecryptionError = err && err.message ? err.message : fallbackReason;
    self.lastError = self.lastDecryptionError;
    throw new Error(fallbackReason);
  });
};

NativeHlsProvider.prototype._fetchHlsKey = function (keyInfo) {
  var self = this;
  var cacheKey = keyInfo && keyInfo.uri ? keyInfo.uri : '';
  if (!cacheKey) return Promise.reject(new Error('hls-key-uri-missing'));
  if (this.hlsKeyCache[cacheKey]) {
    this.keyCacheHitCount++;
    return Promise.resolve(this.hlsKeyCache[cacheKey]);
  }
  var controller = new AbortController();
  this.controllers.push(controller);
  return nativeNetworkRequest(this.engine, NativeNetworkingEngine.RequestType.KEY, {
    uris: [cacheKey],
    method: 'GET',
    headers: {}
  }, { signal: controller.signal }).then(function (resp) {
    removeItem(self.controllers, controller);
    var swInfo = readServiceWorkerSource(resp);
    self._recordServiceWorkerFetch(swInfo, 'key');
    if (!networkResponseOk(resp)) {
      self.lastHttpStatus = resp.status;
      if (swInfo.offline) self._recordOfflineHttpError(resp.status);
      throw rangeHttpError(resp.status);
    }
    return resp.data;
  }).then(function (rawKey) {
    if (!rawKey || rawKey.byteLength !== 16) throw new Error('hls-key-invalid');
    self.keyFetchCount++;
    self.hlsKeyCache[cacheKey] = rawKey;
    return rawKey;
  }).catch(function (err) {
    removeItem(self.controllers, controller);
    if (err.name === 'AbortError') throw abortError();
    throw err;
  });
};

NativeHlsProvider.prototype._drainAppendQueue = function (track) {
  var self = this;
  if (this.playlistManifestCommitInProgress) return false;
  track = track || this._mediaTracks()[0];
  if (!track || !track.sb || track._appending || track._appendOwner) return false;
  if (track.sb.updating && !recoverStuckSourceBuffer(this, track)) return false;
  var next = nextFetchedSegmentForAppend(track, this.video.currentTime || 0);
  if (!next) return false;
  track._appending = true;
  next.state = 'appending';
  next._appendStartedAt = performance.now();
  var data = next._data;
  delete next._data;
  var appendTransaction = createHlsAppendTransaction(self, track, next);
  track._appendOwner = appendTransaction;
  next._appendOwner = appendTransaction;
  hlsAppendSegmentWithWatchdog(self, track, next, data, appendTransaction).then(function () {
    assertHlsAppendTransactionCurrent(self, appendTransaction);
    if (track._appendOwner !== appendTransaction || next._appendOwner !== appendTransaction) throw abortError();
    next.state = 'appended';
    next.appended = true;
    recordAppendedVideoQuality(self, appendTransaction, next);
    if (next._hlsPart || next._hlsPreloadHint) self.partialSegmentAppendCount++;
    if (next._parentSegment) markCompletedHlsParent(next._parentSegment, null);
    delete next._appendStartedAt;
    delete next._fetchStartedAt;
    delete next._appendOwner;
    track._appendOwner = null;
    track._appending = false;
    self.appendFailures = 0;
    self.schedulerDrainCount++;
    self._alignHlsBufferedTarget();
    if (self._checkBufferMilestones) self._checkBufferMilestones();
    self.engine._player.emit('adaptation');
    self._drainAppendQueue(track);
    if (self._maybeEndVodStream) self._maybeEndVodStream();
    self._tick();
  }).catch(function (err) {
    var ownsTrack = track._appendOwner === appendTransaction;
    var ownsSegment = next._appendOwner === appendTransaction;
    if (ownsTrack) {
      track._appendOwner = null;
      track._appending = false;
    }
    if (!ownsSegment) return;
    delete next._appendOwner;
    if (err.name === 'AbortError') {
      if (!self.destroyed && next.state === 'appending') {
        next.state = 'pending';
        next.appended = false;
        delete next._appendStartedAt;
      }
    } else {
      next.state = 'failed';
      next.appended = false;
      delete next._appendStartedAt;
      // A finalized HLS replay can contain a duplicate or overlapping tail
      // object after a live-to-VOD transition. Chromium may reject that
      // append even though the complete playable tail is already present in
      // the intersected media buffer. Do not tear down healthy buffered
      // playback or walk the viewer down every rendition in that case.
      if (bufferedVodTailCoversSegment(self, next)) {
        next.state = 'appended';
        next.appended = true;
        self.appendFailures = 0;
        self.vodTailAppendSuppressedCount = (self.vodTailAppendSuppressedCount || 0) + 1;
        if (next._parentSegment) markCompletedHlsParent(next._parentSegment, null);
        if (self._maybeEndVodStream) self._maybeEndVodStream();
        return;
      }
      if (isHlsTsTerminalError(err) && !isHlsTsSegmentDataError(err)) {
        self._completeNativeRuntimeTerminal(err.message || 'hls-first-party-ts-transmuxer-unavailable');
        return;
      }
      self._handleAppendFailure(track, err);
    }
  });
  return true;
};

NativeHlsProvider.prototype._appendSegmentData = function (track, seg, data, appendTransaction) {
  var self = this;
  appendTransaction = appendTransaction || createHlsAppendTransaction(this, track, seg);
  var container;
  try {
    assertHlsAppendTransactionCurrent(this, appendTransaction);
    container = bindHlsGenerationContainer(this, seg, detectHlsMediaContainer(data, seg));
  } catch (err) {
    return Promise.reject(err);
  }
  if (!container) return Promise.reject(new Error('hls-segment-container-unsupported'));
  var isTsMedia = container === 'mpegts';
  var prepareDiscontinuity = this._prepareDiscontinuityAppend || function () { return Promise.resolve(); };
  var ensureContainer = Promise.resolve();
  if (isTsMedia && this._ensureTsTransmuxer) {
    if (track.kind === 'audio') {
      ensureContainer = this._ensureTsTransmuxer('audio', track.codecs || 'mp4a.40.2');
    } else {
      var videoCodecs = videoCodecsOnly((this.activeVariant && (this.activeVariant.rawCodecs || this.activeVariant.codecs)) || '') || 'avc1.42c01f';
      ensureContainer = this._ensureTsTransmuxer('video', videoCodecs).then(function () {
        if (!self.muxedTsAudio || !self.audioSb) return;
        var audioCodecs = (self.activeVariant && self.activeVariant.audioCodecs) || audioCodecsOnly((self.activeVariant && self.activeVariant.rawCodecs) || '') || 'mp4a.40.2';
        return self._ensureTsTransmuxer('audio', audioCodecs);
      });
    }
  }
  var appendPromise = ensureContainer.then(function () {
    assertHlsAppendTransactionCurrent(self, appendTransaction);
    return prepareDiscontinuity.call(self, track, seg);
  }).then(function () {
    assertHlsAppendTransactionCurrent(self, appendTransaction);
    if (isTsMedia && track.kind === 'video') {
      if (self.muxedTsAudio && self.audioSb) {
        self._muxedAudioTrack = self._muxedAudioTrack || { id: 'muxed-audio', kind: 'audio', sb: self.audioSb };
        self._muxedAudioTrack.sb = self.audioSb;
        // A muxed transport stream has one clock. Demux it once and give
        // both remuxers the same generation-scoped timestamp origin so the
        // original audio/video lead or lag survives the fMP4 conversion.
        var sharedTsContext = prepareHlsTsTransmuxContext(self, track, seg, data);
        self.hlsTsSharedDemuxCount = (self.hlsTsSharedDemuxCount || 0) + 1;
        return Promise.all([
          self._transmuxTsSegment(track, seg, data, 'video', sharedTsContext),
          self._prepareDiscontinuityAppend(self._muxedAudioTrack, seg).then(function () {
            return self._transmuxTsSegment(track, seg, data, 'audio', sharedTsContext);
          })
        ]).then(function (outputs) {
          // Keep the first displayed video frame from racing ahead of muxed
          // audio readiness. Appending video first can expose a deceptively
          // fast first frame and then make the media clock pause while the
          // audio SourceBuffer catches up. Prepare both outputs together,
          // append audio first, and expose video only when both tracks can
          // advance continuously.
          return appendHlsMuxedTsOutputs(self, track, seg, outputs, null, appendTransaction);
        });
      }
      return self._transmuxTsSegment(track, seg, data, 'video').then(function (output) {
        return self._appendTransmuxedOutput(track.sb, output, track, seg, appendTransaction);
      });
    }
    if (isTsMedia && track.kind === 'audio') {
      return self._transmuxTsSegment(track, seg, data, 'audio').then(function (output) {
        return self._appendTransmuxedOutput(track.sb, output, track, seg, appendTransaction);
      });
    }
    function appendFmp4() {
      var offset;
      try {
        offset = hlsFmp4TimestampOffset(self, track, seg, data);
      } catch (err) {
        return Promise.reject(err);
      }
      return appendBuffer(
        track.sb,
        data,
        null,
        offset,
        hlsAppendTransactionGuard(self, appendTransaction)
      );
    }
    return appendFmp4().catch(function (err) {
      if (
        !err
        || err.code !== 'HLS_TIMESTAMP_UNRESOLVED'
        || seg._hlsTimestampResolutionRetried
        || !self._refreshHlsGenerationInit
      ) throw err;
      seg._hlsTimestampResolutionRetried = true;
      return self._refreshHlsGenerationInit(track, seg).then(appendFmp4);
    });
  });
  return appendPromise.catch(function (err) {
    if (!isQuotaExceeded(err)) throw err;
    self.quotaRecoveries++;
    self.lastError = 'quota-exceeded';
    if (self.engine && self.engine._telemetry) self.engine._telemetry.record('recovery', { lastError: 'quota-exceeded' });
    return self._recoverQuota(track, data, seg, err, appendTransaction).catch(function (retryErr) {
      if (!retryErr || retryErr.name !== 'AbortError') seg.state = 'failed';
      throw retryErr;
    });
  });
};

NativeHlsProvider.prototype._maybeEndVodStream = function () {
  if (this.live || !this.mediaSource) return false;
  if (this.mediaSource.readyState === 'ended') {
    this.vodEndOfStreamPending = false;
    return false;
  }
  if (this.mediaSource.readyState !== 'open') return false;
  if (!this.vodEndOfStreamPending) {
    if (!this.audioOnly) {
      if (!segmentsAppendedThroughEnd(this.segments, this.duration)) return false;
      if (!sourceBufferCoversPlayableEnd(this.sb, playableSegmentEnd(this.segments))) return false;
    }
    if (
      this.activeAudio
      && this.audioSegments.length
      && !segmentsAppendedThroughEnd(this.audioSegments, this.activeAudio.duration || this.duration)
    ) return false;
    if (
      this.activeAudio
      && this.audioSegments.length
      && !sourceBufferCoversPlayableEnd(this.audioSb, playableSegmentEnd(this.audioSegments))
    ) return false;
    if (
      this.muxedTsAudio
      && this.audioSb
      && !sourceBufferCoversPlayableEnd(this.audioSb, playableSegmentEnd(this.segments))
    ) return false;
    this.vodEndOfStreamPending = true;
  }
  return finalizeVodEndOfStream(this, [this.sb, this.audioSb]);
};

NativeHlsProvider.prototype._prepareDiscontinuityAppend = function (track, seg) {
  if (!track || !track.sb || !seg) return Promise.resolve();
  var self = this;
  var isAudio = track !== this && track.kind === 'audio';
  var keyField = isAudio ? '_appendedAudioInitKey' : '_appendedVideoInitKey';
  var generationKeyField = isAudio ? '_appendedAudioInitGenerationKey' : '_appendedVideoInitGenerationKey';
  var initField = isAudio ? '_sourceBufferAudioInitSegment' : '_sourceBufferVideoInitSegment';
  var container = seg._hlsContainer || hlsSegmentContainerHint(seg);
  var generationKey = seg._hlsTimestampGenerationKey || (seg._parentSegment && seg._parentSegment._hlsTimestampGenerationKey) || '';
  var desiredInit = container === 'mpegts' ? null : hlsSegmentInitSegment(this, track, seg);
  var desiredInitKey = hlsInitSegmentKey(desiredInit);
  var appendedInitKey = this[keyField] || track._lastAppendInitKey || '';
  var mapChanged = !!(desiredInitKey && desiredInitKey !== appendedInitKey);
  var generationChanged = !!(desiredInit && generationKey && generationKey !== (this[generationKeyField] || track._lastAppendInitGenerationKey || ''));
  var needsInit = !!(desiredInit && (mapChanged || generationChanged));
  var sequence = seg.discontinuitySequence || 0;
  var previous = track._lastAppendDiscontinuitySequence;
  var boundary = previous != null && previous !== sequence;
  if (!boundary && !seg.discontinuity && !needsInit) {
    if (previous == null) track._lastAppendDiscontinuitySequence = sequence;
    return Promise.resolve();
  }
  track._lastAppendDiscontinuitySequence = sequence;
  var sourceBuffer = track.sb;
  var prepare = sourceBuffer.updating ? waitForSourceBufferIdle(sourceBuffer) : Promise.resolve();
  return prepare.then(function () {
    if (track.sb !== sourceBuffer) throw abortError();
    try {
      if (sourceBuffer.abort) sourceBuffer.abort();
    } catch (e) {}
    if (!needsInit || !desiredInit) {
      self[generationKeyField] = generationKey;
      track._lastAppendInitGenerationKey = generationKey;
      return false;
    }
    return self._fetchRange(desiredInit.url, desiredInit.range, {
      phase: 'metadata',
      revalidate: generationChanged && !mapChanged
    }).then(function (initData) {
      if (track.sb !== sourceBuffer) throw abortError();
      return appendHlsInitBuffer(self, track, sourceBuffer, desiredInit, initData, generationKey);
    }).then(function () {
      if (track.sb !== sourceBuffer) throw abortError();
      if (appendedInitKey && appendedInitKey !== desiredInitKey) {
        self.hlsInitMapSwitchCount = (self.hlsInitMapSwitchCount || 0) + 1;
      }
      if (generationChanged) self.hlsInitGenerationRefreshCount = (self.hlsInitGenerationRefreshCount || 0) + 1;
      self[keyField] = desiredInitKey;
      self[generationKeyField] = generationKey;
      self[initField] = desiredInit;
      track._lastAppendInitKey = desiredInitKey;
      track._lastAppendInitGenerationKey = generationKey;
      return true;
    });
  });
};

NativeHlsProvider.prototype._refreshHlsGenerationInit = function (track, seg) {
  if (!track || !track.sb || !seg) return Promise.reject(new Error('hls-generation-init-unavailable'));
  var self = this;
  var sourceBuffer = track.sb;
  var isAudio = track !== this && track.kind === 'audio';
  var keyField = isAudio ? '_appendedAudioInitKey' : '_appendedVideoInitKey';
  var generationKeyField = isAudio ? '_appendedAudioInitGenerationKey' : '_appendedVideoInitGenerationKey';
  var initField = isAudio ? '_sourceBufferAudioInitSegment' : '_sourceBufferVideoInitSegment';
  var initSegment = hlsSegmentInitSegment(this, track, seg);
  var generationKey = seg._hlsTimestampGenerationKey || (seg._parentSegment && seg._parentSegment._hlsTimestampGenerationKey) || '';
  if (!initSegment || !generationKey) return Promise.reject(new Error('hls-generation-init-unavailable'));
  var kind = hlsTrackKind(this, track);
  if (this.hlsInitTimescaleByKey) delete this.hlsInitTimescaleByKey[hlsInitTimescaleKey(kind, initSegment, generationKey)];
  if (this.hlsInitTrackInfoByKey) delete this.hlsInitTrackInfoByKey[hlsInitTimescaleKey(kind, initSegment, generationKey)];
  return waitForSourceBufferIdle(sourceBuffer).then(function () {
    if (track.sb !== sourceBuffer) throw abortError();
    try { if (sourceBuffer.abort) sourceBuffer.abort(); } catch (e) {}
    return self._fetchRange(initSegment.url, initSegment.range, { phase: 'metadata', revalidate: true });
  }).then(function (initData) {
    if (track.sb !== sourceBuffer) throw abortError();
    return appendHlsInitBuffer(self, track, sourceBuffer, initSegment, initData, generationKey);
  }).then(function () {
    if (track.sb !== sourceBuffer) throw abortError();
    self[keyField] = hlsInitSegmentKey(initSegment);
    self[generationKeyField] = generationKey;
    self[initField] = initSegment;
    track._lastAppendInitKey = self[keyField];
    track._lastAppendInitGenerationKey = generationKey;
    self.hlsTimestampResolutionRetryCount = (self.hlsTimestampResolutionRetryCount || 0) + 1;
    return true;
  });
};

NativeHlsProvider.prototype._appendTransmuxedOutput = function (sb, output, track, seg, appendTransaction) {
  var self = this;
  if (appendTransaction) assertHlsAppendTransactionCurrent(this, appendTransaction);
  var wantedHandler = track && track.kind === 'audio' ? 'soun' : 'vide';
  if (output.init && output.init.byteLength) {
    var initTracks = parseMp4InitTrackInfo(output.init);
    var selectedTrack = initTracks.find(function (item) { return item.handlerType === wantedHandler; }) || initTracks[0] || null;
    if (selectedTrack) track._hlsTransmuxTimestampInfo = selectedTrack;
  }
  var timestampOffset = hlsFiniteTimestamp(output.timestampOffset)
    ? output.timestampOffset
    : hlsLiveTimestampOffset(this, track, seg);
  var timestampInfo = track && track._hlsTransmuxTimestampInfo;
  var fragmentTiming = timestampInfo && output.data
    ? parseMp4FragmentTimestamp(output.data, timestampInfo.trackId)
    : null;
  if (hlsFiniteTimestamp(output.timestampOffset)) {
    this.hlsTransmuxedTimestampResolutionCount = (this.hlsTransmuxedTimestampResolutionCount || 0) + 1;
  } else if (timestampInfo && fragmentTiming && isFinite(seg && seg.start)) {
    timestampOffset = seg.start - fragmentTiming.presentationTime / timestampInfo.timescale;
    this.hlsTransmuxedTimestampResolutionCount = (this.hlsTransmuxedTimestampResolutionCount || 0) + 1;
  } else if (seg && seg._hlsTimestampGenerationKey && !isFinite(timestampOffset)) {
    return Promise.reject(new Error('hls-transmux-timestamp-unresolved'));
  }
  var appendInit = !!(output.init && output.init.byteLength);
  if (
    appendInit
    && track
    && track._hlsTransmuxInitSourceBuffer === sb
    && hlsMediaBytesEqual(track._hlsTransmuxInitData, output.init)
  ) {
    appendInit = false;
    this.hlsTsInitSkipCount = (this.hlsTsInitSkipCount || 0) + 1;
  }
  var chain = Promise.resolve();
  if (appendInit) chain = chain.then(function () {
    return appendBuffer(
      sb,
      output.init,
      null,
      undefined,
      appendTransaction ? hlsAppendTransactionGuard(self, appendTransaction) : null
    ).then(function () {
      if (track) {
        track._hlsTransmuxInitSourceBuffer = sb;
        track._hlsTransmuxInitData = copyHlsMediaBytes(output.init);
      }
      self.hlsTsInitAppendCount = (self.hlsTsInitAppendCount || 0) + 1;
    });
  });
  if (output.data && output.data.byteLength) chain = chain.then(function () {
    return appendBuffer(
      sb,
      output.data,
      null,
      timestampOffset,
      appendTransaction ? hlsAppendTransactionGuard(self, appendTransaction) : null
    );
  });
  return chain.then(function () {
    if (appendTransaction) assertHlsAppendTransactionCurrent(self, appendTransaction);
    self._alignTsStartupTime();
  });
};

NativeHlsProvider.prototype._alignTsStartupTime = function () {
  if (!this.isTsPlaylist || !this.video || !this.video.buffered.length) return;
  var start = this.video.buffered.start(0);
  if (start > 0 && (this.video.currentTime || 0) < start - TS_STARTUP_ALIGNMENT_MIN_GAP) {
    // Seeking to the exact intersection boundary can leave Chromium at
    // HAVE_METADATA even though MSE reports the range as buffered. This is
    // especially reproducible when muxed TS audio starts after a B-frame
    // video track. Land slightly inside the range so both decoders have a
    // sample available and startup does not emit a false rebuffer.
    var end = this.video.buffered.end(0);
    var padding = Math.min(BUFFERED_SEEK_PADDING, Math.max(0, (end - start) / 4));
    var target = Math.min(start + padding, Math.max(start, end - 0.001));
    assignInternalMediaTime(this, target);
  }
};

NativeHlsProvider.prototype._schedulerTime = function () {
  var pendingStart = pendingLoadStartTime(this);
  if (!this.startupBufferComplete && pendingStart != null) return pendingStart;
  if (this.live && this.liveWindow) {
    if (this.seekBufferPending && isFinite(this.lastSeekTarget)) return this._clampSeekTarget(this.lastSeekTarget);
    this._ensureLiveStartupTarget();
    if (!this.startupBufferComplete && isFinite(this.startupLiveTarget)) return this._clampSeekTarget(this.startupLiveTarget);
  }
  return this.video.currentTime || 0;
};

NativeHlsProvider.prototype._ensureLiveStartupTarget = function () {
  if (!this.live || !this.liveWindow || this.startupBufferComplete) return this.startupLiveTarget;
  var windowStart = Number(this.liveWindow.start);
  var windowEnd = Number(this.liveWindow.end);
  if (!isFinite(windowStart) || !isFinite(windowEnd) || windowEnd < windowStart) return this.startupLiveTarget;
  var target = Number(this.startupLiveTarget);
  if (!isFinite(target) || target < windowStart || target > windowEnd) {
    target = this._defaultLiveStartTime();
    this.startupLiveTarget = clamp(target, windowStart, windowEnd);
  }
  return this.startupLiveTarget;
};

NativeHlsProvider.prototype._alignHlsBufferedTarget = function () {
  if (!this.video || !this.video.buffered || !this.video.buffered.length) return;
  var pendingSeek = this.seekBufferPending && isFinite(this.lastSeekTarget);
  if (!this.live && !pendingSeek) return;
  if (this.live && !pendingSeek) this._ensureLiveStartupTarget();
  var target = pendingSeek
    ? this._clampSeekTarget(this.lastSeekTarget)
    : (!this.startupBufferComplete && isFinite(this.startupLiveTarget) ? this._clampSeekTarget(this.startupLiveTarget) : NaN);
  if (!isFinite(target) || !bufferedContains(this.video.buffered, target)) return;
  var currentTime = this.video.currentTime || 0;
  // The live-start target is a lower bound for an uninitialized playhead,
  // not a clock to keep re-applying. Rewinding active playback here emits a
  // synthetic seeking event, aborts useful in-flight media, and can turn an
  // ABR boundary into a visible stall.
  if ((pendingSeek && Math.abs(currentTime - target) > 0.25) || (!pendingSeek && currentTime < target - 0.25)) {
    assignInternalMediaTime(this, target);
  }
};

NativeHlsProvider.prototype._recoverLiveWindowDrift = function (ahead) {
  if (!this.live || !this.liveWindow || !this.video || this.video.seeking) return false;
  // Before MSE has accepted its first media timeline, assigning a large
  // media-sequence-based live time can legitimately leave currentTime at 0.
  // The startup scheduler already uses startupLiveTarget directly, so do not
  // misclassify this transient state as an expired playhead or initiate a
  // redundant seek. Real drift remains recoverable once media is buffered.
  if (
    !this.startupBufferComplete
    && isFinite(this.startupLiveTarget)
    && (!this.video.buffered || !this.video.buffered.length)
  ) return false;
  var ct = this.video.currentTime || 0;
  var ranges = bufferedRanges(this.video.buffered);
  var bufferedEnd = ranges.length ? ranges[ranges.length - 1].end : 0;
  var windowStart = this.liveWindow.start || 0;
  var expiredPlayhead = ct < windowStart - 0.25;
  var expiredBuffer = ahead < MIN_BUFFER_AHEAD && bufferedEnd > 0 && bufferedEnd < windowStart - 0.25;
  if (!expiredPlayhead && !expiredBuffer) return false;

  var target = this._defaultLiveStartTime();
  target = this._clampSeekTarget ? this._clampSeekTarget(target) : clamp(target, windowStart, this.liveWindow.end || windowStart);
  if (!isFinite(target)) target = windowStart;
  assignInternalMediaTime(this, target);
  this.liveWindowDriftRecoveryCount++;
  this.seekBufferPending = true;
  this.lastSeekTarget = target;
  this.lastError = 'hls-live-window-drift';
  if (this.engine && this.engine._telemetry) this.engine._telemetry.record('recovery', { lastError: this.lastError });
  markSegmentsForTime(this, target, Math.max(2, this._bufferAheadGoal()));
  if (this.activeAudio) markSegmentsForTime(this.activeAudio, target, Math.max(2, this._bufferAheadGoal()));
  this._scheduleMediaRequests(this._seekBufferGoal());
  return true;
};

NativeHlsProvider.prototype._ensureTsTransmuxer = function (contentType, codecs) {
  var self = this;
  if (contentType === 'audio' && this.tsAudioTransmuxer) return Promise.resolve();
  if (contentType !== 'audio' && this.tsVideoTransmuxer) return Promise.resolve();
  var started = performance.now();
  return createTsTransmuxerAdapter(contentType, codecs).then(function (adapter) {
    self.tsTransmuxers[contentType === 'audio' ? 'audio' : 'video'] = adapter;
    if (contentType === 'audio') self.tsAudioTransmuxer = adapter;
    else self.tsVideoTransmuxer = adapter;
    self.tsTransmuxer = self.tsVideoTransmuxer || self.tsAudioTransmuxer;
    self.tsTransmuxerProvider = adapter.provider;
    if (!self.tsTransmuxerLoadMs) self.tsTransmuxerLoadMs = Math.max(1, performance.now() - started);
    if (self.manifestCompatibilityWarnings.indexOf('hls-ts-transmuxed') === -1) self.manifestCompatibilityWarnings.push('hls-ts-transmuxed');
  });
};

NativeHlsProvider.prototype._transmuxTsSegment = function (track, seg, data, contentType, tsContext) {
  var adapter = contentType === 'audio' ? this.tsAudioTransmuxer : this.tsVideoTransmuxer;
  if (!adapter) return Promise.reject(new Error('hls-ts-transmuxer-unavailable'));
  var self = this;
  tsContext = tsContext || prepareHlsTsTransmuxContext(this, track, seg, data);
  return adapter.transmux(data, {
    activeVariant: this.activeVariant,
    contentType: contentType,
    demux: tsContext.demux,
    segment: seg,
    timeline: tsContext.timeline,
    track: track
  }).then(function (output) {
    self.transmuxedSegmentCount++;
    if (contentType === 'audio') self.transmuxedAudioSegmentCount++;
    else self.transmuxedVideoSegmentCount++;
    output = normalizeTransmuxOutput(output);
    self.hlsTsCompositionOffsetSampleCount = (self.hlsTsCompositionOffsetSampleCount || 0)
      + (output.compositionOffsetSampleCount || 0);
    self.hlsTsMaxCompositionOffsetMs = Math.max(
      self.hlsTsMaxCompositionOffsetMs || 0,
      output.maxCompositionOffsetMs || 0
    );
    return output;
  });
};

NativeHlsProvider.prototype._recoverQuota = function (track, data, seg, appendError, appendTransaction) {
  var self = this;
  var muxedAppendState = appendError && appendError._hlsMuxedTsAppendState;
  appendTransaction = appendTransaction
    || muxedAppendState && muxedAppendState.transaction
    || createHlsAppendTransaction(this, track, seg);
  var removeEnd = Math.max(0, (this.video.currentTime || 0) - 5);
  var transactionStart = seg && isFinite(seg.start) ? seg.start : (this.video.currentTime || 0);
  var transactionEnd = seg && isFinite(seg.end) ? seg.end : (this.video.currentTime || 0);
  var forwardWindowStart = (this.video.currentTime || 0) + 5;
  var removeStart = Math.max(forwardWindowStart, transactionEnd + 0.05);

  function transactionBuffers() {
    var buffers = [appendTransaction.primarySourceBuffer];
    if (appendTransaction.muxed && appendTransaction.audioSourceBuffer) {
      buffers.push(appendTransaction.audioSourceBuffer);
    } else if (self.audioSb && buffers.indexOf(self.audioSb) === -1) {
      buffers.push(self.audioSb);
    }
    return buffers.filter(Boolean);
  }

  function reconcileEviction(sourceBuffer, removedRange) {
    if (!removedRange) return;
    var isPrimary = sourceBuffer === appendTransaction.primarySourceBuffer;
    var kind = isPrimary ? appendTransaction.kind : 'audio';
    var primaryRep = kind === 'audio' ? (isPrimary ? track : self.activeAudio) : self;
    reconcileHlsSegmentLedgers(self, kind, removedRange, primaryRep, appendTransaction.segment, false);
  }

  function evictBehind() {
    assertHlsAppendTransactionCurrent(self, appendTransaction);
    var guard = hlsAppendTransactionGuard(self, appendTransaction);
    return Promise.all(transactionBuffers().map(function (sourceBuffer) {
      return removeBufferBefore(sourceBuffer, removeEnd, guard).then(function (removedRange) {
        reconcileEviction(sourceBuffer, removedRange);
      });
    })).then(function () {
      assertHlsAppendTransactionCurrent(self, appendTransaction);
    });
  }

  function evictForward() {
    assertHlsAppendTransactionCurrent(self, appendTransaction);
    var guard = hlsAppendTransactionGuard(self, appendTransaction);
    self.hlsQuotaForwardEvictionCount = (self.hlsQuotaForwardEvictionCount || 0) + 1;
    return Promise.all(transactionBuffers().map(function (sourceBuffer) {
      var removeBeforeTransaction = transactionStart > forwardWindowStart + 0.1
        ? removeBufferRange(sourceBuffer, forwardWindowStart, transactionStart - 0.05, guard)
        : Promise.resolve();
      return removeBeforeTransaction.then(function (removedRange) {
        reconcileEviction(sourceBuffer, removedRange);
        return removeBufferAfter(sourceBuffer, removeStart, guard);
      }).then(function (removedRange) {
        reconcileEviction(sourceBuffer, removedRange);
      });
    })).then(function () {
      assertHlsAppendTransactionCurrent(self, appendTransaction);
    });
  }

  function resumeMuxedOutputs(outputs, state) {
    state = state || {
      audioAppended: false,
      videoAppended: false,
      transaction: appendTransaction
    };
    if (
      state.audioAppended
      && !sourceBufferCoversSegment(appendTransaction.audioSourceBuffer, seg || {})
    ) state.audioAppended = false;
    if (
      state.videoAppended
      && !sourceBufferCoversSegment(appendTransaction.primarySourceBuffer, seg || {})
    ) state.videoAppended = false;
    if (!state.audioAppended) {
      self.hlsTsMuxedQuotaAudioResumeCount = (self.hlsTsMuxedQuotaAudioResumeCount || 0) + 1;
    }
    if (!state.videoAppended) {
      self.hlsTsMuxedQuotaVideoResumeCount = (self.hlsTsMuxedQuotaVideoResumeCount || 0) + 1;
    }
    return appendHlsMuxedTsOutputs(self, track, seg || {}, outputs, state, appendTransaction);
  }

  function retryAppend(state) {
    assertHlsAppendTransactionCurrent(self, appendTransaction);
    var container = seg && seg._hlsContainer ? seg._hlsContainer : detectHlsMediaContainer(data, seg);
    if (container === 'mpegts' && track.kind === 'video' && self.muxedTsAudio && self.audioSb) {
      self._muxedAudioTrack = self._muxedAudioTrack || { id: 'muxed-audio', kind: 'audio', sb: self.audioSb };
      self._muxedAudioTrack.sb = self.audioSb;
      self.hlsTsMuxedQuotaRetryCount = (self.hlsTsMuxedQuotaRetryCount || 0) + 1;
      if (state && state.outputs) return resumeMuxedOutputs(state.outputs, state);
      var sharedTsContext = prepareHlsTsTransmuxContext(self, track, seg || {}, data);
      self.hlsTsSharedDemuxCount = (self.hlsTsSharedDemuxCount || 0) + 1;
      return Promise.all([
        self._transmuxTsSegment(track, seg || {}, data, 'video', sharedTsContext),
        self._prepareDiscontinuityAppend(self._muxedAudioTrack, seg || {}).then(function () {
          return self._transmuxTsSegment(track, seg || {}, data, 'audio', sharedTsContext);
        })
      ]).then(function (outputs) {
        assertHlsAppendTransactionCurrent(self, appendTransaction);
        return resumeMuxedOutputs(outputs, null);
      });
    }
    if (container === 'mpegts' && track.kind === 'video') {
      return self._transmuxTsSegment(track, seg || {}, data, 'video').then(function (output) {
        return self._appendTransmuxedOutput(
          appendTransaction.primarySourceBuffer,
          output,
          track,
          seg || {},
          appendTransaction
        );
      });
    }
    if (container === 'mpegts' && track.kind === 'audio') {
      return self._transmuxTsSegment(track, seg || {}, data, 'audio').then(function (output) {
        return self._appendTransmuxedOutput(
          appendTransaction.primarySourceBuffer,
          output,
          track,
          seg || {},
          appendTransaction
        );
      });
    }
    return appendBuffer(
      appendTransaction.primarySourceBuffer,
      data,
      null,
      hlsFmp4TimestampOffset(self, track, seg || {}, data),
      hlsAppendTransactionGuard(self, appendTransaction)
    );
  }

  return evictBehind().then(function () {
    return retryAppend(muxedAppendState);
  }).catch(function (err) {
    if (!isQuotaExceeded(err)) throw err;
    muxedAppendState = err && err._hlsMuxedTsAppendState || muxedAppendState;
    return evictForward().then(function () {
      return retryAppend(muxedAppendState);
    });
  }).catch(function (err) {
    if (!isQuotaExceeded(err) || track.kind !== 'video') throw err;
    assertHlsAppendTransactionCurrent(self, appendTransaction);
    var lower = self._lowerVariant();
    if (!lower) throw err;
    self.hlsQuotaDownswitchCount = (self.hlsQuotaDownswitchCount || 0) + 1;
    self._switchVariant(lower, true, 'quota-recovery');
    throw abortError();
  });
};

NativeHlsProvider.prototype._handleAppendFailure = function (track, err) {
  this.appendFailures++;
  this.lastError = err && err.message ? err.message : 'hls-append-failed';
  var recoveryReason = track.kind === 'video' ? 'hls-video-append' : 'hls-audio-append';
  this.nativeRecoveryReasons = this.nativeRecoveryReasons || {};
  if (this._tryNativeRecovery && !this.nativeRecoveryReasons[recoveryReason]) {
    var recovery = this._tryNativeRecovery(recoveryReason);
    // Callers may ignore this, but returning the transaction gives lifecycle
    // owners and tests a deterministic completion boundary.
    recovery.catch(function () {});
    return recovery;
  }
  if (track.kind === 'video') {
    if (this.activeVariant) this.blacklisted[this.activeVariant.id] = true;
    var lower = this._lowerVariant();
    if (lower) {
      this._switchVariant(lower, true, 'append-recovery');
      return;
    }
    this._completeNativeRuntimeTerminal('hls-video-append-exhausted');
    return;
  }
  if (this.appendFailures >= 2) this._completeNativeRuntimeTerminal('hls-audio-append-failed');
  return Promise.resolve(false);
};

NativeHlsProvider.prototype._completeNativeRuntimeTerminal = function (reason) {
  this.lastError = reason || this.lastError || 'hls-runtime-exhausted';
  this.fatalError = this.lastError;
  this.nativeUnsupportedReason = this.lastError;
  if (this.engine && this.engine._completeNativeTerminalError) {
    this.engine._completeNativeTerminalError(nativeTerminalError(this, this.lastError));
  }
};

NativeHlsProvider.prototype._tryNativeRecovery = function (reason) {
  if (this.destroyed || this.nativeRecoveryInProgress || this.trackTransitionInFlight) return Promise.resolve(false);
  reason = reason || 'native-recovery';
  var recoveryEpoch = invalidateHlsAppendTransactions(this, reason);
  var transaction = createHlsRecoveryTransaction(this, recoveryEpoch, reason);
  var guard = hlsRecoveryTransactionGuard(this, transaction);
  this.nativeRecoveryInProgress = true;
  this.nativeRecoveryAttemptCount++;
  this.recoveryCount++;
  this.lastNativeRecoveryReason = reason;
  this.nativeRecoveryReasons = this.nativeRecoveryReasons || {};
  this.nativeRecoveryReasons[reason] = true;
  this.lastError = reason;
  if (this.engine && this.engine._telemetry) this.engine._telemetry.record('recovery', { lastError: reason });
  var self = this;
  var currentTime = this.video.currentTime || 0;
  var preserveLiveEdge = this.live && this.followLiveEdge !== false && this.liveWindow;
  if (preserveLiveEdge) {
    currentTime = Math.max(this.liveWindow.start, this.liveWindow.end - this._targetLiveLatency());
    assignInternalMediaTime(this, currentTime);
  }
  try { this._abortRequests(); } catch (e) {}
  guard();
  var chain = Promise.all([
    transaction.videoSourceBuffer ? resetSourceBuffer(transaction.videoSourceBuffer, currentTime, guard) : Promise.resolve(),
    transaction.audioSourceBuffer ? resetSourceBuffer(transaction.audioSourceBuffer, currentTime, guard) : Promise.resolve()
  ]).then(function (removedRanges) {
    guard();
    // If Chromium reports an empty SourceBuffer there is no physical range
    // to reconcile against. Treat that as a full ledger reset; otherwise
    // segments can remain logically "appended" forever while the scheduler
    // has zero playable bytes and therefore issues no refill requests.
    reconcileHlsSegmentLedgers(self, 'video', removedRanges[0], transaction.videoTrack, null, !removedRanges[0]);
    reconcileHlsSegmentLedgers(self, 'audio', removedRanges[1], transaction.audioTrack, null, !removedRanges[1]);
    markSegmentsForTime(transaction.videoTrack, currentTime, Math.max(2, self._bufferAheadGoal()));
    if (transaction.audioTrack) markSegmentsForTime(transaction.audioTrack, currentTime, Math.max(2, self._bufferAheadGoal()));
    var initChain = Promise.resolve();
    if (transaction.videoInitSegment && transaction.videoSourceBuffer) {
      initChain = initChain.then(function () {
        guard();
        return self._fetchRange(transaction.videoInitSegment.url, transaction.videoInitSegment.range, { phase: 'metadata' }).then(function (initData) {
          guard();
          var generationKey = hlsTrackInitialTimestampGenerationKey(self, transaction.videoTrack);
          return appendHlsInitBuffer(
            self,
            transaction.videoTrack,
            transaction.videoSourceBuffer,
            transaction.videoInitSegment,
            initData,
            generationKey,
            guard
          ).then(function () {
            guard();
            self._appendedVideoInitKey = hlsInitSegmentKey(transaction.videoInitSegment);
            self._appendedVideoInitGenerationKey = generationKey;
            self._sourceBufferVideoInitSegment = transaction.videoInitSegment;
          });
        });
      });
    }
    if (transaction.audioInitSegment && transaction.audioSourceBuffer) {
      initChain = initChain.then(function () {
        guard();
        return self._fetchRange(transaction.audioInitSegment.url, transaction.audioInitSegment.range, { phase: 'metadata' }).then(function (initData) {
          guard();
          var generationKey = hlsTrackInitialTimestampGenerationKey(self, transaction.audioTrack);
          return appendHlsInitBuffer(
            self,
            transaction.audioTrack,
            transaction.audioSourceBuffer,
            transaction.audioInitSegment,
            initData,
            generationKey,
            guard
          ).then(function () {
            guard();
            self._appendedAudioInitKey = hlsInitSegmentKey(transaction.audioInitSegment);
            self._appendedAudioInitGenerationKey = generationKey;
            self._sourceBufferAudioInitSegment = transaction.audioInitSegment;
          });
        });
      });
    }
    return initChain;
  }).then(function () {
    guard();
    self.nativeRecoverySuccessCount++;
    self.appendFailures = 0;
    if (preserveLiveEdge) self.followLiveEdge = true;
    if (reason === 'hls-stall') scheduleStallRecoveryVerification(self, 2, STALL_REBUILD_VERIFICATION_MS, true);
    else self.stallReports = 0;
    self.nativeRecoveryInProgress = false;
    self._tick(true);
    return true;
  }).catch(function (err) {
    self.nativeRecoveryInProgress = false;
    if (!hlsRecoveryTransactionIsCurrent(self, transaction) || err && err.name === 'AbortError') {
      if (!transaction.staleAbortRecorded) {
        transaction.staleAbortRecorded = true;
        self.hlsStaleRecoveryAbortCount = (self.hlsStaleRecoveryAbortCount || 0) + 1;
      }
      if (self.nativeRecoveryReasons) delete self.nativeRecoveryReasons[reason];
      return false;
    }
    self.lastError = err && err.message ? err.message : reason + '-failed';
    return false;
  });
  return chain;
};

NativeHlsProvider.prototype._recoverMediaRequest = function (err, track) {
  var reason = err && err.message ? err.message : 'hls-media-request-failed';
  var trackKind = track && track.kind === 'audio' ? 'audio' : 'video';
  this.mediaUrlRefreshCount++;
  this.recoveryCount++;
  this.lastError = reason;
  if (err && err.status) this.lastHttpStatus = err.status;
  var self = this;
  function refresh(retriedStale) {
    return self._refreshMediaPlaylist('media-error', trackKind).then(function (outcome) {
      var trackOutcome = outcome && outcome[trackKind];
      if (trackOutcome && trackOutcome.stale) {
        if (!retriedStale) return refresh(true);
        throw new Error('hls-' + trackKind + '-media-refresh-stale');
      }
      return outcome;
    });
  }
  return refresh(false);
};

NativeHlsProvider.prototype._fetchReloadPlaylist = function (url, track, useDeliveryDirectives, timeoutMs, signal) {
  var self = this;
  var requestUrl = useDeliveryDirectives ? hlsBlockingReloadUrl(url, track) : url;
  var requestOptions = timeoutMs || signal ? { timeoutMs: timeoutMs, signal: signal } : undefined;
  if (requestUrl === url) return this._fetchPlaylistText(url, requestOptions);
  this.blockingReloadRequestCount++;
  return this._fetchPlaylistText(requestUrl, requestOptions).then(function (text) {
    self.blockingReloadResponseCount++;
    return text;
  }).catch(function (err) {
    if (self.destroyed || (err && (err.name === 'AbortError' || err.name === 'TimeoutError'))) throw err;
    // A CDN can strip or reject delivery directives even when the origin
    // advertised them. Recover with an ordinary reload in the same cycle.
    self.blockingReloadFallbackCount++;
    return self._fetchPlaylistText(url, requestOptions);
  });
};

NativeHlsProvider.prototype._refreshAudioOnlyPlaylist = function (reason) {
  var self = this;
  var selectedAudio = this.activeAudio;
  if (!selectedAudio || !selectedAudio.url) return Promise.reject(new Error('hls-audio-only-refresh-unavailable'));
  var refreshKey = 'audio-only|' + selectedAudio.url;
  if (this.playlistRefreshPromise && this.playlistRefreshKey === refreshKey) return this.playlistRefreshPromise;
  var refreshGeneration = (this.playlistRefreshGeneration || 0) + 1;
  this.playlistRefreshGeneration = refreshGeneration;
  var beforeAudio = hlsDeliveryCursor(selectedAudio);
  var blockingRefresh = this.live && (reason === 'live' || reason === 'live-low-buffer');
  var refreshTimeoutMs = Math.max(1500, Math.min(10000, (selectedAudio.targetDuration || this.targetDuration || 2) * 2000));
  var refreshPromise = this._fetchReloadPlaylist(
    selectedAudio.url,
    selectedAudio,
    blockingRefresh,
    refreshTimeoutMs
  ).then(function (text) {
    if (
      self.destroyed
      || refreshGeneration !== self.playlistRefreshGeneration
      || selectedAudio !== self.activeAudio
    ) throw abortError();
    var prepared = parseHlsPlaylist(text, selectedAudio.url);
    return self._loadAudioPlaylist(text, selectedAudio.url, selectedAudio, prepared);
  }).then(function (audioOutcome) {
    if (
      self.destroyed
      || refreshGeneration !== self.playlistRefreshGeneration
      || selectedAudio !== self.activeAudio
    ) throw abortError();
    self.lastPlaylistRefreshAdvanced = !!(
      audioOutcome
      && (audioOutcome.advanced || hlsCursorAdvanced(beforeAudio, hlsDeliveryCursor(selectedAudio)))
    );
    self.lastAudioPlaylistRefreshAdvanced = self.lastPlaylistRefreshAdvanced;
    self.playlistManifestCommitGeneration = (self.playlistManifestCommitGeneration || 0) + 1;
    self.playlistManifestCommitCount = (self.playlistManifestCommitCount || 0) + 1;
    var reconcile = self._reconcileTrackLifecycle
      ? self._reconcileTrackLifecycle(self.trackTransitionGeneration || 0)
      : Promise.resolve();
    return reconcile.then(function () {
      if (self._tick) self._tick(true);
      return {
        applied: !!(audioOutcome && audioOutcome.applied),
        stale: !!(audioOutcome && audioOutcome.stale),
        partial: false,
        reason: reason || 'manual',
        video: null,
        audio: audioOutcome
      };
    });
  });
  var trackedPromise = refreshPromise.then(function (value) {
    if (self.playlistRefreshPromise === trackedPromise) {
      self.playlistRefreshPromise = null;
      self.playlistRefreshKey = '';
      self.playlistRefreshReasonInFlight = '';
    }
    return value;
  }, function (err) {
    if (self.playlistRefreshPromise === trackedPromise) {
      self.playlistRefreshPromise = null;
      self.playlistRefreshKey = '';
      self.playlistRefreshReasonInFlight = '';
    }
    throw err;
  });
  this.playlistRefreshKey = refreshKey;
  this.playlistRefreshReasonInFlight = reason || 'manual';
  this.playlistRefreshPromise = trackedPromise;
  return trackedPromise;
};

NativeHlsProvider.prototype._refreshMediaPlaylist = function (reason, recoveryTrackKind) {
  var self = this;
  if (this.audioOnly) return this._refreshAudioOnlyPlaylist(reason, recoveryTrackKind);
  if (!this.activeVariant || !this.activeVariant.url) return Promise.reject(new Error('hls-refresh-unavailable'));
  var refreshKey = this.activeVariant.url + '|' + (this.activeAudio && this.activeAudio.url ? this.activeAudio.url : '');
  if (this.playlistRefreshPromise && this.playlistRefreshKey === refreshKey) {
    // A refresh that began before a media failure cannot prove that it
    // contains replacement URLs for that failure. Let it settle, then issue
    // a causally newer media-error refresh. Concurrent media failures may
    // still share the same media-error refresh.
    if (reason === 'media-error' && this.playlistRefreshReasonInFlight !== 'media-error') {
      return this.playlistRefreshPromise.catch(function () {}).then(function () {
        return NativeHlsProvider.prototype._refreshMediaPlaylist.call(self, reason, recoveryTrackKind);
      });
    }
    return this.playlistRefreshPromise;
  }
  var refreshGeneration = (this.playlistRefreshGeneration || 0) + 1;
  this.playlistRefreshGeneration = refreshGeneration;
  var steeringTransaction = null;
  var owningTransition = this.trackTransitionInFlight;
  var transitionSignal = owningTransition && owningTransition.controller ? owningTransition.controller.signal : undefined;
  var refreshPromise = this._refreshContentSteering('refresh', transitionSignal).then(function () {
    steeringTransaction = self._applyContentSteeringToActiveVariant();
    var selectedVariant = self.activeVariant;
    var selectedAudio = self.activeAudio;
    var selectedTrackGeneration = self.trackTransitionGeneration || 0;
    var refreshSnapshot = captureHlsTrackTransitionState(self);
    refreshKey = selectedVariant.url + '|' + (selectedAudio && selectedAudio.url ? selectedAudio.url : '');
    self.playlistRefreshKey = refreshKey;
    var beforeVideo = hlsDeliveryCursor(self);
    var beforeAudio = hlsDeliveryCursor(selectedAudio);
    var blockingRefresh = self.live && (reason === 'live' || reason === 'live-low-buffer');
    var refreshTimeoutMs = Math.max(1500, Math.min(10000, (self.targetDuration || 2) * 2000));
    var videoPlaylist = self._fetchReloadPlaylist(selectedVariant.url, self, blockingRefresh, refreshTimeoutMs, transitionSignal);
    var audioPlaylist = selectedAudio && selectedAudio.url
      ? self._fetchReloadPlaylist(selectedAudio.url, selectedAudio, blockingRefresh, refreshTimeoutMs, transitionSignal)
      : Promise.resolve(null);
    var videoFetch = settleHlsPlaylistFetch(videoPlaylist, 'video', refreshTimeoutMs);
    var audioFetch = selectedAudio && selectedAudio.url
      ? settleHlsPlaylistFetch(audioPlaylist, 'audio', refreshTimeoutMs)
      : Promise.resolve(null);
    return Promise.all([videoFetch, audioFetch]).then(function (fetches) {
      if (
        refreshGeneration !== self.playlistRefreshGeneration
        || selectedVariant !== self.activeVariant
        || selectedAudio !== self.activeAudio
      ) {
        self.staleManifestResponseCount = (self.staleManifestResponseCount || 0) + (selectedAudio ? 2 : 1);
        return {
          stale: true,
          outcomes: [
            hlsTrackRefreshOutcome('video', false, true, false, false),
            selectedAudio ? hlsTrackRefreshOutcome('audio', false, true, false, false) : null
          ]
        };
      }
      var draftInfo = createHlsPlaylistRefreshDraft(self, selectedVariant, selectedAudio);
      var draft = draftInfo.provider;
      var preparedPlaylists = { video: null, audio: null };
      self.playlistManifestStageCount = (self.playlistManifestStageCount || 0) + 1;
      var stagedVideo = fetches[0] && fetches[0].failed
        ? Promise.resolve(fetches[0])
        : settleHlsPlaylistApplication('video', function () {
          preparedPlaylists.video = parseHlsPlaylist(fetches[0].text, selectedVariant.url);
          return draft._loadMediaPlaylist(
            fetches[0].text,
            selectedVariant.url,
            selectedVariant,
            cloneHlsRefreshValue(preparedPlaylists.video, [], [])
          );
        });
      var stagedAudio = !selectedAudio
        ? Promise.resolve(null)
        : fetches[1] && fetches[1].failed
          ? Promise.resolve(fetches[1])
          : settleHlsPlaylistApplication('audio', function () {
            preparedPlaylists.audio = parseHlsPlaylist(fetches[1].text, selectedAudio.url);
            return draft._loadAudioPlaylist(
              fetches[1].text,
              selectedAudio.url,
              draftInfo.audio,
              cloneHlsRefreshValue(preparedPlaylists.audio, [], [])
            );
          });
      return Promise.all([stagedVideo, stagedAudio]).then(function (outcomes) {
        return {
          draftInfo: draftInfo,
          fetches: fetches,
          preparedPlaylists: preparedPlaylists,
          outcomes: outcomes
        };
      });
    }).then(function (staged) {
      var videoOutcome = staged.outcomes[0] || hlsTrackRefreshOutcome('video', false, false, false, false);
      var audioOutcome = staged.outcomes[1];
      if (staged.stale) {
        return {
          applied: false,
          stale: true,
          partial: false,
          reason: reason || 'manual',
          video: videoOutcome,
          audio: audioOutcome
        };
      }
      var draft = staged.draftInfo.provider;
      var requiredAudio = !!(selectedAudio && selectedAudio.url);
      var anyEpochReset = !!(videoOutcome.epochReset || audioOutcome && audioOutcome.epochReset);
      var bothTracksReady = !!(
        videoOutcome.applied && !videoOutcome.stale && !videoOutcome.failed
        && (!requiredAudio || audioOutcome && audioOutcome.applied && !audioOutcome.stale && !audioOutcome.failed)
      );
      var alignedEpochTracks = !requiredAudio || hlsEpochTrackWindowsCompatible(draft, draft.activeAudio);
      if (anyEpochReset && requiredAudio && (!bothTracksReady || !alignedEpochTracks)) {
        var attemptedCursors = clonePlain(draft.playlistCursorByUrl || {});
        var attemptedCandidates = clonePlain(draft.playlistResetCandidateByUrl || {});
        var retainedCandidates = clonePlain(self.playlistResetCandidateByUrl || {});
        for (var candidateUrl in attemptedCandidates) {
          if (Object.prototype.hasOwnProperty.call(attemptedCandidates, candidateUrl)) {
            retainedCandidates[candidateUrl] = attemptedCandidates[candidateUrl];
          }
        }
        if (videoOutcome.epochReset && attemptedCursors[selectedVariant.url]) {
          retainedCandidates[selectedVariant.url] = { cursor: attemptedCursors[selectedVariant.url] };
        }
        if (audioOutcome && audioOutcome.epochReset && attemptedCursors[selectedAudio.url]) {
          retainedCandidates[selectedAudio.url] = { cursor: attemptedCursors[selectedAudio.url] };
        }
        self.playlistResetCandidateByUrl = retainedCandidates;
        self.playlistManifestDiscardCount = (self.playlistManifestDiscardCount || 0) + 1;
        self.playlistEpochHoldCount = (self.playlistEpochHoldCount || 0) + 1;
        self.lastPlaylistEpochHoldReason = !bothTracksReady
          ? 'required-track-not-ready'
          : 'required-track-timeline-mismatch';
        videoOutcome.applied = false;
        videoOutcome.stale = true;
        videoOutcome.advanced = false;
        videoOutcome.epochHeld = true;
        if (audioOutcome) {
          audioOutcome.applied = false;
          audioOutcome.stale = true;
          audioOutcome.advanced = false;
          audioOutcome.epochHeld = true;
        }
        self.lastPlaylistRefreshAdvanced = false;
        self.lastAudioPlaylistRefreshAdvanced = false;
        var heldOutcome = {
          applied: false,
          stale: true,
          partial: false,
          epochHeld: true,
          reason: reason || 'manual',
          video: videoOutcome,
          audio: audioOutcome
        };
        if (self.trackTransitionInFlight) {
          var heldError = new Error('hls-epoch-refresh-held');
          heldError.hlsEpochHeldOutcome = heldOutcome;
          throw heldError;
        }
        return heldOutcome;
      }
      var requiredAudioFailed = !!(audioOutcome && audioOutcome.failed && (
        reason === 'variant-switch'
        || reason === 'audio-switch'
        || (reason === 'media-error' && recoveryTrackKind === 'audio')
      ));
      if (videoOutcome.failed || requiredAudioFailed) {
        throw (videoOutcome.failed ? videoOutcome.error : audioOutcome.error);
      }
      self.playlistManifestCommitInProgress = true;
      var committedVideo = settleHlsPlaylistApplication('video', function () {
        return self._loadMediaPlaylist(
          staged.fetches[0].text,
          selectedVariant.url,
          selectedVariant,
          staged.preparedPlaylists.video
        );
      });
      var committedAudio = !selectedAudio || staged.fetches[1] && staged.fetches[1].failed
        ? Promise.resolve(audioOutcome)
        : settleHlsPlaylistApplication('audio', function () {
          return self._loadAudioPlaylist(
            staged.fetches[1].text,
            selectedAudio.url,
            selectedAudio,
            staged.preparedPlaylists.audio
          );
        });
      return Promise.all([committedVideo, committedAudio]).then(function (committedOutcomes) {
        videoOutcome = committedOutcomes[0] || videoOutcome;
        audioOutcome = committedOutcomes[1];
        var committedRequiredAudioFailed = !!(audioOutcome && audioOutcome.failed && (
          reason === 'variant-switch'
          || reason === 'audio-switch'
          || (reason === 'media-error' && recoveryTrackKind === 'audio')
        ));
        if (videoOutcome.failed || committedRequiredAudioFailed) {
          restoreHlsTrackTransitionState(self, refreshSnapshot);
          throw (videoOutcome.failed ? videoOutcome.error : audioOutcome.error);
        }
        self.lastPlaylistEpochHoldReason = '';
        self.lastPlaylistRefreshAdvanced = videoOutcome.advanced || hlsCursorAdvanced(beforeVideo, hlsDeliveryCursor(self));
        self.lastAudioPlaylistRefreshAdvanced = !!(audioOutcome && (audioOutcome.advanced || hlsCursorAdvanced(beforeAudio, hlsDeliveryCursor(selectedAudio))));
        var outcome = {
          applied: !!(videoOutcome.applied || audioOutcome && audioOutcome.applied),
          stale: !!(videoOutcome.stale || audioOutcome && audioOutcome.stale),
          partial: !!(audioOutcome && audioOutcome.failed),
          reason: reason || 'manual',
          video: videoOutcome,
          audio: audioOutcome
        };
        var reconcile = self._reconcileTrackLifecycle
          ? self._reconcileTrackLifecycle(selectedTrackGeneration)
          : Promise.resolve();
        return reconcile.then(function () {
          self.playlistManifestCommitGeneration = (self.playlistManifestCommitGeneration || 0) + 1;
          self.playlistManifestCommitCount = (self.playlistManifestCommitCount || 0) + 1;
          self.playlistManifestCommitInProgress = false;
          if (self._tick) self._tick(true);
          if (steeringTransaction && self._isTrackTransitionCurrent(steeringTransaction)) {
            self._finishTrackTransition(steeringTransaction, true);
            self.contentSteeringSwitchCount++;
            self.engine._player.emit('variantchanged');
          }
          return outcome;
        }, function (err) {
          self.playlistManifestCommitInProgress = false;
          throw err;
        });
      });
    });
  });
  refreshPromise = refreshPromise.catch(function (err) {
    self.playlistManifestCommitInProgress = false;
    if (!steeringTransaction || !self._ownsTrackTransition(steeringTransaction)) throw err;
    return self._rollbackTrackTransition(steeringTransaction).then(function () {
      self._finishTrackTransition(steeringTransaction, false);
      if (err && err.hlsEpochHeldOutcome) return err.hlsEpochHeldOutcome;
      throw err;
    }, function (rollbackErr) {
      self._finishTrackTransition(steeringTransaction, false);
      throw rollbackErr;
    });
  });
  var trackedPromise = refreshPromise.then(function (value) {
    if (self.playlistRefreshPromise === trackedPromise) {
      self.playlistRefreshPromise = null;
      self.playlistRefreshKey = '';
      self.playlistRefreshReasonInFlight = '';
    }
    return value;
  }, function (err) {
    if (self.playlistRefreshPromise === trackedPromise) {
      self.playlistRefreshPromise = null;
      self.playlistRefreshKey = '';
      self.playlistRefreshReasonInFlight = '';
    }
    throw err;
  });
  this.playlistRefreshKey = refreshKey;
  this.playlistRefreshReasonInFlight = reason || 'manual';
  this.playlistRefreshPromise = trackedPromise;
  return trackedPromise;
};

NativeHlsProvider.prototype._maybeRefreshLiveLowBuffer = function (ahead) {
  // The scheduled refresh owns manifest updates until startup buffering is ready.
  // Refreshing here during the initial tick can immediately consume TTL=0 content
  // steering responses and replace the selected startup pathway before it is used.
  if (
    !this.startupBufferComplete
    || !this.live
    || !this.liveWindow
    || this.destroyed
    || this.liveRefreshInFlight
    || this.playlistRefreshPromise
  ) return;
  // Readiness and the append callback can schedule adjacent ticks. Give the
  // newly playable startup range one normal Playlist interval before a
  // low-buffer refresh is allowed to replace its window or steering path.
  var now = performance.now();
  if (
    this.startupBufferReadyAt
    && now - this.startupBufferReadyAt < Math.max(250, this._playlistRefreshDelay())
  ) return;
  var currentTime = this.video.currentTime || 0;
  var nearEdge = this.liveWindow.end - currentTime <= Math.max(MIN_BUFFER_AHEAD, this._targetLiveLatency() + 2);
  if (!nearEdge || ahead >= MIN_BUFFER_AHEAD) return;
  var targetInterval = Math.max(500, (this.targetDuration || 2) * 1000);
  var minInterval = this.lowLatencyPlaylist && this.serverControl && this.serverControl.canBlockReload
    ? 0
    : (this.lastPlaylistRefreshAdvanced ? targetInterval : targetInterval / 2);
  if (this.lastLiveRefreshStartedAt && now - this.lastLiveRefreshStartedAt < minInterval) return;
  this.liveRefreshInFlight = true;
  this.lastLiveRefreshStartedAt = now;
  this.liveLowBufferRefreshCount++;
  var self = this;
  this._refreshMediaPlaylist('live-low-buffer').then(function (outcome) {
    self._evictExpiredLiveSegmentState();
    self.playlistRefreshFailed = !!(outcome && outcome.partial);
    if (outcome && outcome.partial && outcome.audio && outcome.audio.error) {
      self.lastError = outcome.audio.error.message || 'hls-audio-playlist-refresh-failed';
    }
    self.liveRefreshInFlight = false;
    self._tick(true);
  }).catch(function (err) {
    self.liveRefreshInFlight = false;
    self.lastError = err && err.message ? err.message : 'hls-live-low-buffer-refresh-failed';
    self.playlistRefreshFailed = true;
  });
};

NativeHlsProvider.prototype._schedulePlaylistRefresh = function () {
  var self = this;
  if (this.destroyed || !this.live) return;
  clearTimeout(this.playlistRefreshTimer);
  this.playlistRefreshTimer = setTimeout(function () {
    if (self.destroyed) return;
    // Do not replace playlist state while the startup fragment transaction is
    // actively fetching or appending. Once that work drains, however, the
    // current playlist may genuinely be unable to satisfy readiness (for
    // example when EXTINF is longer than the decoded A/V timeline). Allow a
    // refresh then so newly published media can complete startup instead of
    // waiting for the startup-stall recovery deadline.
    if (!self.startupBufferComplete && hlsStartupMediaWorkInFlight(self)) {
      self.playlistRefreshTimer = setTimeout(function () {
        self._schedulePlaylistRefresh();
      }, 100);
      return;
    }
    if (self.liveRefreshInFlight) {
      clearTimeout(self.playlistRefreshTimer);
      self.playlistRefreshTimer = setTimeout(function () {
        self._schedulePlaylistRefresh();
      }, 100);
      return;
    }
    self.liveRefreshInFlight = true;
    self.lastLiveRefreshStartedAt = performance.now();
    self._refreshMediaPlaylist('live').then(function (outcome) {
      self._evictExpiredLiveSegmentState();
      self.playlistRefreshFailed = !!(outcome && outcome.partial);
      if (outcome && outcome.partial && outcome.audio && outcome.audio.error) {
        self.lastError = outcome.audio.error.message || 'hls-audio-playlist-refresh-failed';
      }
      self.liveRefreshInFlight = false;
      self._tick(true);
      self._schedulePlaylistRefresh();
    }).catch(function (err) {
      self.lastError = err && err.message ? err.message : 'hls-live-refresh-failed';
      self.playlistRefreshFailed = true;
      self.liveRefreshInFlight = false;
      self._schedulePlaylistRefresh();
    });
  }, this._playlistRefreshDelay());
};

NativeHlsProvider.prototype._playlistRefreshDelay = function () {
  var targetMs = Math.max(500, (this.targetDuration || 2) * 1000);
  if (this.lowLatencyPlaylist && this.serverControl && this.serverControl.canBlockReload) {
    // A successful blocking response already contains the requested future
    // part, so immediately issue the next blocking request. If a server
    // ignored the directive and returned an unchanged Playlist, honor the
    // standard half-Target-Duration retry floor.
    return this.lastPlaylistRefreshAdvanced ? 0 : Math.max(500, targetMs / 2);
  }
  if (!this.lastPlaylistRefreshAdvanced) return Math.max(500, targetMs / 2);
  // RFC 8216 section 6.3.4 measures the next reload from the beginning of
  // the last request: wait at least one Target Duration after an advancing
  // response. EXTINF is commonly shorter than the rounded Target Duration
  // and must not be used as the reload interval.
  return targetMs;
};

function hlsStartupMediaWorkInFlight(provider) {
  if (!provider) return false;
  if (countKeys(provider.activeRanges) > 0) return true;
  var videoTrack = provider._videoTrack;
  var audioTrack = provider.activeAudio;
  return !!(
    provider._appending
    || videoTrack && (videoTrack._appending || videoTrack._appendOwner)
    || audioTrack && (audioTrack._appending || audioTrack._appendOwner)
    || provider.sb && provider.sb.updating
    || provider.audioSb && provider.audioSb.updating
  );
}

NativeHlsProvider.prototype._evictExpiredLiveSegmentState = function () {
  if (!this.liveWindow) return;
  for (var i = 0; i < this.segments.length; i++) {
    if (this.segments[i].end < this.liveWindow.start - 0.1) {
      this.segments[i].state = 'expired';
      this.segments[i].appended = false;
    }
  }
  if (this.activeAudio && this.activeAudio.segments) {
    for (var j = 0; j < this.activeAudio.segments.length; j++) {
      if (this.activeAudio.segments[j].end < this.liveWindow.start - 0.1) {
        this.activeAudio.segments[j].state = 'expired';
        this.activeAudio.segments[j].appended = false;
      }
    }
  }
};

NativeHlsProvider.prototype._trim = function () {
  if (!this.sb && !this.audioSb) return;
  if (this.sb) trimBuffer(this.sb, Math.max(0, (this.video.currentTime || 0) - this._bufferBehindGoal()));
  if (this.audioSb) trimBuffer(this.audioSb, Math.max(0, (this.video.currentTime || 0) - this._bufferBehindGoal()));
};

NativeHlsProvider.prototype._checkBufferMilestones = function () {
  var goal = this.seekBufferPending ? this._seekBufferGoal() : this._startupBufferGoal();
  // Encoded segment boundaries commonly land a few microseconds before their
  // declared EXTINF duration. Treat a 50ms margin as satisfying the goal so
  // startup does not remain pinned to the first live segment forever.
  var readinessTarget = startupReadinessTarget(this);
  var bufferedAhead = getBufferAheadAt(this.video, readinessTarget, 0.5);
  var ready = bufferedAhead > 0 && bufferedAhead + 0.05 >= startupBufferRequirement(this, goal);
  if (ready && !this.startupBufferComplete) {
    markStartupBufferReady(this);
  }
  if (ready && this.seekBufferPending) {
    completeSeekBuffer(this, this.activeSeekGeneration, false);
  }
};

NativeHlsProvider.prototype._abortRequests = function () {
  var cancelled = this.controllers.length + countKeys(this.activeRanges)
    + (this._videoTrack && (this._videoTrack._appendOwner || this._videoTrack._appending) ? 1 : 0);
  resetActiveSegmentRequests(this);
  if (this._videoTrack) resetActiveSegmentRequests(this._videoTrack);
  if (this.activeAudio) resetActiveSegmentRequests(this.activeAudio);
  this.activeRanges = {};
  this._appending = false;
  for (var i = 0; i < this.controllers.length; i++) {
    try { this.controllers[i].abort(); } catch (e) {}
  }
  this.controllers = [];
  return cancelled;
};

NativeHlsProvider.prototype._handleFatal = function (err) {
  if (this.destroyed) return;
  this.lastError = err && err.message ? err.message : 'hls-media-error';
  if (err && err.status) this.lastHttpStatus = err.status;
  this._completeNativeRuntimeTerminal(this.lastError);
};

NativeHlsProvider.prototype._bufferAheadGoal = function () {
  var cfg = this.engine._player.config.streaming || {};
  var goal = Math.max(1, cfg.bufferingGoal || BUFFER_AHEAD);
  if (this.live && this.lowLatencyPlaylist) return goal === BUFFER_AHEAD ? LOW_LATENCY_BUFFER_AHEAD : goal;
  return this.live ? Math.max(goal, LIVE_BUFFER_AHEAD) : goal;
};

NativeHlsProvider.prototype._startupBufferGoal = function () {
  var cfg = this.engine._player.config.streaming || {};
  var goal = Math.max(1, cfg.startupBufferGoal || STARTUP_BUFFER_GOAL);
  return this.live && this.lowLatencyPlaylist && goal === STARTUP_BUFFER_GOAL ? 1 : goal;
};

NativeHlsProvider.prototype._seekBufferGoal = function () {
  var cfg = this.engine._player.config.streaming || {};
  return Math.max(1, cfg.seekBufferGoal || STARTUP_BUFFER_GOAL);
};

NativeHlsProvider.prototype._maxConcurrentMediaRequests = function () {
  var cfg = this.engine._player.config.streaming || {};
  return Math.max(1, cfg.maxConcurrentRequests || MAX_CONCURRENT_MEDIA_REQUESTS);
};

NativeHlsProvider.prototype._bufferBehindGoal = function () {
  var cfg = this.engine._player.config.streaming || {};
  var goal = Math.max(0, cfg.bufferBehind == null ? BUFFER_BEHIND : cfg.bufferBehind);
  return this.live && goal === BUFFER_BEHIND ? LIVE_BUFFER_BEHIND : goal;
};

NativeHlsProvider.prototype._targetLiveLatency = function () {
  var advertised = this.serverControl && Number(
    this.lowLatencyPlaylist ? this.serverControl.partHoldBack : this.serverControl.holdBack
  );
  if (isFinite(advertised) && advertised > 0) return advertised;
  var partTarget = Number(this.partTargetDuration) || 0;
  if (this.lowLatencyPlaylist && partTarget > 0) return partTarget * 3;
  var targetDuration = Number(this.targetDuration) || 0;
  // Without an advertised HOLD-BACK or low-latency parts, regular HLS
  // requires enough published media to survive playlist publication and
  // network jitter. RFC 8216 section 6.3.3 recommends staying at least three
  // Target Durations behind the Playlist end because closer joins can stall.
  // Explicit server guidance and LL-HLS part guidance above remain fresher.
  return targetDuration > 0
    ? Math.max(targetDuration * 3, LIVE_TARGET_LATENCY)
    : LIVE_TARGET_LATENCY;
};

NativeHlsProvider.prototype._defaultLiveStartTime = function () {
  if (!this.liveWindow) return this.video.currentTime || 0;
  return Math.max(this.liveWindow.start, this.liveWindow.end - this._targetLiveLatency());
};

NativeHlsProvider.prototype._updateLivePositionStats = function () {
  if (!this.live || !this.liveWindow) {
    this.liveLatency = 0;
    this.atLiveEdge = false;
    return;
  }
  this.liveLatency = Math.max(0, this.liveWindow.end - (this.video.currentTime || 0));
  this.atLiveEdge = this.liveLatency <= this._targetLiveLatency() + 1;
  applyLivePlaybackRatePolicy(this);
};

NativeHlsProvider.prototype.getLiveRange = function () {
  return this.live && this.liveWindow ? { start: this.liveWindow.start, end: this.liveWindow.end } : null;
};

NativeHlsProvider.prototype.seekRange = function () {
  var liveRange = this.getLiveRange();
  if (liveRange) return liveRange;
  if (isFinite(this.duration) && this.duration > 0) return { start: 0, end: this.duration };
  return mediaSeekRange(this.video);
};

NativeHlsProvider.prototype.seekToLiveEdge = function () {
  if (!this.liveWindow) return;
  this.commitSeek(Math.max(this.liveWindow.start, this.liveWindow.end - this._targetLiveLatency()));
};

NativeHlsProvider.prototype._clampSeekTarget = function (targetTime) {
  var requested = isFinite(Number(targetTime)) ? Number(targetTime) : (this.video.currentTime || 0);
  var target = requested;
  if (this.live && this.liveWindow) target = clamp(target, this.liveWindow.start, this.liveWindow.end);
  if (this.live && this.liveWindow && requested > this.liveWindow.start + 0.001 && requested <= this.liveWindow.end && this.segments && this.segments.length) {
    target = hlsSeekTargetInsideSegment(this, target);
  }
  return target;
};

NativeHlsProvider.prototype.beginSeek = function (targetTime) {
  var target = this._clampSeekTarget(targetTime);
  return beginSeekOperation(this, target).target;
};

NativeHlsProvider.prototype.commitSeek = function (targetTime) {
  var target = this._clampSeekTarget(targetTime);
  if (!seekOperationMatches(this, target)) this.beginSeek(target);
  var generation = this.activeSeekGeneration;
  this.seekCount++;
  try { this.video.currentTime = target; } catch (e) {}
  this._onSeek(target, generation);
  return target;
};

NativeHlsProvider.prototype.cancelSeek = function () {
  this.seekCancelCount++;
  cancelSeekOperation(this);
};

NativeHlsProvider.prototype.endSeek = function (generation) {
  return finishSeekInteraction(this, generation);
};

NativeHlsProvider.prototype._completeSeekBuffer = function (generation, buffered) {
  return completeSeekBuffer(this, generation, buffered);
};

NativeHlsProvider.prototype.seekDuringRecovery = function (targetTime) {
  this.commitSeek(targetTime);
};

NativeHlsProvider.prototype._onSeek = function (targetTime, generation) {
  if (this.destroyed) return;
  var target = this._clampSeekTarget(targetTime == null ? this.video.currentTime : targetTime);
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
  invalidateHlsAppendTransactions(this, 'seek');
  // A seek may arrive immediately after the first frame while an automatic
  // rendition switch is fetching its playlist/init segment. Let that
  // metadata transition finish; the post-switch scheduler will use
  // lastSeekTarget and request only the sought media.
  var cancelled = this.variantSwitchInFlight ? 0 : this._abortRequests();
  if (cancelled > 0) this.seekAbortCount += cancelled;
  prepareVodStreamRefill(this);
  prepareSegmentsForRefill(this, this.sb || this.video, target, Math.max(2, this._seekBufferGoal()));
  if (this.activeAudio) prepareSegmentsForRefill(this.activeAudio, this.audioSb || this.video, target, Math.max(2, this._seekBufferGoal()));
  this._tick(true);
};

NativeHlsProvider.prototype._jumpSmallGap = function () {
  var gap = nextBufferedGap(this.video);
  if (!gap || gap.size <= 0 || gap.size > MAX_GAP_JUMP) return false;
  try {
    assignInternalMediaTime(this, gap.start + 0.01);
    this.gapJumpCount++;
    this.lastGapSize = gap.size;
    this.lastError = 'gap-jump';
    if (this.engine && this.engine._telemetry) this.engine._telemetry.record('gap-jump', { lastGapSize: gap.size });
    this._tick(true);
    return true;
  } catch (e) {
    return false;
  }
};

NativeHlsProvider.prototype._jumpManifestGap = function () {
  return jumpDeclaredManifestGap(this, 'hls');
};

// Every provider implements the same server-recovery hook. The networking
// layer resumes the held request first; this hook repairs provider-local
// scheduler state so failed segments are eligible again without replacing
// the MediaSource or losing the viewer's position.
NativeHlsProvider.prototype.resumeAfterServerRecovery = function () {
  if (this.destroyed || !this.engine || this.engine.destroyed) return false;
  var currentTime = Math.max(
    Number(this.video.currentTime) || 0,
    Number(this.engine.lastGoodTime) || 0
  );
  this.recoveryCount++;
  this.lastError = 'server-recovery';
  this.nativeRecoveryReasons = this.nativeRecoveryReasons || {};
  delete this.nativeRecoveryReasons['hls-stall'];
  prepareVodStreamRefill(this);
  markSegmentsForTime(this, currentTime, Math.max(2, this._bufferAheadGoal()));
  if (this.activeAudio) {
    markSegmentsForTime(this.activeAudio, currentTime, Math.max(2, this._bufferAheadGoal()));
  }
  this._tick(true);
  if (this.live && this._refreshMediaPlaylist) {
    this._refreshMediaPlaylist('server-recovery').then(function () {}).catch(function () {});
  }
  return true;
};
NativeHlsProvider.prototype.reportStall = function (options) {
  var confirmedNoProgress = !!(options && options.confirmedNoProgress);
  if (
    this.stallRecoveryStage > 0
    && this.stallRecoveryVerificationAt
    && performance.now() < this.stallRecoveryVerificationAt
  ) return;
  if (this._jumpManifestGap && this._jumpManifestGap()) return;
  var reopeningEndedVod = prepareVodStreamRefill(this);
  this._tick(true);
  // A decoder/timestamp deadlock can leave a nominally healthy buffered
  // range around currentTime while the playback clock never advances. Only
  // the engine's elapsed no-progress watchdog may override this cheap guard;
  // ordinary transient `waiting` events remain non-destructive.
  if (getBufferAhead(this.video) >= 0.5 && !confirmedNoProgress) return;
  if (this._jumpSmallGap()) return;
  this.stallReports++;
  this.lastError = 'stall';
  if (this.engine && this.engine._telemetry) this.engine._telemetry.record('recovery', { lastError: 'stall' });
  if (this.stallRecoveryStage === 0) {
    this.stallRecoveryStage = 1;
    if (reopeningEndedVod) {
      prepareSegmentsForRefill(this, this.sb || this.video, this.video.currentTime || 0, Math.max(2, this._bufferAheadGoal()));
      if (this.activeAudio) prepareSegmentsForRefill(this.activeAudio, this.audioSb || this.video, this.video.currentTime || 0, Math.max(2, this._bufferAheadGoal()));
    } else {
      markSegmentsForTime(this, this.video.currentTime || 0, Math.max(2, this._bufferAheadGoal()));
      if (this.activeAudio) markSegmentsForTime(this.activeAudio, this.video.currentTime || 0, Math.max(2, this._bufferAheadGoal()));
    }
    this._tick(true);
    if (confirmedNoProgress) scheduleStallRecoveryVerification(this, 1, STALL_REFILL_VERIFICATION_MS, true);
    return;
  }
  if (this.stallRecoveryStage === 1 && (this.activeVariant || this.audioOnly)) {
    this.nativeRecoveryReasons = this.nativeRecoveryReasons || {};
    if (this._tryNativeRecovery && !this.nativeRecoveryReasons['hls-stall']) {
      this.stallRecoveryStage = 2;
      var self = this;
      this._tryNativeRecovery('hls-stall').then(function (recovered) {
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
    this._completeNativeRuntimeTerminal('hls-stall-exhausted');
  }
};

NativeHlsProvider.prototype._fetchRange = function (url, range, opts) {
  var self = this;
  opts = opts || {};
  var retry = effectiveRetryParameters(this);
  var attempts = opts.attempts || retry.maxAttempts;
  var attempt = opts.attempt || 1;
  var controller = new AbortController();
  this.controllers.push(controller);
  var headers = {};
  if (range) headers.Range = 'bytes=' + range.start + '-' + range.end;
  if (opts.revalidate) headers['Cache-Control'] = 'no-cache';
  return nativeNetworkRequest(this.engine, NativeNetworkingEngine.RequestType.SEGMENT, {
    uris: [url],
    method: 'GET',
    headers: headers
  }, {
    signal: controller.signal,
    // Let the media provider own bounded transient retries. The shared
    // outage coordinator takes over only when those attempts are exhausted,
    // so a single CDN/proxy response cannot freeze every in-flight track.
    disableNetworkHold: !opts.forceNetworkHold && attempt < attempts,
    forceNetworkHold: opts.forceNetworkHold || attempt >= attempts
  }).then(function (resp) {
    removeItem(self.controllers, controller);
    var swInfo = readServiceWorkerSource(resp);
    self._recordServiceWorkerFetch(swInfo, 'segment');
    if (resp.status === 401 || resp.status === 403 || resp.status === 404 || resp.status === 410 || resp.status === 416 || resp.status >= 500) {
      self.lastHttpStatus = resp.status;
      if (swInfo.offline) self._recordOfflineHttpError(resp.status);
      throw rangeHttpError(resp.status);
    }
    if (!networkResponseOk(resp) && resp.status !== 206) {
      self.lastHttpStatus = resp.status;
      if (swInfo.offline) self._recordOfflineHttpError(resp.status);
      throw rangeHttpError(resp.status);
    }
    if (opts.onTiming) {
      opts.onTiming({
        byteLength: resp.data ? resp.data.byteLength : 0,
        timeMs: resp.timeMs,
        timeToFirstByteMs: resp.timeToFirstByteMs,
        downloadTimeMs: resp.downloadTimeMs
      });
    }
    return resp.data;
  }).catch(function (err) {
    removeItem(self.controllers, controller);
    if (err.name === 'AbortError') throw abortError();
    if (attempt < attempts && isTransientRequestError(err)) {
      self.recoveryCount++;
      self.mediaFetchRetryCount++;
      self.lastError = err && err.message ? err.message : 'hls-range-retry';
      return wait(retryDelay(retry, attempt)).then(function () {
        return self._fetchRange(url, range, {
          phase: opts.phase,
          onTiming: opts.onTiming,
          revalidate: opts.revalidate,
          attempts: attempts,
          attempt: attempt + 1
        });
      });
    }
    self.lastError = err && err.message ? err.message : 'hls-range-error';
    throw err;
  });
};

NativeHlsProvider.prototype._fetchPlaylistText = function (url, requestOptions) {
  var self = this;
  return fetchText(this.engine, url, function (swInfo) {
    self._recordServiceWorkerFetch(swInfo, 'manifest');
  }, requestOptions).catch(function (err) {
    if (err && /^manifest-http-/.test(err.message || '') && self.engine && self.engine._offlinePlayback) {
      self.lastOfflineError = 'offline-' + err.message;
      self.engine._recordOfflineError(new Error(self.lastOfflineError));
    }
    throw err;
  });
};

NativeHlsProvider.prototype._refreshContentSteering = function (reason, signal) {
  var uri = this.contentSteeringReloadUri || this.contentSteeringUri;
  if (!uri) return Promise.resolve(false);
  var now = performance.now();
  if (reason !== 'initial' && this.contentSteeringExpiresAt && now < this.contentSteeringExpiresAt) return Promise.resolve(false);
  var self = this;
  this.contentSteeringRequestCount++;
  return nativeNetworkRequest(this.engine, NativeNetworkingEngine.RequestType.MANIFEST, {
    uris: [uri],
    method: 'GET',
    headers: {}
  }, signal ? { signal: signal } : undefined).then(function (resp) {
    if (resp.status === 401 || resp.status === 403 || resp.status === 404 || resp.status === 410 || resp.status >= 500 || !networkResponseOk(resp)) {
      throw new Error('content-steering-http-' + resp.status);
    }
    var data = JSON.parse(arrayBufferToString(resp.data));
    var priority = Array.isArray(data['PATHWAY-PRIORITY']) ? data['PATHWAY-PRIORITY'].map(String) : [];
    var ttl = Number(data.TTL);
    var reloadUri = data['RELOAD-URI'] ? resolveUrl(String(data['RELOAD-URI']), uri) : '';
    self.contentSteeringPriority = priority;
    self.contentSteeringTtl = isFinite(ttl) && ttl > 0 ? ttl : 0;
    self.contentSteeringExpiresAt = self.contentSteeringTtl ? performance.now() + self.contentSteeringTtl * 1000 : 0;
    self.contentSteeringReloadUri = reloadUri || self.contentSteeringReloadUri;
    self.lastContentSteeringError = '';
    self._chooseContentSteeringPathway(priority);
    return true;
  }).catch(function (err) {
    if (err && err.name === 'AbortError') throw err;
    self.lastContentSteeringError = err && err.message ? err.message : 'content-steering-failed';
    return false;
  });
};

NativeHlsProvider.prototype._chooseContentSteeringPathway = function (priority) {
  priority = priority || this.contentSteeringPriority || [];
  for (var i = 0; i < priority.length; i++) {
    if (this.variants.some(function (variant) { return variant.pathwayId === priority[i] && capabilityAllowed(this, variant) && !variantRestricted(this, variant); }, this)) {
      this.contentSteeringPathwayId = priority[i];
      return;
    }
  }
};

NativeHlsProvider.prototype._recordServiceWorkerFetch = function (swInfo, phase) {
  if (!swInfo) return;
  if (swInfo.source) this.lastServiceWorkerSource = swInfo.source;
  if (phase === 'segment') {
    if (swInfo.cached) this.segmentCacheHitCount++;
    if (swInfo.offline && !swInfo.cached) {
      this.segmentCacheMissCount++;
      this.lastOfflineError = 'offline-cache-miss';
    }
  }
  if (swInfo.cached || swInfo.offline || swInfo.source) {
    this.engine._recordOfflineSource(swInfo.source, swInfo.offline, swInfo.cached);
    if (phase === 'manifest') this.engine._recordManifestSource(swInfo);
  }
};

NativeHlsProvider.prototype._recordOfflineHttpError = function (status) {
  this.lastOfflineError = 'offline-segment-http-' + status;
  if (this.engine) this.engine._recordOfflineError(new Error(this.lastOfflineError));
};

NativeHlsProvider.prototype._probeCapabilities = function (reps) {
  var self = this;
  reps = reps || [];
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

NativeHlsProvider.prototype._isCapabilityAllowed = function (rep) {
  if (!rep || !rep.mimeType || !rep.codecs || !MediaSource.isTypeSupported(mime(rep))) return false;
  var cap = rep.capability || defaultCapability(rep);
  rep.capability = cap;
  return cap.supported !== false && cap.smooth !== false;
};

NativeHlsProvider.prototype._recordBandwidthSample = function (byteLength, elapsedMs, timeToFirstByteMs) {
  AbrController.recordBandwidthSample(this, byteLength, elapsedMs, timeToFirstByteMs);
};

NativeHlsProvider.prototype._candidateVariants = function () {
  var filtered = this.variants.filter(function (variant) {
    return !this.blacklisted[variant.id] && variantSelectable(this, variant);
  }, this);
  filtered = filterVariantsForContentSteering(this, filtered);
  if (filtered.length) return filtered;
  return filterVariantsForContentSteering(this, this.variants.filter(function (variant) { return !this.blacklisted[variant.id] && capabilityAllowed(this, variant); }, this));
};

NativeHlsProvider.prototype._filterVariantsForContentSteering = function (variants) {
  return filterVariantsForContentSteering(this, variants);
};

NativeHlsProvider.prototype._applyContentSteeringToActiveVariant = function () {
  if (!this.activeVariant || this.manualTrackId || !this.contentSteeringPathwayId || this.trackTransitionInFlight) return null;
  if (this.activeVariant.pathwayId === this.contentSteeringPathwayId) return null;
  var next = this._chooseForBudget(this._candidateVariants(), 0.8);
  if (!next || next === this.activeVariant || next.pathwayId !== this.contentSteeringPathwayId) return null;
  var transaction = this._beginTrackTransition('content-steering');
  if (!transaction) return null;
  this.activeVariant = next;
  this.activeAudio = this._chooseAudioRendition(next) || this.activeAudio;
  this.lastSwitchReason = 'content-steering';
  this.lastSwitchAt = performance.now();
  return transaction;
};

NativeHlsProvider.prototype._viewportMaxHeight = function () {
  return providerViewportMaxHeight(this);
};

NativeHlsProvider.prototype._chooseForBudget = function (candidates, budgetFactor) {
  if (!candidates || !candidates.length) return null;
  var sorted = candidates.slice().sort(function (a, b) {
    var heightDiff = (a.height || 0) - (b.height || 0);
    if (heightDiff) return heightDiff;
    return capabilityPreferenceScore(a) - capabilityPreferenceScore(b);
  });
  if (this.activeVariant) {
    var family = codecFamily(this.activeVariant.codecs);
    var sameFamily = sorted.filter(function (variant) { return codecFamily(variant.codecs) === family; });
    if (sameFamily.length) sorted = sameFamily;
  }
  var budget = effectiveBandwidthEstimate(this) * budgetFactor;
  var chosen = sorted[0];
  for (var i = 0; i < sorted.length; i++) {
    if ((sorted[i].bandwidth || 0) <= budget && isBetterCandidate(sorted[i], chosen)) chosen = sorted[i];
  }
  return chosen;
};

NativeHlsProvider.prototype.chooseVariant = function () {
  var candidates = this._candidateVariants();
  if (!candidates.length) return null;
  if (this.manualTrackId) {
    var manual = candidates.find(function (variant) { return variant.id === this.manualTrackId; }, this);
    if (manual) return manual;
  }
  var startupTarget = startupTargetVariant(this, candidates);
  if (startupTarget) return startupTarget;
  var chosen = this._chooseForBudget(candidates, 0.8);
  return chosen;
};

NativeHlsProvider.prototype._lowerVariant = function () {
  if (!this.activeVariant) return null;
  var currentHeight = this.activeVariant.height || Infinity;
  var family = codecFamily(this.activeVariant.codecs);
  var candidates = this.variants.filter(function (variant) {
    return !this.blacklisted[variant.id] && variantSelectable(this, variant) && variant !== this.activeVariant && (variant.height || 0) < currentHeight && codecFamily(variant.codecs) === family;
  }, this);
  if (!candidates.length) {
    candidates = this.variants.filter(function (variant) {
      return !this.blacklisted[variant.id] && variantSelectable(this, variant) && variant !== this.activeVariant && (variant.height || 0) < currentHeight;
    }, this);
  }
  candidates.sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
  return candidates[0] || null;
};

NativeHlsProvider.prototype._restoreVariantState = function (variant, audio) {
  if (!variant) return;
  this.activeVariant = variant;
  this.activeAudio = audio || this.activeAudio;
  for (var j = 0; j < this.audioRenditions.length; j++) this.audioRenditions[j].active = this.audioRenditions[j] === this.activeAudio;
};

NativeHlsProvider.prototype._chooseAudioRendition = function (variant) {
  if (!variant || !variant.audioGroup) return null;
  var group = this.audioRenditions.filter(function (item) { return item.groupId === variant.audioGroup; });
  group = group.filter(function (item) { return capabilityAllowed(this, item); }, this);
  if (!group.length) return null;
  var chosen = group.find(function (item) { return item.defaultTrack; }) || group[0];
  for (var i = 0; i < this.audioRenditions.length; i++) this.audioRenditions[i].active = this.audioRenditions[i] === chosen;
  return chosen;
};

NativeHlsProvider.prototype._switchVariant = function (variant, clearBuffer, reason) {
  if (!variant || this.destroyed || this.activeVariant === variant || this.variantSwitchInFlight) return;
  var qualityReplacement = this.qualityReplacementInFlight;
  if (qualityReplacement) {
    this.pendingQualityReplacement = {
      target: qualityReplacement.target,
      seekGeneration: qualityReplacement.seekGeneration || 0,
      reason: qualityReplacement.reason || 'seek'
    };
    if (qualityReplacement.state === 'removing') {
      qualityReplacement.pendingSwitch = { rep: variant, clearBuffer: clearBuffer, reason: reason || 'auto' };
      return;
    }
    this.qualityReplacementInFlight = null;
  }
  if (this.trackTransitionInFlight) {
    if (reason === 'manual') {
      this.pendingManualVariantSwitch = { variantId: variant.id, clearBuffer: clearBuffer !== false };
    }
    return;
  }
  var self = this;
  var transaction = this._beginTrackTransition(reason || 'variant-switch');
  if (!transaction) return;
  if (reason === 'manual') {
    this.manualTrackId = variant.id;
    this.engine._player.config.abr.enabled = false;
  }
  this._abortRequests();
  this.variantSwitchInFlight = true;
  this.activeVariant = variant;
  this.lastSwitchAt = performance.now();
  this.activeAudio = this._chooseAudioRendition(variant) || this.activeAudio;
  this.lastSwitchReason = reason || (clearBuffer ? 'manual' : 'auto');
  this._refreshMediaPlaylist('variant-switch').then(function () {
    if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
    if (clearBuffer) {
      markSegmentsUnappended(self);
      if (self.activeAudio) markSegmentsUnappended(self.activeAudio);
    }
    var videoInitKey = hlsInitSegmentKey(self.initSegment);
    var audioInitKey = hlsInitSegmentKey(self.audioInitSegment);
    var videoReady = !self.sb
      ? Promise.resolve()
      : clearBuffer
        ? clearSourceBuffer(self.sb).then(function (removedRange) {
          reconcileHlsSegmentLedgers(self, 'video', removedRange, self, null, false);
          self._appendedVideoInitKey = '';
          self._appendedVideoInitGenerationKey = '';
          self._sourceBufferVideoInitSegment = null;
        })
        : Promise.resolve(self.sb._nativeQueue).catch(function () {}).then(function () {
        if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
        return waitForSourceBufferIdle(self.sb);
      }).then(function () {
        // The old rendition may already cover one or more timeline
        // intervals. Treat those intervals as satisfied in the new playlist
        // so the switch starts at the next boundary rather than downloading
        // overlapping media that the decoder may continue to ignore.
        markSegmentsCoveredByBuffer(self, self.video);
        });
    var audioReady = clearBuffer && self.audioSb
      ? clearSourceBuffer(self.audioSb).then(function (removedRange) {
        reconcileHlsSegmentLedgers(self, 'audio', removedRange, self.activeAudio, null, false);
        self._appendedAudioInitKey = '';
        self._appendedAudioInitGenerationKey = '';
        self._sourceBufferAudioInitSegment = null;
      })
      : Promise.resolve();
    if (self.initSegment && self.sb && (clearBuffer || videoInitKey !== self._appendedVideoInitKey)) {
      videoReady = videoReady.then(function () {
        if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
        return self._fetchRange(self.initSegment.url, self.initSegment.range, { phase: 'metadata' });
      }).then(function (initData) {
        if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
        return appendHlsInitBuffer(self, self, self.sb, self.initSegment, initData, hlsTrackInitialTimestampGenerationKey(self, self));
      }).then(function () {
        self._appendedVideoInitKey = videoInitKey;
        self._appendedVideoInitGenerationKey = hlsTrackInitialTimestampGenerationKey(self, self);
        self._sourceBufferVideoInitSegment = self.initSegment;
      });
    }
    if (self.audioInitSegment && self.audioSb && (clearBuffer || audioInitKey !== self._appendedAudioInitKey)) {
      audioReady = audioReady.then(function () {
        if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
        return self._fetchRange(self.audioInitSegment.url, self.audioInitSegment.range, { phase: 'metadata' });
      }).then(function (initData) {
        if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
        return appendHlsInitBuffer(self, self.activeAudio, self.audioSb, self.audioInitSegment, initData, hlsTrackInitialTimestampGenerationKey(self, self.activeAudio));
      }).then(function () {
        self._appendedAudioInitKey = audioInitKey;
        self._appendedAudioInitGenerationKey = hlsTrackInitialTimestampGenerationKey(self, self.activeAudio);
        self._sourceBufferAudioInitSegment = self.audioInitSegment;
      });
    }
    return Promise.all([videoReady, audioReady]);
  }).then(function () {
    if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
    self._finishTrackTransition(transaction, true);
    self.variantSwitchInFlight = false;
    self.engine._player.emit('variantchanged');
    if (self._flushPendingTrackSwitch()) return;
    if (flushPendingVideoQualityReplacement(self) || maybePrepareLoopQualityUpgrade(self)) return;
    self._tick(true);
  }).catch(function (err) {
    if (self.destroyed || !self._ownsTrackTransition(transaction)) {
      self.variantSwitchInFlight = false;
      return;
    }
    self.lastError = err && err.message ? err.message : 'hls-variant-switch-failed';
    return self._rollbackTrackTransition(transaction).then(function () {
      self._finishTrackTransition(transaction, false);
      self.variantSwitchInFlight = false;
      if (self._flushPendingTrackSwitch()) return;
      if (reason === 'quota-recovery' || reason === 'append-recovery' || reason === 'stall-recovery') self._handleFatal(err);
      else self._tick(true);
    }).catch(function (rollbackErr) {
      self._finishTrackTransition(transaction, false);
      self.variantSwitchInFlight = false;
      self.lastError = rollbackErr && rollbackErr.message ? rollbackErr.message : 'hls-track-transition-rollback-failed';
    });
  });
};

NativeHlsProvider.prototype._flushPendingVariantSwitch = function () {
  var pending = this.pendingManualVariantSwitch;
  if (!pending || this.destroyed || this.variantSwitchInFlight || this.trackTransitionInFlight) return false;
  this.pendingManualVariantSwitch = null;
  var variant = this.variants.find(function (item) { return item.id === pending.variantId; });
  if (!variant || !variantManuallySelectable(this, variant)) return false;
  if (this.activeVariant === variant) {
    // A cancelled automatic transition restores its pre-switch ABR
    // snapshot. If that restored rendition is also the viewer's queued
    // choice, preserve the viewer's manual policy even though no media
    // transition is now necessary.
    this.manualTrackId = variant.id;
    this.engine._player.config.abr.enabled = false;
    this.lastSwitchAt = performance.now();
    this.lastSwitchReason = 'manual';
    return false;
  }
  this._switchVariant(variant, pending.clearBuffer, 'manual');
  return this.variantSwitchInFlight;
};

NativeHlsProvider.prototype._maybeSwitchAuto = function () {
  if (this.audioOnly || this.suppressedVideoGapTrack || this.qualityReplacementInFlight || !this.engine._player.config.abr.enabled || this.variantSwitchInFlight || this.trackTransitionInFlight || this.variants.length < 2 || !this.activeVariant) return;
  if (!automaticAbrSwitchHasRunway(this)) return;
  var now = performance.now();
  if (sampleFramePressure(this, now)) {
    var smootherVariant = this._lowerVariant();
    if (smootherVariant) {
      this.frameDropDownswitchCount++;
      this._switchVariant(smootherVariant, false, 'dropped-frames');
      return;
    }
  }
  var ahead = getBufferAhead(this.video);
  var abr = this.engine._player.config.abr || {};
  var downgradeFactor = abr.bandwidthDowngradeTarget || 0.95;
  var currentSustainable = (this.activeVariant.bandwidth || 0)
    <= effectiveBandwidthEstimate(this) * downgradeFactor;
  // A brief buffer dip alone is not evidence that the rendition is too
  // expensive. Unconditionally dropping one level on every scheduler tick
  // could cascade from HD to the lowest track even on a fast connection.
  if (ahead < ABR_DOWNGRADE_BUFFER && !currentSustainable) {
    var lowBufferVariant = this._lowerVariant();
    if (lowBufferVariant) {
      this._switchVariant(lowBufferVariant, false, 'low-buffer');
      return;
    }
  }
  var previous = this.activeVariant;
  var upgradeFactor = this.live
    ? Math.min(0.7, abr.bandwidthUpgradeTarget || 0.85)
    : (abr.bandwidthUpgradeTarget || 0.85);
  var candidates = this._candidateVariants();
  var upgradeChoice = this._chooseForBudget(candidates, upgradeFactor);
  var sustainChoice = this._chooseForBudget(candidates, downgradeFactor);
  currentSustainable = (previous.bandwidth || 0)
    <= effectiveBandwidthEstimate(this) * downgradeFactor;
  var chosen = currentSustainable
    ? ((upgradeChoice.height || 0) > (previous.height || 0) ? upgradeChoice : previous)
    : sustainChoice;
  if (!chosen || chosen === previous) return;
  var isUpgrade = (chosen.height || 0) > (previous.height || 0);
  var reason = !isUpgrade && ahead < ABR_DOWNGRADE_BUFFER ? 'low-buffer' : 'bandwidth';
  // Keep the conservative rendition when a short live window cannot satisfy
  // the normal startup goal. Longer windows can still promote during startup.
  var upgradeCooldownComplete = startupAbrUpgradeAllowed(this)
    && (!this.lastSwitchAt || now - this.lastSwitchAt >= ABR_SWITCH_COOLDOWN_MS);
  if (!isUpgrade || (
    upgradeCooldownComplete
    && abrUpgradeIsSafe(this, chosen, ahead)
  )) this._switchVariant(chosen, false, reason);
};

NativeHlsProvider.prototype.selectVariantTrack = function (track, clearBuffer) {
  if (this.audioOnly || this.suppressedVideoGapTrack) return;
  // Resolve by exact id across the whole ladder first. A combined
  // per-item `id || height` test let an earlier same-height rendition
  // shadow the viewer's actual choice whenever it sorted first.
  var variant = this.variants.find(function (item) { return item.id === track.id; })
    || this.variants.find(function (item) { return item.height === track.height; });
  if (!variant || !variantManuallySelectable(this, variant)) return;
  // Viewer intent takes effect immediately even when the media transition
  // must wait behind an automatic switch. The transaction owns playback
  // state; manual ABR policy remains the viewer's preference.
  this.manualTrackId = variant.id;
  this.engine._player.config.abr.enabled = false;
  this.lastSwitchAt = performance.now();
  this.lastSwitchReason = 'manual';
  if (this.variantSwitchInFlight || this.trackTransitionInFlight) {
    // A viewer choice must win over an automatic transition already
    // preparing another rendition. Queue only the latest manual intent and
    // apply it before the completed auto switch can schedule more media.
    this.pendingManualVariantSwitch = {
      variantId: variant.id,
      clearBuffer: clearBuffer !== false
    };
    if (this.trackTransitionInFlight) this._cancelTrackTransitionForViewerIntent();
    return;
  }
  this._switchVariant(variant, clearBuffer !== false, 'manual');
};

NativeHlsProvider.prototype.configure = function () {
  if (!this.manualTrackId) this._maybeSwitchAuto();
};

NativeHlsProvider.prototype.supportsAudioOnly = function () {
  return !!this.audioOnlySupported;
};

NativeHlsProvider.prototype.isAudioOnly = function () {
  return !!this.audioOnly;
};

NativeHlsProvider.prototype.getVariantTracks = function () {
  var self = this;
  return this.variants.map(function (variant) {
    var restricted = variantRestricted(self, variant);
    // The activeVariant pointer is the single source of truth. Variant
    // objects are recreated on every master-playlist load, so identity
    // alone cannot survive a refresh — match by id against the pointer.
    var isActive = !!(!self.audioOnly && self.activeVariant
      && (variant === self.activeVariant || variant.id === self.activeVariant.id));
    return {
      id: variant.id,
      bandwidth: variant.bandwidth || 0,
      width: variant.width || 0,
      height: variant.height || 0,
      codecs: variant.codecs || '',
      pathwayId: variant.pathwayId || '',
      codecFamily: codecFamily(variant.codecs),
      capabilityStatus: capabilityStatus(variant.capability || defaultCapability(variant)),
      supported: capabilityPlayable(self, variant),
      restricted: restricted,
      selectable: variantManuallySelectable(self, variant),
      autoSelectable: variantSelectable(self, variant),
      smooth: !(variant.capability && variant.capability.smooth === false),
      powerEfficient: !!(variant.capability && variant.capability.powerEfficient === true),
      active: isActive
    };
  });
};

NativeHlsProvider.prototype.getActiveVariantTrack = function () {
  if (this.audioOnly) return null;
  var tracks = this.getVariantTracks();
  for (var i = 0; i < tracks.length; i++) if (tracks[i].active) return tracks[i];
  // Nothing is flagged active yet (startup or mid-switch). Reporting the
  // highest rendition here made the quality badge claim HD while the player
  // was still presenting a much lower startup rendition.
  return null;
};

NativeHlsProvider.prototype.getPresentedVariantTrack = function () {
  return presentedVariantTrack(this);
};

NativeHlsProvider.prototype.getAudioTracks = function () {
  if (this.audioRenditions.length) {
    var self = this;
    return this.audioRenditions.map(function (rendition) {
      return {
        id: rendition.id,
        active: !!rendition.active,
        language: rendition.language || '',
        label: rendition.label || rendition.language || rendition.id,
        bandwidth: rendition.bandwidth || 0,
        codecs: rendition.codecs || '',
        capabilityStatus: capabilityStatus(rendition.capability || defaultCapability(rendition)),
        supported: capabilityAllowed(self, rendition),
        smooth: !(rendition.capability && rendition.capability.smooth === false),
        powerEfficient: !!(rendition.capability && rendition.capability.powerEfficient === true),
        groupId: rendition.groupId || ''
      };
    });
  }
  return [{ id: 'hls', active: true, language: '', label: 'Default', bandwidth: 0, codecs: '' }];
};

NativeHlsProvider.prototype.getActiveAudioTrack = function () {
  var tracks = this.getAudioTracks();
  for (var i = 0; i < tracks.length; i++) if (tracks[i].active) return tracks[i];
  return tracks[0];
};

NativeHlsProvider.prototype.selectAudioTrack = function (track) {
  var rendition = this.audioRenditions.find(function (item) { return item.id === track.id || item.language === track.language; });
  if (!rendition || rendition === this.activeAudio || this.destroyed || !capabilityAllowed(this, rendition)) return;
  if (this.trackTransitionInFlight) {
    this.pendingAudioTrackSwitch = { id: rendition.id, language: rendition.language || '' };
    this._cancelTrackTransitionForViewerIntent();
    return;
  }
  var self = this;
  var transaction = this._beginTrackTransition('audio-switch');
  if (!transaction) return;
  this._abortRequests();
  this.activeAudio = rendition;
  this.audioEndList = rendition.endList === true ? true : null;
  for (var i = 0; i < this.audioRenditions.length; i++) this.audioRenditions[i].active = this.audioRenditions[i] === rendition;
  this._fetchPlaylistText(rendition.url, { signal: transaction.controller.signal }).then(function (audioText) {
    if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
    return self._loadAudioPlaylist(audioText, rendition.url, rendition);
  }).then(function () {
    if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
    return self._reconcileTrackLifecycle(transaction.generation);
  }).then(function () {
    if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
    if (!self.audioSb || allSegmentsDeclaredGap(self.audioSegments)) return;
    markSegmentsUnappended(self.activeAudio);
    return clearSourceBuffer(self.audioSb).then(function (removedRange) {
      if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
      reconcileHlsSegmentLedgers(self, 'audio', removedRange, self.activeAudio, null, false);
      self._appendedAudioInitKey = '';
      self._appendedAudioInitGenerationKey = '';
      self._sourceBufferAudioInitSegment = null;
      return self._appendTrackInitIfNeeded('audio', true, transaction.generation);
    });
  }).then(function () {
    if (!self._isTrackTransitionCurrent(transaction)) throw abortError();
    self._finishTrackTransition(transaction, true);
    self.engine._player.emit('audiotrackchanged', self.getActiveAudioTrack());
    if (self._flushPendingTrackSwitch()) return;
    self._tick(true);
  }).catch(function (err) {
    if (self.destroyed || !self._ownsTrackTransition(transaction)) return;
    self.lastError = err && err.message ? err.message : 'hls-audio-switch-failed';
    return self._rollbackTrackTransition(transaction).then(function () {
      self._finishTrackTransition(transaction, false);
      if (self._flushPendingTrackSwitch()) return;
      self._tick(true);
    }).catch(function (rollbackErr) {
      self._finishTrackTransition(transaction, false);
      self.lastError = rollbackErr && rollbackErr.message ? rollbackErr.message : 'hls-track-transition-rollback-failed';
    });
  });
};

NativeHlsProvider.prototype.getTextTracks = function () {
  return this.subtitleRenditions.map(function (rendition) {
    return textTrackForRep({
      id: rendition.id,
      language: rendition.language,
      label: rendition.label,
      mimeType: rendition.mimeType || 'text/vtt',
      roles: ['subtitle'],
      accessibility: [],
      url: rendition.url,
      source: rendition.source || 'native-hls',
      embedded: !!rendition.embedded,
      instreamId: rendition.instreamId || '',
      supported: rendition.supported === false ? false : isSupportedTextMime(rendition.mimeType || 'text/vtt'),
      renderSupported: rendition.renderSupported === false ? false : isRenderableTextMime(rendition.mimeType || 'text/vtt'),
      loadState: rendition.loadState
    }, !!rendition.active);
  });
};

NativeHlsProvider.prototype.getActiveTextTrack = function () {
  var tracks = this.getTextTracks();
  for (var i = 0; i < tracks.length; i++) if (tracks[i].active) return tracks[i];
  return null;
};

NativeHlsProvider.prototype.selectTextTrack = function (track) {
  var rendition = (this.subtitleRenditions || []).find(function (item) { return item.id === track.id || item.language === track.language; });
  if (!rendition || rendition.supported === false || rendition.renderSupported === false || rendition.embedded) return Promise.resolve();
  return selectNativeTextTrack(this, rendition, function (active) {
    for (var i = 0; i < this.subtitleRenditions.length; i++) this.subtitleRenditions[i].active = active && this.subtitleRenditions[i] === rendition;
    this.activeTextTrackId = active ? rendition.id : '';
  });
};

NativeHlsProvider.prototype.syncTextTrackSelection = function (track, visible) {
  var rendition = track && (this.subtitleRenditions || []).find(function (item) {
    return item.id === track.id || item.language === track.language;
  });
  this.textTrackVisibility = !!visible;
  for (var i = 0; i < this.subtitleRenditions.length; i++) {
    this.subtitleRenditions[i].active = !!visible && this.subtitleRenditions[i] === rendition;
  }
  this.activeTextTrackId = visible && rendition ? rendition.id : '';
  return Promise.resolve();
};

NativeHlsProvider.prototype.setTextTrackVisibility = function (visible) {
  this.textTrackVisibility = !!visible;
  if (!visible) {
    for (var i = 0; i < this.subtitleRenditions.length; i++) this.subtitleRenditions[i].active = false;
    this.activeTextTrackId = '';
    clearNativeTextOverlay(this);
  } else {
    updateNativeTextOverlay(this);
  }
  this.engine._player.emit('texttrackchanged', this.getActiveTextTrack());
  return Promise.resolve();
};

NativeHlsProvider.prototype.getIFrameTracks = function () {
  var iframeTracks = (this.iframeVariants || []).map(function (variant) {
    return {
      id: variant.id,
      url: variant.url || '',
      bandwidth: variant.bandwidth || 0,
      width: variant.width || 0,
      height: variant.height || 0,
      codecs: variant.codecs || '',
      pathwayId: variant.pathwayId || '',
      iframeOnly: true,
      imageOnly: false,
      thumbnailType: 'iframe',
      loaded: !!(this.iframePlaylists && this.iframePlaylists[variant.id])
    };
  }, this);
  var imageTracks = (this.imageVariants || []).map(function (variant) {
    return {
      id: variant.id,
      url: variant.url || '',
      bandwidth: variant.bandwidth || 0,
      width: variant.width || 0,
      height: variant.height || 0,
      codecs: variant.codecs || '',
      pathwayId: variant.pathwayId || '',
      iframeOnly: false,
      imageOnly: true,
      thumbnailType: 'image',
      loaded: !!(this.imagePlaylists && this.imagePlaylists[variant.id])
    };
  }, this);
  return iframeTracks.concat(imageTracks);
};

NativeHlsProvider.prototype.getIFramePreview = function (time, trackId) {
  var self = this;
  var track = chooseIFrameTrack(this, trackId);
  if (!track) return Promise.resolve(null);
  var loadPlaylist = track.imageOnly ? this._loadImagePlaylist(track) : this._loadIFramePlaylist(track);
  return loadPlaylist.then(function (playlist) {
    var segment = nearestIFrameSegment(playlist.segments || [], Number(time) || 0);
    if (!segment) return null;
    return {
      track: {
        id: track.id,
        bandwidth: track.bandwidth || 0,
        width: track.width || 0,
        height: track.height || 0,
        codecs: track.codecs || '',
        pathwayId: track.pathwayId || '',
        iframeOnly: !track.imageOnly,
        imageOnly: !!track.imageOnly,
        thumbnailType: track.imageOnly ? 'image' : 'iframe'
      },
      start: segment.start || 0,
      end: segment.end || segment.start || 0,
      duration: segment.duration || 0,
      url: segment.url || '',
      range: segment.range || null,
      tiles: segment.tiles || null,
      imageOnly: !!track.imageOnly,
      thumbnailType: track.imageOnly ? 'image' : 'iframe',
      mediaSequence: segment.mediaSequence || 0
    };
  }).catch(function (err) {
    self.lastIFramePlaylistError = err && err.message ? err.message : 'hls-iframe-playlist-failed';
    return null;
  });
};

NativeHlsProvider.prototype._loadIFramePlaylist = function (track) {
  if (!track || !track.url) return Promise.reject(new Error('hls-iframe-track-unavailable'));
  this.iframePlaylists = this.iframePlaylists || {};
  if (this.iframePlaylists[track.id]) return Promise.resolve(this.iframePlaylists[track.id]);
  var self = this;
  this.iframePlaylistRequestCount++;
  return this._fetchPlaylistText(track.url).then(function (text) {
    var playlistUrl = resolveUrl(track.url, window.location && window.location.href ? window.location.href : self.playlistUrl);
    var parsed = parseHlsPlaylist(text, playlistUrl);
    if (parsed.unsupportedEncryption) throw new Error(parsed.unsupportedEncryptionReason || 'hls-iframe-encrypted-unsupported');
    if (hasMpegTsSegments(parsed.segments)) throw new Error('hls-iframe-mpegts-unsupported');
    if (!parsed.segments.length) throw new Error('hls-iframe-playlist-empty');
    var playlist = {
      trackId: track.id,
      url: track.url,
      segments: parsed.segments,
      map: parsed.map || null,
      duration: parsed.duration || 0,
      mediaSequence: parsed.mediaSequence || 0
    };
    self.iframePlaylists[track.id] = playlist;
    self.iframeSegmentCount += parsed.segments.length;
    self.lastIFramePlaylistError = '';
    return playlist;
  }).catch(function (err) {
    self.lastIFramePlaylistError = err && err.message ? err.message : 'hls-iframe-playlist-failed';
    throw err;
  });
};

NativeHlsProvider.prototype._loadImagePlaylist = function (track) {
  if (!track || !track.url) return Promise.reject(new Error('hls-image-track-unavailable'));
  this.imagePlaylists = this.imagePlaylists || {};
  if (this.imagePlaylists[track.id]) return Promise.resolve(this.imagePlaylists[track.id]);
  var self = this;
  this.imagePlaylistRequestCount++;
  return this._fetchPlaylistText(track.url).then(function (text) {
    var playlistUrl = resolveUrl(track.url, window.location && window.location.href ? window.location.href : self.playlistUrl);
    var parsed = parseHlsPlaylist(text, playlistUrl);
    if (parsed.unsupportedEncryption) throw new Error(parsed.unsupportedEncryptionReason || 'hls-image-encrypted-unsupported');
    if (!parsed.segments.length) throw new Error('hls-image-playlist-empty');
    var playlist = {
      trackId: track.id,
      url: track.url,
      segments: parsed.segments,
      duration: parsed.duration || 0,
      mediaSequence: parsed.mediaSequence || 0,
      imagesOnly: !!parsed.imagesOnly
    };
    self.imagePlaylists[track.id] = playlist;
    self.imageSegmentCount += parsed.segments.length;
    self.lastImagePlaylistError = '';
    return playlist;
  }).catch(function (err) {
    self.lastImagePlaylistError = err && err.message ? err.message : 'hls-image-playlist-failed';
    throw err;
  });
};

NativeHlsProvider.prototype._loadHlsChapters = function (parsed) {
  var self = this;
  var refs = hlsChapterSessionData(parsed && parsed.sessionData);
  if (!refs.length) {
    this.hlsChapterCount = 0;
    this.lastHlsChapterError = '';
    return Promise.resolve();
  }
  return Promise.all(refs.map(function (ref) {
    if (ref.value) {
      try {
        return Promise.resolve(parseHlsChapterRegions(ref.value, ref));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    if (!ref.uri) return Promise.resolve([]);
    return fetchText(self.engine, ref.uri).then(function (text) {
      return parseHlsChapterRegions(text, ref);
    });
  })).then(function (lists) {
    var regions = [];
    for (var i = 0; i < lists.length; i++) regions = regions.concat(lists[i] || []);
    self.hlsChapterCount = regions.length;
    self.lastHlsChapterError = '';
    self._addTimelineRegions(regions);
  }).catch(function (err) {
    self.hlsChapterCount = 0;
    self.lastHlsChapterError = err && err.message ? err.message : 'hls-chapters-load-failed';
  });
};

NativeHlsProvider.prototype.isLive = function () {
  return !!this.live;
};

NativeHlsProvider.prototype.getBufferedInfo = function () {
  return getBufferedInfoFor(this.video, this.audioSb, this.sb);
};

NativeHlsProvider.prototype.getStats = function () {
  var quality = this.video.getVideoPlaybackQuality ? this.video.getVideoPlaybackQuality() : null;
  var bufferedInfo = getBufferedInfoFor(this.video, this.audioSb, this.sb);
  var bufferedSummary = summarizeBufferedInfo(bufferedInfo);
  return {
    provider: this.name,
    mode: 'hls',
    audioOnly: !!this.audioOnly,
    audioOnlySupported: !!this.audioOnlySupported,
    isLive: this.isLive(),
    assetUri: this.playlistUrl,
    bandwidthEstimate: Math.round(this.bandwidth || 0),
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
    activeVariant: this.getActiveVariantTrack(),
    activeAudio: this.getActiveAudioTrack(),
    audioTrackCount: this.getAudioTracks().length,
    activeTextTrack: this.engine && this.engine._player ? this.engine._player.getActiveTextTrack() : null,
    textTrackCount: this.engine && this.engine._player ? this.engine._player.getTextTracks().length : 0,
    nativeAudioTrackCount: this.audioRenditions.length || 1,
    nativeTextTrackCount: this.subtitleRenditions.length,
    lastTextTrackError: this.lastTextTrackError || '',
    textTrackRetryCount: this.textTrackRetryCount || 0,
    timelineRegionCount: this.timelineRegions ? this.timelineRegions.length : 0,
    lastTimelineRegion: this.lastTimelineRegion || null,
    sessionDataCount: this.sessionDataCount || 0,
    hlsChapterCount: this.hlsChapterCount || 0,
    lastHlsChapterError: this.lastHlsChapterError || '',
    manifestStartTime: isFinite(this.manifestStartTime) ? this.manifestStartTime : null,
    abrEnabled: !!(this.engine && this.engine._player && this.engine._player.config.abr.enabled),
    activeRestrictions: activeAbrRestrictions(this),
    restrictedVariantCount: restrictedVariantCount(this, this.variants),
    effectiveRetryMaxAttempts: effectiveRetryParameters(this).maxAttempts,
    effectiveRetryBaseDelay: effectiveRetryParameters(this).baseDelay,
    unsupportedVideoCount: this.unsupportedVideoCount,
    unsupportedAudioCount: this.unsupportedAudioCount,
    capabilityProbeCount: this.capabilityProbeCount,
    unsupportedCapabilityCount: this.unsupportedCapabilityCount,
    fallbackReason: this.engine ? (this.engine._fallbackReason || '') : '',
    rebufferCount: this.rebufferCount,
    rebufferDuration: this.rebufferDuration + (this.rebufferStartedAt ? (performance.now() - this.rebufferStartedAt) / 1000 : 0),
    recoveryCount: this.recoveryCount,
    appendFailureCount: this.appendFailures,
    quotaRecoveries: this.quotaRecoveries,
    stallReports: this.stallReports,
    stallRecoveryStage: this.stallRecoveryStage,
    gapJumpCount: this.gapJumpCount,
    lastGapSize: this.lastGapSize,
    manifestGapJumpCount: this.manifestGapJumpCount || 0,
    lastManifestGapSize: this.lastManifestGapSize || 0,
    lastManifestGapTrack: this.lastManifestGapTrack || '',
    suppressedAudioGapTrack: !!this.suppressedAudioGapTrack,
    suppressedVideoGapTrack: !!this.suppressedVideoGapTrack,
    suppressedGapTrackCount: this.suppressedGapTrackCount || 0,
    trackActivationCount: this.trackActivationCount || 0,
    trackSuppressionCount: this.trackSuppressionCount || 0,
    sourceBufferTypeChangeCount: this.sourceBufferTypeChangeCount || 0,
    sourceBufferTypeRebuildCount: this.sourceBufferTypeRebuildCount || 0,
    sourceBufferTypeRollbackCount: this.sourceBufferTypeRollbackCount || 0,
    trackLifecycleInFlight: !!this.trackLifecyclePromise,
    lastError: this.lastError,
    lastHttpStatus: this.lastHttpStatus,
    playlistRefreshCount: this.playlistRefreshCount,
    liveLowBufferRefreshCount: this.liveLowBufferRefreshCount || 0,
    blockingReloadRequestCount: this.blockingReloadRequestCount || 0,
    blockingReloadResponseCount: this.blockingReloadResponseCount || 0,
    blockingReloadFallbackCount: this.blockingReloadFallbackCount || 0,
    lastPlaylistRefreshAdvanced: !!this.lastPlaylistRefreshAdvanced,
    liveWindowDriftRecoveryCount: this.liveWindowDriftRecoveryCount || 0,
    vodEndOfStreamCount: this.vodEndOfStreamCount || 0,
    vodEndOfStreamPending: !!this.vodEndOfStreamPending,
    vodEndOfStreamRetryCount: this.vodEndOfStreamRetryCount || 0,
    vodEndOfStreamRefillPending: !!this.vodEndOfStreamRefillPending,
    vodEndOfStreamReopenCount: this.vodEndOfStreamReopenCount || 0,
    vodTailAppendSuppressedCount: this.vodTailAppendSuppressedCount || 0,
    vodFinalDuration: this.vodFinalDuration || 0,
    liveToVodTransitionCount: this.liveToVodTransitionCount || 0,
    liveRefreshInFlight: !!this.liveRefreshInFlight,
    playlistRefreshInFlight: !!this.playlistRefreshPromise,
    playlistRefreshReasonInFlight: this.playlistRefreshReasonInFlight || '',
    mediaFetchCompletedCount: this.mediaFetchCompletedCount,
    mediaFetchRetryCount: this.mediaFetchRetryCount,
    mediaFetchTotalMs: this.mediaFetchTotalMs,
    offlinePlayback: !!(this.engine && this.engine._offlinePlayback),
    manifestFromServiceWorker: !!(this.engine && this.engine._manifestFromServiceWorker),
    segmentCacheHitCount: this.segmentCacheHitCount || 0,
    segmentCacheMissCount: this.segmentCacheMissCount || 0,
    lastOfflineError: this.lastOfflineError || (this.engine && this.engine._lastOfflineError) || '',
    lastServiceWorkerSource: this.lastServiceWorkerSource,
    bandwidthSamples: this.bandwidthSamples,
    lastBandwidthSample: Math.round(this.lastBandwidthSample || 0),
    bandwidthFastEstimate: Math.round(this.bandwidthFast || 0),
    bandwidthSlowEstimate: Math.round(this.bandwidthSlow || 0),
    bandwidthTimeToFirstByteEstimateMs: Math.round(this.bandwidthTtfbEstimate || 0),
    frameDropDownswitchCount: this.frameDropDownswitchCount || 0,
    lastFrameDropRatio: this.lastFrameDropRatio || 0,
    mediaUrlRefreshCount: this.mediaUrlRefreshCount,
    playlistMediaSequence: this.mediaSequence || 0,
    discontinuitySequence: this.discontinuitySequence || 0,
    discontinuityCount: this.discontinuityCount || 0,
    playlistRefreshFailed: !!this.playlistRefreshFailed,
    staleManifestResponseCount: this.staleManifestResponseCount || 0,
    playlistEpochResetCount: this.playlistEpochResetCount || 0,
    lastPlaylistEpochResetTrack: this.lastPlaylistEpochResetTrack || '',
    lastPlaylistEpochResetOffset: this.lastPlaylistEpochResetOffset || 0,
    playlistEpochHoldCount: this.playlistEpochHoldCount || 0,
    lastPlaylistEpochHoldReason: this.lastPlaylistEpochHoldReason || '',
    playlistManifestCommitGeneration: this.playlistManifestCommitGeneration || 0,
    playlistManifestStageCount: this.playlistManifestStageCount || 0,
    playlistManifestCommitCount: this.playlistManifestCommitCount || 0,
    playlistManifestDiscardCount: this.playlistManifestDiscardCount || 0,
    playlistManifestCommitInProgress: !!this.playlistManifestCommitInProgress,
    hlsInitTimescaleParseFailureCount: this.hlsInitTimescaleParseFailureCount || 0,
    hlsFragmentTimestampParseCount: this.hlsFragmentTimestampParseCount || 0,
    hlsFragmentTimestampFallbackCount: this.hlsFragmentTimestampFallbackCount || 0,
    hlsTimestampGenerationResolutionCount: this.hlsTimestampGenerationResolutionCount || 0,
    hlsTimestampGenerationCount: countKeys(this.hlsTimestampGenerationByKey),
    hlsDiscontinuityTimestampResolutionCount: this.hlsDiscontinuityTimestampResolutionCount || 0,
    hlsDiscontinuityTimestampFallbackCount: this.hlsDiscontinuityTimestampFallbackCount || 0,
    hlsInitMapSwitchCount: this.hlsInitMapSwitchCount || 0,
    hlsInitGenerationRefreshCount: this.hlsInitGenerationRefreshCount || 0,
    hlsTimestampResolutionRetryCount: this.hlsTimestampResolutionRetryCount || 0,
    hlsTimestampResolutionFailureCount: this.hlsTimestampResolutionFailureCount || 0,
    hlsContainerDetectionCount: this.hlsContainerDetectionCount || 0,
    hlsContainerMismatchCount: this.hlsContainerMismatchCount || 0,
    hlsTransmuxedTimestampResolutionCount: this.hlsTransmuxedTimestampResolutionCount || 0,
    hlsTimestampGenerationPruneCount: this.hlsTimestampGenerationPruneCount || 0,
    hlsTsTimelineGenerationCount: countKeys(this.hlsTsTimelineByGeneration),
    hlsTsProgramGenerationCount: countKeys(this.hlsTsProgramByGeneration),
    hlsTsProgramMapReuseCount: this.hlsTsProgramMapReuseCount || 0,
    hlsTsSharedDemuxCount: this.hlsTsSharedDemuxCount || 0,
    hlsTsTimestampRolloverCount: this.hlsTsTimestampRolloverCount || 0,
    hlsTsOutOfOrderSegmentCount: this.hlsTsOutOfOrderSegmentCount || 0,
    hlsTsCompositionOffsetSampleCount: this.hlsTsCompositionOffsetSampleCount || 0,
    hlsTsMaxCompositionOffsetMs: this.hlsTsMaxCompositionOffsetMs || 0,
    hlsTsMuxedAvStartOffsetMs: this.hlsTsMuxedAvStartOffsetMs || 0,
    hlsTsInitAppendCount: this.hlsTsInitAppendCount || 0,
    hlsTsInitSkipCount: this.hlsTsInitSkipCount || 0,
    hlsTsMuxedQuotaRetryCount: this.hlsTsMuxedQuotaRetryCount || 0,
    hlsTsMuxedQuotaAudioResumeCount: this.hlsTsMuxedQuotaAudioResumeCount || 0,
    hlsTsMuxedQuotaVideoResumeCount: this.hlsTsMuxedQuotaVideoResumeCount || 0,
    hlsAppendEpoch: this.hlsAppendEpoch || 0,
    hlsAppendInvalidationCount: this.hlsAppendInvalidationCount || 0,
    hlsStaleAppendAbortCount: this.hlsStaleAppendAbortCount || 0,
    hlsStaleRecoveryAbortCount: this.hlsStaleRecoveryAbortCount || 0,
    lastHlsAppendInvalidationReason: this.lastHlsAppendInvalidationReason || '',
    hlsQuotaForwardEvictionCount: this.hlsQuotaForwardEvictionCount || 0,
    hlsQuotaDownswitchCount: this.hlsQuotaDownswitchCount || 0,
    hlsMuxedWatchdogCompletionCount: this.hlsMuxedWatchdogCompletionCount || 0,
    hlsMuxedAppendLedgerSize: countKeys(this.hlsMuxedAppendLedger),
    hlsMuxedPartialCarryCount: this.hlsMuxedPartialCarryCount || 0,
    hlsMuxedLedgerResumeCount: this.hlsMuxedLedgerResumeCount || 0,
    hlsMuxedLedgerCompletionCount: this.hlsMuxedLedgerCompletionCount || 0,
    lastHlsTimestampGenerationKey: this.lastHlsTimestampGenerationKey || '',
    lastHlsFragmentDecodeTime: this.lastHlsFragmentDecodeTime || 0,
    lastHlsFragmentTimestampOffset: this.lastHlsFragmentTimestampOffset || 0,
    schedulerQueueDepth: appendQueueDepth(this.sb),
    schedulerBackpressureCount: this.schedulerBackpressureCount,
    schedulerDrainCount: this.schedulerDrainCount,
    sourceBufferAbortCount: this.sourceBufferAbortCount || 0,
    hlsSegmentLedgerReconcileCount: this.hlsSegmentLedgerReconcileCount || 0,
    hlsSegmentLedgerInvalidationCount: this.hlsSegmentLedgerInvalidationCount || 0,
    sourceBufferMutationTimeoutCount: sourceBufferMutationStat(this, '_nativeMutationTimeoutCount'),
    sourceBufferMutationAbortCount: sourceBufferMutationStat(this, '_nativeMutationAbortCount'),
    sourceBufferMissedUpdateEndCount: sourceBufferMutationStat(this, '_nativeMutationMissedUpdateEndCount'),
    startupBufferComplete: this.startupBufferComplete,
    startupBufferMs: this.startupBufferMs,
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
    lastSwitchReason: this.lastSwitchReason,
    variantSwitchInFlight: !!this.variantSwitchInFlight,
    pendingManualVariantId: this.pendingManualVariantSwitch ? this.pendingManualVariantSwitch.variantId : '',
    pendingAudioTrackId: this.pendingAudioTrackSwitch ? this.pendingAudioTrackSwitch.id : '',
    trackTransitionInFlight: !!this.trackTransitionInFlight,
    trackTransitionReason: this.trackTransitionInFlight ? this.trackTransitionInFlight.reason : '',
    trackTransitionCommitCount: this.trackTransitionCommitCount || 0,
    trackTransitionRollbackCount: this.trackTransitionRollbackCount || 0,
    trackTransitionRollbackFailureCount: this.trackTransitionRollbackFailureCount || 0,
    transmuxedSegmentCount: this.transmuxedSegmentCount,
    transmuxedVideoSegmentCount: this.transmuxedVideoSegmentCount,
    transmuxedAudioSegmentCount: this.transmuxedAudioSegmentCount,
    transmuxerProvider: this.tsTransmuxerProvider,
    transmuxerLoadMs: this.tsTransmuxerLoadMs,
    muxedTsAudio: !!this.muxedTsAudio,
    encryptedSegmentCount: this.encryptedSegmentCount,
    encryptedInitSegmentCount: this.encryptedInitSegmentCount || 0,
    hlsKeyFetchCount: this.keyFetchCount,
    hlsKeyCacheHitCount: this.keyCacheHitCount,
    lastDecryptionError: this.lastDecryptionError,
    hlsEncryptionMethod: this.hlsEncryptionMethod || '',
    hlsKeyFormat: this.hlsKeyFormat || '',
    nativeUnsupportedReason: this.nativeUnsupportedReason || '',
    nativeRecoveryAttemptCount: this.nativeRecoveryAttemptCount || 0,
    nativeRecoverySuccessCount: this.nativeRecoverySuccessCount || 0,
    lastNativeRecoveryReason: this.lastNativeRecoveryReason || '',
    liveWindow: this.getLiveRange(),
    liveWindowStart: this.liveWindow ? this.liveWindow.start : 0,
    liveWindowEnd: this.liveWindow ? this.liveWindow.end : 0,
    liveLatency: this.liveLatency,
    atLiveEdge: this.atLiveEdge,
    liveCatchupRateResetCount: this.liveCatchupRateResetCount || 0,
    effectiveBufferingGoal: this._bufferAheadGoal(),
    effectiveBufferBehind: this._bufferBehindGoal(),
    lowLatencyPlaylist: !!this.lowLatencyPlaylist,
    partialSegmentCount: this.partialSegmentCount || 0,
    partialSegmentRequestCount: this.partialSegmentRequestCount || 0,
    partialSegmentAppendCount: this.partialSegmentAppendCount || 0,
    partialSegmentFallbackCount: this.partialSegmentFallbackCount || 0,
    partialSegmentGapCount: this.partialSegmentGapCount || 0,
    preloadHintRequestCount: this.preloadHintRequestCount || 0,
    preloadHintCount: this.preloadHintCount || 0,
    preloadHintReuseCount: this.preloadHintReuseCount || 0,
    preloadHintDiscardCount: this.preloadHintDiscardCount || 0,
    renditionReportCount: this.renditionReportCount || 0,
    skippedSegmentCount: this.skippedSegmentCount || 0,
    iframeVariantCount: this.iframeVariantCount || 0,
    iframePlaylistRequestCount: this.iframePlaylistRequestCount || 0,
    iframeSegmentCount: this.iframeSegmentCount || 0,
    iframeTracks: this.getIFrameTracks ? this.getIFrameTracks() : [],
    lastIFramePlaylistError: this.lastIFramePlaylistError || '',
    imageVariantCount: this.imageVariantCount || 0,
    imagePlaylistRequestCount: this.imagePlaylistRequestCount || 0,
    imageSegmentCount: this.imageSegmentCount || 0,
    lastImagePlaylistError: this.lastImagePlaylistError || '',
    contentSteeringUri: this.contentSteeringUri || '',
    contentSteeringReloadUri: this.contentSteeringReloadUri || '',
    contentSteeringPathwayId: this.contentSteeringPathwayId || '',
    contentSteeringPriority: this.contentSteeringPriority || [],
    contentSteeringTtl: this.contentSteeringTtl || 0,
    contentSteeringRequestCount: this.contentSteeringRequestCount || 0,
    contentSteeringSwitchCount: this.contentSteeringSwitchCount || 0,
    lastContentSteeringError: this.lastContentSteeringError || '',
    manifestCompatibilityWarnings: this.manifestCompatibilityWarnings,
    droppedFrames: quality ? quality.droppedVideoFrames : 0,
    totalFrames: quality ? quality.totalVideoFrames : 0,
    fatalError: this.fatalError || ''
  };
};

NativeHlsProvider.prototype._onWaiting = function () {
  if (this._jumpManifestGap && this._jumpManifestGap()) return;
  if (this._maybeEndVodStream && this._maybeEndVodStream()) return;
  if (endedVodSchedulerIsIdle(this)) return;
  if (this.rebufferStartedAt || this.video.paused || this.video.seeking) return;
  this.rebufferStartedAt = performance.now();
  this.rebufferCount++;
  this.engine._telemetry.record('rebuffer-start');
  // `waiting` is a stronger signal than the periodic no-progress watchdog.
  // Start the cheap refill immediately, then verify it shortly before
  // escalating to a SourceBuffer rebuild. Waiting for two full watchdog
  // intervals made an otherwise recoverable live underrun visible for
  // several extra seconds.
  this.reportStall();
  // A nominal buffered range can still be a decoder/timestamp deadlock.
  // Confirm a persistent waiting state promptly instead of leaving the
  // global 14-second clock watchdog as the only escape hatch.
  scheduleStallRecoveryVerification(
    this,
    this.stallRecoveryStage === 1 ? 1 : 0,
    this.stallRecoveryStage === 1 ? STALL_REFILL_VERIFICATION_MS : 2000,
    true
  );
};

NativeHlsProvider.prototype._onPlaying = function () {
  resetProviderStallRecovery(this, 'hls-stall');
  if (!this.rebufferStartedAt) {
    if (this.lastError === 'stall' || this.lastError === 'buffer-underrun' || this.lastError === 'hls-stall') this.lastError = '';
    return;
  }
  this.rebufferDuration += (performance.now() - this.rebufferStartedAt) / 1000;
  this.rebufferStartedAt = 0;
  if (this.lastError === 'stall' || this.lastError === 'buffer-underrun' || this.lastError === 'hls-stall') this.lastError = '';
  this.engine._telemetry.record('rebuffer-end');
};

NativeHlsProvider.prototype._addTimelineRegions = function (regions) {
  addTimelineRegions(this, regions);
};

NativeHlsProvider.prototype.quiesce = function (reason) {
  if (this._terminalQuiesced) return false;
  this._terminalQuiesced = true;
  this.destroyed = true;
  invalidateSeekOperation(this);
  if (this.trackTransitionInFlight && this.trackTransitionInFlight.controller) {
    try { this.trackTransitionInFlight.controller.abort(); } catch (e) {}
  }
  invalidateHlsAppendTransactions(this, reason || 'terminal');
  try { this._abortRequests(); } catch (e) {}
  this.trackTransitionGeneration = (this.trackTransitionGeneration || 0) + 1;
  this.trackTransitionInFlight = null;
  this.variantSwitchInFlight = false;
  this.nativeRecoveryInProgress = false;
  this.pendingManualVariantSwitch = null;
  this.pendingAudioTrackSwitch = null;
  this.playlistRefreshGeneration++;
  this.playlistRefreshPromise = null;
  this.playlistRefreshKey = '';
  this.playlistRefreshReasonInFlight = '';
  this.trackLifecyclePromise = null;
  clearVodEndOfStreamState(this);
  clearTimeout(this.playlistRefreshTimer);
  this.playlistRefreshTimer = 0;
  clearTimeout(this.stallRecoveryVerificationTimer);
  this.stallRecoveryVerificationTimer = 0;
  this.stallRecoveryVerificationAt = 0;
  disconnectProviderViewport(this);
  if (this._boundWaiting) this.video.removeEventListener('waiting', this._boundWaiting);
  if (this._boundPlaying) this.video.removeEventListener('playing', this._boundPlaying);
  if (this._boundTick) this.video.removeEventListener('timeupdate', this._boundTick);
  if (this._boundNativeTextCueUpdate) {
    this.video.removeEventListener('timeupdate', this._boundNativeTextCueUpdate);
    this.video.removeEventListener('seeking', this._boundNativeTextCueUpdate);
  }
  if (this._boundSeeking) this.video.removeEventListener('seeking', this._boundSeeking);
  if (this._boundSeeked) this.video.removeEventListener('seeked', this._boundSeeked);
  this.controllers.forEach(function (controller) { try { controller.abort(); } catch (e) {} });
  this.controllers = [];
  this.activeRanges = {};
  return true;
};

NativeHlsProvider.prototype.destroy = function () {
  this.quiesce('destroy');
  try { if (this.mediaSource && this.mediaSource.readyState === 'open') this.mediaSource.endOfStream(); } catch (e) {}
  if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
};

export {
  hlsStartupMediaWorkInFlight,
  NativeHlsProvider,
};
