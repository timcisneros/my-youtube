import { fetchManifest, fetchText, nativeNetworkRequest, stampUri } from './native-network.js';

/** The engine capabilities used by native playback providers. */
export function createProviderHost(engine) {
  return Object.freeze({
    video: engine.video,
    videoId: engine.videoId,
    get abrConfig() { return engine._player?.config?.abr || {}; },
    get streamingConfig() { return engine._player?.config?.streaming || {}; },
    get drmConfig() { return engine._player?.config?.drm || {}; },
    get manifestConfig() { return engine._player?.config?.manifest || {}; },
    setAbrEnabled(enabled) {
      const abr = engine._player?.config?.abr;
      if (abr) abr.enabled = enabled;
    },
    setAssetUri(uri) { engine._assetUri = uri; },
    emitPlayerEvent(event, detail) { engine._player?.emit?.(event, detail); },
    getActiveTextTrack() { return engine._player?.getActiveTextTrack?.() || null; },
    getTextTracks() { return engine._player?.getTextTracks?.() || []; },
    getPlaybackRate() { return engine._player?.getPlaybackRate?.() || 1; },
    resetPlaybackRate() {
      const player = engine._player;
      if (player?.cancelTrickPlay) player.cancelTrickPlay();
      else if (player?.setPlaybackRate) player.setPlaybackRate(1);
      else return false;
      return true;
    },

    get destroyed() { return engine.destroyed; },
    get live() { return engine.isLive; },
    setLive(live) { engine.setLive?.(live); },
    get lastGoodTime() { return engine.lastGoodTime; },
    get state() { return engine._state; },
    setState(state) { engine._setState?.(state); },
    get loadGeneration() { return engine._loadGeneration ?? -1; },
    get pendingStartTime() { return engine._pendingLoadStartTime; },
    get startupPending() { return !!engine._startupTransaction; },
    get background() { return !!engine.background; },
    get waitingForFirstFrame() { return Number.isFinite(engine.tapLeadMs) && !engine._telemetry?.firstFrameAt; },
    markStartupAttached(provider) { engine._markStartupAttached?.(provider); },
    markStartupReady(provider, generation) {
      if (engine._markStartupReady) return engine._markStartupReady(provider, generation);
      engine._setState?.('ready');
      return true;
    },
    completeTerminalError(error) { engine._completeNativeTerminalError?.(error); },
    recordTelemetry(event, detail) { engine._telemetry?.record(event, detail); },

    get offlinePlayback() { return engine._offlinePlayback; },
    get manifestFromServiceWorker() { return engine._manifestFromServiceWorker; },
    get lastOfflineError() { return engine._lastOfflineError; },
    get fallbackReason() { return engine._fallbackReason; },
    get serverDown() { return engine._serverDown; },
    reportServerDown(reason) { engine._enterServerDown?.(reason); },
    refreshToken() { return engine._refreshToken?.(); },
    recordManifestSource(manifest) { engine._recordManifestSource?.(manifest); },
    recordOfflineSource(source, offline, cached) { engine._recordOfflineSource?.(source, offline, cached); },
    recordOfflineError(error) { engine._recordOfflineError?.(error); },
    stampUri(uri) { return stampUri(engine, uri); },
    request(type, request, options) { return nativeNetworkRequest(engine, type, request, options); },
    fetchText(url, onSource, options) { return fetchText(engine, url, onSource, options); },
    fetchManifest(url) { return fetchManifest(engine, url); },
  });
}
