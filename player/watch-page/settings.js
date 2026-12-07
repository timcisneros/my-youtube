import { safePlayerCall, SVG_NS } from './lifecycle.js';

export function installQualitySettings({
  qualityMenu, qualityRow, settingsBtn, overflowMenu, showPlayerMenu, player, video, engine,
  listen, addPlayerCleanup, setPlayerGlobal
}) {
  var savedQuality = localStorage.getItem('player-quality');
  var abrEnabled = !savedQuality || savedQuality === 'auto';
  var qualityBackBtn = document.createElement('button');
  qualityBackBtn.className = 'player-back-btn';
  var qbSvg = document.createElementNS(SVG_NS, 'svg');
  qbSvg.classList.add('material-svg-icon');
  qbSvg.setAttribute('viewBox', '0 -960 960 960');
  var qbPath = document.createElementNS(SVG_NS, 'path');
  qbPath.setAttribute('d', 'M560-240 320-480l240-240 56 56-184 184 184 184-56 56Z');
  qbSvg.appendChild(qbPath);
  qualityBackBtn.appendChild(qbSvg);
  var qbSpan = document.createElement('span');
  qbSpan.textContent = 'Quality';
  qualityBackBtn.appendChild(qbSpan);
  qualityBackBtn.addEventListener('click', function () {
    showPlayerMenu(overflowMenu);
  });
  qualityMenu.appendChild(qualityBackBtn);

  function makeCheckmark() {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 -960 960 960');
    svg.setAttribute('fill', 'currentColor');
    svg.classList.add('material-svg-icon', 'player-chosen-item');
    svg.setAttribute('aria-hidden', 'true');
    var p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'm382-354 339-339q12-12 28-12t28 12q12 12 12 28.5T777-636L410-268q-12 12-28 12t-28-12L182-440q-12-12-11.5-28.5T183-497q12-12 28.5-12t28.5 12l142 143Z');
    svg.appendChild(p);
    return svg;
  }

  function isAudioOnlyActive() {
    try {
      var state = player.getAudioOnlyState && player.getAudioOnlyState();
      return !!(state && state.active);
    } catch (e) {
      return false;
    }
  }

  function uniqueQualityTracks(tracks) {
    var byHeight = {};
    for (var i = 0; i < tracks.length; i++) {
      var track = tracks[i];
      var height = Number(track.height) || 0;
      if (!height) continue;
      var current = byHeight[height];
      var score = (track.active ? 1000000 : 0)
        + (track.selectable !== false ? 100000 : 0)
        + (track.autoSelectable !== false ? 10000 : 0)
        + (Number(track.bandwidth) || 0) / 1000000;
      var currentScore = current
        ? (current.active ? 1000000 : 0)
          + (current.selectable !== false ? 100000 : 0)
          + (current.autoSelectable !== false ? 10000 : 0)
          + (Number(current.bandwidth) || 0) / 1000000
        : -1;
      if (!current || score > currentScore) byHeight[height] = track;
    }
    return Object.keys(byHeight).map(function (height) { return byHeight[height]; })
      .sort(function (a, b) { return b.height - a.height; });
  }

  function displayedQualityTrack() {
    try {
      if (player.getPresentedVariantTrack) return player.getPresentedVariantTrack();
      return player.getActiveVariantTrack ? player.getActiveVariantTrack() : null;
    } catch (e) {
      return null;
    }
  }

  function clearBufferForManualQualitySwitch() {
    try {
      // VOD needs the old rendition removed around the playhead before
      // the new initialization segment is installed. Keeping those
      // bytes can strand the decoder on the old representation and
      // leave playback waiting after a manual quality change. Live
      // streams keep their short playable window to avoid a needless
      // rebuffer at the live edge.
      return !(player.isLive && player.isLive());
    } catch (e) {
      return true;
    }
  }

  function rebuildQualityMenu() {
    // Remove all children except back button
    var children = qualityMenu.querySelectorAll('button:not(.player-back-btn)');
    for (var i = 0; i < children.length; i++) children[i].remove();

    if (isAudioOnlyActive()) {
      var audioOnlyButton = document.createElement('button');
      var audioOnlySpan = document.createElement('span');
      audioOnlySpan.textContent = 'Audio only';
      audioOnlySpan.classList.add('player-chosen-item');
      audioOnlyButton.appendChild(makeCheckmark());
      audioOnlyButton.appendChild(audioOnlySpan);
      qualityMenu.appendChild(audioOnlyButton);
      return;
    }

    var tracks = [];
    try { tracks = player.getVariantTracks(); } catch (e) {}
    if (!tracks.length) {
      var h = video.videoHeight || 0;
      if (h) {
        var btn = document.createElement('button');
        var span = document.createElement('span');
        span.textContent = h + 'p';
        span.classList.add('player-chosen-item');
        btn.appendChild(makeCheckmark());
        btn.appendChild(span);
        qualityMenu.appendChild(btn);
      }
      return;
    }

    // Multiple codec renditions may share a resolution. Prefer the
    // active/playable rendition instead of hiding the usable one just
    // because an unsupported codec appeared first.
    var unique = uniqueQualityTracks(tracks);
    var presentedTrack = displayedQualityTrack();
    var supportsAuto = false;
    try { supportsAuto = !!(player.isAbrSupported && player.isAbrSupported()); } catch (e) {}

    // Auto option
    if (supportsAuto && unique.length > 1) {
      var autoBtn = document.createElement('button');
      var autoSpan = document.createElement('span');
      autoSpan.textContent = 'Auto';
      if (abrEnabled) {
        autoSpan.classList.add('player-chosen-item');
        autoBtn.appendChild(makeCheckmark());
      }
      autoBtn.appendChild(autoSpan);
      autoBtn.addEventListener('click', function () {
        abrEnabled = true;
        localStorage.setItem('player-quality', 'auto');
        safePlayerCall(function () { player.configure({ abr: { enabled: true } }); });
        rebuildQualityMenu();
        updateQualityState();
      });
      qualityMenu.appendChild(autoBtn);
    }

    for (var j = 0; j < unique.length; j++) {
      (function (track) {
        var btn = document.createElement('button');
        var span = document.createElement('span');
        span.textContent = track.height + 'p';
        var isPresented = presentedTrack
          ? String(track.id) === String(presentedTrack.id)
          : (!player.getPresentedVariantTrack && track.active);
        if ((!supportsAuto || unique.length === 1 || !abrEnabled) && isPresented) {
          span.classList.add('player-chosen-item');
          btn.appendChild(makeCheckmark());
        }
        if (track.selectable === false) {
          btn.disabled = true;
          btn.title = 'This quality is not supported by this browser';
        }
        btn.appendChild(span);
        btn.addEventListener('click', function () {
          if (track.selectable === false) return;
          abrEnabled = false;
          localStorage.setItem('player-quality', String(track.height));
          safePlayerCall(function () {
            player.configure({ abr: { enabled: false } });
            player.selectVariantTrack(track, clearBufferForManualQualitySwitch());
          });
          rebuildQualityMenu();
          updateQualityState();
        });
        qualityMenu.appendChild(btn);
      })(unique[j]);
    }
  }

  setPlayerGlobal('_updateQualityState', updateQualityState);
  function updateQualityState() {
    // A server-outage hold freezes provider state; re-reading it
    // mid-hold would only churn the label. Recovery-driven rendition
    // switches must still land here: a storm downswitch completing
    // while `recovering` otherwise leaves the gear badge stuck on a
    // resolution the player is no longer presenting.
    if (engine.networkTrouble) return;
    if (isAudioOnlyActive()) {
      qualityRow.stateSpan.textContent = 'Audio only';
      settingsBtn.classList.remove('yt-hd-active');
      return;
    }
    var tracks = [];
    safePlayerCall(function () {
      try { tracks = player.getVariantTracks(); } catch (e) {}
    });
    var unique = uniqueQualityTracks(tracks);
    var supportsAuto = false;
    try { supportsAuto = !!(player.isAbrSupported && player.isAbrSupported()); } catch (e) {}
    if (!unique.length) {
      var h = video.videoHeight || 0;
      qualityRow.stateSpan.textContent = h ? h + 'p' : '';
    } else if (supportsAuto && abrEnabled && unique.length > 1) {
      qualityRow.stateSpan.textContent = 'Auto';
    } else {
      var activeTrack = null;
      safePlayerCall(function () { activeTrack = displayedQualityTrack(); });
      if (!activeTrack && !player.getPresentedVariantTrack) {
        var tracks = [];
        try { tracks = player.getVariantTracks(); } catch (e) {}
        for (var i = 0; i < tracks.length; i++) {
          if (tracks[i].active) { activeTrack = tracks[i]; break; }
        }
      }
      qualityRow.stateSpan.textContent = activeTrack && activeTrack.height ? activeTrack.height + 'p' : '';
    }
    syncHdBadge();
  }

  function syncHdBadge() {
    var isHd = false;
    try {
      var activeTrack = displayedQualityTrack();
      if (!activeTrack && !player.getPresentedVariantTrack) {
        var tracks = player.getVariantTracks();
        for (var i = 0; i < tracks.length; i++) {
          if (tracks[i].active) { activeTrack = tracks[i]; break; }
        }
      }
      if (activeTrack) {
        // Perceived sharpness follows the shorter edge. A portrait
        // upload must not earn the HD badge off its long-edge height
        // alone: 480x854 presents like 480p, not HD.
        var shortEdge = Math.min(
          activeTrack.width > 0 ? activeTrack.width : Infinity,
          activeTrack.height > 0 ? activeTrack.height : Infinity
        );
        isHd = shortEdge >= 720;
      }
    } catch (e) {}
    settingsBtn.classList.toggle('yt-hd-active', isHd);
  }

  // Debounce quality menu rebuilds — multiple events fire per track change
  // Restore saved quality preference once tracks are available
  var _qualityRestored = false;
  function restoreSavedQuality() {
    if (_qualityRestored || isAudioOnlyActive() || !savedQuality || savedQuality === 'auto') return;
    var tracks = [];
    try { tracks = player.getVariantTracks(); } catch (e) {}
    if (!tracks.length) return;
    var targetHeight = parseInt(savedQuality, 10);
    var match = uniqueQualityTracks(tracks).find(function (t) {
      return t.height === targetHeight && t.selectable !== false;
    });
    if (match) {
      abrEnabled = false;
      safePlayerCall(function () {
        player.configure({ abr: { enabled: false } });
        player.selectVariantTrack(match, clearBufferForManualQualitySwitch());
      });
      _qualityRestored = true;
    }
  }

  var qualityRebuildFrame = 0;
  function scheduleQualityRebuild() {
    if (qualityRebuildFrame) return;
    qualityRebuildFrame = requestAnimationFrame(function () {
      qualityRebuildFrame = 0;
      restoreSavedQuality();
      rebuildQualityMenu();
      updateQualityState();
    });
  }
  ['variantchanged', 'trackschanged', 'adaptation', 'loaded'].forEach(function (name) {
    listen(player, name, scheduleQualityRebuild);
  });
  listen(player, 'audioonlychanged', function () {
    if (!isAudioOnlyActive()) _qualityRestored = false;
    scheduleQualityRebuild();
  });
  listen(video, 'loadedmetadata', scheduleQualityRebuild);
  listen(video, 'timeupdate', updateQualityState);
  addPlayerCleanup(function () { if (qualityRebuildFrame) cancelAnimationFrame(qualityRebuildFrame); });

  qualityRow.button.addEventListener('click', function () {
    restoreSavedQuality();
    rebuildQualityMenu();
    updateQualityState();
  });
}

export function installRateSettings({ rateMenu, speedRow, overflowMenu, showPlayerMenu, player, video, listen }) {
  var rates = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  var rateBackBtn = document.createElement('button');
  rateBackBtn.className = 'player-back-btn';
  var rbSvg = document.createElementNS(SVG_NS, 'svg');
  rbSvg.classList.add('material-svg-icon');
  rbSvg.setAttribute('viewBox', '0 -960 960 960');
  var rbPath = document.createElementNS(SVG_NS, 'path');
  rbPath.setAttribute('d', 'M560-240 320-480l240-240 56 56-184 184 184 184-56 56Z');
  rbSvg.appendChild(rbPath);
  rateBackBtn.appendChild(rbSvg);
  var rbSpan = document.createElement('span');
  rbSpan.textContent = 'Playback speed';
  rateBackBtn.appendChild(rbSpan);
  rateBackBtn.addEventListener('click', function () {
    showPlayerMenu(overflowMenu);
  });
  rateMenu.appendChild(rateBackBtn);

  function makeCheckmark() {
    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 -960 960 960');
    svg.setAttribute('fill', 'currentColor');
    svg.classList.add('material-svg-icon', 'player-chosen-item');
    svg.setAttribute('aria-hidden', 'true');
    var p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'm382-354 339-339q12-12 28-12t28 12q12 12 12 28.5T777-636L410-268q-12 12-28 12t-28-12L182-440q-12-12-11.5-28.5T183-497q12-12 28.5-12t28.5 12l142 143Z');
    svg.appendChild(p);
    return svg;
  }

  function rebuildRateMenu() {
    var children = rateMenu.querySelectorAll('button:not(.player-back-btn)');
    for (var i = 0; i < children.length; i++) children[i].remove();

    for (var j = 0; j < rates.length; j++) {
      (function (rate) {
        var btn = document.createElement('button');
        var span = document.createElement('span');
        span.textContent = rate === 1 ? 'Normal' : rate + 'x';
        if (Math.abs(video.playbackRate - rate) < 0.01) {
          span.classList.add('player-chosen-item');
          btn.appendChild(makeCheckmark());
        }
        btn.appendChild(span);
        btn.addEventListener('click', function () {
          safePlayerCall(function () {
            if (player.setPlaybackRate) player.setPlaybackRate(rate);
            else video.playbackRate = rate;
          });
        });
        rateMenu.appendChild(btn);
      })(rates[j]);
    }
  }

  function updateRateState() {
    var r = video.playbackRate;
    speedRow.stateSpan.textContent = Math.abs(r - 1) < 0.01 ? 'Normal' : r + 'x';
    rebuildRateMenu();
  }

  listen(video, 'ratechange', updateRateState);
  listen(video, 'ratechange', function () {
    localStorage.setItem('player-speed', video.playbackRate);
  });
  var savedSpeed = Number(localStorage.getItem('player-speed'));
  if (isFinite(savedSpeed) && savedSpeed >= 0.25 && savedSpeed <= 2) {
    safePlayerCall(function () {
      if (player.setPlaybackRate) player.setPlaybackRate(savedSpeed);
      else video.playbackRate = savedSpeed;
    });
  }
  rebuildRateMenu();
}
