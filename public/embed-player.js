(function () {
  'use strict';

  var root = document.getElementById('embed-player');
  var video = document.getElementById('player');
  if (!root || !video) return;

  var state = root.querySelector('.embed-state');
  var spinner = root.querySelector('.embed-spinner');
  var error = root.querySelector('.embed-error');
  var videoId = root.dataset.videoId || '';
  var streamToken = root.dataset.streamToken || '';
  var tokenUrl = root.dataset.tokenUrl || '';
  var settled = false;
  var engine = null;
  var runtime = null;
  var runtimeScope = null;
  var playbackSession = null;

  function settle() {
    if (settled) return false;
    settled = true;
    return true;
  }

  function showReady() {
    if (!settle()) return;
    if (state) state.hidden = true;
    root.dataset.ready = 'true';
  }

  function showError() {
    if (!settle()) return;
    revealError();
  }

  function revealError() {
    if (root.dataset.error === 'true') return;
    if (spinner) spinner.hidden = true;
    if (error) error.hidden = false;
    if (state) state.hidden = false;
    delete root.dataset.ready;
    root.dataset.error = 'true';
  }

  function showTerminalError() {
    settled = true;
    revealError();
    if (runtime) runtime.dispose('terminal-error');
  }

  if (!videoId || !streamToken || typeof window.PlayerRuntime !== 'object') {
    showError();
    return;
  }

  runtime = window.PlayerRuntime.create({
    owner: 'embed-player',
    video: video,
    videoId: videoId,
    streamToken: streamToken,
    tokenRefreshUrl: tokenUrl,
    deadlineMs: Math.max(1000, Number(window.__embedPlayerTimeoutMs) || 60000)
  });
  if (!runtime) {
    showError();
    return;
  }
  runtimeScope = runtime.scope;
  playbackSession = runtime.session;
  engine = runtime.engine;
  var player = runtime.player;
  if (player && player.addEventListener) {
    if (runtimeScope) runtimeScope.listen(player, 'error', showTerminalError);
    else player.addEventListener('error', showTerminalError);
  }
  if (playbackSession) {
    runtime.beginSource('dash');
    var removeSessionListener = playbackSession.onTransition(function (transition) {
      if (transition.phase === 'failed') showTerminalError();
    });
    if (runtimeScope) runtimeScope.addCleanup(removeSessionListener);
  }

  var load = engine.init()
    .then(function () {
      var attempt = playbackSession && playbackSession.attemptId
        ? '&attempt=' + encodeURIComponent(playbackSession.attemptId)
        : '';
      return engine.load('/api/stream/' + videoId + '/dash.mpd?token='
        + encodeURIComponent(streamToken) + attempt);
    });
  if (playbackSession) load = runtime.bound(load, 'embed-load');
  load.then(function () {
      if (playbackSession) runtime.markReady({ provider: engine._providerName || '' });
      showReady();
    })
    .catch(function (loadError) {
      console.error('[embed-player]', loadError);
      if (playbackSession && !playbackSession.terminal) runtime.fail(loadError);
      showError();
    });

  window.addEventListener('pagehide', function () {
    if (runtime) runtime.dispose('pagehide');
  }, { once: true });
})();
