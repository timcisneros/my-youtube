import { videoQualityDescriptor } from './buffered-video-quality.js';
import { abortError } from './failures.js';
import { sourceBufferCoversSegment } from './media-source.js';
import { segmentKey } from './segment-identity.js';

function invalidateHlsAppendTransactions(provider, reason) {
  if (!provider) return 0;
  provider.hlsAppendEpoch = (provider.hlsAppendEpoch || 0) + 1;
  provider.hlsAppendInvalidationCount = (provider.hlsAppendInvalidationCount || 0) + 1;
  provider.lastHlsAppendInvalidationReason = reason || 'lifecycle-change';
  var ledger = provider.hlsMuxedAppendLedger || {};
  for (var key in ledger) {
    if (!Object.prototype.hasOwnProperty.call(ledger, key)) continue;
    var entry = ledger[key];
    if (entry.audioAppended !== entry.videoAppended && !entry.partialCarryRecorded) {
      entry.partialCarryRecorded = true;
      provider.hlsMuxedPartialCarryCount = (provider.hlsMuxedPartialCarryCount || 0) + 1;
    }
    delete entry.outputs;
    entry.transaction = null;
  }
  return provider.hlsAppendEpoch;
}

function createHlsRecoveryTransaction(provider, epoch, reason) {
  return {
    epoch: epoch,
    reason: reason || 'native-recovery',
    videoSourceBuffer: provider && provider.sb || null,
    audioSourceBuffer: provider && provider.audioSb || null,
    videoTrack: provider || null,
    audioTrack: provider && provider.activeAudio || null,
    videoInitSegment: provider && provider.initSegment || null,
    audioInitSegment: provider && provider.audioInitSegment || null,
    staleAbortRecorded: false
  };
}

function hlsRecoveryTransactionIsCurrent(provider, transaction) {
  return !!(
    provider
    && transaction
    && !provider.destroyed
    && (provider.hlsAppendEpoch || 0) === transaction.epoch
    && provider.sb === transaction.videoSourceBuffer
    && provider.audioSb === transaction.audioSourceBuffer
    && provider.activeAudio === transaction.audioTrack
    && provider.initSegment === transaction.videoInitSegment
    && provider.audioInitSegment === transaction.audioInitSegment
  );
}

function assertHlsRecoveryTransactionCurrent(provider, transaction) {
  if (hlsRecoveryTransactionIsCurrent(provider, transaction)) return;
  if (provider && transaction && !transaction.staleAbortRecorded) {
    transaction.staleAbortRecorded = true;
    provider.hlsStaleRecoveryAbortCount = (provider.hlsStaleRecoveryAbortCount || 0) + 1;
  }
  throw abortError();
}

function hlsRecoveryTransactionGuard(provider, transaction) {
  return function () {
    assertHlsRecoveryTransactionCurrent(provider, transaction);
  };
}

function hlsMuxedAppendLedgerKey(seg) {
  return (seg && seg._hlsTimestampGenerationKey || '') + '|' + segmentKey(seg || {});
}

function hlsMuxedAppendLedgerEntry(provider, transaction) {
  provider.hlsMuxedAppendLedger = provider.hlsMuxedAppendLedger || {};
  var key = hlsMuxedAppendLedgerKey(transaction.segment);
  var entry = provider.hlsMuxedAppendLedger[key];
  if (
    !entry
    || entry.videoSourceBuffer !== transaction.primarySourceBuffer
    || entry.audioSourceBuffer !== transaction.audioSourceBuffer
  ) {
    entry = {
      key: key,
      segment: transaction.segment,
      videoSourceBuffer: transaction.primarySourceBuffer,
      audioSourceBuffer: transaction.audioSourceBuffer,
      audioAppended: false,
      videoAppended: false,
      transaction: null,
      partialCarryRecorded: false,
      lastResumeEpoch: -1
    };
    provider.hlsMuxedAppendLedger[key] = entry;
  } else {
    entry.segment = transaction.segment;
    if (entry.audioAppended && !sourceBufferCoversSegment(entry.audioSourceBuffer, transaction.segment)) {
      entry.audioAppended = false;
    }
    if (entry.videoAppended && !sourceBufferCoversSegment(entry.videoSourceBuffer, transaction.segment)) {
      entry.videoAppended = false;
    }
    if (
      entry.audioAppended !== entry.videoAppended
      && entry.lastResumeEpoch !== transaction.epoch
    ) {
      entry.lastResumeEpoch = transaction.epoch;
      provider.hlsMuxedLedgerResumeCount = (provider.hlsMuxedLedgerResumeCount || 0) + 1;
    }
  }
  entry.transaction = transaction;
  transaction.ledgerKey = key;
  return entry;
}

function createHlsAppendTransaction(provider, track, seg) {
  var kind = track && track.kind === 'audio' ? 'audio' : 'video';
  var sourceBufferField = kind === 'audio' ? 'audioSb' : 'sb';
  var primarySourceBuffer = track && track.sb
    ? track.sb
    : (provider ? provider[sourceBufferField] : null);
  var muxed = !!(
    provider
    && kind === 'video'
    && provider.muxedTsAudio
    && provider.audioSb
  );
  var transaction = {
    epoch: provider && provider.hlsAppendEpoch || 0,
    kind: kind,
    track: track || null,
    segment: seg || null,
    sourceBufferField: sourceBufferField,
    primarySourceBuffer: primarySourceBuffer || null,
    audioSourceBuffer: muxed ? provider.audioSb : null,
    muxed: muxed,
    muxedAppendState: null,
    videoQuality: kind === 'video'
      ? videoQualityDescriptor(provider && provider.activeVariant || track)
      : null,
    staleAbortRecorded: false
  };
  if (muxed) transaction.muxedAppendState = hlsMuxedAppendLedgerEntry(provider, transaction);
  return transaction;
}

function hlsAppendTransactionIsCurrent(provider, transaction) {
  if (!provider || !transaction || provider.destroyed) return false;
  if ((provider.hlsAppendEpoch || 0) !== transaction.epoch) return false;
  var currentSourceBuffer = Object.prototype.hasOwnProperty.call(provider, transaction.sourceBufferField)
    ? provider[transaction.sourceBufferField]
    : transaction.track && transaction.track.sb;
  if (currentSourceBuffer !== transaction.primarySourceBuffer) return false;
  if (transaction.track && transaction.track.sb !== transaction.primarySourceBuffer) return false;
  if (transaction.muxed && provider.audioSb !== transaction.audioSourceBuffer) return false;
  return true;
}

function assertHlsAppendTransactionCurrent(provider, transaction) {
  if (hlsAppendTransactionIsCurrent(provider, transaction)) return;
  if (provider && transaction && !transaction.staleAbortRecorded) {
    transaction.staleAbortRecorded = true;
    provider.hlsStaleAppendAbortCount = (provider.hlsStaleAppendAbortCount || 0) + 1;
  }
  throw abortError();
}

function hlsAppendTransactionGuard(provider, transaction) {
  return function () {
    assertHlsAppendTransactionCurrent(provider, transaction);
  };
}

function appendHlsMuxedTsOutputs(provider, videoTrack, seg, outputs, appendState, appendTransaction) {
  appendTransaction = appendTransaction || appendState && appendState.transaction || null;
  appendState = appendState || appendTransaction && appendTransaction.muxedAppendState || {
    audioAppended: false,
    videoAppended: false
  };
  appendState.outputs = outputs;
  appendState.transaction = appendTransaction || appendState.transaction || null;
  appendTransaction = appendState.transaction;
  if (appendTransaction) {
    assertHlsAppendTransactionCurrent(provider, appendTransaction);
    appendTransaction.muxedAppendState = appendState;
  }
  var chain = Promise.resolve();
  if (!appendState.audioAppended) {
    chain = chain.then(function () {
      if (appendTransaction) assertHlsAppendTransactionCurrent(provider, appendTransaction);
      return provider._appendTransmuxedOutput(
        appendTransaction ? appendTransaction.audioSourceBuffer : provider.audioSb,
        outputs[1],
        provider._muxedAudioTrack,
        seg,
        appendTransaction
      );
    }).then(function () {
      appendState.audioAppended = true;
      appendState.partialCarryRecorded = false;
    });
  }
  if (!appendState.videoAppended) {
    chain = chain.then(function () {
      if (appendTransaction) assertHlsAppendTransactionCurrent(provider, appendTransaction);
      return provider._appendTransmuxedOutput(
        appendTransaction ? appendTransaction.primarySourceBuffer : videoTrack.sb,
        outputs[0],
        videoTrack,
        seg,
        appendTransaction
      );
    }).then(function () {
      appendState.videoAppended = true;
      appendState.partialCarryRecorded = false;
    });
  }
  return chain.then(function () {
    if (appendState.audioAppended && appendState.videoAppended) {
      delete appendState.outputs;
      appendState.transaction = null;
      if (
        appendState.key
        && provider.hlsMuxedAppendLedger
        && provider.hlsMuxedAppendLedger[appendState.key] === appendState
      ) {
        delete provider.hlsMuxedAppendLedger[appendState.key];
      }
      provider.hlsMuxedLedgerCompletionCount = (provider.hlsMuxedLedgerCompletionCount || 0) + 1;
    }
  }).catch(function (err) {
    // Quota recovery resumes this exact transaction. Retaining the already
    // generated fragments avoids a second demux/remux and, more importantly,
    // prevents a completed audio append from being duplicated when only the
    // video SourceBuffer ran out of space.
    if (err && err.name === 'AbortError' && appendState.transaction === appendTransaction) {
      delete appendState.outputs;
      appendState.transaction = null;
    }
    try { err._hlsMuxedTsAppendState = appendState; } catch (e) {}
    throw err;
  });
}

export {
  appendHlsMuxedTsOutputs,
  assertHlsAppendTransactionCurrent,
  createHlsAppendTransaction,
  createHlsRecoveryTransaction,
  hlsAppendTransactionGuard,
  hlsAppendTransactionIsCurrent,
  hlsRecoveryTransactionGuard,
  hlsRecoveryTransactionIsCurrent,
  invalidateHlsAppendTransactions,
};
