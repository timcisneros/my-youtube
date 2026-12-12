export function setMediaSessionAction(action, handler) {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setActionHandler) return false;
  try {
    navigator.mediaSession.setActionHandler(action, handler);
    return true;
  } catch (e) {
    return false;
  }
}

export function installWatchMediaSession({
  bootstrap, videoId, video, playerSeekTo, addPlayerCleanup, updateNextMediaActions
}) {
  // --- Media Session API (OS-level controls: lock screen, notification center, PiP) ---
  if ('mediaSession' in navigator) {
    if (typeof window.MediaMetadata === 'function') {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: '' + (bootstrap.title || '') + '',
          artist: '' + (bootstrap.channelTitle || '') + '',
          artwork: bootstrap.publisherLive ? [] : [
            { src: '/api/stream/' + videoId + '/poster', sizes: '1280x720', type: 'image/jpeg' },
            { src: '/api/stream/' + videoId + '/thumb', sizes: '320x180', type: 'image/jpeg' }
          ]
        });
      } catch (e) {}
    }
    setMediaSessionAction('play', function () { video.play().catch(function () {}); });
    setMediaSessionAction('pause', function () { video.pause(); });
    setMediaSessionAction('seekbackward', function () { playerSeekTo(Math.max(0, video.currentTime - 10)); });
    setMediaSessionAction('seekforward', function () { playerSeekTo(Math.min(video.duration || Infinity, video.currentTime + 10)); });
    setMediaSessionAction('seekto', function (d) { if (d.seekTime != null) playerSeekTo(d.seekTime); });
    updateNextMediaActions();
    addPlayerCleanup(function () {
      ['play', 'pause', 'seekbackward', 'seekforward', 'seekto', 'previoustrack', 'nexttrack'].forEach(function (action) {
        setMediaSessionAction(action, null);
      });
      try { navigator.mediaSession.metadata = null; } catch (e) {}
    });
  }

  // Resume only if this video was playing when the page entered bfcache.
  // The autoplay-next preference does not control startup or restoration.
  var resumeAfterBfcache = false;
  var onPlayerPageHide = function (e) {
    resumeAfterBfcache = !!e.persisted && !video.paused && !video.ended;
  };
  var onPlayerPageShow = function (e) {
    if (e.persisted && resumeAfterBfcache && video.paused) {
      video.play().catch(function () {});
    }
    resumeAfterBfcache = false;
  };
  window.addEventListener('pagehide', onPlayerPageHide);
  window.addEventListener('pageshow', onPlayerPageShow);
  addPlayerCleanup(function () {
    window.removeEventListener('pagehide', onPlayerPageHide);
    window.removeEventListener('pageshow', onPlayerPageShow);
  });
}
