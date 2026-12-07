import { abortError } from './media-utils.js';
import { SEGMENT_BUSY_WATCHDOG_MS } from './playback-config.js';
import { videoQualityDescriptor } from './provider-quality.js';

export function createDashAppendTransaction(provider, rep, seg, sb, enforceOwnership) {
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

export function dashAppendTransactionIsCurrent(provider, transaction) {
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

export function assertDashAppendTransactionCurrent(provider, transaction) {
  if (dashAppendTransactionIsCurrent(provider, transaction)) return;
  if (provider && transaction && !transaction.staleAbortRecorded) {
    transaction.staleAbortRecorded = true;
    provider.dashStaleAppendAbortCount = (provider.dashStaleAppendAbortCount || 0) + 1;
  }
  throw abortError();
}

export function dashAppendTransactionGuard(provider, transaction) {
  return function () {
    assertDashAppendTransactionCurrent(provider, transaction);
  };
}

export function updateDashTransactionSourceBuffer(provider, transaction, kind, replacement) {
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

export function assertDashSourceBufferTransactionCurrent(provider, transaction) {
  if (dashSourceBufferTransactionIsControl(provider, transaction)) {
    assertDashControlTransitionCurrent(provider, transaction);
    return;
  }
  assertDashAppendTransactionCurrent(provider, transaction);
}

export function dashAppendWorkInFlight(provider, exceptTransaction) {
  if (!provider) return false;
  var reps = [provider.activeVideo, provider.audio];
  for (var i = 0; i < reps.length; i++) {
    if (!reps[i]) continue;
    if (reps[i]._appendOwner && reps[i]._appendOwner !== exceptTransaction) return true;
    if (reps[i]._appending && (!exceptTransaction || reps[i]._appendOwner !== exceptTransaction)) return true;
  }
  return false;
}

export function waitForDashAppendTopologyPeers(provider, transaction) {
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

export function beginDashControlTransition(provider, kind, target, clearBuffer, reason) {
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

export function dashControlTransitionIsCurrent(provider, transaction) {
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

export function assertDashControlTransitionCurrent(provider, transaction) {
  if (dashControlTransitionIsCurrent(provider, transaction)) return;
  if (provider && transaction && !transaction.staleAbortRecorded) {
    transaction.staleAbortRecorded = true;
    provider.dashStaleControlTransitionAbortCount = (provider.dashStaleControlTransitionAbortCount || 0) + 1;
  }
  throw abortError();
}

export function dashControlTransitionGuard(provider, transaction) {
  return function () {
    assertDashControlTransitionCurrent(provider, transaction);
  };
}

export function finishDashControlTransition(provider, transaction, committed) {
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

export function releaseStaleDashControlTransition(provider, transaction, reason) {
  if (!provider || !transaction || provider.dashControlTransitionInFlight !== transaction) return false;
  queueDashSourceBufferConfigurationReconciliation(provider, transaction, reason || 'stale-control-transition');
  provider.dashControlTransitionInFlight = null;
  if (transaction.kind === 'video') provider.videoSwitchInFlight = false;
  if (transaction.kind === 'audio') provider.audioSwitchInFlight = false;
  if (transaction.kind === 'recovery') provider.nativeRecoveryInProgress = false;
  provider.dashStaleControlTransitionReleaseCount = (provider.dashStaleControlTransitionReleaseCount || 0) + 1;
  return true;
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

export function markDashSourceBufferConfigurationMutation(provider, transaction, kind) {
  assertDashControlTransitionCurrent(provider, transaction);
  return recordDashSourceBufferConfigurationMutation(provider, transaction, kind);
}

export function markDashAppendSourceBufferConfigurationMutation(provider, transaction, kind, generationKey) {
  assertDashAppendTransactionCurrent(provider, transaction);
  var epoch = recordDashSourceBufferConfigurationMutation(provider, transaction, kind);
  transaction.configurationGenerationKeys = transaction.configurationGenerationKeys || {};
  transaction.configurationGenerationKeys[kind] = generationKey || '';
  if (transaction.rep) transaction.rep._appendedInitKey = '';
  return epoch;
}

export function dashSourceBufferReconcilePendingHasEntries(pending) {
  return !!(pending && (pending.video || pending.audio));
}

export function queueDashSourceBufferConfigurationReconciliation(provider, transaction, reason) {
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

export function queueDashAppendSourceBufferConfigurationReconciliation(provider, reason) {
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

export function commitDashSourceBufferConfiguration(provider, transaction) {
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

export function invalidateDashControlTransition(provider, reason) {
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
