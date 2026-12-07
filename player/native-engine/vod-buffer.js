import { markStartupBufferReady, playableSegmentEnd } from './buffer-policy.js';
import { vodSourceBufferBusy, waitForVodSourceBufferQueue } from './media-source.js';

function sourceBufferCoversPlayableEnd(sb, expectedEnd) {
  if (!isFinite(expectedEnd) || expectedEnd <= 0 || !sb || !sb.buffered) return true;
  for (var i = 0; i < sb.buffered.length; i++) {
    if (sb.buffered.start(i) < expectedEnd && sb.buffered.end(i) >= expectedEnd - 0.25) return true;
  }
  return false;
}

function bufferedVodTailCoversSegment(provider, segment) {
  if (!provider || provider.live || !provider.video || !segment || segment.gap) return false;
  var expectedEnd = providerPlayableEnd(provider);
  if (!isFinite(expectedEnd) || expectedEnd <= 0) expectedEnd = Number(provider.duration) || 0;
  if (!isFinite(expectedEnd) || expectedEnd <= 0 || segment.end < expectedEnd - 0.25) return false;
  var ranges = provider.video.buffered;
  var currentTime = Number(provider.video.currentTime) || 0;
  if (!ranges || !isFinite(currentTime)) return false;
  try {
    for (var i = 0; i < ranges.length; i++) {
      if (
        currentTime >= ranges.start(i) - 0.05
        && currentTime <= ranges.end(i) + 0.05
        && ranges.end(i) >= expectedEnd - 0.25
      ) return true;
    }
  } catch (e) {}
  return false;
}

function providerPlayableEnd(provider) {
  if (!provider) return 0;
  if (provider.name === 'native-dash' || provider.activeVideo) {
    return Math.max(
      playableSegmentEnd(provider.activeVideo && provider.activeVideo.segments),
      playableSegmentEnd(provider.audio && provider.audio.segments)
    );
  }
  return Math.max(
    playableSegmentEnd(provider.segments),
    playableSegmentEnd(provider.audioSegments)
  );
}

function prepareVodStreamRefill(provider) {
  if (
    !provider
    || provider.live
    || !provider.mediaSource
    || provider.mediaSource.readyState !== 'ended'
  ) return false;
  // An all-gap presentation has no media object that could reopen MSE.
  // Let the media element replay its already-finalized empty timeline
  // without entering a refill state that can never complete.
  if (providerPlayableEnd(provider) <= 0) {
    clearVodEndOfStreamState(provider);
    return false;
  }
  if (provider.vodEndOfStreamRefillPending) return true;
  clearVodEndOfStreamState(provider);
  provider.vodEndOfStreamRefillPending = true;
  provider.vodEndOfStreamReopenCount = (provider.vodEndOfStreamReopenCount || 0) + 1;
  provider.vodFinalDuration = 0;
  return true;
}

function endedVodSchedulerIsIdle(provider) {
  return !!(
    provider
    && provider.mediaSource
    && provider.mediaSource.readyState === 'ended'
    && !provider.vodEndOfStreamRefillPending
  );
}

function scheduleVodEndOfStream(provider, sourceBuffers, delayMs) {
  if (
    !provider
    || provider.destroyed
    || !provider.vodEndOfStreamPending
    || provider._vodEndOfStreamScheduled
  ) return;
  provider._vodEndOfStreamScheduled = true;
  Promise.all((sourceBuffers || []).filter(Boolean).map(waitForVodSourceBufferQueue)).then(function () {
    if (provider.destroyed || !provider.vodEndOfStreamPending) {
      provider._vodEndOfStreamScheduled = false;
      return;
    }
    function retry() {
      provider._vodEndOfStreamRetryTimer = 0;
      provider._vodEndOfStreamScheduled = false;
      if (!provider.destroyed && provider.vodEndOfStreamPending && provider._maybeEndVodStream) {
        provider._maybeEndVodStream();
      }
    }
    if (delayMs > 0) {
      provider._vodEndOfStreamRetryTimer = setTimeout(retry, delayMs);
    } else {
      retry();
    }
  });
}

function finalizeVodEndOfStream(provider, sourceBuffers) {
  if (!provider || provider.destroyed || !provider.mediaSource) return false;
  if (provider.mediaSource.readyState === 'ended') {
    provider.vodEndOfStreamPending = false;
    provider._vodEndOfStreamRetryAttempt = 0;
    return false;
  }
  if (provider.mediaSource.readyState !== 'open') return false;
  sourceBuffers = (sourceBuffers || []).filter(Boolean);
  if (sourceBuffers.some(vodSourceBufferBusy)) {
    scheduleVodEndOfStream(provider, sourceBuffers, 0);
    return false;
  }
  try {
    provider.mediaSource.endOfStream();
    provider.vodEndOfStreamPending = false;
    provider._vodEndOfStreamRetryAttempt = 0;
    if (provider._vodEndOfStreamRetryTimer) clearTimeout(provider._vodEndOfStreamRetryTimer);
    provider._vodEndOfStreamRetryTimer = 0;
    provider.vodEndOfStreamCount = (provider.vodEndOfStreamCount || 0) + 1;
    provider.vodEndOfStreamRefillPending = false;
    provider.vodFinalDuration = providerPlayableEnd(provider);
    // A terminal all-gap playlist has a valid empty presentation but can
    // never append media. Resolve startup once MSE has accepted its end so
    // callers can observe the ended state instead of timing out.
    if (!provider.startupBufferComplete && provider.vodFinalDuration <= 0) {
      markStartupBufferReady(provider);
    }
    return true;
  } catch (e) {
    provider.vodEndOfStreamRetryCount = (provider.vodEndOfStreamRetryCount || 0) + 1;
    provider._vodEndOfStreamRetryAttempt = (provider._vodEndOfStreamRetryAttempt || 0) + 1;
    scheduleVodEndOfStream(
      provider,
      sourceBuffers,
      Math.min(1000, 50 * Math.pow(2, Math.min(4, provider._vodEndOfStreamRetryAttempt - 1)))
    );
    return false;
  }
}

function clearVodEndOfStreamState(provider) {
  if (!provider) return;
  provider.vodEndOfStreamPending = false;
  provider.vodEndOfStreamRefillPending = false;
  provider._vodEndOfStreamScheduled = false;
  provider._vodEndOfStreamRetryAttempt = 0;
  if (provider._vodEndOfStreamRetryTimer) clearTimeout(provider._vodEndOfStreamRetryTimer);
  provider._vodEndOfStreamRetryTimer = 0;
}

export {
  bufferedVodTailCoversSegment,
  clearVodEndOfStreamState,
  endedVodSchedulerIsIdle,
  finalizeVodEndOfStream,
  prepareVodStreamRefill,
  sourceBufferCoversPlayableEnd,
};
