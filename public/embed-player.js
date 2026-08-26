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
  var startupTimer = 0;
  var engine = null;

  function settle() {
    if (settled) return false;
    settled = true;
    if (startupTimer) clearTimeout(startupTimer);
    startupTimer = 0;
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
    if (startupTimer) clearTimeout(startupTimer);
    startupTimer = 0;
    settled = true;
    revealError();
  }

  if (!videoId || !streamToken || typeof window.PlayerEngine !== 'function') {
    showError();
    return;
  }

  engine = new window.PlayerEngine(video, {
    videoId: videoId,
    streamToken: streamToken,
    tokenRefreshUrl: tokenUrl,
  });
  window._playerEngine = engine;
  var player = engine.getPlayer();
  window._player = player;
  if (player && player.addEventListener) player.addEventListener('error', showTerminalError);

  startupTimer = setTimeout(function () {
    try { engine.destroy(); } catch (e) {}
    showError();
  }, Math.max(1000, Number(window.__embedPlayerTimeoutMs) || 60000));

  engine.init()
    .then(function () {
      return engine.load('/api/stream/' + videoId + '/dash.mpd?token=' + encodeURIComponent(streamToken));
    })
    .then(showReady)
    .catch(function (loadError) {
      console.error('[embed-player]', loadError);
      showError();
    });

  window.addEventListener('pagehide', function () {
    if (startupTimer) clearTimeout(startupTimer);
    startupTimer = 0;
    engine.destroy();
  }, { once: true });
})();
