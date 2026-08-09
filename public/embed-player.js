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

  function showReady() {
    if (state) state.hidden = true;
    root.dataset.ready = 'true';
  }

  function showError() {
    if (spinner) spinner.hidden = true;
    if (error) error.hidden = false;
    if (state) state.hidden = false;
    root.dataset.error = 'true';
  }

  if (!videoId || !streamToken || typeof window.PlayerEngine !== 'function') {
    showError();
    return;
  }

  var engine = new window.PlayerEngine(video, {
    videoId: videoId,
    streamToken: streamToken,
    tokenRefreshUrl: tokenUrl,
  });
  window._playerEngine = engine;
  window._player = engine.getPlayer();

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
    engine.destroy();
  }, { once: true });
})();
