function playbackFailureKind(code) {
  code = String(code || 'native-playback-failed');
  if (/auth|token|401/i.test(code)) return 'authentication';
  if (/Failed to fetch|Load failed|NetworkError|network|server|http-5\d\d/i.test(code)) return 'network';
  if (/stall|buffer-underrun/i.test(code)) return 'stall';
  if (/append|sourcebuffer|quota/i.test(code)) return 'append';
  if (/manifest|mpd|playlist|JSON|Unexpected token|Unexpected end/i.test(code)) return 'manifest';
  if (/video-error|decode|media-error/i.test(code)) return 'decode';
  if (/unsupported|no-supported|encrypted|drm|mse-unavailable/i.test(code)) return 'capability';
  return 'source';
}

function playbackFailureSourceRetryPolicy(code, kind, recoveryAction, permanent) {
  if (permanent || recoveryAction === 'terminal') return 'none';
  // Classification belongs at the engine boundary where raw provider and
  // transport errors become the typed failure contract. Page orchestration
  // must never infer recovery behavior by parsing an error message.
  if (kind === 'authentication'
    || /(?:range-http-(?:401|403|404|410)|segment-http-(?:401|403|404|410)|signed-url|url-expir)/i.test(String(code || ''))) {
    return 'refresh-current';
  }
  return 'avoid-current';
}

function createPlaybackFailure(error, context) {
  context = context || {};
  var existing = error && error.playbackFailure;
  if (existing && existing.code) {
    return Object.assign({}, existing, context, {
      code: existing.code,
      kind: existing.kind,
      recoveryAction: existing.recoveryAction,
      sourceRetryPolicy: existing.sourceRetryPolicy || playbackFailureSourceRetryPolicy(
        existing.code,
        existing.kind,
        existing.recoveryAction,
        existing.permanent
      ),
      retryable: existing.retryable,
      permanent: existing.permanent
    });
  }
  var code = String(context.code || (error && error.message) || error || 'native-playback-failed').slice(0, 160);
  var kind = context.kind || playbackFailureKind(code);
  var permanent = context.permanent === true || !!(error && error.permanent);
  var retryable = context.retryable == null ? !permanent : context.retryable === true;
  var recoveryAction = context.recoveryAction || (
    permanent ? 'terminal'
      : kind === 'authentication' ? 'refresh-auth'
        : kind === 'network' ? 'wait-network'
          : 'source-failover'
  );
  var sourceRetryPolicy = context.sourceRetryPolicy
    || playbackFailureSourceRetryPolicy(code, kind, recoveryAction, permanent);
  return {
    code: code,
    kind: kind,
    scope: context.scope || (kind === 'network' ? 'request' : 'provider'),
    source: context.source || context.provider || '',
    provider: context.provider || context.source || '',
    phase: context.phase || 'runtime',
    recoveryAction: recoveryAction,
    sourceRetryPolicy: sourceRetryPolicy,
    retryable: retryable,
    permanent: permanent,
    generation: context.generation == null ? -1 : context.generation,
    at: context.at == null ? 0 : context.at,
    cause: context.cause || ''
  };
}

function attachPlaybackFailure(error, context) {
  error = error instanceof Error ? error : new Error(String(error || 'native-playback-failed'));
  error.playbackFailure = createPlaybackFailure(error, context);
  return error;
}

function hlsUnsupportedEncryptionError(provider, parsed) {
  var reason = parsed.unsupportedEncryptionReason || 'hls-encrypted-unsupported';
  var err = nativeTerminalError(provider, reason);
  err.hlsEncryptionMethod = parsed.encryptionMethod || '';
  err.hlsKeyFormat = parsed.keyFormat || '';
  if (provider) {
    provider.hlsEncryptionMethod = err.hlsEncryptionMethod;
    provider.hlsKeyFormat = err.hlsKeyFormat;
  }
  return err;
}

function dashNativeTerminalError(provider, reason) {
  var err = nativeTerminalError(provider, reason || 'dash-native-unsupported');
  err.drmKeySystem = provider && provider.drmInfo ? provider.drmInfo.keySystem : '';
  if (provider) {
    provider.lastDrmError = err.message;
  }
  return err;
}

function nativeTerminalError(provider, reason) {
  var err = attachPlaybackFailure(new Error(reason || 'native-unsupported'), {
    code: reason || 'native-unsupported',
    source: provider && provider.name ? provider.name : '',
    provider: provider && provider.name ? provider.name : '',
    phase: provider && provider.engine && provider.engine._state === 'loading' ? 'load' : 'runtime',
    generation: provider && provider.engine ? provider.engine._loadGeneration : -1,
    at: provider && provider.video ? Number(provider.video.currentTime) || 0 : 0
  });
  err.nativeTerminal = true;
  if (provider) {
    provider.lastError = err.message;
    provider.fatalError = err.message;
    provider.nativeUnsupportedReason = err.message;
  }
  return err;
}

function isNativeTerminalError(err) {
  return !!(err && err.nativeTerminal);
}

function isNativeLoadTerminalError(err) {
  var reason = err && err.message ? err.message : 'native-load-failed';
  if (reason === 'native-load-failed' || reason === 'mse-unavailable') return true;
  if (isHlsTsTerminalError(err)) return true;
  if (/^manifest-http-\d+/.test(reason)) return true;
  if (/Failed to fetch|NetworkError|Load failed/i.test(reason)) return true;
  if (/JSON|Unexpected token|Unexpected end/i.test(reason)) return true;
  return false;
}

function isHlsTsTerminalError(err) {
  var reason = err && err.message ? err.message : '';
  return /^hls-first-party-ts-/.test(reason) || /^hls-ts-transmuxer-/.test(reason);
}

function isHlsTsSegmentDataError(err) {
  var reason = err && err.message ? err.message : '';
  return /^hls-first-party-ts-(no-(video|audio)(-samples)?|missing-avc-config)$/.test(reason);
}

function isQuotaExceeded(err) {
  return !!(err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message || '')));
}

function abortError() {
  var err = new Error('request-aborted');
  err.name = 'AbortError';
  return err;
}

function rangeHttpError(status) {
  var err = new Error('range-http-' + status);
  err.status = status;
  return err;
}

function isTransientRequestError(err) {
  return !!(err && /network|range-http-(401|403|404|408|410|416|429|5\d\d)|Failed to fetch|Load failed/i.test(err.message || ''));
}

function isRefreshableRequestError(err) {
  return !!(err && /(range|manifest)-http-(403|404|410|416|5\d\d)|Failed to fetch|Load failed|network/i.test(err.message || ''));
}

export {
  abortError,
  attachPlaybackFailure,
  createPlaybackFailure,
  dashNativeTerminalError,
  hlsUnsupportedEncryptionError,
  isHlsTsSegmentDataError,
  isHlsTsTerminalError,
  isNativeTerminalError,
  isQuotaExceeded,
  isRefreshableRequestError,
  isTransientRequestError,
  nativeTerminalError,
  rangeHttpError,
};
