// Home Screen WebKit can expose the standard PiP API even when the video
// cannot enter PiP (WebKit bug 303885). Safari has its own signed-in session.
function createShortcut(container, tag, label) {
  const shortcut = document.createElement(tag);
  shortcut.className = 'player-pip-shortcut';
  shortcut.innerHTML = `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
    <path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
      d="M8 17H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v3M6 7l4 4m0-3v3H7"/>
    <rect x="11" y="11" width="12" height="10" rx="2" fill="currentColor"/>
  </svg>`;
  shortcut.append(label);
  container.appendChild(shortcut);
  return shortcut;
}

function createSafariOptions({ video, container, bootstrap, isLivePlayback, listen, setPlayerTimeout, clearPlayerTimeout }) {
  const panel = document.createElement('section');
  panel.className = 'player-pip-safari';
  panel.innerHTML = `
    <strong>Picture in picture</strong>
    <p>Play this video fullscreen in Safari, then swipe up to go Home.</p>
    <div><a rel="noreferrer">Open in Safari ↗</a><button type="button">Copy link</button></div>
    <span role="status"></span>`;
  const open = panel.querySelector('a');
  const shortcut = createShortcut(container, 'a', 'PiP in Safari ↗');
  shortcut.rel = 'noreferrer';
  shortcut.setAttribute('aria-label', 'Use Safari for Picture in Picture');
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
  for (const link of [open, shortcut]) {
    const refreshLink = () => { link.href = 'x-safari-' + watchUrl(); };
    refreshLink();
    listen(link, 'click', refreshLink);
  }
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
  return { panel, shortcut };
}

export function installPictureInPicture({
  video, container, bootstrap, isLivePlayback, row, listen, setPlayerTimeout, clearPlayerTimeout
}) {
  const { button, stateSpan } = row;
  const standalone = navigator.standalone === true && location.protocol === 'https:';
  const shortcut = standalone && createShortcut(container, 'button', 'PiP');
  if (shortcut) {
    shortcut.type = 'button';
    listen(shortcut, 'click', () => button.click());
  }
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
      safariOptions = createSafariOptions({ video, container, bootstrap, isLivePlayback, listen, setPlayerTimeout, clearPlayerTimeout });
      button.after(safariOptions.panel);
    }
    if (safariOptions) {
      safariOptions.panel.hidden = !offerSafari;
      safariOptions.shortcut.hidden = !offerSafari;
    }
    button.hidden = offerSafari;
    button.disabled = pending || (!on && !supported);
    button.setAttribute('aria-pressed', String(on));
    stateSpan.textContent = on ? 'On' : (supported ? 'Off' : 'Unavailable');
    button.title = on ? 'Exit picture in picture'
      : supported ? 'Open picture in picture' : 'Picture in picture is not available in this browser';
    if (shortcut) {
      shortcut.hidden = offerSafari;
      shortcut.disabled = button.disabled;
      shortcut.setAttribute('aria-pressed', String(on));
      shortcut.setAttribute('aria-label', on ? 'Exit Picture in Picture' : 'Open Picture in Picture');
    }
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
    update();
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
