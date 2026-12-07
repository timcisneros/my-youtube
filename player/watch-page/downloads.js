export function installWatchDownloads({
  dlBtn, videoId, getStreamToken, signal, listen, addPlayerCleanup,
  clearPlayerTimeout, setPlayerTimeout, withPlayerRequestDeadline
}) {
  var dlStateSpan = dlBtn.querySelector('.player-overflow-state');
  var dlVideoId = '' + videoId + '';
  var dlEventSource = null;
  var dlStatusDeadline = 0;

  function stopDlEvents() {
    if (dlStatusDeadline) clearPlayerTimeout(dlStatusDeadline);
    dlStatusDeadline = 0;
    if (!dlEventSource) return;
    dlEventSource.close();
    dlEventSource = null;
  }

  function updateDlButton(status, percent) {
    if (status === 'complete') {
      dlStateSpan.textContent = 'Done';
      dlBtn.classList.remove('downloading');
      dlBtn.classList.add('complete');
      dlBtn.disabled = true;
      stopDlEvents();
    } else if (status === 'downloading') {
      dlStateSpan.textContent = (percent || 0) + '%';
      dlBtn.classList.add('downloading');
      dlBtn.disabled = true;
    } else if (status === 'error') {
      stopDlEvents();
      dlStateSpan.textContent = 'Error';
      dlBtn.classList.remove('downloading', 'complete');
      dlBtn.disabled = false;
    } else {
      stopDlEvents();
      dlStateSpan.textContent = '';
      dlBtn.classList.remove('downloading', 'complete');
      dlBtn.disabled = false;
    }
  }

  function startDlEvents() {
    stopDlEvents();
    if (!window.EventSource) return;
    var source = new EventSource('/api/events/download/' + encodeURIComponent(dlVideoId));
    dlEventSource = source;
    dlStatusDeadline = setPlayerTimeout(function () {
      dlStatusDeadline = 0;
      if (dlEventSource === source) updateDlButton('error', 0);
    }, 15000);
    function receivedStatus() {
      if (dlEventSource !== source) return false;
      if (dlStatusDeadline) clearPlayerTimeout(dlStatusDeadline);
      dlStatusDeadline = 0;
      return true;
    }
    source.addEventListener('progress', function (event) {
      try {
        var data = JSON.parse(event.data);
        if (!receivedStatus()) return;
        updateDlButton('downloading', data.percent);
      } catch (e) {}
    });
    source.addEventListener('complete', function () { if (receivedStatus()) updateDlButton('complete', 100); });
    source.addEventListener('failed', function () { if (receivedStatus()) updateDlButton('error', 0); });
    source.addEventListener('none', function () { if (receivedStatus()) updateDlButton('idle', 0); });
    source.addEventListener('expired', function () { if (receivedStatus()) updateDlButton('error', 0); });
    source.onerror = function () {
      // Give EventSource a bounded reconnection window instead of either
      // failing on one transient disconnect or staying disabled forever.
      if (dlEventSource !== source || dlStatusDeadline) return;
      dlStatusDeadline = setPlayerTimeout(function () {
        dlStatusDeadline = 0;
        if (dlEventSource === source) updateDlButton('error', 0);
      }, 15000);
    };
  }

  startDlEvents();

  listen(dlBtn, 'click', function () {
    dlBtn.disabled = true;
    dlStateSpan.textContent = 'Starting...';
    dlBtn.classList.add('downloading');
    var titleEl = document.querySelector('.player-title');
    var channelEl = document.querySelector('.player-channel');
    withPlayerRequestDeadline(function (signal) {
      return fetch('/api/stream/' + dlVideoId + '/cache?token=' + getStreamToken(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: signal,
        body: JSON.stringify({
          title: titleEl ? titleEl.textContent : '',
          channelTitle: channelEl ? channelEl.textContent : '',
          thumbnail: ''
        })
      });
    }, 15000, 'Download request timed out').then(function (response) {
      if (signal.aborted) return;
      if (response.ok) startDlEvents();
      else updateDlButton('error', 0);
    }).catch(function () { if (!signal.aborted) updateDlButton('error', 0); });
  });
  addPlayerCleanup(stopDlEvents);
}
