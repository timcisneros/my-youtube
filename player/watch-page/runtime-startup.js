export function startWatchRuntime({
  bootstrap, initPlayer, signal, listen, addPlayerCleanup, setPageTimeout, clearPlayerTimeout
}) {
  var playerInitStarted = false;
  var playerEngineRetryAttempted = false;
  var playerEngineRetryTimer = 0;
  var retryScript;
  function showPlayerBootstrapError() {
    if (signal.aborted) return;
    if (playerEngineRetryTimer) {
      clearPlayerTimeout(playerEngineRetryTimer);
      playerEngineRetryTimer = 0;
    }
    if (window._clearVisiblePlayerDeadline) window._clearVisiblePlayerDeadline();
    try {
      if (window._playerEngine && window._playerEngine.destroy) window._playerEngine.destroy();
    } catch (e) {}
    var container = document.getElementById('player-container');
    if (container) {
      container.classList.add('player-fallback');
      var errorSurface = document.createElement('div');
      errorSurface.className = 'player-error';
      errorSurface.appendChild(document.createTextNode('The video player failed to load. '));
      var retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Try again';
      retry.addEventListener('click', function () { window.location.reload(); });
      errorSurface.appendChild(retry);
      container.replaceChildren(errorSurface);
    }
    if (window._stopLoadTimer) window._stopLoadTimer();
    if (window._finishLoadingBar) window._finishLoadingBar();
  }
  function tryInitPlayer() {
    if (signal.aborted || playerInitStarted) return;
    if (window.PlayerEngine && window.PlayerRuntime) {
      playerInitStarted = true;
      initPlayer().catch(function (error) {
        console.error('[player] initialization failed:', error);
        showPlayerBootstrapError();
      });
      return;
    }
    // A transient runtime request failure used to leave the spinner visible
    // forever. Retry the player bundle once, then surface a recoverable error.
    if (playerEngineRetryAttempted) {
      showPlayerBootstrapError();
      return;
    }
    playerEngineRetryAttempted = true;
    retryScript = document.createElement('script');
    var nativePlayerUrl = String(bootstrap.nativePlayerUrl || '/native-player-engine.min.js');
    retryScript.src = nativePlayerUrl + (nativePlayerUrl.indexOf('?') === -1 ? '?' : '&') + 'retry=1';
    playerEngineRetryTimer = setPageTimeout(function () {
      playerEngineRetryTimer = 0;
      retryScript.remove();
      showPlayerBootstrapError();
    }, Math.max(1000, Number(window.__playerBundleRetryTimeoutMs) || 10000));
    retryScript.onload = function () {
      if (signal.aborted) return;
      if (playerEngineRetryTimer) clearPlayerTimeout(playerEngineRetryTimer);
      playerEngineRetryTimer = 0;
      tryInitPlayer();
    };
    retryScript.onerror = showPlayerBootstrapError;
    document.head.appendChild(retryScript);
  }
  if (document.readyState === 'loading') {
    listen(document, 'DOMContentLoaded', tryInitPlayer, { once: true });
  } else {
    tryInitPlayer();
  }

  addPlayerCleanup(function () {
    if (!retryScript) return;
    retryScript.onload = null;
    retryScript.onerror = null;
    retryScript.remove();
  });
}
