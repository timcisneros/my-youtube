import { captureHlsTrackTransitionState, restoreHlsTrackTransitionState } from './hls-track-transitions.js';
import { parseHlsPlaylist } from './hls-manifest.js';
import {
  cloneHlsRefreshValue,
  createHlsPlaylistRefreshDraft,
  hlsBlockingReloadUrl,
  hlsCursorAdvanced,
  hlsDeliveryCursor,
  hlsEpochTrackWindowsCompatible,
  hlsTrackRefreshOutcome,
  settleHlsPlaylistApplication,
  settleHlsPlaylistFetch,
} from './manifest-refresh.js';
import { abortError, clonePlain } from './media-utils.js';
import { MIN_BUFFER_AHEAD, SEGMENT_REQUEST_TIMEOUT_MS } from './playback-config.js';
import { countKeys, wait } from './runtime-utils.js';

function hlsReloadTimeoutMs(url, track, targetDuration, scheduledRefresh) {
  var timeoutMs = Math.max(1500, Math.min(10000, (targetDuration || 2) * 2000));
  if (!scheduledRefresh || track.serverControl?.canBlockReload) return timeoutMs;
  try {
    var parsed = new URL(url, window.location.href);
    if (parsed.origin === window.location.origin && /^\/api\/stream\/[^/]+\/hls-proxy$/.test(parsed.pathname)) {
      // Proxied playlists share the upstream queue and connection deadline
      // with media segments. Wait for the proxy to finish or report an error.
      return SEGMENT_REQUEST_TIMEOUT_MS;
    }
  } catch (err) {
    return timeoutMs;
  }
  return timeoutMs;
}

export function fetchHlsReloadPlaylist(url, track, useDeliveryDirectives, timeoutMs, signal) {
  var self = this;
  var requestUrl = useDeliveryDirectives ? hlsBlockingReloadUrl(url, track) : url;
  var requestOptions = { timeoutMs: timeoutMs, signal: signal, holdOnTimeout: false };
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
}

export function refreshHlsAudioOnlyPlaylist(reason) {
  var self = this;
  var selectedAudio = this.activeAudio;
  if (!selectedAudio || !selectedAudio.url) return Promise.reject(new Error('hls-audio-only-refresh-unavailable'));
  var refreshKey = 'audio-only|' + selectedAudio.url;
  if (this.playlistRefreshPromise && this.playlistRefreshKey === refreshKey) return this.playlistRefreshPromise;
  var refreshGeneration = (this.playlistRefreshGeneration || 0) + 1;
  this.playlistRefreshGeneration = refreshGeneration;
  var beforeAudio = hlsDeliveryCursor(selectedAudio);
  var blockingRefresh = this.live && (reason === 'live' || reason === 'live-low-buffer');
  var refreshTimeoutMs = hlsReloadTimeoutMs(selectedAudio.url, selectedAudio, selectedAudio.targetDuration || this.targetDuration, blockingRefresh);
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
}

export function refreshHlsMediaPlaylist(reason, recoveryTrackKind) {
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
        return refreshHlsMediaPlaylist.call(self, reason, recoveryTrackKind);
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
    var videoTimeoutMs = hlsReloadTimeoutMs(selectedVariant.url, self, self.targetDuration, blockingRefresh);
    var videoPlaylist = self._fetchReloadPlaylist(selectedVariant.url, self, blockingRefresh, videoTimeoutMs, transitionSignal);
    var videoFetch = settleHlsPlaylistFetch(videoPlaylist, 'video', videoTimeoutMs);
    var audioFetch = Promise.resolve(null);
    if (selectedAudio && selectedAudio.url) {
      var audioTimeoutMs = hlsReloadTimeoutMs(selectedAudio.url, selectedAudio, self.targetDuration, blockingRefresh);
      var audioPlaylist = self._fetchReloadPlaylist(selectedAudio.url, selectedAudio, blockingRefresh, audioTimeoutMs, transitionSignal);
      audioFetch = settleHlsPlaylistFetch(audioPlaylist, 'audio', audioTimeoutMs);
    }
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
            self.host.emitPlayerEvent('variantchanged');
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
}

export function maybeRefreshHlsLiveLowBuffer(ahead) {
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
}

export function scheduleHlsPlaylistRefresh() {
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
}

export function hlsPlaylistRefreshDelay() {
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
}

export function evictExpiredHlsLiveSegments() {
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
}

export function hlsStartupMediaWorkInFlight(provider) {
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
