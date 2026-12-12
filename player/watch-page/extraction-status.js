export function createWatchExtractionStatus({
  bootstrap, videoId, signal, clearPlayerTimeout, setPlayerTimeout, addPlayerCleanup, setPlayerGlobal
}) {
  function setStreamVia(text) {
    var el = document.getElementById('stream-via');
    if (el) el.textContent = text || '';
  }

  // Extraction status -- WebSocket preferred, SSE fallback
  var statusSource = null;
  var statusWs = null;
  var statusFallbackStarted = false;
  var statusStopped = true;
  var statusTimeout = 0;
  var stepProgress = { 'queue': 5, 'yt-dlp': 15, 'yt-dlp-alt': 40, 'innertube': 70, 'building': 90 };
  var stepLabels = {
    'queue': 'queued...',
    'yt-dlp': 'trying yt-dlp...',
    'yt-dlp-alt': 'trying alt client...',
    'innertube': 'trying innertube...',
    'building': 'building stream...'
  };
  var _extractionDone = false;
  var _extractionDoneListeners = [];
  function _onExtractionDone(fn) {
    if (_extractionDone) { fn(); return; }
    _extractionDoneListeners.push(fn);
    return function () {
      var idx = _extractionDoneListeners.indexOf(fn);
      if (idx !== -1) _extractionDoneListeners.splice(idx, 1);
    };
  }
  function _fireExtractionDone() {
    _extractionDone = true;
    var cbs = _extractionDoneListeners.splice(0);
    for (var i = 0; i < cbs.length; i++) cbs[i]();
  }
  function armStatusTimeout() {
    if (statusTimeout) clearPlayerTimeout(statusTimeout);
    statusTimeout = setPlayerTimeout(function () {
      statusTimeout = 0;
      stopStatusEvents();
      _fireExtractionDone();
    }, 30000);
  }
  function handleStatusMsg(d) {
    armStatusTimeout();
    if (d.done) {
      if (window._setLoadBarProgress) window._setLoadBarProgress(90);
      stopStatusEvents();
      _fireExtractionDone();
      return;
    }
    if (d.step) {
      setStreamVia(stepLabels[d.step] || d.step);
      if (window._setLoadBarProgress && stepProgress[d.step] !== undefined) {
        window._setLoadBarProgress(stepProgress[d.step]);
      }
    }
  }
  function startStatusWs() {
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var wsUrl = proto + '//' + location.host + '/ws/status?v=' + videoId + '';
    try {
      var socket = new WebSocket(wsUrl);
      statusWs = socket;
      socket.onmessage = function (e) {
        if (statusWs !== socket) return;
        try { handleStatusMsg(JSON.parse(e.data)); } catch {}
      };
      socket.onerror = function () {
        if (statusWs !== socket) return;
        // WebSocket failed -- fall back to SSE
        statusWs = null;
        socket.close();
        if (statusStopped) return;
        statusFallbackStarted = true;
        startStatusSSE();
      };
      socket.onclose = function () {
        if (statusWs !== socket) return;
        statusWs = null;
        if (!statusStopped && !_extractionDone && !statusSource && !statusFallbackStarted) {
          statusFallbackStarted = true;
          startStatusSSE();
        }
      };
    } catch {
      startStatusSSE();
    }
  }
  function startStatusSSE() {
    if (statusStopped) return;
    if (statusSource) return;
    var source = new EventSource('/api/stream/' + videoId + '/status');
    statusSource = source;
    source.addEventListener('message', function (e) {
      if (statusSource !== source) return;
      try { handleStatusMsg(JSON.parse(e.data)); } catch {}
    });
    source.addEventListener('done', function () {
      if (statusSource !== source) return;
      if (window._setLoadBarProgress) window._setLoadBarProgress(90);
      stopStatusEvents();
      _fireExtractionDone();
    });
    source.addEventListener('error', function () {
      if (statusSource !== source) return;
      stopStatusEvents();
      _fireExtractionDone();
    });
  }
  function startStatusEvents() {
    if (signal.aborted || statusSource || statusWs) return;
    if (bootstrap.publisherLive) {
      setStreamVia('publisher/hls');
      _fireExtractionDone();
      return;
    }
    statusStopped = false;
    statusFallbackStarted = false;
    setStreamVia('extracting...');
    armStatusTimeout();
    startStatusWs();
  }
  function stopStatusEvents() {
    statusStopped = true;
    if (statusTimeout) { clearPlayerTimeout(statusTimeout); statusTimeout = 0; }
    if (statusSource) {
      var source = statusSource;
      statusSource = null;
      source.close();
    }
    if (statusWs) {
      var socket = statusWs;
      statusWs = null;
      socket.close();
    }
  }
  setPlayerGlobal('_stopStatusEvents', stopStatusEvents);

  addPlayerCleanup(function () {
    stopStatusEvents();
    _extractionDoneListeners.length = 0;
  });
  return {
    setStreamVia, startStatusEvents, stopStatusEvents,
    onExtractionDone: _onExtractionDone,
    markExtractionDone: _fireExtractionDone,
    extractionDone: () => _extractionDone
  };
}
