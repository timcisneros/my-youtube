import { installWatchCaptions } from './watch-page/captions.js';
import { installWatchChapters } from './watch-page/chapters.js';
import { createWatchControls, readAudioOnlyPreference } from './watch-page/controls.js';
import { createWatchDetails, updateAdoptedLiveChat } from './watch-page/details.js';
import { installWatchDownloads } from './watch-page/downloads.js';
import { createWatchExtractionStatus } from './watch-page/extraction-status.js';
import { adoptPlaybackHandoff } from './watch-page/handoff.js';
import { createWatchLifecycle } from './watch-page/lifecycle.js';
import { installWatchMediaSession, setMediaSessionAction } from './watch-page/media-session.js';
import { createWatchPlayback } from './watch-page/playback.js';
import { installWatchPreviews } from './watch-page/previews.js';
import { createWatchProgress } from './watch-page/progress.js';
import { createWatchQueue, createWatchQueuePreferences } from './watch-page/queue.js';
import { startWatchRuntime } from './watch-page/runtime-startup.js';
import { installWatchSponsorBlock } from './watch-page/sponsorblock.js';
import { resolveWatchStartupTimeouts } from './watch-page/startup-timeouts.js';
import { createWatchSeek, installWatchTimeline } from './watch-page/timeline.js';

function readPlayerBootstrap() {
  if (window.__playerBootstrap) return window.__playerBootstrap;
  const element = document.getElementById('player-bootstrap');
  if (!element) return {};
  try {
    const source = element.content ? element.content.textContent : element.textContent;
    return JSON.parse(source || '{}');
  } catch (error) {
    console.error('[player-bootstrap] invalid payload', error);
    return {};
  }
}

function nextTask() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

// Consume a same-tab selection once. Direct links, reloads and automatic
// queue handoffs do not have a measured tap.
function watchTapLead(videoId, bootstrap) {
  try {
    const tap = JSON.parse(sessionStorage.getItem('watchTap'));
    sessionStorage.removeItem('watchTap');
    if (tap?.id === videoId && Date.now() - tap.at < 30000) bootstrap.cardTitle = tap.title;
    const navigation = performance.getEntriesByType('navigation')[0];
    const lead = performance.timeOrigin - tap?.at;
    if (tap?.id === videoId && navigation?.type === 'navigate' && lead >= 0 && lead < 30000) return lead;
  } catch (ignore) {}
  return null;
}

function mountWatchPage() {
  const bootstrap = readPlayerBootstrap();
  const startupTimeouts = resolveWatchStartupTimeouts(bootstrap);
  const videoId = String(bootstrap.videoId || '');
  const initialVideo = document.getElementById('player');
  const selection = initialVideo?._watchSelection;
  const documentLead = watchTapLead(videoId, bootstrap);
  // Same-document selections use this page's monotonic clock. The time the
  // viewer spent browsing the feed must never be included in startup.
  const tapLead = selection ? -selection.tapAt : documentLead;
  const adoptedPlaybackHandoff = adoptPlaybackHandoff(bootstrap, videoId, initialVideo);

  function createRuntime(video, scope) {
    return video && window.PlayerRuntime?.create({
      owner: 'watch-player',
      scope,
      video,
      videoId,
      streamToken: String(bootstrap.streamToken || ''),
      attemptId: bootstrap.playbackAttemptId,
      deadlineMs: startupTimeouts.sessionMs,
      engine: adoptedPlaybackHandoff?.engine
    });
  }

  let runtime = createRuntime(adoptedPlaybackHandoff?.video || initialVideo);
  if (adoptedPlaybackHandoff) window.__preparedPlaybackHandoff = null;
  const playerRuntimeScope = runtime?.scope || window.PlayerRuntimeRegistry?.begin('watch-player');
  const pageLifetime = createWatchLifecycle();
  playerRuntimeScope?.addCleanup(pageLifetime.dispose);
  if (selection) {
    selection.adopted = true;
    pageLifetime.addPlayerCleanup(() => {
      if (selection.objectUrl) selection.release();
      delete initialVideo._watchSelection;
    });
  }

  function setPlayerGlobal(name, value) {
    if (playerRuntimeScope) return playerRuntimeScope.setGlobal(name, value);
    window[name] = value;
    return value;
  }

  const { setPlayerTimeout: setPageTimeout, signal } = pageLifetime;
  setPlayerGlobal('_cleanupPlayer', () => {
    if (!playerRuntimeScope?.dispose('watch-page-cleanup')) pageLifetime.dispose();
  });
  setPlayerGlobal('__playerBootstrap', bootstrap);
  setPlayerGlobal('__playerPageRuntimeLoading', true);
  if (bootstrap.inlineMPD) {
    setPlayerGlobal('__inlineMPD', String(bootstrap.inlineMPD));
    setPlayerGlobal('__inlineMPDConsumedAt', 0);
  }

  const details = createWatchDetails({
    bootstrap, videoId, setPageTimeout, setPlayerGlobal,
    signal, listen: pageLifetime.listen, addPlayerCleanup: pageLifetime.addPlayerCleanup,
    isStreamLive: () => runtime?.player?.isLive?.() === true
  });

  async function initPlayer() {
    const container = document.getElementById('player-container');
    const video = document.getElementById('player');
    if (signal.aborted || !container || !video) return;
    runtime ||= createRuntime(video, playerRuntimeScope);
    if (!runtime) throw new Error('player-runtime-unavailable');

    const { engine, player, session: playbackSession } = runtime;
    if (!adoptedPlaybackHandoff) {
      engine.startupState = bootstrap.startupState;
      engine.predictionSource = bootstrap.predictionSource;
      engine.tapLeadMs = tapLead;
    }
    const lifetime = createWatchLifecycle();
    runtime.scope.addCleanup(lifetime.dispose);
    if (signal.aborted || lifetime.signal.aborted) return;
    const isActive = () => !lifetime.signal.aborted && !engine.destroyed
      && runtime.isCurrent() && video.isConnected;
    const feature = { ...lifetime, bootstrap, videoId, video, container, player, engine, setPlayerGlobal };

    try {
      const audioOnlyEnabled = readAudioOnlyPreference();
      const queuePreferences = createWatchQueuePreferences();
      const status = createWatchExtractionStatus(feature);
      const playback = createWatchPlayback({
        ...feature, playbackSession, status, adoptedPlaybackHandoff, audioOnlyEnabled, startupTimeouts
      });
      const { isServerLive, isLivePlayback, getStreamToken } = playback;
      const playerSeekTo = createWatchSeek({ video, engine, player });
      runtime.scope.provide('seekTo', playerSeekTo);
      setPlayerGlobal('_playerSeekTo', playerSeekTo);

      await nextTask();
      if (!isActive()) return;
      let queue;
      const controls = createWatchControls({
        ...feature, isLivePlayback, queuePreferences, initialAudioOnlyEnabled: audioOnlyEnabled, getQueue: () => queue, playerSeekTo
      });
      const timeline = installWatchTimeline({ ...feature, controls, adoptedPlaybackHandoff });
      updateAdoptedLiveChat(adoptedPlaybackHandoff);
      installWatchSponsorBlock({ ...feature, controls, timeline, playerSeekTo });
      installWatchPreviews({ ...feature, timeline, getStreamToken });
      controls.installMenus();

      await nextTask();
      if (!isActive()) return;
      const progress = createWatchProgress({ ...feature, isServerLive });
      queue = createWatchQueue({
        ...feature, nextBtn: controls.nextBtn, preferences: queuePreferences,
        isAudioOnly: controls.isAudioOnly, isLivePlayback, playerRuntimeScope: runtime.scope,
        setMediaSessionAction, setResolvedPlayerTitle: details.setResolvedPlayerTitle
      });
      installWatchDownloads({ ...feature, dlBtn: controls.downloadButton, getStreamToken });
      playback.prepareVideo();
      installWatchMediaSession({ ...feature, playerSeekTo, updateNextMediaActions: queue.updateNextMediaActions });
      const loadChapters = installWatchChapters({ ...feature, controls, timeline, playerSeekTo, getStreamToken });

      await nextTask();
      if (!isActive()) return;
      installWatchCaptions({
        ...feature, ...controls.captions, getStreamToken,
        isLivePlayback, seekTo: playerSeekTo, onExtractionDone: status.onExtractionDone
      });
      playback.start({ progress, queue, loadChapters, loadDetails: details.loadDetails,
        onPlaybackReady: details.onPlaybackReady });
      controls.bindKeyboard(timeline);
    } catch (error) {
      lifetime.dispose();
      throw error;
    }
  }

  startWatchRuntime({
    bootstrap, initPlayer, setPageTimeout, signal,
    listen: pageLifetime.listen, addPlayerCleanup: pageLifetime.addPlayerCleanup,
    clearPlayerTimeout: pageLifetime.clearPlayerTimeout
  });
  details.scheduleDetails();
  setPlayerGlobal('__playerPageRuntimeLoaded', true);
  setPlayerGlobal('__playerPageRuntimeLoading', false);
  if (window._clearVisiblePlayerDeadline) window._clearVisiblePlayerDeadline();
}

mountWatchPage();
