import {
  MAX_RECOVERY_TRACE_ENTRIES,
  MAX_SOURCE_FAILOVER_ATTEMPTS,
  RECOVERY_STABLE_RESET_MS,
} from './config.js';
import { createPlaybackFailure } from './failures.js';

function PlaybackRecoveryCoordinator(engine, options) {
  options = options || {};
  this.engine = engine;
  this.state = 'idle';
  this.sequence = 0;
  this.activeSourceTicket = null;
  this.failedSources = {};
  this.sourceFailoverAttempts = 0;
  this.providerRepairAttempts = 0;
  this.networkHoldCount = 0;
  this.exhaustedCount = 0;
  this.stableSince = 0;
  this.stableMediaTime = 0;
  this.lastProgressTime = 0;
  this.maxSourceFailoverAttempts = Math.max(1,
    Number(options.maxSourceFailoverAttempts) || MAX_SOURCE_FAILOVER_ATTEMPTS);
  this.stableResetMs = Math.max(1000,
    Number(options.stableResetMs) || RECOVERY_STABLE_RESET_MS);
  this.trace = [];
}

PlaybackRecoveryCoordinator.prototype._transition = function (state, failure, metadata) {
  var previousState = this.state;
  this.state = state;
  var entry = {
    sequence: ++this.sequence,
    state: state,
    previousState: previousState,
    code: failure && failure.code ? failure.code : '',
    kind: failure && failure.kind ? failure.kind : '',
    action: failure && failure.recoveryAction ? failure.recoveryAction : '',
    at: Date.now(),
    metadata: metadata || {}
  };
  this.trace.push(entry);
  if (this.trace.length > MAX_RECOVERY_TRACE_ENTRIES) this.trace.shift();
  this.engine.emit('recovery-state', entry);
  if (this.engine._player) this.engine._player.emit('recoverystatechanged', entry);
  return entry;
};

PlaybackRecoveryCoordinator.prototype.beginNetworkHold = function (failure) {
  this.networkHoldCount++;
  this.stableSince = 0;
  this._transition('network-hold', failure);
};

PlaybackRecoveryCoordinator.prototype.endNetworkHold = function () {
  this._transition('rebuffering', null, { resumed: true });
};

PlaybackRecoveryCoordinator.prototype.noteProviderRepair = function (failure) {
  this.providerRepairAttempts++;
  this.stableSince = 0;
  this._transition('provider-repair', failure, { attempt: this.providerRepairAttempts });
};

PlaybackRecoveryCoordinator.prototype.noteTerminalCandidate = function (failure) {
  this.stableSince = 0;
  this._transition(
    failure.recoveryAction === 'source-failover' && failure.retryable ? 'source-required' : 'terminal',
    failure
  );
};

PlaybackRecoveryCoordinator.prototype.requestSourceFailover = function (failure) {
  failure = createPlaybackFailure(failure && failure.error ? failure.error : failure, failure || {});
  if (failure.recoveryAction !== 'source-failover' || !failure.retryable || failure.permanent) return null;
  if (this.activeSourceTicket) {
    return Object.assign({ alreadyActive: true }, this.activeSourceTicket);
  }
  if (this.sourceFailoverAttempts >= this.maxSourceFailoverAttempts) {
    this.exhaustedCount++;
    this._transition('terminal', failure, { exhausted: true });
    this.engine._telemetry.record('recovery-exhausted', {
      lastError: failure.code,
      recoveryState: this.state,
      sourceFailoverAttempts: this.sourceFailoverAttempts
    });
    return null;
  }
  this.sourceFailoverAttempts++;
  var failedSource = failure.source === 'native-hls' ? 'hls'
    : failure.source === 'native-dash' ? 'dash'
      : failure.source === 'native-url' ? 'progressive' : '';
  if (failedSource) this.failedSources[failedSource] = true;
  var ticket = {
    id: this.sequence + 1,
    failure: failure,
    attempt: this.sourceFailoverAttempts,
    avoidSource: failedSource,
    avoidSources: Object.keys(this.failedSources),
    sourceRetryPolicy: failure.sourceRetryPolicy,
    resumeTime: failure.at > 0 ? failure.at : Math.max(
      Number(this.engine.video && this.engine.video.currentTime) || 0,
      Number(this.engine.lastGoodTime) || 0
    )
  };
  this.activeSourceTicket = ticket;
  this.engine._recovering = true;
  this.engine._setState('recovering');
  this._transition('source-failover', failure, {
    attempt: ticket.attempt,
    avoidSource: ticket.avoidSource,
    avoidSources: ticket.avoidSources.slice()
  });
  this.engine._telemetry.record('source-failover', {
    lastError: failure.code,
    recoveryState: this.state,
    sourceFailoverAttempts: this.sourceFailoverAttempts
  });
  return ticket;
};

PlaybackRecoveryCoordinator.prototype.completeSourceFailover = function (ticket, success, error) {
  if (!ticket || !this.activeSourceTicket || ticket.id !== this.activeSourceTicket.id) return false;
  this.activeSourceTicket = null;
  this.engine._recovering = false;
  if (success) {
    this._transition(this.state === 'stable' ? 'stable' : 'rebuffering', ticket.failure, {
      attempt: ticket.attempt,
      completed: true
    });
    return true;
  }
  var selectedProvider = ticket.selectedSource === 'hls' ? 'native-hls'
    : ticket.selectedSource === 'dash' ? 'native-dash'
      : ticket.selectedSource === 'progressive' ? 'native-url' : '';
  var failure = createPlaybackFailure(error, {
    source: selectedProvider || this.engine._providerName || ticket.failure.source,
    provider: selectedProvider || this.engine._providerName || ticket.failure.provider,
    phase: 'runtime',
    generation: this.engine._loadGeneration,
    at: ticket.resumeTime,
    cause: ticket.failure.code
  });
  this._transition('terminal', failure, { attempt: ticket.attempt, completed: false });
  return false;
};

PlaybackRecoveryCoordinator.prototype.selectSource = function (ticket, source) {
  if (!ticket || !this.activeSourceTicket || ticket.id !== this.activeSourceTicket.id) return false;
  if (source !== 'hls' && source !== 'dash' && source !== 'progressive') return false;
  ticket.selectedSource = source;
  this.activeSourceTicket.selectedSource = source;
  return true;
};

PlaybackRecoveryCoordinator.prototype.notePlaying = function () {
  var now = Date.now();
  this.stableSince = now;
  this.stableMediaTime = Number(this.engine.video && this.engine.video.currentTime) || 0;
  this.lastProgressTime = this.stableMediaTime;
  this._transition('stable', null);
};

PlaybackRecoveryCoordinator.prototype.noteProgress = function (mediaTime) {
  mediaTime = Number(mediaTime) || 0;
  if (mediaTime <= this.lastProgressTime + 0.1) return;
  this.lastProgressTime = mediaTime;
  // A resumed MediaSource does not consistently emit a second `playing`
  // event. Actual clock movement is the authoritative recovery signal.
  if (this.state === 'rebuffering' || this.state === 'provider-repair') {
    this.stableSince = Date.now();
    this.stableMediaTime = mediaTime;
    this._transition('stable', null, { resumedByProgress: true });
    return;
  }
  if (!this.stableSince || this.state !== 'stable') return;
  if (Date.now() - this.stableSince < this.stableResetMs || mediaTime - this.stableMediaTime < 5) return;
  if (this.sourceFailoverAttempts || this.providerRepairAttempts) {
    this.sourceFailoverAttempts = 0;
    this.providerRepairAttempts = 0;
    this.failedSources = {};
    this._transition('stable', null, { budgetsReset: true });
  }
  this.stableSince = Date.now();
  this.stableMediaTime = mediaTime;
};

PlaybackRecoveryCoordinator.prototype.snapshot = function () {
  return {
    recoveryState: this.state,
    sourceFailoverAttempts: this.sourceFailoverAttempts,
    providerRepairAttempts: this.providerRepairAttempts,
    networkHoldCount: this.networkHoldCount,
    recoveryExhaustedCount: this.exhaustedCount,
    failedSources: Object.keys(this.failedSources),
    recoveryTrace: this.trace.slice()
  };
};

PlaybackRecoveryCoordinator.prototype.reset = function () {
  this.state = 'idle';
  this.sequence = 0;
  this.activeSourceTicket = null;
  this.sourceFailoverAttempts = 0;
  this.providerRepairAttempts = 0;
  this.networkHoldCount = 0;
  this.exhaustedCount = 0;
  this.failedSources = {};
  this.stableSince = 0;
  this.stableMediaTime = 0;
  this.lastProgressTime = 0;
  this.trace = [];
};

export {
  PlaybackRecoveryCoordinator,
};
