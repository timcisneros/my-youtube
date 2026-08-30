// Shared adaptive-bitrate state and safety policy for every playback provider.
(function (root) {
  'use strict';

  var constants = Object.freeze({
    downgradeBuffer: 4,
    fastHalfLife: 3,
    slowHalfLife: 9,
    minimumSampleMs: 50,
    defaultTimeToFirstByteMs: 100,
    defaultBandwidthEstimate: 500000
  });

  function updateEwma(state, accumulatorKey, weightKey, sample, weight, halfLife) {
    var alpha = Math.exp(Math.log(0.5) / halfLife);
    var normalizedWeight = Math.max(0.001, weight);
    var adjustedAlpha = Math.pow(alpha, normalizedWeight);
    state[accumulatorKey] = sample * (1 - adjustedAlpha)
      + adjustedAlpha * (state[accumulatorKey] || 0);
    state[weightKey] = (state[weightKey] || 0) + normalizedWeight;
    var zeroFactor = 1 - Math.pow(alpha, state[weightKey]);
    return zeroFactor > 0 ? state[accumulatorKey] / zeroFactor : sample;
  }

  function updateTimeToFirstByteEstimate(state, timeToFirstByteMs) {
    if (!isFinite(timeToFirstByteMs) || timeToFirstByteMs < 0) {
      return state.bandwidthTtfbEstimate || constants.defaultTimeToFirstByteMs;
    }
    var seconds = timeToFirstByteMs / 1000;
    var weight = Math.sqrt(2) * Math.exp(-(seconds * seconds) / 2);
    state.bandwidthTtfbEstimate = updateEwma(
      state,
      'bandwidthTtfbAccumulator',
      'bandwidthTtfbWeight',
      Math.max(5, timeToFirstByteMs),
      weight,
      constants.slowHalfLife
    );
    return state.bandwidthTtfbEstimate;
  }

  function sampleDuration(state, elapsedMs, timeToFirstByteMs) {
    var elapsed = Math.max(1, Number(elapsedMs) || 0);
    if (!isFinite(timeToFirstByteMs) || timeToFirstByteMs < 0) return elapsed;
    var estimate = updateTimeToFirstByteEstimate(state, timeToFirstByteMs);
    return Math.max(
      constants.minimumSampleMs,
      elapsed - Math.min(timeToFirstByteMs, estimate)
    );
  }

  function recordBandwidthSample(state, byteLength, elapsedMs, timeToFirstByteMs) {
    var durationMs = sampleDuration(state, elapsedMs, timeToFirstByteMs);
    var sample = (Number(byteLength) * 8 * 1000) / durationMs;
    if (!isFinite(sample) || sample <= 0) return false;
    var weight = Math.max(constants.minimumSampleMs, durationMs) / 1000;
    state.lastBandwidthSample = sample;
    state.bandwidthSamples = (state.bandwidthSamples || 0) + 1;
    state.bandwidthFast = updateEwma(
      state,
      'bandwidthFastAccumulator',
      'bandwidthFastWeight',
      sample,
      weight,
      constants.fastHalfLife
    );
    state.bandwidthSlow = updateEwma(
      state,
      'bandwidthSlowAccumulator',
      'bandwidthSlowWeight',
      sample,
      weight,
      constants.slowHalfLife
    );
    state.bandwidth = Math.min(state.bandwidthFast, state.bandwidthSlow);
    return true;
  }

  function segmentDuration(state) {
    var segments = state && state.activeVideo && state.activeVideo.segments
      ? state.activeVideo.segments
      : (state && state.segments ? state.segments : []);
    var currentTime = state && state.video ? Number(state.video.currentTime) || 0 : 0;
    for (var i = 0; i < segments.length; i++) {
      var segment = segments[i];
      if (segment.end > currentTime - 0.05) {
        var duration = Number(segment.duration) || (Number(segment.end) - Number(segment.start));
        if (isFinite(duration) && duration > 0) return duration;
      }
    }
    return 4;
  }

  function automaticSwitchHasRunway(state) {
    if (!state || state.live) return true;
    if (
      state.vodEndOfStreamPending
      || state.vodEndOfStreamRefillPending
      || (state.mediaSource && state.mediaSource.readyState === 'ended')
    ) return false;
    var duration = Number(state.duration || (state.video && state.video.duration));
    var currentTime = Number(state.video && state.video.currentTime) || 0;
    if (!isFinite(duration) || duration <= 0 || currentTime <= 0) return true;
    return duration - currentTime > Math.max(4, segmentDuration(state) * 2);
  }

  function abrConfig(state) {
    return state && state.engine && state.engine._player
      ? state.engine._player.config.abr || {}
      : {};
  }

  function effectiveBandwidthEstimate(state) {
    var abr = abrConfig(state);
    var connection = root.navigator && root.navigator.connection;
    if (state && !state.bandwidthSamples && abr.useNetworkInformation !== false && connection && connection.downlink) {
      return connection.downlink * 1000000;
    }
    return (state && state.bandwidth)
      || abr.defaultBandwidthEstimate
      || constants.defaultBandwidthEstimate;
  }

  function upgradeIsSafe(state, candidate, bufferAhead) {
    if (!state || !candidate || !state.bandwidthSamples || bufferAhead <= 0.05) return false;
    var estimate = effectiveBandwidthEstimate(state);
    var bitrate = Number(candidate.bandwidth) || 0;
    if (!isFinite(estimate) || estimate <= 0 || bitrate <= 0) return false;
    var duration = segmentDuration(state);
    var timeToFirstByte = (state.bandwidthTtfbEstimate || constants.defaultTimeToFirstByteMs) / 1000;
    var predictedFetchSeconds = timeToFirstByte + bitrate * duration / estimate;
    if (!state.live) return predictedFetchSeconds <= bufferAhead + 0.05;

    var highResolution = (Number(candidate.height) || 0) > 720;
    var reserve = Math.max(
      constants.downgradeBuffer,
      Math.min(highResolution ? 8 : 5, duration * (highResolution ? 1 : 0.5))
    );
    var minimumBuffer = Math.max(
      constants.downgradeBuffer + (highResolution ? 3 : 1),
      Math.min(highResolution ? 8 : 6, duration * (highResolution ? 1.5 : 1))
    );
    return bufferAhead >= minimumBuffer
      && predictedFetchSeconds <= Math.max(0, bufferAhead - reserve) + 0.05;
  }

  root.PlayerAbrController = Object.freeze({
    constants: constants,
    recordBandwidthSample: recordBandwidthSample,
    segmentDuration: segmentDuration,
    automaticSwitchHasRunway: automaticSwitchHasRunway,
    effectiveBandwidthEstimate: effectiveBandwidthEstimate,
    upgradeIsSafe: upgradeIsSafe
  });
})(typeof window !== 'undefined' ? window : globalThis);
