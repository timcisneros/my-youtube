import { appendHlsInitBuffer, hlsTrackInitialTimestampGenerationKey } from './hls-init-buffer.js';
import { abortError, clonePlain } from './media-utils.js';
import {
  allSegmentsDeclaredGap,
  hlsInitSegmentKey,
  invalidateHlsAppendTransactions,
  markSegmentsCoveredByBuffer,
  markSegmentsUnappended,
  reconcileHlsSegmentLedgers,
  waitForVodSourceBufferQueue,
} from './provider-buffering.js';
import { mime } from './provider-quality.js';
import { waitForSourceBufferIdle } from './source-buffer.js';

export function appendHlsTrackInitIfNeeded(kind, force) {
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
}

export function restoreHlsTrackSourceBuffer(kind, desired, generation) {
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
}

export function transitionHlsTrackSourceBuffer(kind, suppress, generation) {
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
}

export function applyHlsTrackLifecycle(generation) {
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
}

export function reconcileHlsTrackLifecycle(generation) {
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
}

export function beginHlsTrackTransition(reason) {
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
}

export function isHlsTrackTransitionCurrent(transaction) {
  return this._ownsTrackTransition(transaction) && !transaction.cancelled;
}

export function ownsHlsTrackTransition(transaction) {
  return !!(
    transaction
    && !this.destroyed
    && this.trackTransitionInFlight === transaction
    && this.trackTransitionGeneration === transaction.generation
  );
}

export function finishHlsTrackTransition(transaction, committed) {
  if (!transaction || this.trackTransitionInFlight !== transaction) return false;
  if (committed) this.trackTransitionCommitCount = (this.trackTransitionCommitCount || 0) + 1;
  this.trackTransitionInFlight = null;
  return true;
}

export function cancelHlsTrackTransitionForViewerIntent() {
  var transaction = this.trackTransitionInFlight;
  if (!transaction || transaction.cancelled) return false;
  transaction.cancelled = true;
  this.playlistRefreshGeneration = (this.playlistRefreshGeneration || 0) + 1;
  if (transaction.controller) {
    try { transaction.controller.abort(); } catch (e) {}
  }
  this._abortRequests();
  return true;
}

export function rollbackHlsTrackTransition(transaction) {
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
}

export function flushPendingHlsTrackSwitch() {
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
}

function assertHlsTrackTransitionCurrent(provider, generation) {
  if (
    !provider
    || provider.destroyed
    || generation !== (provider.trackTransitionGeneration || 0)
    || !provider.mediaSource
    || provider.mediaSource.readyState !== 'open'
  ) throw abortError();
}

function captureHlsTrackSourceBufferState(provider, kind) {
  var isAudio = kind === 'audio';
  var sourceBuffer = isAudio ? provider.audioSb : provider.sb;
  return {
    exists: !!sourceBuffer,
    sourceBuffer: sourceBuffer || null,
    mime: (isAudio ? provider.audioSourceBufferMime : provider.videoSourceBufferMime) || '',
    initKey: (isAudio ? provider._appendedAudioInitKey : provider._appendedVideoInitKey) || '',
    initGenerationKey: (isAudio ? provider._appendedAudioInitGenerationKey : provider._appendedVideoInitGenerationKey) || '',
    initSegment: (isAudio ? provider._sourceBufferAudioInitSegment : provider._sourceBufferVideoInitSegment)
      || (isAudio ? provider.audioInitSegment : provider.initSegment)
      || null
  };
}

function snapshotOwnProperties(target) {
  var properties = {};
  if (!target) return properties;
  for (var key in target) {
    if (Object.prototype.hasOwnProperty.call(target, key)) properties[key] = target[key];
  }
  return properties;
}

function restoreOwnProperties(target, properties) {
  if (!target) return;
  for (var key in target) {
    if (Object.prototype.hasOwnProperty.call(target, key) && !Object.prototype.hasOwnProperty.call(properties, key)) delete target[key];
  }
  for (var name in properties) {
    if (Object.prototype.hasOwnProperty.call(properties, name)) target[name] = properties[name];
  }
}

function snapshotHlsObjects(objects) {
  return (objects || []).map(function (target) {
    return { target: target, properties: snapshotOwnProperties(target) };
  });
}

function hlsSegmentObjects(segments) {
  var objects = [];
  for (var i = 0; segments && i < segments.length; i++) {
    objects.push(segments[i]);
    var parts = segments[i].parts || [];
    for (var p = 0; p < parts.length; p++) objects.push(parts[p]);
  }
  return objects;
}

function hlsPreloadHintObjects(provider) {
  var objects = [];
  function collect(track) {
    var hints = track && track._preloadHintSegments ? track._preloadHintSegments : {};
    for (var key in hints) {
      if (Object.prototype.hasOwnProperty.call(hints, key) && objects.indexOf(hints[key]) === -1) objects.push(hints[key]);
    }
  }
  collect(provider);
  for (var i = 0; provider && provider.audioRenditions && i < provider.audioRenditions.length; i++) collect(provider.audioRenditions[i]);
  return objects;
}

function restoreHlsObjects(snapshots) {
  for (var i = 0; snapshots && i < snapshots.length; i++) {
    restoreOwnProperties(snapshots[i].target, snapshots[i].properties);
  }
}

export function captureHlsTrackTransitionState(provider) {
  var fields = [
    'activeVariant', 'activeAudio', 'manualTrackId', 'lastSwitchAt', 'lastSwitchReason',
    'segments', 'initSegment', 'audioSegments', 'audioInitSegment',
    'isTsPlaylist', 'muxedTsAudio', 'lowLatencyPlaylist', 'partialSegmentCount',
    'partialSegmentGapCount', 'partTargetDuration', 'preloadHints', 'serverControl',
    'preloadHintCount', 'renditionReportCount', 'skippedSegmentCount',
    'manifestCompatibilityWarnings', 'videoDuration', 'videoEndList', 'audioEndList',
    'live', 'duration', 'manifestStartTime', 'mediaSequence', 'discontinuitySequence',
    'discontinuityCount', 'targetDuration', 'mediaPlaylistUrl', 'liveWindow', 'mimeType',
    'audioMimeType', 'suppressedVideoGapTrack', 'suppressedAudioGapTrack',
    'suppressedGapTrackCount', '_preloadHintSegments'
  ];
  var values = {};
  for (var i = 0; i < fields.length; i++) values[fields[i]] = provider[fields[i]];
  return {
    fields: values,
    abrEnabled: !!(provider.host?.abrConfig.enabled),
    variants: snapshotHlsObjects(provider.variants),
    audioRenditions: snapshotHlsObjects(provider.audioRenditions),
    videoSegmentObjects: snapshotHlsObjects(hlsSegmentObjects(provider.segments)),
    audioSegmentObjects: snapshotHlsObjects(hlsSegmentObjects(provider.activeAudio && provider.activeAudio.segments)),
    preloadHintObjects: snapshotHlsObjects(hlsPreloadHintObjects(provider)),
    playlistCursorByUrl: clonePlain(provider.playlistCursorByUrl || {}),
    playlistResetCandidateByUrl: clonePlain(provider.playlistResetCandidateByUrl || {}),
    playlistEpochByUrl: clonePlain(provider.playlistEpochByUrl || {}),
    hlsTimestampGenerationByKey: clonePlain(provider.hlsTimestampGenerationByKey || {}),
    videoSourceBuffer: captureHlsTrackSourceBufferState(provider, 'video'),
    audioSourceBuffer: captureHlsTrackSourceBufferState(provider, 'audio')
  };
}

export function restoreHlsTrackTransitionState(provider, snapshot) {
  if (!provider || !snapshot) return;
  for (var key in snapshot.fields) {
    if (Object.prototype.hasOwnProperty.call(snapshot.fields, key)) provider[key] = snapshot.fields[key];
  }
  restoreHlsObjects(snapshot.variants);
  restoreHlsObjects(snapshot.audioRenditions);
  restoreHlsObjects(snapshot.videoSegmentObjects);
  restoreHlsObjects(snapshot.audioSegmentObjects);
  restoreHlsObjects(snapshot.preloadHintObjects);
  provider.playlistCursorByUrl = clonePlain(snapshot.playlistCursorByUrl || {});
  provider.playlistResetCandidateByUrl = clonePlain(snapshot.playlistResetCandidateByUrl || {});
  provider.playlistEpochByUrl = clonePlain(snapshot.playlistEpochByUrl || {});
  provider.hlsTimestampGenerationByKey = clonePlain(snapshot.hlsTimestampGenerationByKey || {});
  provider.host?.setAbrEnabled(snapshot.abrEnabled);
}

function removeHlsGapSourceBuffer(provider, kind, generation) {
  if (!provider || !provider.mediaSource) return Promise.resolve();
  var field = kind === 'audio' ? 'audioSb' : 'sb';
  var sourceBuffer = provider[field];
  if (!sourceBuffer) return Promise.resolve();
  return waitForVodSourceBufferQueue(sourceBuffer).then(function () {
    assertHlsTrackTransitionCurrent(provider, generation == null ? (provider.trackTransitionGeneration || 0) : generation);
    try {
      provider.mediaSource.removeSourceBuffer(sourceBuffer);
      provider[field] = null;
    } catch (e) {}
  });
}
