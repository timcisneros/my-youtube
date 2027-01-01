// Home Screen WebKit can expose the standard PiP API even when the video
// cannot enter PiP (WebKit bug 303885). Safari has its own signed-in session.
function createSafariOptions({ video, bootstrap, isLivePlayback, listen, setPlayerTimeout, clearPlayerTimeout }) {
  const panel = document.createElement('section');
  panel.className = 'player-pip-safari';
  panel.innerHTML = `
    <strong>Picture in picture</strong>
    <p>Play this video fullscreen in Safari, then swipe up to go Home.</p>
    <div><a rel="noreferrer">Open in Safari ↗</a><button type="button">Copy link</button></div>
    <span role="status"></span>`;
  const open = panel.querySelector('a');
  const copy = panel.querySelector('button');
  const status = panel.querySelector('[role="status"]');
  let clearStatus;

  function watchUrl() {
    // Rebuild from watch data. Never pass through the whole query, a
    // stream URL, or the app's credentials to an external URL handler.
    const url = new URL('/watch', location.origin);
    url.searchParams.set('v', bootstrap.videoId);
    if (bootstrap.requestedPlaylistId) {
      url.searchParams.set('list', bootstrap.requestedPlaylistId);
      if (bootstrap.requestedPlaylistIndex > 0) url.searchParams.set('index', bootstrap.requestedPlaylistIndex);
    }
    if (!isLivePlayback() && !video.ended && Number.isFinite(video.currentTime)) {
      url.searchParams.set('t', Math.max(0, Math.floor(video.currentTime)));
    }
    return url.href;
  }

  // A regular same-origin link stays inside the standalone app. Keep a
  // copyable HTTPS link for devices that don't handle the Safari scheme.
  function refreshLink() {
    open.href = 'x-safari-' + watchUrl();
  }
  refreshLink();
  listen(open, 'click', refreshLink);
  listen(copy, 'click', async () => {
    const url = watchUrl();
    if (clearStatus) clearPlayerTimeout(clearStatus);
    try {
      await navigator.clipboard.writeText(url);
      status.textContent = 'Link copied. Paste it in Safari.';
      clearStatus = setPlayerTimeout(() => { status.textContent = ''; }, 4000);
    } catch {
      status.textContent = url;
    }
  });
  return panel;
}

export function installPictureInPicture({
  video, bootstrap, isLivePlayback, row, listen, setPlayerTimeout, clearPlayerTimeout
}) {
  const { button, stateSpan } = row;
  const standalone = navigator.standalone === true && location.protocol === 'https:';
  let safariOptions;
  let failed = false;
  let pending = false;
  let timeout;

  function supportsStandard() {
    return document.pictureInPictureEnabled !== false
      && typeof video.requestPictureInPicture === 'function'
      && typeof document.exitPictureInPicture === 'function';
  }
  function webkitSupport() {
    try { return video.webkitSupportsPresentationMode?.('picture-in-picture'); } catch { return false; }
  }
  function active() {
    return document.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture';
  }
  function update() {
    const on = active();
    const webkit = webkitSupport();
    const supported = !video.disablePictureInPicture && (supportsStandard()
      || (webkit !== false && typeof video.webkitSetPresentationMode === 'function'));
    const offerSafari = standalone && !on && (failed || !supported || webkit === false);
    if (offerSafari && !safariOptions) {
      safariOptions = createSafariOptions({ video, bootstrap, isLivePlayback, listen, setPlayerTimeout, clearPlayerTimeout });
      button.after(safariOptions);
    }
    if (safariOptions) safariOptions.hidden = !offerSafari;
    button.hidden = offerSafari;
    button.disabled = pending || (!on && !supported);
    button.setAttribute('aria-pressed', String(on));
    stateSpan.textContent = on ? 'On' : (supported ? 'Off' : 'Unavailable');
    button.title = on ? 'Exit picture in picture'
      : supported ? 'Open picture in picture' : 'Picture in picture is not available in this browser';
  }

  function presentationChanged() {
    if (timeout) clearPlayerTimeout(timeout);
    pending = false;
    failed = false;
    update();
  }

  listen(button, 'click', async () => {
    if (button.disabled || button.hidden) return;
    const entering = !active();
    pending = true;
    button.disabled = true;
    // Some standalone builds silently ignore a request, even when the
    // promise resolves. Only the actual presentation state confirms PiP.
    if (standalone && entering) {
      timeout = setPlayerTimeout(() => {
        pending = false;
        failed = !active();
        update();
      }, 1500);
    }
    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
      } else if (entering && supportsStandard()) {
        await video.requestPictureInPicture();
      } else {
        video.webkitSetPresentationMode(entering ? 'picture-in-picture' : 'inline');
      }
    } catch (error) {
      failed = entering;
      console.warn('[picture-in-picture]', error.message || error);
    } finally {
      if (failed || !standalone || !entering || active()) {
        if (timeout) clearPlayerTimeout(timeout);
        pending = false;
      }
      update();
    }
  });
  listen(video, 'enterpictureinpicture', presentationChanged);
  listen(video, 'leavepictureinpicture', presentationChanged);
  listen(video, 'webkitpresentationmodechanged', presentationChanged);
  listen(video, 'loadedmetadata', presentationChanged);
  listen(video, 'playing', update);
  update();
}
