export function createWatchProgress({ bootstrap, videoId, video, engine, isServerLive, setPlayerGlobal, addPlayerCleanup }) {
  var refreshWatchCheckpointKey = 'watch-refresh-position-v1:' + videoId;
  var watchTimeServerMs = Number(bootstrap.watchTimeServerMs) || 0;
  var watchClockStartedAt = performance.now();
  var watchTimeRevision = 0;

  function nextWatchTimeRevision() {
    if (!watchTimeServerMs) return undefined;
    var elapsedMs = performance.now() - watchClockStartedAt;
    watchTimeRevision = Math.max(watchTimeRevision + 1, Math.floor((watchTimeServerMs + elapsedMs) * 1024));
    return watchTimeRevision;
  }
  function isReloadNavigation() {
    try {
      var navigationEntries = window.performance && window.performance.getEntriesByType
        ? window.performance.getEntriesByType('navigation')
        : [];
      if (navigationEntries && navigationEntries.length) {
        return navigationEntries[0].type === 'reload';
      }
      return !!(window.performance && window.performance.navigation
        && window.performance.navigation.type === 1);
    } catch (e) {
      return false;
    }
  }
  function readRefreshWatchCheckpoint() {
    if (!isReloadNavigation()) return 0;
    try {
      var rawCheckpoint = sessionStorage.getItem(refreshWatchCheckpointKey);
      sessionStorage.removeItem(refreshWatchCheckpointKey);
      if (!rawCheckpoint) return 0;
      var checkpoint = JSON.parse(rawCheckpoint);
      var resetRevision = bootstrap.watchHistoryResetRevision;
      if (resetRevision === null
        || (resetRevision > 0 && !(checkpoint.playbackStartedAt * 1024 >= resetRevision))) return 0;
      var checkpointPosition = Number(checkpoint.position);
      var checkpointDuration = Number(checkpoint.duration);
      var checkpointAge = Date.now() - Number(checkpoint.savedAt);
      if (!isFinite(checkpointPosition) || checkpointPosition <= 0
        || !isFinite(checkpointAge) || checkpointAge < 0 || checkpointAge > 10 * 60 * 1000) {
        return 0;
      }
      if (isFinite(checkpointDuration) && checkpointDuration > 0) {
        checkpointPosition = Math.min(checkpointPosition, checkpointDuration);
      }
      return checkpointPosition;
    } catch (e) {
      return 0;
    }
  }
  function writeRefreshWatchCheckpoint(position, duration) {
    try {
      position = Number(position);
      duration = Number(duration);
      if (!isFinite(position) || position <= 0 || !isFinite(duration) || duration <= 0) {
        sessionStorage.removeItem(refreshWatchCheckpointKey);
        return;
      }
      sessionStorage.setItem(refreshWatchCheckpointKey, JSON.stringify({
        position: position,
        duration: duration,
        savedAt: Date.now(),
        playbackStartedAt: watchTimeServerMs
      }));
    } catch (e) {}
  }
  var watchLocationParams = new URLSearchParams(window.location.search);
  var explicitStartTime = Number(bootstrap.startTime) || 0;
  var hasExplicitStartTime = watchLocationParams.has('t');
  var refreshResumeTime = hasExplicitStartTime ? 0 : readRefreshWatchCheckpoint();
  var startupResumeTime = hasExplicitStartTime
    ? Math.max(0, explicitStartTime)
    : (refreshResumeTime > 0
      ? refreshResumeTime
      : (Number(bootstrap.savedPosition) || 0));
  if (isServerLive || startupResumeTime <= 0) startupResumeTime = 0;
  // `0` is an explicit seek in the player API, not "use the default".
  // Omit it so a manifest that turns out to be live can select its live
  // edge even when the page's cached liveStatus has not caught up yet.
  // Real VOD resume positions and explicit VOD ?t= values remain numeric.
  var playerLoadStartTime = startupResumeTime > 0 ? startupResumeTime : undefined;

  var watchCheckpointReady = false;

  function watchTimePayload(position, duration) {
    var played = video.played;
    var ranges = [];
    for (var range = 0; range < Math.min(played.length, 256); range++) {
      ranges.push([played.start(range), played.end(range)]);
    }
    return JSON.stringify({
      position: position,
      duration: duration,
      revision: nextWatchTimeRevision(),
      serverClock: !!watchTimeServerMs,
      playbackStartedAt: watchTimeServerMs || undefined,
      exploreSessionId: bootstrap.exploreSessionId || undefined,
      playedRanges: ranges
    });
  }

  function saveWatchTimeOnExit() {
    if (!watchCheckpointReady || engine.isLive) return;
    var position = video.currentTime;
    var duration = video.duration;
    writeRefreshWatchCheckpoint(video.ended ? 0 : position, duration);
    if (isFinite(duration) && duration > 0 && (position > 0 || video.played.length > 0)) {
      navigator.sendBeacon('/api/watch-time/' + videoId,
        new Blob([watchTimePayload(position, duration)], { type: 'application/json' }));
    }
  }

  function bindExitCheckpoint() {
    // pagehide preserves bfcache eligibility on full-document navigation.
    window.addEventListener('pagehide', saveWatchTimeOnExit);
    addPlayerCleanup(function () {
      window.removeEventListener('pagehide', saveWatchTimeOnExit);
      stopPeriodicSave();
      saveWatchTimeOnExit();
    });
  }

  var saveTimer = null;
  function startPeriodicSave() {
    watchCheckpointReady = true;
    if (window._watchTimeSaveTimer) clearInterval(window._watchTimeSaveTimer);
    var lastPersistedWatchPosition = startupResumeTime;
    saveTimer = setPlayerGlobal('_watchTimeSaveTimer', setInterval(function () {
      if (video.paused || engine.isRecovering() || engine.isLive) return;
      var pos = video.currentTime;
      var dur = video.duration;
      if (pos > 0 && dur > 0 && Math.abs(pos - lastPersistedWatchPosition) >= 10) {
        lastPersistedWatchPosition = pos;
        fetch('/api/watch-time/' + videoId, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: watchTimePayload(pos, dur)
        }).catch(function () {});
      }
    }, 30000));
  }

  function stopPeriodicSave() {
    if (saveTimer === null) return;
    clearInterval(saveTimer);
    if (window._watchTimeSaveTimer === saveTimer) window._watchTimeSaveTimer = null;
    saveTimer = null;
  }

  return {
    bindExitCheckpoint,
    playerLoadStartTime,
    saveWatchTimeOnExit,
    startPeriodicSave
  };
}
