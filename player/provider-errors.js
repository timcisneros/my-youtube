// Terminal provider errors and typed failure classification.

import { attachPlaybackFailure } from './playback-recovery.js';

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
    phase: provider && provider.host && provider.host.state === 'loading' ? 'load' : 'runtime',
    generation: provider && provider.host ? provider.host.loadGeneration : -1,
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

export {
  dashNativeTerminalError,
  hlsUnsupportedEncryptionError,
  isHlsTsSegmentDataError,
  isHlsTsTerminalError,
  isNativeTerminalError,
  nativeTerminalError,
};
