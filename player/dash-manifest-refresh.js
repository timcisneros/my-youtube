import {
  advanceDynamicTemplateNumberSegments,
  annotateSegmentGeneration,
  parseMPD,
} from './dash-manifest.js';
import { mergeLiveReps, mergeStaticReps, reconcileDashTextRepresentations } from './manifest-refresh.js';
import { mergeUnique } from './media-utils.js';
import { applyProviderPresentationState } from './provider-buffering.js';
import { nativeTerminalError } from './provider-errors.js';
import { addTimelineRegions } from './provider-timeline.js';

export function scheduleDashManifestRefresh(delayMs) {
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
}

export function advanceDashDynamicManifest() {
  if (!this.live || this.destroyed) return false;
  var reps = [];
  if (this.activeVideo) reps.push(this.activeVideo);
  if (this.audio) reps.push(this.audio);
  if (!reps.length || reps.some(function (rep) { return !rep._dynamicTemplateInfo; })) return false;
  var now = Date.now();
  var advanceRepresentation = this._advanceDynamicRepresentation
    || advanceDashDynamicRepresentation;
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
  if (this.host) {
    this.host.recordTelemetry('manifest-refresh', {
      manifestRefreshReason: this.manifestRefreshReason,
      liveLatency: this.liveLatency,
      liveWindowStart: this.liveWindow ? this.liveWindow.start : 0,
      liveWindowEnd: this.liveWindow ? this.liveWindow.end : 0
    });
  }
  this._tick(true);
  return true;
}

export function advanceDashDynamicRepresentation(rep, now, focusTime) {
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
}

export function refreshDashPlaybackManifest(reason, swallowErrors) {
  var self = this;
  if (this.destroyed) return Promise.resolve();
  if (this.manifestRefreshPromise) {
    if (reason === 'media-error' && this.manifestRefreshReasonInFlight !== 'media-error') {
      var causalRefresh = this.manifestRefreshPromise.catch(function () {}).then(function () {
        return refreshDashPlaybackManifest.call(self, reason, false);
      });
      return swallowErrors ? causalRefresh.catch(function () {}) : causalRefresh;
    }
    return swallowErrors ? this.manifestRefreshPromise.catch(function () {}) : this.manifestRefreshPromise;
  }
  var refreshPromise = this.host.fetchManifest(this.manifestUrl).then(function (manifest) {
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
      self.host.recordTelemetry('manifest-refresh', {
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
      self.host.recordTelemetry('manifest-refresh', {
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
    if (textTracksChanged) self.host.emitPlayerEvent('trackschanged');
    self.host.recordTelemetry('manifest-refresh', {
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
    self.host.recordTelemetry('recovery', { lastError: self.lastError });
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
}

export function refreshDashManifest() {
  if (!this.live) return Promise.resolve();
  return refreshDashPlaybackManifest.call(this, 'live', true);
}

export function evictExpiredDashLiveSegments() {
  if (!this.liveWindow) return;
  evictExpiredSegments(this.videoReps, this.liveWindow.start);
  evictExpiredSegments(this.audioReps, this.liveWindow.start);
}

function evictExpiredSegments(reps, windowStart) {
  for (var i = 0; i < reps.length; i++) {
    if (!reps[i].segments) continue;
    for (var j = 0; j < reps[i].segments.length; j++) {
      if (reps[i].segments[j].end < windowStart - 0.1) {
        reps[i].segments[j].appended = false;
        reps[i].segments[j].state = 'expired';
      }
    }
  }
}
