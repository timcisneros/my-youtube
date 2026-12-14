import { SEGMENT_REQUEST_TIMEOUT_MS, STALL_REBUILD_VERIFICATION_MS, STALL_REFILL_VERIFICATION_MS } from './playback-config.js';
import {
  markSegmentsForTime,
  prepareSegmentsForRefill,
  prepareVodStreamRefill,
} from './provider-buffering.js';
import { getBufferAhead, resetProviderStallRecovery, scheduleStallRecoveryVerification } from './provider-timeline.js';

export function resumeDashAfterServerRecovery() {
  if (this.destroyed || !this.host || this.host.destroyed) return false;
  var currentTime = Math.max(
    Number(this.video.currentTime) || 0,
    Number(this.host.lastGoodTime) || 0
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
}

export function reportDashStall(options) {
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
    this.host.recordTelemetry('recovery', { lastError: 'stall' });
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
}

export function resumeHlsAfterServerRecovery() {
  if (this.destroyed || !this.host || this.host.destroyed) return false;
  var currentTime = Math.max(
    Number(this.video.currentTime) || 0,
    Number(this.host.lastGoodTime) || 0
  );
  this.recoveryCount++;
  this.lastError = 'server-recovery';
  resetProviderStallRecovery(this, 'hls-stall');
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
}

export function hlsLiveRefillTimeRemaining(provider, bufferAhead) {
  if (!provider.live || bufferAhead >= 0.5) return 0;
  var now = performance.now();
  var playhead = provider.video.currentTime || 0;
  var deadline = now;
  for (var track of [provider._videoTrack, provider.activeAudio]) {
    for (var segment of track?.segments || []) {
      if (segment.state !== 'fetching' || !Number.isFinite(segment._fetchStartedAt)) continue;
      if (segment.start > playhead + 0.5 || segment.end <= playhead) continue;
      deadline = Math.max(deadline, segment._fetchStartedAt + SEGMENT_REQUEST_TIMEOUT_MS);
    }
  }
  return deadline - now;
}

export function reportHlsStall(options) {
  // A waiting event or a pending verification timer can bypass the engine's
  // network hold. Leave buffered media intact until the provider can refill.
  if (this.host?.serverDown) return;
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
  var ahead = getBufferAhead(this.video);
  if (ahead >= 0.5 && !confirmedNoProgress) return;
  if (this._jumpSmallGap()) return;
  if (this.stallRecoveryStage > 0 && this.trackTransitionInFlight) {
    // The transition owns the track and SourceBuffers. Recheck after it has
    // time to finish so declining a concurrent rebuild cannot end playback.
    scheduleStallRecoveryVerification(this, this.stallRecoveryStage, STALL_REFILL_VERIFICATION_MS, confirmedNoProgress);
    return;
  }
  if (this.stallRecoveryStage > 0) {
    // Rebuilding would cancel the segment that can refill the playhead.
    // Verify again within its existing network deadline.
    var remaining = hlsLiveRefillTimeRemaining(this, ahead);
    if (remaining > 0) {
      scheduleStallRecoveryVerification(this, this.stallRecoveryStage, Math.min(remaining, STALL_REFILL_VERIFICATION_MS), confirmedNoProgress);
      return;
    }
  }
  this.stallReports++;
  this.lastError = 'stall';
  this.host?.recordTelemetry('recovery', { lastError: 'stall' });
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
}
