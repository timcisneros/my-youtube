// Canonical external watch-page runtime. EJS owns markup and bootstrap data only.
(function () {
  'use strict';
  function readPlayerBootstrap() {
    if (window.__playerBootstrap) return window.__playerBootstrap;
    var element = document.getElementById('player-bootstrap');
    if (!element) return {};
    try {
      var source = element.content ? element.content.textContent : element.textContent;
      return JSON.parse(source || '{}');
    } catch (error) {
      console.error('[player-bootstrap] invalid payload', error);
      return {};
    }
  }
  var bootstrap = readPlayerBootstrap();
  var videoId = String(bootstrap.videoId || '');
  var adoptedPlaybackHandoff = window.__preparedPlaybackHandoff;
  if (!adoptedPlaybackHandoff
    || !adoptedPlaybackHandoff.ready
    || adoptedPlaybackHandoff.videoId !== videoId
    || !adoptedPlaybackHandoff.video
    || !adoptedPlaybackHandoff.engine
    || adoptedPlaybackHandoff.engine.destroyed) {
    adoptedPlaybackHandoff = null;
  }
  var initialVideo = document.getElementById('player');
  if (adoptedPlaybackHandoff && initialVideo !== adoptedPlaybackHandoff.video) {
    initialVideo.replaceWith(adoptedPlaybackHandoff.video);
    initialVideo = adoptedPlaybackHandoff.video;
  }
  if (adoptedPlaybackHandoff) {
    adoptedPlaybackHandoff.adopted = true;
    adoptedPlaybackHandoff.adopting = false;
    if (adoptedPlaybackHandoff.isLive) bootstrap.liveStatus = 'is_live';
    initialVideo.id = 'player';
    initialVideo.className = 'player-video';
    initialVideo.removeAttribute('style');
    initialVideo.removeAttribute('aria-hidden');
    adoptedPlaybackHandoff.engine.background = false;
    window._playerProvider = adoptedPlaybackHandoff.engine._providerName || '';
  }
  var playerRuntime = window.PlayerRuntime && initialVideo
    ? window.PlayerRuntime.create({
        owner: 'watch-player',
        video: initialVideo,
        videoId: videoId,
        streamToken: String(bootstrap.streamToken || ''),
        attemptId: bootstrap.playbackAttemptId,
        deadlineMs: Math.max(1000, Number(window.__visiblePlayerTimeoutMs) || 95000),
        engine: adoptedPlaybackHandoff ? adoptedPlaybackHandoff.engine : null
      })
    : null;
  if (adoptedPlaybackHandoff) window.__preparedPlaybackHandoff = null;
  var playerRuntimeScope = playerRuntime
    ? playerRuntime.scope
    : (window.PlayerRuntimeRegistry ? window.PlayerRuntimeRegistry.begin('watch-player') : null);
  var playbackSession = playerRuntime ? playerRuntime.session : null;
  function setPageTimeout(callback, delay) {
    return playerRuntimeScope ? playerRuntimeScope.timeout(callback, delay) : setTimeout(callback, delay);
  }
  function setPlayerGlobal(name, value) {
    if (playerRuntimeScope) return playerRuntimeScope.setGlobal(name, value);
    window[name] = value;
    return value;
  }
  setPlayerGlobal('__playerBootstrap', bootstrap);
  setPlayerGlobal('_playbackSession', playbackSession);
  if (bootstrap.inlineMPD) {
    setPlayerGlobal('__inlineMPD', String(bootstrap.inlineMPD));
    setPlayerGlobal('__inlineMPDConsumedAt', 0);
  }
  setPlayerGlobal('__playerPageRuntimeLoading', true);

  function resolveInitialPlayerIdentity() {
    var identityController = playerRuntimeScope
      ? playerRuntimeScope.abortController()
      : (typeof AbortController !== 'undefined' ? new AbortController() : null);
    function applyIdentity(identity) {
      if (!identity) return;
      var title = String(identity.title || '').trim();
      if (title && title !== bootstrap.videoId) {
        bootstrap.title = title;
        var titleEl = document.querySelector('.player-title');
        if (titleEl) titleEl.textContent = title;
      }
      var channelTitle = String(identity.channelTitle || '').trim();
      if (channelTitle) {
        bootstrap.channelTitle = channelTitle;
        var channelEl = document.querySelector('.player-channel');
        if (channelEl && !channelEl.textContent.trim()) channelEl.textContent = channelTitle;
      }
    }
    setPlayerGlobal('__applyPlayerIdentity', applyIdentity);
    if (bootstrap.title || !bootstrap.videoId) return;
    fetch('/watch/identity?v=' + encodeURIComponent(bootstrap.videoId), {
      headers: { Accept: 'application/json' },
      signal: identityController ? identityController.signal : undefined
    }).then(function (response) {
      if (!response.ok) throw new Error('Identity unavailable');
      return response.json();
    }).then(applyIdentity).catch(function (error) {
      console.warn('[player-identity]', error.message || error);
    });
  }

  resolveInitialPlayerIdentity();
    // Linkify URLs in the description using safe DOM manipulation
    function linkifyDescription() {
      var el = document.getElementById('player-desc-text');
      if (!el || el.dataset.linkified) return;
      var text = el.textContent;
      if (!text.trim()) return;
      el.dataset.linkified = '1';
      var frag = document.createDocumentFragment();
      var urlRe = /(https?:\/\/[^\s]+)/g;
      var lastIdx = 0;
      var match;
      while ((match = urlRe.exec(text)) !== null) {
        if (match.index > lastIdx) {
          frag.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
        }
        var a = document.createElement('a');
        var url = match[1];
        var localPath = window.youtubeUrlToLocal ? window.youtubeUrlToLocal(url) : null;
        if (localPath) {
          a.href = localPath;
        } else {
          a.href = url;
          a.target = '_blank';
          a.rel = 'noopener';
        }
        a.textContent = url;
        frag.appendChild(a);
        lastIdx = urlRe.lastIndex;
      }
      if (lastIdx < text.length) {
        frag.appendChild(document.createTextNode(text.slice(lastIdx)));
      }
      el.textContent = '';
      el.appendChild(frag);
    }
    linkifyDescription();


    function setResolvedPlayerTitle(value) {
      var resolvedTitle = String(value || '').trim();
      if (!resolvedTitle || resolvedTitle === '' + videoId + '') return;
      var titleEl = document.querySelector('.player-title');
      if (!titleEl) return;
      titleEl.textContent = resolvedTitle;
      if (window.__playerBootstrap) window.__playerBootstrap.title = resolvedTitle;
    }

    async function initPlayer() {
      var container = document.getElementById('player-container');
      var video = document.getElementById('player');
      if (!container || !video || !window.PlayerEngine || !window.PlayerRuntime) return;
      // Clean up previous player instance if navigating between videos
      if (window._cleanupPlayer) window._cleanupPlayer();

      // --- Stream token + Player engine ---
      function readAudioOnlyPreference() {
        try { return localStorage.getItem('player-audio-only') === '1'; } catch (e) { return false; }
      }
      function persistAudioOnlyPreference(enabled) {
        try { localStorage.setItem('player-audio-only', enabled ? '1' : '0'); } catch (e) {}
      }
      var audioOnlyEnabled = readAudioOnlyPreference();
      var streamToken = '' + (bootstrap.streamToken || '') + '';
      if (!playerRuntime) {
        playerRuntime = window.PlayerRuntime.create({
          owner: 'watch-player',
          scope: playerRuntimeScope,
          video: video,
          videoId: '' + videoId + '',
          streamToken: streamToken,
          attemptId: bootstrap.playbackAttemptId,
          deadlineMs: Math.max(1000, Number(window.__visiblePlayerTimeoutMs) || 95000)
        });
        playbackSession = playerRuntime ? playerRuntime.session : null;
        setPlayerGlobal('_playbackSession', playbackSession);
      }
      var runtime = playerRuntime;
      if (!runtime) throw new Error('player-runtime-unavailable');
      var playbackAttemptQuery = playbackSession && playbackSession.attemptId
        ? '&attempt=' + encodeURIComponent(playbackSession.attemptId)
        : '';
      var engine = runtime.engine;
      var player = runtime.player;
      if (adoptedPlaybackHandoff) player.configure('streaming.bufferingGoal', 30);
      player.configure('streaming.audioOnly', audioOnlyEnabled);
      var playerDrmServers = bootstrap.playerDrmServers || {};
      if (playerDrmServers && Object.keys(playerDrmServers).length) {
        player.configure({ drm: { servers: playerDrmServers } });
      }
      var attachPromise = engine.init();
      setPlayerGlobal('_player', player);
      setPlayerGlobal('_playerEngine', engine);
      if (playerRuntimeScope) {
        playerRuntimeScope.provide('engine', engine);
        playerRuntimeScope.provide('player', player);
      }

      // Starting the selected video and advancing after it ends are separate
      // behaviors. A legacy autoplay preference migrates once to the new,
      // explicit autoplay-next preference.
      function readAutoplayNextPreference() {
        try {
          var stored = localStorage.getItem('autoplay-next');
          if (stored !== null) return stored !== '0';
          var legacy = localStorage.getItem('autoplay');
          var enabled = legacy !== '0';
          localStorage.setItem('autoplay-next', enabled ? '1' : '0');
          return enabled;
        } catch (e) {
          return true;
        }
      }
      function persistAutoplayNextPreference(enabled) {
        try { localStorage.setItem('autoplay-next', enabled ? '1' : '0'); } catch (e) {}
      }
      var autoplayNextEnabled = readAutoplayNextPreference();
      function readSeamlessHandoffPolicy() {
        try {
          var stored = localStorage.getItem('player-seamless-handoff');
          if (stored === 'always' || stored === 'never') return stored;
        } catch (e) {}
        return 'auto';
      }
      function persistSeamlessHandoffPolicy(policy) {
        try { localStorage.setItem('player-seamless-handoff', policy); } catch (e) {}
      }
      function dataSaverEnabled() {
        var connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
        return !!(connection && connection.saveData);
      }
      var seamlessHandoffPolicy = readSeamlessHandoffPolicy();
      function seamlessPlaybackHandoffAllowed() {
        if (!autoplayNextEnabled || seamlessHandoffPolicy === 'never') return false;
        return seamlessHandoffPolicy === 'always' || !dataSaverEnabled();
      }

      var finalVia = adoptedPlaybackHandoff && engine.getVia ? engine.getVia() : '';
      function safePlayerCall(fn) {
        try { return fn(); } catch {}
      }

      function playerSeekTo(target, opts) {
        opts = opts || {};
        target = Number(target);
        if (!isFinite(target)) return;
        if (engine.recovering) {
          engine.seekDuringRecovery(target);
        } else {
          safePlayerCall(function () {
            if (opts.begin !== false && player.beginSeek) player.beginSeek(target);
            if (player.commitSeek) player.commitSeek(target);
            else video.currentTime = target;
          });
        }
        if (opts.resumeEnded && video.ended) video.play().catch(function () {});
        return target;
      }
      setPlayerGlobal('_playerSeekTo', playerSeekTo);
      if (playerRuntimeScope) playerRuntimeScope.provide('seekTo', playerSeekTo);

      var playerTimeouts = [];
      var playerCleanupTasks = [];
      function addPlayerCleanup(fn) {
        if (typeof fn === 'function') playerCleanupTasks.push(fn);
        return fn;
      }
      function clearPlayerTimeout(id) {
        if (!id) return;
        clearTimeout(id);
        var idx = playerTimeouts.indexOf(id);
        if (idx !== -1) playerTimeouts.splice(idx, 1);
      }
      function setPlayerTimeout(fn, delay) {
        var id = setTimeout(function () {
          clearPlayerTimeout(id);
          fn();
        }, delay);
        playerTimeouts.push(id);
        return id;
      }
      function withPlayerRequestDeadline(run, timeoutMs, message) {
        timeoutMs = Math.max(250, Number(timeoutMs) || 15000);
        var controller = new AbortController();
        var timedOut = false;
        var timer = 0;
        var deadline = new Promise(function (_resolve, reject) {
          timer = setPlayerTimeout(function () {
            timedOut = true;
            controller.abort();
            var timeoutError = new Error(message || 'Request timed out');
            timeoutError.name = 'TimeoutError';
            reject(timeoutError);
          }, timeoutMs);
        });
        var request = Promise.resolve().then(function () {
          return run(controller.signal);
        });
        return Promise.race([request, deadline]).catch(function (error) {
          if (timedOut && error && error.name === 'AbortError') {
            var timeoutError = new Error(message || 'Request timed out');
            timeoutError.name = 'TimeoutError';
            throw timeoutError;
          }
          throw error;
        }).finally(function () {
          clearPlayerTimeout(timer);
        });
      }
      function runPlayerCleanupTasks() {
        var tasks = playerCleanupTasks.splice(0);
        for (var i = tasks.length - 1; i >= 0; i--) {
          try { tasks[i](); } catch (e) {}
        }
        while (playerTimeouts.length) clearTimeout(playerTimeouts.pop());
      }

      // Engine events -> UI updates
      var _playerReady = false;
      engine.on('via', function (via) {
        stopStatusEvents();
        finalVia = via;
        // During initial load show "buffering..." until video starts.
        // After initial load, show the value directly (reconnection path).
        setStreamVia(_playerReady ? via : 'buffering...');
      });

      // --- Server down/up events (simple model) ---
      engine.on('server-down', function (reason) {
        setStreamVia('reconnecting...');
      });

      engine.on('server-down-elapsed', function (elapsed) {
        setStreamVia('reconnecting... (' + elapsed + 's)');
      });

      engine.on('server-up', function () {
        setStreamVia('buffering...');
      });

      engine.on('recovery-end', function () {
        if (finalVia) setStreamVia(finalVia);
        if (window._updateQualityState) window._updateQualityState();
      });


      // Downloaded video available — pin ABR to that resolution so playback
      // is instant from disk instead of streaming lower qualities from YouTube
      var _downloadedHeight = Number(bootstrap.downloadedHeight) || 0;
      engine.on('downloaded-height', function (height) {
        _downloadedHeight = height;
        if (height > 0) {
          player.configure('abr.restrictions.minHeight', height);
          player.configure('abr.restrictions.maxHeight', height);
        }
      });
      // Server-side detection (works for inline MPD path too)
      if (_downloadedHeight > 0) {
        player.configure('abr.restrictions.minHeight', _downloadedHeight);
        player.configure('abr.restrictions.maxHeight', _downloadedHeight);
      }

      // Token refreshed — update local token references.
      // The probe will confirm the server is up on the next iteration.
      engine.on('token-refreshed', function (newToken) {
        streamToken = newToken;
        manifestBaseUrl = '/api/stream/' + videoId + '/dash.mpd?token=' + newToken + playbackAttemptQuery;
        manifestUrl = manifestBaseUrl;
        console.log('[player] stream token refreshed');
      });

      // Token refresh failed (session also expired) — last resort page reload,
      // preserving playback position so the user can resume
      engine.on('auth-expired', function () {
        var url = new URL(window.location);
        var pos = engine.lastGoodTime || video.currentTime || 0;
        if (pos > 5 && !engine.isLive) url.searchParams.set('t', Math.floor(pos));
        url.searchParams.delete('retry');
        window.location.href = url.toString();
      });

      // Keep low-end devices responsive while the custom controls are built.
      // `var` state remains function-scoped across these awaits, unlike a
      // callback-based split which would break player event closures.
      await new Promise(function (resolve) { setTimeout(resolve, 0); });
      if (engine.destroyed || window._playerEngine !== engine || !video.isConnected) return;

      // SVG namespace helper — pre-parse once, clone on reuse
      var SVG_NS = 'http://www.w3.org/2000/svg';
      var _svgCache = {};
      function _parseSvgPaths(paths) {
        if (!_svgCache[paths]) {
          _svgCache[paths] = new DOMParser().parseFromString(
            '<svg xmlns="http://www.w3.org/2000/svg">' + paths + '</svg>', 'image/svg+xml'
          ).documentElement;
        }
        return _svgCache[paths];
      }
      function makeSvg(viewBox, paths) {
        var svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('viewBox', viewBox);
        svg.setAttribute('fill', 'none');
        svg.setAttribute('width', '24');
        svg.setAttribute('height', '24');
        var parsed = _parseSvgPaths(paths);
        for (var i = 0; i < parsed.childNodes.length; i++) svg.appendChild(parsed.childNodes[i].cloneNode(true));
        return svg;
      }
      function _replaceSvgContent(svg, paths) {
        while (svg.firstChild) svg.removeChild(svg.firstChild);
        var parsed = _parseSvgPaths(paths);
        for (var i = 0; i < parsed.childNodes.length; i++) svg.appendChild(parsed.childNodes[i].cloneNode(true));
      }

      // YouTube icon SVG templates
      var ytIcons = {
          PLAY: '<path d="M 17 8.6 L 10.89 4.99 C 9.39 4.11 7.5 5.19 7.5 6.93 C 7.5 6.93 7.5 6.93 7.5 6.93 L 7.5 29.06 C 7.5 30.8 9.39 31.88 10.89 31 C 10.89 31 10.89 31 10.89 31 L 17 27.4 C 17 27.4 17 27.4 17 27.4 C 17 27.4 17 27.4 17 27.4 L 17 8.6 C 17 8.6 17 8.6 17 8.6 C 17 8.6 17 8.6 17 8.6 Z M 17 8.6 L 17 8.6 C 17 8.6 17 8.6 17 8.6 C 17 8.6 17 8.6 17 8.6 V 27.4 C 17 27.4 17 27.4 17 27.4 C 17 27.4 17 27.4 17 27.4 L 33 18 C 33 18 33 18 33 18 C 33 18 33 18 33 18 V 18 L 17 8.6 C 17 8.6 17 8.6 17 8.6 C 17 8.6 17 8.6 17 8.6 Z" fill="white"/>',
          PAUSE: '<path d="M 12.75 4.5 L 9.75 4.5 C 9.15 4.5 8.58 4.73 8.15 5.15 C 7.73 5.58 7.5 6.15 7.5 6.75 L 7.5 29.25 C 7.5 29.84 7.73 30.41 8.15 30.84 C 8.58 31.26 9.15 31.5 9.75 31.5 L 12.75 31.5 C 13.34 31.5 13.91 31.26 14.34 30.84 C 14.76 30.41 15 29.84 15 29.25 L 15 6.75 C 15 6.15 14.76 5.58 14.34 5.15 C 13.91 4.73 13.34 4.5 12.75 4.5 Z M 26.25 4.5 L 23.25 4.5 C 22.65 4.5 22.08 4.73 21.65 5.15 C 21.23 5.58 21 6.15 21 6.75 V 29.25 C 21 29.84 21.23 30.41 21.65 30.84 C 22.08 31.26 22.65 31.5 23.25 31.5 L 26.25 31.5 C 26.84 31.5 27.41 31.26 27.84 30.84 C 28.26 30.41 28.5 29.84 28.5 29.25 V 6.75 L 28.5 6.75 C 28.5 6.15 28.26 5.58 27.84 5.15 C 27.41 4.73 26.84 4.5 26.25 4.5 Z" fill="white"/>',
          REPLAY: '<path d="M11.29 2.92C14.85 1.33 18.87 1.06 22.61 2.15L22.96 2.26C26.56 3.40 29.67 5.74 31.75 8.89L31.95 9.19C33.90 12.28 34.77 15.93 34.42 19.56L34.38 19.93C34.04 22.79 32.96 25.51 31.25 27.83C29.53 30.14 27.23 31.97 24.59 33.12C21.95 34.27 19.05 34.71 16.18 34.40C13.32 34.08 10.59 33.02 8.26 31.32L7.97 31.10C4.87 28.73 2.71 25.33 1.88 21.52L3.34 21.20L4.81 20.88C5.49 24.00 7.25 26.77 9.79 28.72L10.27 29.07C12.19 30.40 14.41 31.22 16.74 31.44C19.06 31.65 21.40 31.27 23.53 30.31C25.66 29.35 27.50 27.86 28.88 25.98C30.26 24.10 31.13 21.89 31.40 19.58L31.46 18.98C31.68 16.00 30.90 13.03 29.25 10.54C27.60 8.05 25.17 6.18 22.34 5.22L21.77 5.04C19.02 4.23 16.08 4.33 13.38 5.31C10.68 6.29 8.37 8.11 6.77 10.5H10.5L10.65 10.50C11.03 10.54 11.38 10.73 11.63 11.02C11.88 11.31 12.01 11.69 11.99 12.07C11.97 12.46 11.81 12.82 11.53 13.08C11.25 13.35 10.88 13.49 10.5 13.5H1.5V4.5L1.50 4.34C1.54 3.97 1.71 3.63 1.99 3.38C2.27 3.13 2.62 3.00 3 3.00C3.37 3.00 3.72 3.13 4.00 3.38C4.28 3.63 4.45 3.97 4.49 4.34L4.5 4.5V8.51C6.21 6.07 8.56 4.13 11.29 2.92ZM24 18L15 12.75V23.25L24 18ZM3.02 19.73C2.63 19.82 2.29 20.05 2.08 20.39C1.86 20.72 1.79 21.13 1.88 21.52L4.81 20.88C4.77 20.69 4.69 20.50 4.57 20.34C4.46 20.18 4.32 20.04 4.15 19.94C3.99 19.83 3.80 19.76 3.61 19.72C3.41 19.69 3.21 19.69 3.02 19.73Z" fill="white"/>',
          VOLUME: '<g transform="scale(1.5)"><path d="M11.60 2.08L11.48 2.14L3.91 6.68C3.02 7.21 2.28 7.97 1.77 8.87C1.26 9.77 1 10.79 1 11.83V12.16L1.01 12.56C1.07 13.52 1.37 14.46 1.87 15.29C2.38 16.12 3.08 16.81 3.91 17.31L11.48 21.85C11.63 21.94 11.80 21.99 11.98 21.99C12.16 22 12.33 21.95 12.49 21.87C12.64 21.78 12.77 21.65 12.86 21.5C12.95 21.35 13 21.17 13 21V3C12.99 2.83 12.95 2.67 12.87 2.52C12.80 2.37 12.68 2.25 12.54 2.16C12.41 2.07 12.25 2.01 12.08 2C11.92 1.98 11.75 2.01 11.60 2.08Z" fill="#fff"/><path d="M15.53 7.05C15.35 7.22 15.25 7.45 15.24 7.70C15.23 7.95 15.31 8.19 15.46 8.38L15.53 8.46L15.70 8.64C16.09 9.06 16.39 9.55 16.61 10.08L16.70 10.31C16.90 10.85 17 11.42 17 12L16.99 12.24C16.96 12.73 16.87 13.22 16.70 13.68L16.61 13.91C16.36 14.51 15.99 15.07 15.53 15.53C15.35 15.72 15.25 15.97 15.26 16.23C15.26 16.49 15.37 16.74 15.55 16.92C15.73 17.11 15.98 17.21 16.24 17.22C16.50 17.22 16.76 17.12 16.95 16.95C17.6 16.29 18.11 15.52 18.46 14.67L18.59 14.35C18.82 13.71 18.95 13.03 18.99 12.34L19 12C18.99 11.19 18.86 10.39 18.59 9.64L18.46 9.32C18.15 8.57 17.72 7.89 17.18 7.3L16.95 7.05L16.87 6.98C16.68 6.82 16.43 6.74 16.19 6.75C15.94 6.77 15.71 6.87 15.53 7.05Z" fill="#fff" transform="translate(18,12) scale(1) translate(-18,-12)"/><path d="M18.36 4.22C18.18 4.39 18.08 4.62 18.07 4.87C18.05 5.12 18.13 5.36 18.29 5.56L18.36 5.63L18.66 5.95C19.36 6.72 19.91 7.60 20.31 8.55L20.47 8.96C20.82 9.94 21 10.96 21 11.99L20.98 12.44C20.94 13.32 20.77 14.19 20.47 15.03L20.31 15.44C19.86 16.53 19.19 17.52 18.36 18.36C18.17 18.55 18.07 18.80 18.07 19.07C18.07 19.33 18.17 19.59 18.36 19.77C18.55 19.96 18.80 20.07 19.07 20.07C19.33 20.07 19.59 19.96 19.77 19.77C20.79 18.75 21.61 17.54 22.16 16.20L22.35 15.70C22.72 14.68 22.93 13.62 22.98 12.54L23 12C22.99 10.73 22.78 9.48 22.35 8.29L22.16 7.79C21.67 6.62 20.99 5.54 20.15 4.61L19.77 4.22L19.70 4.15C19.51 3.99 19.26 3.91 19.02 3.93C18.77 3.94 18.53 4.04 18.36 4.22Z" fill="#fff" transform="translate(22,12) scale(0) translate(-22,-12)"/></g>',
          VOLUME_HIGH: '<g transform="scale(1.5)"><path d="M11.60 2.08L11.48 2.14L3.91 6.68C3.02 7.21 2.28 7.97 1.77 8.87C1.26 9.77 1 10.79 1 11.83V12.16L1.01 12.56C1.07 13.52 1.37 14.46 1.87 15.29C2.38 16.12 3.08 16.81 3.91 17.31L11.48 21.85C11.63 21.94 11.80 21.99 11.98 21.99C12.16 22 12.33 21.95 12.49 21.87C12.64 21.78 12.77 21.65 12.86 21.5C12.95 21.35 13 21.17 13 21V3C12.99 2.83 12.95 2.67 12.87 2.52C12.80 2.37 12.68 2.25 12.54 2.16C12.41 2.07 12.25 2.01 12.08 2C11.92 1.98 11.75 2.01 11.60 2.08Z" fill="#fff"/><path d="M15.53 7.05C15.35 7.22 15.25 7.45 15.24 7.70C15.23 7.95 15.31 8.19 15.46 8.38L15.53 8.46L15.70 8.64C16.09 9.06 16.39 9.55 16.61 10.08L16.70 10.31C16.90 10.85 17 11.42 17 12L16.99 12.24C16.96 12.73 16.87 13.22 16.70 13.68L16.61 13.91C16.36 14.51 15.99 15.07 15.53 15.53C15.35 15.72 15.25 15.97 15.26 16.23C15.26 16.49 15.37 16.74 15.55 16.92C15.73 17.11 15.98 17.21 16.24 17.22C16.50 17.22 16.76 17.12 16.95 16.95C17.6 16.29 18.11 15.52 18.46 14.67L18.59 14.35C18.82 13.71 18.95 13.03 18.99 12.34L19 12C18.99 11.19 18.86 10.39 18.59 9.64L18.46 9.32C18.15 8.57 17.72 7.89 17.18 7.3L16.95 7.05L16.87 6.98C16.68 6.82 16.43 6.74 16.19 6.75C15.94 6.77 15.71 6.87 15.53 7.05Z" fill="#fff" transform="translate(18,12) scale(1) translate(-18,-12)"/><path d="M18.36 4.22C18.18 4.39 18.08 4.62 18.07 4.87C18.05 5.12 18.13 5.36 18.29 5.56L18.36 5.63L18.66 5.95C19.36 6.72 19.91 7.60 20.31 8.55L20.47 8.96C20.82 9.94 21 10.96 21 11.99L20.98 12.44C20.94 13.32 20.77 14.19 20.47 15.03L20.31 15.44C19.86 16.53 19.19 17.52 18.36 18.36C18.17 18.55 18.07 18.80 18.07 19.07C18.07 19.33 18.17 19.59 18.36 19.77C18.55 19.96 18.80 20.07 19.07 20.07C19.33 20.07 19.59 19.96 19.77 19.77C20.79 18.75 21.61 17.54 22.16 16.20L22.35 15.70C22.72 14.68 22.93 13.62 22.98 12.54L23 12C22.99 10.73 22.78 9.48 22.35 8.29L22.16 7.79C21.67 6.62 20.99 5.54 20.15 4.61L19.77 4.22L19.70 4.15C19.51 3.99 19.26 3.91 19.02 3.93C18.77 3.94 18.53 4.04 18.36 4.22Z" fill="#fff" transform="translate(22,12) scale(1) translate(-22,-12)"/></g>',
          VOLUME_MUTE: '<g transform="scale(1.5)"><path d="M11.60 2.08L11.48 2.14L3.91 6.68C3.02 7.21 2.28 7.97 1.77 8.87C1.26 9.77 1.00 10.79 1 11.83V12.16L1.01 12.56C1.07 13.52 1.37 14.46 1.87 15.29C2.38 16.12 3.08 16.81 3.91 17.31L11.48 21.85C11.63 21.94 11.80 21.99 11.98 21.99C12.16 22.00 12.33 21.95 12.49 21.87C12.64 21.78 12.77 21.65 12.86 21.50C12.95 21.35 13 21.17 13 21V3C12.99 2.83 12.95 2.67 12.87 2.52C12.80 2.37 12.68 2.25 12.54 2.16C12.41 2.07 12.25 2.01 12.08 2.00C11.92 1.98 11.75 2.01 11.60 2.08ZM4.94 8.4V8.40L11 4.76V19.23L4.94 15.6C4.38 15.26 3.92 14.80 3.58 14.25C3.24 13.70 3.05 13.07 3.00 12.43L3 12.17V11.83C2.99 11.14 3.17 10.46 3.51 9.86C3.85 9.25 4.34 8.75 4.94 8.4ZM21.29 8.29L19 10.58L16.70 8.29L16.63 8.22C16.43 8.07 16.19 7.99 15.95 8.00C15.70 8.01 15.47 8.12 15.29 8.29C15.12 8.47 15.01 8.70 15.00 8.95C14.99 9.19 15.07 9.43 15.22 9.63L15.29 9.70L17.58 12L15.29 14.29C15.19 14.38 15.12 14.49 15.06 14.61C15.01 14.73 14.98 14.87 14.98 15.00C14.98 15.13 15.01 15.26 15.06 15.39C15.11 15.51 15.18 15.62 15.28 15.71C15.37 15.81 15.48 15.88 15.60 15.93C15.73 15.98 15.86 16.01 15.99 16.01C16.12 16.01 16.26 15.98 16.38 15.93C16.50 15.87 16.61 15.80 16.70 15.70L19 13.41L21.29 15.70L21.36 15.77C21.56 15.93 21.80 16.01 22.05 15.99C22.29 15.98 22.53 15.88 22.70 15.70C22.88 15.53 22.98 15.29 22.99 15.05C23.00 14.80 22.93 14.56 22.77 14.36L22.70 14.29L20.41 12L22.70 9.70C22.80 9.61 22.87 9.50 22.93 9.38C22.98 9.26 23.01 9.12 23.01 8.99C23.01 8.86 22.98 8.73 22.93 8.60C22.88 8.48 22.81 8.37 22.71 8.28C22.62 8.18 22.51 8.11 22.39 8.06C22.26 8.01 22.13 7.98 22.00 7.98C21.87 7.98 21.73 8.01 21.61 8.06C21.49 8.12 21.38 8.19 21.29 8.29Z" fill="white"/></g>',
          SETTINGS: '<g transform="scale(1.5)"><path d="M12.84 1H11.15C10.72 .99 10.30 1.14 9.95 1.40C9.60 1.66 9.35 2.02 9.23 2.44L9.19 2.61C9.11 3.00 8.96 3.38 8.73 3.71C8.51 4.04 8.22 4.33 7.89 4.55L7.75 4.64C7.37 4.85 6.96 4.98 6.53 5.02C6.11 5.06 5.68 5.01 5.27 4.87C4.86 4.73 4.42 4.73 4.00 4.86C3.59 5.00 3.23 5.26 2.99 5.62L2.89 5.77L2.05 7.23C1.82 7.63 1.73 8.10 1.81 8.55C1.88 9.01 2.12 9.43 2.47 9.73L2.58 9.84C3.15 10.39 3.50 11.15 3.50 12L3.49 12.16C3.47 12.56 3.37 12.95 3.19 13.31C3.01 13.67 2.77 13.99 2.47 14.26C2.12 14.56 1.88 14.98 1.81 15.43C1.73 15.89 1.82 16.36 2.05 16.76L2.89 18.22L2.99 18.37C3.24 18.73 3.59 18.99 4.01 19.13C4.42 19.26 4.86 19.26 5.27 19.12L5.42 19.07C5.81 18.96 6.21 18.93 6.61 18.98C7.01 19.03 7.40 19.15 7.75 19.36L7.89 19.44C8.22 19.66 8.51 19.95 8.73 20.28C8.96 20.61 9.11 20.99 9.19 21.38C9.28 21.84 9.52 22.24 9.88 22.54C10.24 22.83 10.69 23.00 11.15 23H12.84C13.30 23.00 13.75 22.83 14.11 22.54C14.47 22.24 14.71 21.84 14.80 21.38C14.89 20.96 15.06 20.56 15.31 20.21C15.55 19.86 15.88 19.57 16.25 19.36L16.39 19.28C16.75 19.10 17.14 18.99 17.54 18.96C17.94 18.94 18.34 18.99 18.72 19.12L18.89 19.17C19.31 19.27 19.75 19.24 20.15 19.07C20.55 18.90 20.88 18.60 21.10 18.23L21.95 16.76C22.18 16.36 22.26 15.89 22.19 15.43C22.11 14.98 21.88 14.56 21.53 14.26C21.23 13.99 20.98 13.67 20.80 13.31C20.63 12.95 20.52 12.56 20.50 12.16L20.50 12C20.50 11.57 20.59 11.14 20.77 10.75C20.94 10.36 21.20 10.01 21.53 9.73C21.88 9.43 22.11 9.01 22.19 8.55C22.26 8.10 22.18 7.63 21.95 7.23L21.10 5.76C20.88 5.39 20.55 5.09 20.15 4.92C19.76 4.75 19.31 4.72 18.89 4.82L18.72 4.87C18.34 5.00 17.94 5.05 17.54 5.03C17.14 5.00 16.75 4.89 16.4 4.71L16.25 4.63C15.88 4.42 15.56 4.13 15.31 3.78C15.06 3.43 14.89 3.03 14.80 2.61C14.71 2.15 14.47 1.74 14.11 1.45C13.75 1.16 13.30 .99 12.84 1ZM11.15 3H12.84C12.98 3.70 13.26 4.36 13.68 4.94C14.09 5.52 14.63 6.01 15.25 6.37C15.87 6.72 16.55 6.94 17.26 7.01C17.97 7.08 18.69 6.99 19.37 6.76L20.21 8.23C19.67 8.69 19.24 9.27 18.94 9.92C18.65 10.57 18.50 11.28 18.50 12C18.50 12.71 18.65 13.42 18.95 14.07C19.24 14.72 19.67 15.29 20.21 15.76L19.37 17.23C18.69 16.99 17.97 16.91 17.26 16.98C16.55 17.05 15.86 17.27 15.25 17.63C14.63 17.98 14.09 18.47 13.68 19.05C13.26 19.63 12.98 20.29 12.84 21H11.15C11.01 20.29 10.73 19.63 10.31 19.05C9.90 18.47 9.36 17.98 8.75 17.62C8.13 17.27 7.44 17.05 6.73 16.98C6.02 16.91 5.30 16.99 4.62 17.23L3.78 15.76C4.32 15.29 4.75 14.71 5.05 14.06C5.34 13.41 5.49 12.71 5.5 12C5.50 11.28 5.34 10.57 5.05 9.92C4.75 9.27 4.32 8.69 3.78 8.23L4.62 6.76C5.30 7.00 6.02 7.08 6.73 7.01C7.44 6.94 8.13 6.72 8.75 6.37C9.36 6.01 9.90 5.52 10.31 4.94C10.73 4.36 11.01 3.70 11.15 3ZM12 8C10.94 8 9.92 8.42 9.17 9.17C8.42 9.92 8 10.93 8 12C8 13.06 8.42 14.07 9.17 14.82C9.92 15.57 10.94 16 12 16C13.06 16 14.08 15.57 14.83 14.82C15.58 14.07 16 13.06 16 12C16 10.93 15.58 9.92 14.83 9.17C14.08 8.42 13.06 8 12 8ZM12 10H12L12.20 10.01C12.69 10.06 13.15 10.29 13.48 10.65C13.81 11.02 14 11.50 14 12L13.99 12.20C13.95 12.58 13.80 12.95 13.55 13.25C13.31 13.55 12.98 13.78 12.62 13.90C12.25 14.02 11.85 14.03 11.48 13.93C11.11 13.83 10.77 13.62 10.51 13.34C10.25 13.05 10.08 12.69 10.02 12.31C9.96 11.93 10.01 11.54 10.17 11.18C10.32 10.83 10.58 10.53 10.91 10.32C11.23 10.11 11.61 10.00 12 10" fill="white"/></g>',
          FULLSCREEN: '<path d="M10 3H3V10C3 10.26 3.10 10.51 3.29 10.70C3.48 10.89 3.73 11 4 11C4.26 11 4.51 10.89 4.70 10.70C4.89 10.51 5 10.26 5 10V6.41L9.29 10.70L9.36 10.77C9.56 10.92 9.80 11.00 10.04 10.99C10.29 10.98 10.52 10.87 10.70 10.70C10.87 10.52 10.98 10.29 10.99 10.04C11.00 9.80 10.92 9.56 10.77 9.36L10.70 9.29L6.41 5H10C10.26 5 10.51 4.89 10.70 4.70C10.89 4.51 11 4.26 11 4C11 3.73 10.89 3.48 10.70 3.29C10.51 3.10 10.26 3 10 3ZM20 13C19.73 13 19.48 13.10 19.29 13.29C19.10 13.48 19 13.73 19 14V17.58L14.70 13.29L14.63 13.22C14.43 13.07 14.19 12.99 13.95 13.00C13.70 13.01 13.47 13.12 13.29 13.29C13.12 13.47 13.01 13.70 13.00 13.95C12.99 14.19 13.07 14.43 13.22 14.63L13.29 14.70L17.58 19H14C13.73 19 13.48 19.10 13.29 19.29C13.10 19.48 13 19.73 13 20C13 20.26 13.10 20.51 13.29 20.70C13.48 20.89 13.73 21 14 21H21V14C21 13.73 20.89 13.48 20.70 13.29C20.51 13.10 20.26 13 20 13Z" fill="white"/>',
          FULLSCREEN_VB: '0 0 24 24',
          EXIT_FULLSCREEN: '<path d="M3.29 3.29C3.11 3.46 3.01 3.70 3.00 3.94C2.98 4.19 3.06 4.43 3.22 4.63L3.29 4.70L7.58 8.99H5C4.73 8.99 4.48 9.10 4.29 9.29C4.10 9.47 4 9.73 4 9.99C4 10.26 4.10 10.51 4.29 10.70C4.48 10.89 4.73 10.99 5 10.99H11V4.99C11 4.73 10.89 4.47 10.70 4.29C10.51 4.10 10.26 3.99 10 3.99C9.73 3.99 9.48 4.10 9.29 4.29C9.10 4.47 9 4.73 9 4.99V7.58L4.70 3.29L4.63 3.22C4.43 3.06 4.19 2.98 3.94 3.00C3.70 3.01 3.46 3.11 3.29 3.29ZM19 13H13V19C13 19.26 13.10 19.51 13.29 19.70C13.48 19.89 13.73 20 14 20C14.26 20 14.51 19.89 14.70 19.70C14.89 19.51 15 19.26 15 19V16.41L19.29 20.70L19.36 20.77C19.56 20.92 19.80 21.00 20.04 20.99C20.29 20.98 20.52 20.87 20.70 20.70C20.87 20.52 20.98 20.29 20.99 20.04C21.00 19.80 20.92 19.56 20.77 19.36L20.70 19.29L16.41 15H19C19.26 15 19.51 14.89 19.70 14.70C19.89 14.51 20 14.26 20 14C20 13.73 19.89 13.48 19.70 13.29C19.51 13.10 19.26 13 19 13Z" fill="white"/>',
          EXIT_FULLSCREEN_VB: '0 0 24 24',
          CLOSED_CAPTIONS_ON: '<g transform="scale(1.5)"><path d="M21 3H3C2.46 3 1.96 3.21 1.58 3.58C1.21 3.96 1 4.46 1 5V19C1 19.53 1.21 20.03 1.58 20.41C1.96 20.78 2.46 21 3 21H21C21.53 21 22.03 20.78 22.41 20.41C22.78 20.03 23 19.53 23 19V5C23 4.46 22.78 3.96 22.41 3.58C22.03 3.21 21.53 3 21 3ZM9.03 8.08L9.29 8.16C9.79 8.35 10.24 8.65 10.60 9.05L10.77 9.26L10.83 9.34C10.96 9.55 11.01 9.80 10.96 10.05C10.92 10.29 10.79 10.51 10.59 10.66C10.40 10.81 10.15 10.89 9.91 10.87C9.66 10.85 9.43 10.74 9.26 10.57L9.19 10.49L9.11 10.39C8.98 10.24 8.81 10.12 8.62 10.05L8.54 10.02C8.32 9.97 8.10 10.00 7.91 10.11C7.67 10.24 7.48 10.43 7.35 10.67L7.28 10.79C7.09 11.16 6.99 11.58 7 12L7.00 12.16C7.02 12.52 7.11 12.88 7.28 13.20L7.35 13.32C7.48 13.56 7.67 13.75 7.91 13.88L7.99 13.92C8.16 14.00 8.35 14.02 8.54 13.97L8.62 13.94C8.85 13.85 9.05 13.70 9.19 13.50L9.26 13.43C9.44 13.24 9.68 13.13 9.93 13.12C10.19 13.11 10.44 13.20 10.63 13.37C10.82 13.53 10.94 13.77 10.97 14.02C11.00 14.27 10.93 14.53 10.77 14.73C10.39 15.23 9.88 15.61 9.29 15.83L9.03 15.91C8.43 16.06 7.79 16.01 7.21 15.77L6.97 15.65C6.42 15.35 5.95 14.90 5.64 14.36L5.50 14.12C5.21 13.55 5.04 12.92 5.00 12.27L5 12C4.99 11.26 5.17 10.53 5.50 9.87L5.64 9.63C5.96 9.09 6.42 8.64 6.97 8.34C7.60 8.00 8.34 7.91 9.03 8.08ZM17.03 8.08L17.29 8.16C17.79 8.35 18.24 8.65 18.60 9.05L18.77 9.26L18.83 9.34C18.96 9.55 19.01 9.80 18.96 10.05C18.92 10.29 18.79 10.51 18.59 10.66C18.40 10.81 18.15 10.89 17.91 10.87C17.66 10.85 17.43 10.74 17.26 10.57L17.19 10.49L17.11 10.39C16.98 10.24 16.81 10.12 16.62 10.05L16.54 10.02C16.32 9.97 16.10 10.00 15.91 10.11C15.67 10.24 15.48 10.43 15.35 10.67L15.28 10.79C15.09 11.16 14.99 11.58 15 12L15.00 12.16C15.02 12.52 15.11 12.88 15.28 13.20L15.35 13.32C15.48 13.56 15.67 13.75 15.91 13.88L15.99 13.92C16.16 14.00 16.35 14.02 16.54 13.97L16.62 13.94C16.85 13.85 17.05 13.70 17.19 13.50L17.26 13.43C17.44 13.24 17.68 13.13 17.93 13.12C18.19 13.11 18.44 13.20 18.63 13.37C18.82 13.53 18.94 13.77 18.97 14.02C19.00 14.27 18.93 14.53 18.77 14.73C18.39 15.23 17.88 15.61 17.29 15.83L17.03 15.91C16.43 16.06 15.79 16.01 15.21 15.77L14.97 15.65C14.42 15.35 13.95 14.90 13.64 14.36L13.50 14.12C13.21 13.55 13.04 12.92 13.00 12.27L13 12C12.99 11.26 13.17 10.53 13.50 9.87L13.64 9.63C13.96 9.09 14.42 8.64 14.97 8.34C15.60 8.00 16.34 7.91 17.03 8.08Z" fill="white"/></g>',
          CLOSED_CAPTIONS: '<g transform="scale(1.5)"><path d="M21.20 3.01L21 3H3L2.79 3.01C2.30 3.06 1.84 3.29 1.51 3.65C1.18 4.02 .99 4.50 1 5V19L1.01 19.20C1.05 19.66 1.26 20.08 1.58 20.41C1.91 20.73 2.33 20.94 2.79 20.99L3 21H21L21.20 20.98C21.66 20.94 22.08 20.73 22.41 20.41C22.73 20.08 22.94 19.66 22.99 19.20L23 19V5C23.00 4.50 22.81 4.02 22.48 3.65C22.15 3.29 21.69 3.06 21.20 3.01ZM3 19V5H21V19H3ZM6.97 8.34C6.42 8.64 5.96 9.09 5.64 9.63L5.50 9.87C5.16 10.53 4.99 11.26 5 12L5.00 12.27C5.04 12.92 5.21 13.55 5.50 14.12L5.64 14.36C5.96 14.90 6.42 15.35 6.97 15.65L7.21 15.77C7.79 16.01 8.43 16.06 9.03 15.91L9.29 15.83C9.88 15.61 10.39 15.23 10.77 14.73C10.93 14.53 11.00 14.27 10.97 14.02C10.94 13.77 10.82 13.53 10.63 13.37C10.44 13.20 10.19 13.11 9.93 13.12C9.68 13.13 9.44 13.24 9.26 13.43L9.19 13.50C9.05 13.70 8.85 13.85 8.62 13.94L8.54 13.97C8.35 14.02 8.16 14.00 7.99 13.92L7.91 13.88C7.67 13.75 7.48 13.56 7.35 13.32L7.28 13.20C7.11 12.88 7.02 12.52 7.00 12.16L7 12C6.99 11.58 7.09 11.16 7.28 10.79L7.35 10.67C7.48 10.43 7.67 10.24 7.91 10.11C8.10 10.00 8.32 9.97 8.54 10.02L8.62 10.05C8.81 10.12 8.98 10.24 9.11 10.39L9.19 10.49L9.26 10.57C9.43 10.74 9.66 10.85 9.91 10.87C10.15 10.89 10.40 10.81 10.59 10.66C10.79 10.51 10.92 10.29 10.96 10.05C11.01 9.80 10.96 9.55 10.83 9.34L10.77 9.26L10.60 9.05C10.24 8.65 9.79 8.35 9.29 8.16L9.03 8.08C8.34 7.91 7.60 8.00 6.97 8.34ZM14.97 8.34C14.42 8.64 13.96 9.09 13.64 9.63L13.50 9.87C13.16 10.53 12.99 11.26 13 12L13.00 12.27C13.04 12.92 13.21 13.55 13.50 14.12L13.64 14.36C13.96 14.90 14.42 15.35 14.97 15.65L15.21 15.77C15.79 16.01 16.43 16.06 17.03 15.91L17.29 15.83C17.88 15.61 18.39 15.23 18.77 14.73C18.93 14.53 19.00 14.27 18.97 14.02C18.94 13.77 18.82 13.53 18.63 13.37C18.44 13.20 18.19 13.11 17.93 13.12C17.68 13.13 17.44 13.24 17.26 13.43L17.19 13.50C17.05 13.70 16.85 13.85 16.62 13.94L16.54 13.97C16.35 14.02 16.16 14.00 15.99 13.92L15.91 13.88C15.67 13.75 15.48 13.56 15.35 13.32L15.28 13.20C15.11 12.88 15.02 12.52 15.00 12.16L15 12C14.99 11.58 15.09 11.16 15.28 10.79L15.35 10.67C15.48 10.43 15.67 10.24 15.91 10.11C16.10 10.00 16.32 9.97 16.54 10.02L16.62 10.05C16.81 10.12 16.98 10.24 17.11 10.39L17.19 10.49L17.26 10.57C17.43 10.74 17.66 10.85 17.91 10.87C18.15 10.89 18.40 10.81 18.59 10.66C18.79 10.51 18.92 10.29 18.96 10.05C19.01 9.80 18.96 9.55 18.83 9.34L18.77 9.26L18.60 9.05C18.24 8.65 17.79 8.35 17.29 8.16L17.03 8.08C16.34 7.91 15.60 8.00 14.97 8.34Z" fill="white"/></g>'
      };

      // --- Build custom DOM structure ---

      // This surface has a complete control set of its own. Keep the native
      // control bar disabled even if a browser restored the media element's
      // controls state before the player runtime attached.
      video.controls = false;
      video.removeAttribute('controls');
      if (video.controlsList && video.controlsList.add) video.controlsList.add('nodownload');

      // Create video container wrapper
      var videoContainer = document.createElement('div');
      videoContainer.className = 'player-video-container';
      container.insertBefore(videoContainer, video);
      videoContainer.appendChild(video);

      // Flash feedback element
      var flash = document.createElement('div');
      flash.className = 'player-flash';
      videoContainer.appendChild(flash);

      // Caption overlay
      var captionOverlay = document.createElement('div');
      captionOverlay.className = 'custom-caption-container';
      videoContainer.appendChild(captionOverlay);

      // Controls container
      var controlsContainer = document.createElement('div');
      controlsContainer.className = 'player-controls-container';
      controlsContainer.setAttribute('shown', '');
      container.appendChild(controlsContainer);

      // Seek bar container
      var seekBarContainer = document.createElement('div');
      seekBarContainer.className = 'player-seek-bar-container';
      var seekTrackRow = document.createElement('div');
      seekTrackRow.className = 'seek-track-row';
      // Default: single segment (no chapters)
      var seekSegments = [];
      var renderTimelineOverlays = null;
      function buildSegments(chapterList) {
        seekTrackRow.innerHTML = '';
        seekSegments = [];
        _seekRectsStale = true;
        var segments = [];
        if (chapterList && chapterList.length > 1) {
          for (var i = 0; i < chapterList.length; i++) {
            var start = chapterList[i].start_time;
            var end = i + 1 < chapterList.length ? chapterList[i + 1].start_time : (video.duration || 0);
            segments.push({ start: start, end: end });
          }
        } else {
          segments.push({ start: 0, end: video.duration || 1 });
        }
        var duration = video.duration || 1;
        for (var i = 0; i < segments.length; i++) {
          var seg = document.createElement('div');
          seg.className = 'seek-segment';
          var grow = (segments[i].end - segments[i].start) / duration;
          seg.style.flexGrow = (isFinite(grow) ? grow : 1).toString();
          var buffered = document.createElement('div');
          buffered.className = 'seek-bar-buffered';
          var hover = document.createElement('div');
          hover.className = 'seek-bar-hover';
          var played = document.createElement('div');
          played.className = 'seek-bar-played';
          var sponsorMarkers = document.createElement('div');
          sponsorMarkers.className = 'sponsorblock-markers';
          sponsorMarkers.setAttribute('aria-hidden', 'true');
          seg.append(buffered, hover, played, sponsorMarkers);
          seekTrackRow.appendChild(seg);
          seekSegments.push({
            el: seg,
            buffered: buffered,
            hover: hover,
            played: played,
            sponsorMarkers: sponsorMarkers,
            start: segments[i].start,
            end: segments[i].end
          });
        }
        if (renderTimelineOverlays) renderTimelineOverlays();
      }
      // Controls can attach after a prepared queue successor has already fired
      // loadedmetadata. Keep a usable track in the DOM from the outset instead
      // of making its existence depend on observing that one-shot event.
      buildSegments(null);
      var seekThumb = document.createElement('div');
      seekThumb.className = 'seek-thumb';
      seekBarContainer.appendChild(seekTrackRow);
      seekBarContainer.appendChild(seekThumb);
      controlsContainer.appendChild(seekBarContainer);
      var seekValue = 0; // 0-1 normalized
      var isLive = false;

      function getLiveRange() {
        try {
          var range = player.seekRange();
          if (range && range.end > range.start) return range;
        } catch (e) {}
        if (video.seekable.length) {
          return { start: video.seekable.start(0), end: video.seekable.end(video.seekable.length - 1) };
        }
        return { start: 0, end: video.currentTime };
      }

      // Controls bar
      var controlsBar = document.createElement('div');
      controlsBar.className = 'player-controls-bar';
      controlsContainer.appendChild(controlsBar);

      // Play button
      var playBtn = document.createElement('button');
      playBtn.className = 'player-play-btn';
      playBtn.appendChild(makeSvg('0 0 36 36', ytIcons.PLAY));
      controlsBar.appendChild(playBtn);

      // Queue-scoped Next transport. It is revealed only when a real queue
      // successor exists, so it never advances somewhere that is not shown in
      // Up next or silently changes meaning to a replay action.
      var nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'player-next-btn';
      nextBtn.hidden = true;
      nextBtn.setAttribute('aria-keyshortcuts', 'Shift+N');
      nextBtn.appendChild(makeSvg('0 0 36 36',
        '<path d="M5 5V31L24 18L5 5ZM27 5V31H31V5H27Z" fill="white"/>'));
      nextBtn.addEventListener('click', function () { advanceQueueHead(); });
      controlsBar.appendChild(nextBtn);

      // Volume pill
      var volumePill = document.createElement('div');
      volumePill.className = 'volume-pill';
      var muteBtn = document.createElement('button');
      muteBtn.className = 'player-mute-btn';
      muteBtn.appendChild(makeSvg('0 0 36 36', ytIcons.VOLUME_HIGH));
      volumePill.appendChild(muteBtn);
      var volBarContainer = document.createElement('div');
      volBarContainer.className = 'player-volume-bar-container';
      var volBar = document.createElement('input');
      volBar.type = 'range';
      volBar.className = 'player-volume-bar';
      volBar.min = '0';
      volBar.max = '100';
      volBar.value = '100';
      volBarContainer.appendChild(volBar);
      volumePill.appendChild(volBarContainer);
      controlsBar.appendChild(volumePill);

      // Time display
      var timeDisplay = document.createElement('span');
      timeDisplay.className = 'player-time-display';
      timeDisplay.textContent = '0:00 / 0:00';
      controlsBar.appendChild(timeDisplay);

      // Spacer
      var spacer = document.createElement('span');
      spacer.className = 'player-spacer';
      controlsBar.appendChild(spacer);

      // Right pill
      var rightPill = document.createElement('div');
      rightPill.className = 'right-pill';

      // CC toggle button
      var ccBtn = document.createElement('button');
      ccBtn.className = 'yt-cc-toggle';
      var ccSvg = makeSvg('0 0 36 36', ytIcons.CLOSED_CAPTIONS);
      ccSvg.setAttribute('width', '36');
      ccSvg.setAttribute('height', '36');
      ccBtn.appendChild(ccSvg);
      var ccActive = false;
      function updateCcVisual() {
        var paths = ccActive ? ytIcons.CLOSED_CAPTIONS_ON : ytIcons.CLOSED_CAPTIONS;
        ccSvg.setAttribute('viewBox', '0 0 36 36');
        _replaceSvgContent(ccSvg, paths);
        var textTracks = player && player.getTextTracks ? player.getTextTracks() : [];
        ccSvg.style.opacity = (ccActive || textTracks.length > 0) ? '1' : '0.3';
        ccBtn.classList.toggle('yt-cc-active', ccActive);
      }
      updateCcVisual();
      setPlayerGlobal('_ccUpdateVisual', function (on) { ccActive = on; updateCcVisual(); });
      ccBtn.addEventListener('click', function () {
        if (ccActive) {
          if (window._setCaptionPreference) window._setCaptionPreference(false);
          player.setTextTrackVisibility(false);
          ccActive = false;
        } else {
          var loadTracks = player.getTextTracks().length > 0 || !window._loadSubtitles
            ? Promise.resolve()
            // An empty startup result can mean live captions had not appeared
            // yet. A user CC action is explicit demand for one fresh listing.
            : window._loadSubtitles({ forceRefresh: true });
          loadTracks.then(function () {
            if (!player.getTextTracks().length) return;
            var track = player.getActiveTextTrack() || player.getTextTracks()[0];
            return player.selectTextTrack(track).then(function (selected) {
              if (selected === false) return false;
              if (window._setCaptionPreference) window._setCaptionPreference(true, track);
              player.setTextTrackVisibility(true);
              ccActive = true;
              updateCcVisual();
              return true;
            });
          });
        }
        updateCcVisual();
      });
      rightPill.appendChild(ccBtn);

      // Settings button
      var settingsBtn = document.createElement('button');
      settingsBtn.className = 'player-settings-btn yt-hd-badge';
      settingsBtn.appendChild(makeSvg('0 0 36 36', ytIcons.SETTINGS));
      rightPill.appendChild(settingsBtn);

      // Fullscreen button
      var fullscreenBtn = document.createElement('button');
      fullscreenBtn.className = 'player-fullscreen-btn';
      fullscreenBtn.appendChild(makeSvg('0 0 24 24', ytIcons.FULLSCREEN));
      rightPill.appendChild(fullscreenBtn);

      controlsBar.appendChild(rightPill);

      // --- Overflow menu ---
      var overflowMenu = document.createElement('div');
      overflowMenu.className = 'player-overflow-menu player-menu-hidden';

      // Overflow menu icon paths (YouTube 24-unit icons)
      var menuIconPaths = {
        quality: 'M9 3C8.11 2.99 7.25 3.29 6.54 3.83C5.84 4.38 5.34 5.14 5.12 6H3C2.73 6 2.48 6.10 2.29 6.29C2.10 6.48 2 6.73 2 7C2 7.26 2.10 7.51 2.29 7.70C2.48 7.89 2.73 8 3 8H5.12C5.34 8.85 5.84 9.61 6.55 10.16C7.25 10.70 8.11 10.99 9 10.99C9.88 10.99 10.74 10.70 11.44 10.16C12.15 9.61 12.65 8.85 12.87 8H21C21.26 8 21.51 7.89 21.70 7.70C21.89 7.51 22 7.26 22 7C22 6.73 21.89 6.48 21.70 6.29C21.51 6.10 21.26 6 21 6H12.87C12.65 5.14 12.15 4.38 11.45 3.83C10.74 3.29 9.88 2.99 9 3ZM9 5C9.53 5 10.03 5.21 10.41 5.58C10.78 5.96 11 6.46 11 7C11 7.53 10.78 8.03 10.41 8.41C10.03 8.78 9.53 9 9 9C8.46 9 7.96 8.78 7.58 8.41C7.21 8.03 7 7.53 7 7C7 6.46 7.21 5.96 7.58 5.58C7.96 5.21 8.46 5 9 5ZM15 13C14.11 12.99 13.25 13.29 12.54 13.83C11.84 14.38 11.34 15.14 11.12 16H3C2.73 16 2.48 16.10 2.29 16.29C2.10 16.48 2 16.73 2 17C2 17.26 2.10 17.51 2.29 17.70C2.48 17.89 2.73 18 3 18H11.12C11.34 18.85 11.84 19.61 12.55 20.16C13.25 20.70 14.11 20.99 15 20.99C15.88 20.99 16.74 20.70 17.44 20.16C18.15 19.61 18.65 18.85 18.87 18H21C21.26 18 21.51 17.89 21.70 17.70C21.89 17.51 22 17.26 22 17C22 16.73 21.89 16.48 21.70 16.29C21.51 16.10 21.26 16 21 16H18.87C18.65 15.14 18.15 14.38 17.45 13.83C16.74 13.29 15.88 12.99 15 13ZM15 15C15.53 15 16.03 15.21 16.41 15.58C16.78 15.96 17 16.46 17 17C17 17.53 16.78 18.03 16.41 18.41C16.03 18.78 15.53 19 15 19C14.46 19 13.96 18.78 13.58 18.41C13.21 18.03 13 17.53 13 17C13 16.46 13.21 15.96 13.58 15.58C13.96 15.21 14.46 15 15 15Z',
        speed: 'M12 1c1.44 0 2.87.28 4.21.83a11 11 0 0 1 3.45 2.27l-1.81 1.05A9 9 0 0 0 3 12a9 9 0 0 0 18-.00l-.01-.44a8.99 8.99 0 0 0-.14-1.20l1.81-1.05A11.00 11.00 0 0 1 10.51 22.9 11 11 0 0 1 12 1Zm7.08 6.25-7.96 3.25a1.74 1.74 0 1 0 1.73 2.99l6.80-5.26a.57.57 0 0 0-.56-.98Z',
        captions: 'M21.20 3.01L21 3H3L2.79 3.01C2.30 3.06 1.84 3.29 1.51 3.65C1.18 4.02 .99 4.50 1 5V19L1.01 19.20C1.05 19.66 1.26 20.08 1.58 20.41C1.91 20.73 2.33 20.94 2.79 20.99L3 21H21L21.20 20.98C21.66 20.94 22.08 20.73 22.41 20.41C22.73 20.08 22.94 19.66 22.99 19.20L23 19V5C23.00 4.50 22.81 4.02 22.48 3.65C22.15 3.29 21.69 3.06 21.20 3.01ZM3 19V5H21V19H3ZM6.97 8.34C6.42 8.64 5.96 9.09 5.64 9.63L5.50 9.87C5.16 10.53 4.99 11.26 5 12L5.00 12.27C5.04 12.92 5.21 13.55 5.50 14.12L5.64 14.36C5.96 14.90 6.42 15.35 6.97 15.65L7.21 15.77C7.79 16.01 8.43 16.06 9.03 15.91L9.29 15.83C9.88 15.61 10.39 15.23 10.77 14.73C10.93 14.53 11.00 14.27 10.97 14.02C10.94 13.77 10.82 13.53 10.63 13.37C10.44 13.20 10.19 13.11 9.93 13.12C9.68 13.13 9.44 13.24 9.26 13.43L9.19 13.50C9.05 13.70 8.85 13.85 8.62 13.94L8.54 13.97C8.35 14.02 8.16 14.00 7.99 13.92L7.91 13.88C7.67 13.75 7.48 13.56 7.35 13.32L7.28 13.20C7.11 12.88 7.02 12.52 7.00 12.16L7 12C6.99 11.58 7.09 11.16 7.28 10.79L7.35 10.67C7.48 10.43 7.67 10.24 7.91 10.11C8.10 10.00 8.32 9.97 8.54 10.02L8.62 10.05C8.81 10.12 8.98 10.24 9.11 10.39L9.19 10.49L9.26 10.57C9.43 10.74 9.66 10.85 9.91 10.87C10.15 10.89 10.40 10.81 10.59 10.66C10.79 10.51 10.92 10.29 10.96 10.05C11.01 9.80 10.96 9.55 10.83 9.34L10.77 9.26L10.60 9.05C10.24 8.65 9.79 8.35 9.29 8.16L9.03 8.08C8.34 7.91 7.60 8.00 6.97 8.34ZM14.97 8.34C14.42 8.64 13.96 9.09 13.64 9.63L13.50 9.87C13.16 10.53 12.99 11.26 13 12L13.00 12.27C13.04 12.92 13.21 13.55 13.50 14.12L13.64 14.36C13.96 14.90 14.42 15.35 14.97 15.65L15.21 15.77C15.79 16.01 16.43 16.06 17.03 15.91L17.29 15.83C17.88 15.61 18.39 15.23 18.77 14.73C18.93 14.53 19.00 14.27 18.97 14.02C18.94 13.77 18.82 13.53 18.63 13.37C18.44 13.20 18.19 13.11 17.93 13.12C17.68 13.13 17.44 13.24 17.26 13.43L17.19 13.50C17.05 13.70 16.85 13.85 16.62 13.94L16.54 13.97C16.35 14.02 16.16 14.00 15.99 13.92L15.91 13.88C15.67 13.75 15.48 13.56 15.35 13.32L15.28 13.20C15.11 12.88 15.02 12.52 15.00 12.16L15 12C14.99 11.58 15.09 11.16 15.28 10.79L15.35 10.67C15.48 10.43 15.67 10.24 15.91 10.11C16.10 10.00 16.32 9.97 16.54 10.02L16.62 10.05C16.81 10.12 16.98 10.24 17.11 10.39L17.19 10.49L17.26 10.57C17.43 10.74 17.66 10.85 17.91 10.87C18.15 10.89 18.40 10.81 18.59 10.66C18.79 10.51 18.92 10.29 18.96 10.05C19.01 9.80 18.96 9.55 18.83 9.34L18.77 9.26L18.60 9.05C18.24 8.65 17.79 8.35 17.29 8.16L17.03 8.08C16.34 7.91 15.60 8.00 14.97 8.34Z',
        pictureInPicture: 'M19 11h-8v6h8v-6Zm2-8H3C1.9 3 1 3.9 1 5v14c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2Zm0 16H3V5h18v14Z',
        loop: 'M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z',
        autoplayOff: 'M21 3L3 3v18h18V3zM9 16V8l8 4-8 4z',
        autoplayOn: 'M21 1H3v18h18V1zM9 14V6l8 4-8 4zm12 8H3v2h18v-2z',
        // Material headphones glyph: a recognizable audio-only control at the
        // same 24-unit size and visual weight as the other menu icons.
        audioOnly: 'M12 1a9 9 0 0 0-9 9v7c0 1.66 1.34 3 3 3h3v-8H5v-2c0-3.87 3.13-7 7-7s7 3.13 7 7v2h-4v8h3c1.66 0 3-1.34 3-3v-7c0-4.97-4.03-9-9-9z',
        download: 'M12 2a1 1 0 00-1 1v11.586l-4.293-4.293a1 1 0 10-1.414 1.414L12 18.414l6.707-6.707a1 1 0 10-1.414-1.414L13 14.586V3a1 1 0 00-1-1Zm7 18H5a1 1 0 000 2h14a1 1 0 000-2Z'
      };

      function makeMenuIcon(pathD) {
        var svg = document.createElementNS(SVG_NS, 'svg');
        svg.classList.add('material-svg-icon');
        svg.setAttribute('viewBox', '0 0 24 24');
        var p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', pathD);
        svg.appendChild(p);
        return svg;
      }

      function makeMenuCheckmark() {
        return makeMenuIcon('M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z');
      }

      var chevronSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="%23aaa" width="18" height="18"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z"/></svg>';
      var chevronDataUri = 'data:image/svg+xml,' + encodeURIComponent(chevronSvg.replace(/%23/g, '#'));

      function makeOverflowRow(iconPath, label, stateText, hasChevron) {
        var btn = document.createElement('button');
        btn.appendChild(makeMenuIcon(iconPath));
        var nameSpan = document.createElement('span');
        nameSpan.className = 'player-overflow-name';
        nameSpan.textContent = label;
        btn.appendChild(nameSpan);
        var stateSpan = document.createElement('span');
        stateSpan.className = 'player-overflow-state';
        stateSpan.textContent = stateText;
        btn.appendChild(stateSpan);
        var chevron = document.createElement('span');
        chevron.className = 'player-overflow-chevron';
        if (hasChevron) chevron.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z" fill="#aaa"/></svg>';
        btn.appendChild(chevron);
        return { button: btn, stateSpan: stateSpan };
      }

      // Quality row
      var qualityRow = makeOverflowRow(menuIconPaths.quality, 'Quality', 'Auto', true);
      overflowMenu.appendChild(qualityRow.button);

      // Playback speed row
      var speedRow = makeOverflowRow(menuIconPaths.speed, 'Playback speed', 'Normal', true);
      overflowMenu.appendChild(speedRow.button);

      // Subtitles/CC row
      var captionRow = makeOverflowRow(menuIconPaths.captions, 'Subtitles/CC', 'Off', true);
      var _captionOverflowStateSpan = captionRow.stateSpan;
      overflowMenu.appendChild(captionRow.button);

      // Picture-in-Picture uses the standard API where available and retains
      // WebKit's presentation-mode API as a fallback for older Safari builds.
      var pictureInPictureRow = makeOverflowRow(
        menuIconPaths.pictureInPicture,
        'Picture in picture',
        'Off',
        false
      );
      function supportsStandardPictureInPicture() {
        return !video.disablePictureInPicture
          && document.pictureInPictureEnabled !== false
          && typeof video.requestPictureInPicture === 'function'
          && typeof document.exitPictureInPicture === 'function';
      }
      function supportsWebKitPictureInPicture() {
        if (typeof video.webkitSetPresentationMode !== 'function') return false;
        if (typeof video.webkitSupportsPresentationMode !== 'function') return true;
        try { return video.webkitSupportsPresentationMode('picture-in-picture'); } catch (e) { return false; }
      }
      function isPictureInPictureActive() {
        return document.pictureInPictureElement === video
          || video.webkitPresentationMode === 'picture-in-picture';
      }
      function updatePictureInPictureRow() {
        var supported = supportsStandardPictureInPicture() || supportsWebKitPictureInPicture();
        var active = supported && isPictureInPictureActive();
        pictureInPictureRow.button.disabled = !supported;
        pictureInPictureRow.button.setAttribute('aria-pressed', active ? 'true' : 'false');
        pictureInPictureRow.stateSpan.textContent = supported ? (active ? 'On' : 'Off') : 'Unavailable';
        pictureInPictureRow.button.title = supported
          ? (active ? 'Exit picture in picture' : 'Open picture in picture')
          : 'Picture in picture is not available in this browser';
      }
      pictureInPictureRow.button.addEventListener('click', function () {
        if (pictureInPictureRow.button.disabled) return;
        var operation;
        try {
          if (supportsStandardPictureInPicture()) {
            operation = document.pictureInPictureElement === video
              ? document.exitPictureInPicture()
              : video.requestPictureInPicture();
          } else {
            video.webkitSetPresentationMode(isPictureInPictureActive() ? 'inline' : 'picture-in-picture');
            operation = Promise.resolve();
          }
        } catch (error) {
          operation = Promise.reject(error);
        }
        pictureInPictureRow.button.disabled = true;
        Promise.resolve(operation).catch(function (error) {
          console.warn('[picture-in-picture]', error.message || error);
        }).finally(updatePictureInPictureRow);
      });
      video.addEventListener('enterpictureinpicture', updatePictureInPictureRow);
      video.addEventListener('leavepictureinpicture', updatePictureInPictureRow);
      video.addEventListener('webkitpresentationmodechanged', updatePictureInPictureRow);
      addPlayerCleanup(function () {
        video.removeEventListener('enterpictureinpicture', updatePictureInPictureRow);
        video.removeEventListener('leavepictureinpicture', updatePictureInPictureRow);
        video.removeEventListener('webkitpresentationmodechanged', updatePictureInPictureRow);
      });
      updatePictureInPictureRow();
      overflowMenu.appendChild(pictureInPictureRow.button);

      // Loop toggle row
      var loopRow = makeOverflowRow(menuIconPaths.loop, 'Loop', 'Off', false);
      loopRow.button.addEventListener('click', function () {
        video.loop = !video.loop;
        loopRow.stateSpan.textContent = video.loop ? 'On' : 'Off';
        if (video.loop && player.prepareLoopPlayback) player.prepareLoopPlayback();
      });
      overflowMenu.appendChild(loopRow.button);

      // Autoplay toggle row
      var autoplayRow = makeOverflowRow(menuIconPaths.autoplayOff, 'Autoplay', autoplayNextEnabled ? 'On' : 'Off', false);
      autoplayRow.button.setAttribute('aria-pressed', autoplayNextEnabled ? 'true' : 'false');
      autoplayRow.button.title = 'Automatically play another video when this one ends';
      autoplayRow.button.addEventListener('click', function () {
        autoplayNextEnabled = !autoplayNextEnabled;
        persistAutoplayNextPreference(autoplayNextEnabled);
        autoplayRow.stateSpan.textContent = autoplayNextEnabled ? 'On' : 'Off';
        autoplayRow.button.setAttribute('aria-pressed', autoplayNextEnabled ? 'true' : 'false');
        if (autoplayNextEnabled) prepareCurrentQueueHead();
        else abandonPlaybackHandoff();
      });
      overflowMenu.appendChild(autoplayRow.button);

      var handoffPolicyRow = makeOverflowRow(
        menuIconPaths.autoplayOn,
        'Seamless transitions',
        '',
        true
      );
      function handoffPolicyStateText() {
        if (seamlessHandoffPolicy === 'always') return 'Always';
        if (seamlessHandoffPolicy === 'never') return 'Never';
        return dataSaverEnabled() ? 'Auto · saving data' : 'Auto';
      }
      function syncHandoffPolicyRow() {
        handoffPolicyRow.stateSpan.textContent = handoffPolicyStateText();
        handoffPolicyRow.button.title = seamlessHandoffPolicy === 'auto'
          ? (dataSaverEnabled()
            ? 'Data Saver is on, so the next video will not be buffered early'
            : 'Buffer the next video early unless browser Data Saver is enabled')
          : (seamlessHandoffPolicy === 'always'
            ? 'Always buffer the next video early for an instant transition'
            : 'Never buffer the next video before playback advances');
      }
      syncHandoffPolicyRow();
      overflowMenu.appendChild(handoffPolicyRow.button);

      // Audio-only playback uses the provider's audio representation rather
      // than hiding a still-downloading video track.
      var audioOnlyRow = makeOverflowRow(menuIconPaths.audioOnly, 'Audio only', audioOnlyEnabled ? 'On' : 'Off', false);
      var audioOnlyTransitionPending = false;
      function currentAudioOnlyState() {
        if (!player.getAudioOnlyState) {
          return { enabled: audioOnlyEnabled, active: false, supported: false };
        }
        try { return player.getAudioOnlyState(); } catch (e) {
          return { enabled: audioOnlyEnabled, active: false, supported: null };
        }
      }
      function syncAudioOnlyState(state) {
        state = state || currentAudioOnlyState();
        audioOnlyEnabled = !!state.enabled;
        var unavailable = audioOnlyEnabled && state.supported === false;
        audioOnlyRow.stateSpan.textContent = unavailable ? 'Unavailable' : (audioOnlyEnabled ? 'On' : 'Off');
        audioOnlyRow.button.setAttribute('aria-pressed', audioOnlyEnabled ? 'true' : 'false');
        audioOnlyRow.button.title = unavailable
          ? 'This source combines audio and video, so it cannot save bandwidth in audio-only mode'
          : 'Play audio without downloading the video track';
        container.classList.toggle('player-audio-only', !!state.active);
        if (window._updateQualityState) window._updateQualityState();
      }
      audioOnlyRow.button.setAttribute('aria-pressed', audioOnlyEnabled ? 'true' : 'false');
      audioOnlyRow.button.title = 'Play audio without downloading the video track';
      audioOnlyRow.button.addEventListener('click', function () {
        if (audioOnlyTransitionPending || !player.setAudioOnly) return;
        audioOnlyEnabled = !audioOnlyEnabled;
        persistAudioOnlyPreference(audioOnlyEnabled);
        syncAudioOnlyState({ enabled: audioOnlyEnabled, active: false, supported: null });
        audioOnlyTransitionPending = true;
        Promise.resolve(player.setAudioOnly(audioOnlyEnabled)).then(function (state) {
          persistAudioOnlyPreference(!!state.enabled);
          syncAudioOnlyState(state);
        }).catch(function (err) {
          var state = err && err.audioOnlyState ? err.audioOnlyState : currentAudioOnlyState();
          persistAudioOnlyPreference(!!state.enabled);
          syncAudioOnlyState(state);
        }).then(function () {
          audioOnlyTransitionPending = false;
        });
      });
      function onAudioOnlyChanged(event) {
        syncAudioOnlyState(event && event.detail ? event.detail : currentAudioOnlyState());
      }
      if (player.addEventListener) {
        player.addEventListener('audioonlychanged', onAudioOnlyChanged);
        player.addEventListener('loaded', onAudioOnlyChanged);
        addPlayerCleanup(function () {
          player.removeEventListener('audioonlychanged', onAudioOnlyChanged);
          player.removeEventListener('loaded', onAudioOnlyChanged);
        });
      }
      overflowMenu.appendChild(audioOnlyRow.button);

      // Download row
      var downloadRow = makeOverflowRow(menuIconPaths.download, 'Download', '', false);
      downloadRow.button.id = 'download-btn';
      overflowMenu.appendChild(downloadRow.button);

      container.appendChild(overflowMenu);

      // --- Quality submenu ---
      var qualityMenu = document.createElement('div');
      qualityMenu.className = 'player-quality-menu player-menu-hidden';
      container.appendChild(qualityMenu);

      // --- Rate submenu ---
      var rateMenu = document.createElement('div');
      rateMenu.className = 'player-rate-menu player-menu-hidden';
      container.appendChild(rateMenu);

      // --- Caption submenu ---
      var captionMenu = document.createElement('div');
      captionMenu.className = 'custom-caption-menu player-menu-hidden';
      // Back button
      var captionBackBtn = document.createElement('button');
      captionBackBtn.className = 'player-back-btn';
      var backSvg = document.createElementNS(SVG_NS, 'svg');
      backSvg.classList.add('material-svg-icon');
      backSvg.setAttribute('viewBox', '0 -960 960 960');
      var backPath = document.createElementNS(SVG_NS, 'path');
      backPath.setAttribute('d', 'M560-240 320-480l240-240 56 56-184 184 184 184-56 56Z');
      backSvg.appendChild(backPath);
      captionBackBtn.appendChild(backSvg);
      var captionBackSpan = document.createElement('span');
      captionBackSpan.textContent = 'Subtitles/CC';
      captionBackBtn.appendChild(captionBackSpan);
      captionBackBtn.addEventListener('click', function () {
        showPlayerMenu(overflowMenu);
      });
      captionMenu.appendChild(captionBackBtn);
      container.appendChild(captionMenu);

      var handoffPolicyMenu = document.createElement('div');
      handoffPolicyMenu.className = 'player-handoff-menu player-menu-hidden';
      var handoffBackBtn = document.createElement('button');
      handoffBackBtn.className = 'player-back-btn';
      handoffBackBtn.appendChild(makeMenuIcon('M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z'));
      var handoffBackSpan = document.createElement('span');
      handoffBackSpan.textContent = 'Seamless transitions';
      handoffBackBtn.appendChild(handoffBackSpan);
      handoffBackBtn.addEventListener('click', function () { showPlayerMenu(overflowMenu); });
      handoffPolicyMenu.appendChild(handoffBackBtn);
      var handoffPolicyOptions = [
        { value: 'auto', label: 'Auto (recommended)' },
        { value: 'always', label: 'Always seamless' },
        { value: 'never', label: 'Never preload' }
      ];
      function rebuildHandoffPolicyMenu() {
        var existing = handoffPolicyMenu.querySelectorAll('button:not(.player-back-btn)');
        for (var i = 0; i < existing.length; i++) existing[i].remove();
        handoffPolicyOptions.forEach(function (option) {
          var button = document.createElement('button');
          var marker = makeMenuCheckmark();
          if (option.value !== seamlessHandoffPolicy) marker.style.visibility = 'hidden';
          button.appendChild(marker);
          var label = document.createElement('span');
          label.textContent = option.label;
          button.appendChild(label);
          button.setAttribute('aria-pressed', option.value === seamlessHandoffPolicy ? 'true' : 'false');
          button.addEventListener('click', function () {
            seamlessHandoffPolicy = option.value;
            persistSeamlessHandoffPolicy(seamlessHandoffPolicy);
            syncHandoffPolicyRow();
            rebuildHandoffPolicyMenu();
            if (seamlessPlaybackHandoffAllowed()) prepareCurrentQueueHead();
            else abandonPlaybackHandoff();
            showPlayerMenu(overflowMenu);
          });
          handoffPolicyMenu.appendChild(button);
        });
      }
      rebuildHandoffPolicyMenu();
      container.appendChild(handoffPolicyMenu);

      // --- Menu navigation wiring ---

      // Helper to close all menus
      var allMenus = [overflowMenu, qualityMenu, rateMenu, captionMenu, handoffPolicyMenu];
      function isAnyMenuOpen() {
        for (var i = 0; i < allMenus.length; i++) {
          if (!allMenus[i].classList.contains('player-menu-hidden')) return true;
        }
        return false;
      }
      function syncPlayerMenuState() {
        var menuOpen = isAnyMenuOpen();
        container.classList.toggle('player-menu-open', menuOpen);
        var sponsorBlockControl = container.querySelector('#sponsorblock-control');
        var sponsorBlockPanel = container.querySelector('#sponsorblock-panel');
        if (sponsorBlockControl && sponsorBlockPanel) {
          sponsorBlockControl.setAttribute('aria-expanded',
            sponsorBlockPanel.classList.contains('player-menu-hidden') ? 'false' : 'true');
        }
        if (!menuOpen) return;
        if (hideTimer) {
          clearPlayerTimeout(hideTimer);
          hideTimer = 0;
        }
        controlsContainer.setAttribute('shown', '');
        container.classList.add('controls-visible');
        videoContainer.classList.remove('no-cursor');
      }
      function showPlayerMenu(menu) {
        for (var i = 0; i < allMenus.length; i++) allMenus[i].classList.add('player-menu-hidden');
        menu.classList.remove('player-menu-hidden');
        syncPlayerMenuState();
      }
      function closeAllMenus() {
        var wasOpen = isAnyMenuOpen();
        for (var i = 0; i < allMenus.length; i++) allMenus[i].classList.add('player-menu-hidden');
        syncPlayerMenuState();
        container.classList.remove('player-menu-open');
        // Dismissing a menu is itself player interaction. Keep the controls
        // visible for the normal inactivity window instead of hiding them
        // almost immediately after the menu closes.
        if (wasOpen) showControls();
      }

      settingsBtn.addEventListener('click', function () {
        if (!overflowMenu.classList.contains('player-menu-hidden')) {
          closeAllMenus();
        } else {
          showPlayerMenu(overflowMenu);
        }
      });

      // Browsers expose "Show controls" when their native context menu reaches
      // any <video>, even when the site supplies custom controls. YouTube owns
      // that interaction too; route it to this player's settings menu so the
      // browser cannot layer a second control bar over the standalone surface.
      function onPlayerContextMenu(e) {
        e.preventDefault();
        showControls();
        showPlayerMenu(overflowMenu);
      }
      container.addEventListener('contextmenu', onPlayerContextMenu);
      addPlayerCleanup(function () {
        container.removeEventListener('contextmenu', onPlayerContextMenu);
      });

      qualityRow.button.addEventListener('click', function () {
        showPlayerMenu(qualityMenu);
      });

      speedRow.button.addEventListener('click', function () {
        showPlayerMenu(rateMenu);
      });

      captionRow.button.addEventListener('click', function () {
        showPlayerMenu(captionMenu);
        if (window._loadSubtitles) {
          window._loadSubtitles({ forceRefresh: player.getTextTracks().length === 0 });
        }
      });

      handoffPolicyRow.button.addEventListener('click', function () {
        rebuildHandoffPolicyMenu();
        showPlayerMenu(handoffPolicyMenu);
      });

      var handoffConnection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      function onHandoffConnectionChange() {
        if (seamlessHandoffPolicy !== 'auto') return;
        syncHandoffPolicyRow();
        if (seamlessPlaybackHandoffAllowed()) prepareCurrentQueueHead();
        else abandonPlaybackHandoff();
      }
      if (handoffConnection && handoffConnection.addEventListener) {
        handoffConnection.addEventListener('change', onHandoffConnectionChange);
        addPlayerCleanup(function () {
          handoffConnection.removeEventListener('change', onHandoffConnectionChange);
        });
      }

      // Menus behave as a popover layer. The first click elsewhere inside the
      // player dismisses the menu and must not fall through to play/pause,
      // seeking, fullscreen, or another underlying control.
      function onPlayerMenuDismissClick(e) {
        if (!isAnyMenuOpen()) return;
        for (var i = 0; i < allMenus.length; i++) {
          if (e.target.closest('.' + allMenus[i].className.split(' ')[0])) return;
        }
        // Explicit menu toggles manage their own close/switch behavior.
        if (e.target.closest('.player-settings-btn') || e.target.closest('.current-chapter')
          || e.target.closest('.sponsorblock-control')) return;
        closeAllMenus();
        e.preventDefault();
        e.stopPropagation();
      }
      container.addEventListener('click', onPlayerMenuDismissClick, true);
      addPlayerCleanup(function () {
        container.removeEventListener('click', onPlayerMenuDismissClick, true);
      });

      // Close menus on click outside
      function onPlayerDocumentClick(e) {
        if (!isAnyMenuOpen()) return;
        for (var i = 0; i < allMenus.length; i++) {
          if (e.target.closest('.' + allMenus[i].className.split(' ')[0])) return;
        }
        // These controls may have opened a menu earlier in this bubbling click.
        if (e.target.closest('.player-settings-btn') || e.target.closest('.current-chapter')
          || e.target.closest('.sponsorblock-control')) return;
        closeAllMenus();
      }
      document.addEventListener('click', onPlayerDocumentClick);
      addPlayerCleanup(function () {
        document.removeEventListener('click', onPlayerDocumentClick);
      });

      // --- Play/pause button ---
      function updatePlayIcon() {
        var svg = playBtn.querySelector('svg');
        if (!svg) return;
        var paths = video.ended ? ytIcons.REPLAY : (video.paused ? ytIcons.PLAY : ytIcons.PAUSE);
        var actionLabel = video.ended ? 'Replay' : (video.paused ? 'Play' : 'Pause');
        svg.setAttribute('viewBox', '0 0 36 36');
        _replaceSvgContent(svg, paths);
        playBtn.setAttribute('aria-label', actionLabel);
        playBtn.title = actionLabel;
      }
      playBtn.addEventListener('click', function () {
        if (video.paused) video.play();
        else video.pause();
      });
      video.addEventListener('play', updatePlayIcon);
      video.addEventListener('pause', updatePlayIcon);
      video.addEventListener('ended', updatePlayIcon);
      // A seamless successor may already be playing before this page creates
      // its controls, so no new `play` event is guaranteed after attachment.
      // Reconcile immediately from the adopted media element's real state.
      updatePlayIcon();

      // --- Volume (persisted to localStorage) ---
      (function restoreVolume() {
        var saved = localStorage.getItem('player-volume');
        var savedMute = localStorage.getItem('player-muted-v2');
        if (saved !== null) video.volume = parseFloat(saved);
        if (savedMute === '1') video.muted = true;
        volBar.value = video.muted ? 0 : Math.round(video.volume * 100);
      })();
      function _persistVolume() {
        localStorage.setItem('player-volume', video.volume);
        localStorage.setItem('player-muted-v2', video.muted ? '1' : '0');
      }
      function updateMuteIcon() {
        var svg = muteBtn.querySelector('svg');
        if (!svg) return;
        var paths = (video.muted || video.volume === 0) ? ytIcons.VOLUME_MUTE : (video.volume > 0.5 ? ytIcons.VOLUME_HIGH : ytIcons.VOLUME);
        svg.setAttribute('viewBox', '0 0 36 36');
        _replaceSvgContent(svg, paths);
      }
      function updateVolFill() {
        var pct = volBar.value;
        volBar.style.background = 'linear-gradient(to right, #fff ' + pct + '%, rgba(255,255,255,0.3) ' + pct + '%)';
      }
      updateMuteIcon();
      updateVolFill();
      muteBtn.addEventListener('click', function () {
        video.muted = !video.muted;
      });
      video.addEventListener('volumechange', function () {
        updateMuteIcon();
        volBar.value = video.muted ? 0 : Math.round(video.volume * 100);
        updateVolFill();
        _persistVolume();
      });
      volBar.addEventListener('input', function () {
        video.volume = volBar.value / 100;
        if (video.muted && volBar.value > 0) video.muted = false;
        updateVolFill();
      });

      // --- Playback speed (persisted to localStorage) ---
      (function restoreSpeed() {
        var saved = localStorage.getItem('player-speed');
        if (saved) video.playbackRate = parseFloat(saved) || 1;
      })();

      // --- Fullscreen ---
      function updateFsIcon() {
        var svg = fullscreenBtn.querySelector('svg');
        if (!svg) return;
        var isFs = document.fullscreenElement || document.webkitFullscreenElement;
        var vb = isFs ? ytIcons.EXIT_FULLSCREEN_VB : ytIcons.FULLSCREEN_VB;
        var paths = isFs ? ytIcons.EXIT_FULLSCREEN : ytIcons.FULLSCREEN;
        svg.setAttribute('viewBox', vb);
        _replaceSvgContent(svg, paths);
      }
      fullscreenBtn.addEventListener('click', function () {
        if (document.fullscreenElement) document.exitFullscreen();
        else container.requestFullscreen();
      });
      document.addEventListener('fullscreenchange', updateFsIcon);
      document.addEventListener('webkitfullscreenchange', updateFsIcon);
      addPlayerCleanup(function () {
        document.removeEventListener('fullscreenchange', updateFsIcon);
        document.removeEventListener('webkitfullscreenchange', updateFsIcon);
      });


      // --- Seek bar ---
      function formatTime(s) {
        s = Math.floor(s);
        var h = Math.floor(s / 3600);
        var m = Math.floor((s % 3600) / 60);
        var sec = s % 60;
        var str = m + ':' + (sec < 10 ? '0' : '') + sec;
        if (h > 0) str = h + ':' + (m < 10 ? '0' : '') + str;
        return str;
      }

      var seekHoverTime = -1;
      function segmentFill(time, segStart, segEnd) {
        if (time <= segStart) return 0;
        if (time >= segEnd) return 100;
        return ((time - segStart) / (segEnd - segStart)) * 100;
      }
      function renderedSeekTime() {
        if (isSeeking || isDragging) {
          if (isLive) {
            var range = getLiveRange();
            return range.start + seekValue * (range.end - range.start);
          }
          return seekValue * (video.duration || 0);
        }
        return Number(video.currentTime) || 0;
      }
      function updateSeekBars(positionTime) {
        if (isLive) {
          // Live: single segment, use pure percentages
          var lr = getLiveRange();
          var liveEnd = lr.end;
          var liveStart = lr.start;
          var liveRange = liveEnd - liveStart || 1;
          var playedPct = ((positionTime - liveStart) / liveRange) * 100;
          var hoverPct = seekHoverTime >= 0 ? ((seekHoverTime - liveStart) / liveRange) * 100 : -1;
          for (var i = 0; i < seekSegments.length; i++) {
            var s = seekSegments[i];
            s.played.style.width = Math.max(0, Math.min(100, playedPct)) + '%';
            s.buffered.style.width = '100%';
            if (hoverPct >= 0) {
              s.hover.style.width = Math.max(0, Math.min(100, hoverPct)) + '%';
              s.hover.style.display = 'block';
            } else {
              s.hover.style.display = 'none';
            }
          }
          return;
        }
        var duration = video.duration || 0;
        var bufferedEnd = 0;
        if (video.buffered.length > 0) {
          bufferedEnd = video.buffered.end(video.buffered.length - 1);
          // Snap to full duration if within 1 second (DASH segment boundary rounding)
          if (duration > 0 && duration - bufferedEnd < 1) bufferedEnd = duration;
        }
        for (var i = 0; i < seekSegments.length; i++) {
          var s = seekSegments[i];
          s.played.style.width = segmentFill(positionTime, s.start, s.end) + '%';
          s.buffered.style.width = segmentFill(bufferedEnd, s.start, s.end) + '%';
          if (seekHoverTime >= 0) {
            s.hover.style.width = segmentFill(seekHoverTime, s.start, s.end) + '%';
            s.hover.style.display = 'block';
          } else {
            s.hover.style.display = 'none';
          }
        }
      }
      // Cache seek bar rects — invalidate on resize/fullscreen instead of reading on every mousemove
      var _seekRectsStale = true;
      var _cachedContainerRect = null;
      var _cachedRowRect = null;
      var _cachedSegRects = [];
      var _seekLayoutFrame = 0;
      function _invalidateSeekRects() {
        _seekRectsStale = true;
        if (_seekLayoutFrame) return;
        _seekLayoutFrame = requestAnimationFrame(function () {
          _seekLayoutFrame = 0;
          _seekRectsStale = true;
          renderSeekState();
        });
      }
      window.addEventListener('resize', _invalidateSeekRects);
      document.addEventListener('fullscreenchange', _invalidateSeekRects);
      var _seekResizeObserver = typeof ResizeObserver === 'function'
        ? new ResizeObserver(_invalidateSeekRects)
        : null;
      if (_seekResizeObserver) _seekResizeObserver.observe(seekTrackRow);
      addPlayerCleanup(function () {
        window.removeEventListener('resize', _invalidateSeekRects);
        document.removeEventListener('fullscreenchange', _invalidateSeekRects);
        if (_seekResizeObserver) _seekResizeObserver.disconnect();
        if (_seekLayoutFrame) cancelAnimationFrame(_seekLayoutFrame);
        _seekLayoutFrame = 0;
      });
      function _refreshSeekRects() {
        if (!_seekRectsStale) return;
        _cachedContainerRect = seekBarContainer.getBoundingClientRect();
        _cachedRowRect = seekTrackRow.getBoundingClientRect();
        _cachedSegRects = seekSegments.map(function (s) { return s.el.getBoundingClientRect(); });
        _seekRectsStale = false;
      }
      function seekPctFromMouseRaw(e) {
        _refreshSeekRects();
        return Math.max(0, Math.min(1, (e.clientX - _cachedRowRect.left) / _cachedRowRect.width));
      }
      function seekTimeFromMouse(e) {
        if (isLive) {
          var lr = getLiveRange();
          var end = lr.end;
          var start = lr.start;
          return start + seekPctFromMouseRaw(e) * (end - start);
        }
        var duration = video.duration || 0;
        if (!duration) return 0;
        _refreshSeekRects();
        if (!seekSegments.length) return seekPctFromMouseRaw(e) * duration;
        // Check each segment for precise time mapping
        for (var i = 0; i < seekSegments.length; i++) {
          var s = seekSegments[i];
          var rect = _cachedSegRects[i] || s.el.getBoundingClientRect();
          if (e.clientX >= rect.left && e.clientX <= rect.right) {
            var localPct = (e.clientX - rect.left) / rect.width;
            return s.start + localPct * (s.end - s.start);
          }
          // A chapter separator has no duration. Both sides represent the
          // same boundary time, so do not reinterpret its pixels as content.
          var nextRect = _cachedSegRects[i + 1];
          if (nextRect && e.clientX > rect.right && e.clientX < nextRect.left) {
            return s.end;
          }
        }
        if (_cachedSegRects.length && e.clientX < _cachedSegRects[0].left) {
          return seekSegments[0].start;
        }
        return seekSegments[seekSegments.length - 1].end;
      }
      function seekPctFromMouse(e) {
        if (isLive) return seekPctFromMouseRaw(e);
        return seekTimeFromMouse(e) / (video.duration || 1);
      }
      function seekTrackOffsetForTime(positionTime) {
        _refreshSeekRects();
        if (!_cachedRowRect || !_cachedRowRect.width) return 0;
        if (isLive) {
          var lr = getLiveRange();
          var range = lr.end - lr.start || 1;
          var livePct = Math.max(0, Math.min(1, (positionTime - lr.start) / range));
          return _cachedRowRect.width * livePct;
        }
        if (!seekSegments.length) {
          var duration = video.duration || 0;
          var pct = duration ? Math.max(0, Math.min(1, positionTime / duration)) : 0;
          return _cachedRowRect.width * pct;
        }
        for (var i = 0; i < seekSegments.length; i++) {
          var segment = seekSegments[i];
          var rect = _cachedSegRects[i];
          if (!rect) continue;
          if (positionTime <= segment.end || i === seekSegments.length - 1) {
            var localPct = segmentFill(positionTime, segment.start, segment.end) / 100;
            return (rect.left - _cachedRowRect.left) + rect.width * localPct;
          }
        }
        return _cachedRowRect.width;
      }
      function updateThumbPosition(positionTime) {
        _refreshSeekRects();
        if (!_cachedContainerRect || !_cachedRowRect) return;
        var trackLeft = _cachedRowRect.left - _cachedContainerRect.left;
        seekThumb.style.left = (trackLeft + seekTrackOffsetForTime(positionTime)) + 'px';
      }
      function renderSeekState() {
        var positionTime = renderedSeekTime();
        updateSeekBars(positionTime);
        updateThumbPosition(positionTime);
      }
      var hoveredSegment = null;
      seekBarContainer.addEventListener('mousemove', function (e) {
        seekHoverTime = seekTimeFromMouse(e);
        // Chapters remain independent interaction regions: only the section
        // beneath the pointer expands, matching the segmented timeline.
        var newHovered = null;
        if (isLive) {
          if (seekSegments.length) newHovered = seekSegments[0];
        } else {
          for (var i = 0; i < seekSegments.length; i++) {
            if (seekHoverTime >= seekSegments[i].start && seekHoverTime < seekSegments[i].end) {
              newHovered = seekSegments[i];
              break;
            }
          }
          if (!newHovered && seekSegments.length) newHovered = seekSegments[seekSegments.length - 1];
        }
        if (newHovered !== hoveredSegment) {
          if (hoveredSegment) hoveredSegment.el.classList.remove('seek-segment-hover');
          if (newHovered) newHovered.el.classList.add('seek-segment-hover');
          hoveredSegment = newHovered;
        }
        seekBarContainer.classList.add('expanded');
        renderSeekState();
      });
      seekBarContainer.addEventListener('mouseleave', function () {
        seekHoverTime = -1;
        seekBarContainer.classList.remove('expanded');
        if (hoveredSegment) {
          hoveredSegment.el.classList.remove('seek-segment-hover');
          hoveredSegment = null;
        }
        renderSeekState();
      });

      var seekDebounce = 0;
      var isSeeking = false;
      var isDragging = false;

      function seekTargetFromValue(pct) {
        if (isLive) {
          var lr = getLiveRange();
          return lr.start + pct * (lr.end - lr.start);
        }
        return pct * (video.duration || 0);
      }

      function beginPlayerSeek(target) {
        safePlayerCall(function () {
          if (player.beginSeek) player.beginSeek(target);
        });
      }

      function commitPlayerSeek(target) {
        if (window._playerSeekTo) {
          window._playerSeekTo(target, { begin: false });
          return;
        }
        if (engine.recovering) {
          engine.seekDuringRecovery(target);
          return;
        }
        safePlayerCall(function () {
          if (player.commitSeek) player.commitSeek(target);
          else video.currentTime = target;
        });
      }

      function seekTo(pct) {
        seekValue = pct;
        isSeeking = true;
        renderSeekState();
        var target = seekTargetFromValue(pct);
        beginPlayerSeek(target);
        if (!isLive) {
          var duration = video.duration || 0;
          timeDisplay.textContent = formatTime(target) + ' / ' + formatTime(duration);
        }
        if (seekDebounce) clearPlayerTimeout(seekDebounce);
        seekDebounce = setPlayerTimeout(function () {
          seekDebounce = 0;
          if (window._playerEngine !== engine) return;
          commitPlayerSeek(target);
          isSeeking = false;
        }, 125);
      }

      seekBarContainer.addEventListener('mousedown', function (e) {
        if (e.button !== 0) return;
        isDragging = true;
        seekTo(seekPctFromMouse(e));
        e.preventDefault();
      });
      function onPlayerSeekMouseMove(e) {
        if (!isDragging) return;
        seekTo(seekPctFromMouse(e));
      }
      function onPlayerSeekMouseUp() {
        if (!isDragging) return;
        isDragging = false;
        if (seekDebounce) {
          clearPlayerTimeout(seekDebounce);
          seekDebounce = 0;
        }
        if (window._playerEngine !== engine) return;
        commitPlayerSeek(seekTargetFromValue(seekValue));
        if (video.ended) video.play().catch(function () {});
        isSeeking = false;
      }
      document.addEventListener('mousemove', onPlayerSeekMouseMove);
      document.addEventListener('mouseup', onPlayerSeekMouseUp);
      addPlayerCleanup(function () {
        document.removeEventListener('mousemove', onPlayerSeekMouseMove);
        document.removeEventListener('mouseup', onPlayerSeekMouseUp);
        isDragging = false;
        isSeeking = false;
        if (seekDebounce) {
          clearPlayerTimeout(seekDebounce);
          seekDebounce = 0;
        }
      });

      function checkLive() {
        var wasLive = isLive;
        safePlayerCall(function () { isLive = player.isLive(); });
        if (!isLive) isLive = !isFinite(video.duration) && video.duration > 0;
        engine.setLive(isLive);
        if (isLive && !wasLive) {
          buildSegments(null);
          safePlayerCall(function () { player.configure('manifest.availabilityWindowOverride', Infinity); });
          timeDisplay.innerHTML = '<span class="live-dot"></span>Live';
          timeDisplay.classList.add('player-live');
          timeDisplay.style.cursor = 'pointer';
          timeDisplay.addEventListener('click', function () {
            if (!isLive) return;
            safePlayerCall(function () {
              if (player.seekToLiveEdge) player.seekToLiveEdge();
            });
          });
        } else if (!isLive && wasLive) {
          timeDisplay.classList.remove('player-live');
        }
      }
      function reconcileVodTimeline() {
        if (isLive || engine.recoveryTransition) return;
        var chapters = window._chapterList && window._chapterList.length > 1 ? window._chapterList : null;
        buildSegments(chapters);
        var duration = video.duration || Number(bootstrap.duration) || 0;
        if (duration > 0) seekValue = Math.max(0, Math.min(1, video.currentTime / duration));
        timeDisplay.textContent = formatTime(video.currentTime) + ' / ' + formatTime(duration);
        renderSeekState();
      }
      video.addEventListener('timeupdate', function () {
        if (isSeeking || isDragging || engine.recoveryTransition) return;
        if (isLive) {
          var lr = getLiveRange();
          var end = lr.end;
          var start = lr.start;
          var range = end - start || 1;
          seekValue = (video.currentTime - start) / range;
          var stats = safePlayerCall(function () { return player.getStats ? player.getStats() : null; }) || null;
          var behindLive = stats && typeof stats.atLiveEdge === 'boolean'
            ? !stats.atLiveEdge
            : end - video.currentTime > 10;
          var liveLatency = stats && isFinite(stats.liveLatency) ? stats.liveLatency : Math.max(0, end - video.currentTime);
          var dot = timeDisplay.querySelector('.live-dot');
          if (dot) dot.style.background = behindLive ? '#888' : '#f00';
          timeDisplay.title = behindLive ? 'Go live (' + formatTime(Math.round(liveLatency)) + ' behind)' : 'Live';
          renderSeekState();
          return;
        }
        var duration = video.duration || 0;
        if (duration) seekValue = video.currentTime / duration;
        timeDisplay.textContent = formatTime(video.currentTime) + ' / ' + formatTime(duration);
        renderSeekState();
      });
      video.addEventListener('progress', renderSeekState);
      video.addEventListener('loadedmetadata', function () {
        checkLive();
        reconcileVodTimeline();
      });
      video.addEventListener('durationchange', function () {
        checkLive();
        if (!isLive && seekSegments.length > 0) {
          var chapters = window._chapterList && window._chapterList.length > 1 ? window._chapterList : null;
          buildSegments(chapters);
          renderSeekState();
        }
      });
      player.addEventListener('loaded', checkLive);
      // A buffered queue successor completed its media lifecycle while hidden,
      // before this page installed the live/VOD listeners. Reconcile from the
      // adopted provider so dynamic manifests get live controls immediately.
      if (adoptedPlaybackHandoff) {
        checkLive();
        reconcileVodTimeline();
        if (adoptedPlaybackHandoff.isLive) {
          var adoptedChat = document.getElementById('player-live-chat');
          var adoptedMediaRow = document.getElementById('player-media-row');
          var adoptedComments = document.querySelector('.comments-section');
          var adoptedChatNeedsRestart = adoptedChat
            && (adoptedChat.dataset.mode !== 'live' || adoptedChat.hidden);
          if (adoptedComments) adoptedComments.hidden = true;
          if (adoptedChat) {
            adoptedChat.dataset.mode = 'live';
            adoptedChat.hidden = false;
            var adoptedChatHeading = adoptedChat.querySelector('.player-live-chat-header h2');
            if (adoptedChatHeading) adoptedChatHeading.textContent = 'Live chat';
          }
          if (adoptedMediaRow) adoptedMediaRow.classList.add('chat-visible');
          if (adoptedChatNeedsRestart) {
            if (window._cleanupLiveChat) window._cleanupLiveChat();
            if (typeof initLiveChat === 'function') initLiveChat();
          }
        }
      }

      // --- Controls auto-hide ---
      var hideTimer = 0;
      function showControls() {
        controlsContainer.setAttribute('shown', '');
        container.classList.add('controls-visible');
        videoContainer.classList.remove('no-cursor');
        if (hideTimer) clearPlayerTimeout(hideTimer);
        if (!video.paused && !isAnyMenuOpen()) {
          hideTimer = setPlayerTimeout(function () {
            hideTimer = 0;
            hideControls();
          }, 3000);
        }
      }
      function hideControls() {
        if (video.paused || isAnyMenuOpen()) return;
        controlsContainer.removeAttribute('shown');
        container.classList.remove('controls-visible');
        videoContainer.classList.add('no-cursor');
      }

      container.addEventListener('mousemove', showControls);
      container.addEventListener('mouseenter', showControls);
      container.addEventListener('touchstart', showControls);
      container.addEventListener('mouseleave', function () {
        if (!video.paused) {
          if (hideTimer) {
            clearPlayerTimeout(hideTimer);
            hideTimer = 0;
          }
          hideControls();
        }
      });
      video.addEventListener('play', function () {
        showControls();
      });
      video.addEventListener('pause', function () {
        showControls();
      });

      // Toggle paused class so CSS can prevent cursor hiding when paused
      function updatePausedClass() {
        videoContainer.classList.toggle('video-paused', video.paused);
      }
      video.addEventListener('play', updatePausedClass);
      video.addEventListener('pause', updatePausedClass);
      updatePausedClass();

      // --- Flash feedback ---
      var playSvg = '<svg viewBox="0 0 36 36" width="36" height="36">' + ytIcons.PLAY + '</svg>';
      var pauseSvg = '<svg viewBox="0 0 36 36" width="36" height="36">' + ytIcons.PAUSE + '</svg>';
      function showFlash(svg) {
        flash.innerHTML = svg;
        flash.classList.remove('flash-anim');
        void flash.offsetWidth;
        flash.classList.add('flash-anim');
      }
      videoContainer.addEventListener('click', function (e) {
        if (!container.classList.contains('player-ready')) return;
        if (e.target.closest('button') || e.target.closest('.player-controls-bar') || e.target.closest('.player-seek-bar-container') || e.target.closest('.player-overflow-menu') || e.target.closest('.player-quality-menu') || e.target.closest('.player-rate-menu') || e.target.closest('.custom-caption-menu')) return;
        if (video.paused) {
          video.play();
          showFlash(playSvg);
        } else {
          video.pause();
          showFlash(pauseSvg);
        }
      });


      // --- Seek lifecycle ---
      function onPlayerVideoSeeking() {
        beginPlayerSeek(video.currentTime || 0);
      }
      function onPlayerVideoSeeked() {
        safePlayerCall(function () {
          if (player.endSeek) player.endSeek();
        });
      }
      video.addEventListener('seeking', onPlayerVideoSeeking);
      video.addEventListener('seeked', onPlayerVideoSeeked);
      addPlayerCleanup(function () {
        video.removeEventListener('seeking', onPlayerVideoSeeking);
        video.removeEventListener('seeked', onPlayerVideoSeeked);
        if (hideTimer) {
          clearPlayerTimeout(hideTimer);
          hideTimer = 0;
        }
      });


      // --- SponsorBlock ---
      // Match SponsorBlock's YouTube-player model: a dedicated control,
      // category-specific behavior, timeline colors, manual skip controls,
      // and an unskip/reskip notice.
      (function () {
        var categoryOrder = [
          'sponsor', 'selfpromo', 'interaction', 'intro', 'outro',
          'preview', 'music_offtopic', 'filler', 'exclusive_access',
          'poi_highlight', 'chapter'
        ];
        var categoryLabels = {
          sponsor: 'Sponsor', selfpromo: 'Self-promotion', interaction: 'Interaction reminder',
          intro: 'Intro', outro: 'Endcards / credits', preview: 'Preview / recap',
          music_offtopic: 'Non-music section', filler: 'Filler', exclusive_access: 'Exclusive access',
          poi_highlight: 'Highlight', chapter: 'Chapter'
        };
        var categoryColors = {
          sponsor: '#00d400', selfpromo: '#ffff00', interaction: '#cc00ff', intro: '#00ffff',
          outro: '#0202ed', preview: '#008fd6', music_offtopic: '#ff9900', filler: '#7300ff',
          exclusive_access: '#008a5c', poi_highlight: '#ff1684', chapter: '#ffd983'
        };
        var actionLabels = {
          disabled: 'Disabled', show: 'Show on seek bar', manual: 'Manual skip', auto: 'Auto skip'
        };
        var defaultActions = {
          sponsor: 'auto', selfpromo: 'disabled', interaction: 'disabled', intro: 'disabled',
          outro: 'disabled', preview: 'disabled', music_offtopic: 'disabled', filler: 'disabled',
          exclusive_access: 'show', poi_highlight: 'manual', chapter: 'show'
        };

        function defaultCategoryActions() {
          var result = {};
          categoryOrder.forEach(function (category) { result[category] = defaultActions[category]; });
          return result;
        }
        function readPreferences() {
          var result = { enabled: true, categories: defaultCategoryActions() };
          try {
            var stored = JSON.parse(localStorage.getItem('sponsorblock-preferences-v2') || 'null');
            if (stored && typeof stored === 'object') {
              result.enabled = stored.enabled !== false;
              if (stored.categories && typeof stored.categories === 'object') {
                categoryOrder.forEach(function (category) {
                  var action = stored.categories[category];
                  if (actionLabels[action]) result.categories[category] = action;
                });
              }
              return result;
            }
            // Migrate the original coarse setting once.
            var legacy = localStorage.getItem('sponsorblock-mode');
            if (legacy === 'off') result.enabled = false;
            if (legacy === 'all') categoryOrder.forEach(function (category) { result.categories[category] = 'auto'; });
            localStorage.removeItem('sponsorblock-mode');
          } catch (e) {}
          return result;
        }
        function persistPreferences() {
          try { localStorage.setItem('sponsorblock-preferences-v2', JSON.stringify(preferences)); } catch (e) {}
        }
        function segmentKey(segment) {
          return segment.UUID || segment.category + ':' + segment.segment[0] + ':' + segment.segment[1];
        }
        function formatTime(value) {
          value = Math.max(0, Math.floor(Number(value) || 0));
          var minutes = Math.floor(value / 60);
          var seconds = value % 60;
          return minutes + ':' + (seconds < 10 ? '0' : '') + seconds;
        }
        function makeShield(size) {
          var svg = document.createElementNS(SVG_NS, 'svg');
          svg.setAttribute('viewBox', '0 0 24 24');
          svg.setAttribute('width', String(size || 24));
          svg.setAttribute('height', String(size || 24));
          svg.setAttribute('aria-hidden', 'true');
          var shield = document.createElementNS(SVG_NS, 'path');
          shield.setAttribute('d', 'M12 2 4 5v6c0 5.05 3.41 9.77 8 11 4.59-1.23 8-5.95 8-11V5l-8-3Z');
          shield.setAttribute('fill', '#00d400');
          var mark = document.createElementNS(SVG_NS, 'path');
          mark.setAttribute('d', 'M10.25 7.75v8.5L16 12l-5.75-4.25Z');
          mark.setAttribute('fill', '#071807');
          svg.append(shield, mark);
          return svg;
        }

        var preferences = readPreferences();
        var segments = [];
        var ignored = Object.create(null);
        var skipped = Object.create(null);
        var noticeTimer = 0;
        var noticeSegment = null;
        var noticePreviousTime = 0;
        var noticeUnskipped = false;
        var manualSegment = null;
        var sponsorMuted = false;
        var mutedBeforeSponsor = false;

        // Upstream puts its info button directly in YouTube's right controls.
        var control = document.createElement('button');
        control.type = 'button';
        control.className = 'sponsorblock-control';
        control.id = 'sponsorblock-control';
        control.title = 'SponsorBlock';
        control.setAttribute('aria-label', 'Open SponsorBlock');
        control.setAttribute('aria-haspopup', 'dialog');
        control.setAttribute('aria-expanded', 'false');
        control.appendChild(makeShield(24));
        rightPill.insertBefore(control, ccBtn);

        // Manual categories use a temporary left-control-bar skip button.
        var manualSkip = document.createElement('button');
        manualSkip.type = 'button';
        manualSkip.className = 'sponsorblock-manual-skip';
        manualSkip.hidden = true;
        manualSkip.setAttribute('aria-keyshortcuts', 'Enter');
        var manualIcon = document.createElementNS(SVG_NS, 'svg');
        manualIcon.setAttribute('viewBox', '0 0 24 24');
        manualIcon.setAttribute('aria-hidden', 'true');
        var manualPath = document.createElementNS(SVG_NS, 'path');
        manualPath.setAttribute('d', 'm5 5 8 7-8 7V5Zm8 0 8 7-8 7V5Z');
        manualPath.setAttribute('fill', 'currentColor');
        manualIcon.appendChild(manualPath);
        var manualText = document.createElement('span');
        manualSkip.append(manualIcon, manualText);
        controlsBar.insertBefore(manualSkip, spacer);

        var panel = document.createElement('div');
        panel.className = 'sponsorblock-panel player-menu-hidden';
        panel.id = 'sponsorblock-panel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', 'SponsorBlock');
        var header = document.createElement('div');
        header.className = 'sponsorblock-panel-header';
        var heading = document.createElement('div');
        heading.className = 'sponsorblock-panel-heading';
        heading.appendChild(makeShield(30));
        var headingText = document.createElement('div');
        var title = document.createElement('strong');
        title.textContent = 'SponsorBlock';
        var status = document.createElement('span');
        status.className = 'sponsorblock-status';
        status.textContent = 'Loading segments…';
        headingText.append(title, status);
        heading.appendChild(headingText);
        var close = document.createElement('button');
        close.type = 'button';
        close.className = 'sponsorblock-panel-close';
        close.title = 'Close';
        close.setAttribute('aria-label', 'Close SponsorBlock');
        close.textContent = '×';
        header.append(heading, close);
        panel.appendChild(header);

        var enabled = document.createElement('button');
        enabled.type = 'button';
        enabled.className = 'sponsorblock-enabled';
        enabled.setAttribute('role', 'switch');
        var enabledText = document.createElement('span');
        var switchControl = document.createElement('span');
        switchControl.className = 'sponsorblock-switch';
        switchControl.setAttribute('aria-hidden', 'true');
        enabled.append(enabledText, switchControl);
        panel.appendChild(enabled);

        var segmentHeading = document.createElement('h3');
        segmentHeading.textContent = 'Segments in this video';
        panel.appendChild(segmentHeading);
        var segmentList = document.createElement('div');
        segmentList.className = 'sponsorblock-segment-list';
        segmentList.setAttribute('role', 'list');
        panel.appendChild(segmentList);

        var categoryDetails = document.createElement('details');
        categoryDetails.className = 'sponsorblock-category-details';
        var categorySummary = document.createElement('summary');
        categorySummary.textContent = 'Category behavior';
        categoryDetails.appendChild(categorySummary);
        var categoryList = document.createElement('div');
        categoryList.className = 'sponsorblock-category-list';
        var categorySelects = {};
        categoryOrder.forEach(function (category) {
          var row = document.createElement('label');
          row.className = 'sponsorblock-category-row';
          var labelWrap = document.createElement('span');
          var swatch = document.createElement('i');
          swatch.style.backgroundColor = categoryColors[category];
          var label = document.createElement('span');
          label.textContent = categoryLabels[category];
          labelWrap.append(swatch, label);
          var select = document.createElement('select');
          select.setAttribute('aria-label', categoryLabels[category] + ' behavior');
          ['disabled', 'show', 'manual', 'auto'].forEach(function (action) {
            var option = document.createElement('option');
            option.value = action;
            option.textContent = actionLabels[action];
            select.appendChild(option);
          });
          select.value = preferences.categories[category];
          select.addEventListener('change', function () {
            preferences.categories[category] = select.value;
            ignored = Object.create(null);
            skipped = Object.create(null);
            persistPreferences();
            updateUi();
            handlePlaybackPosition();
          });
          categorySelects[category] = select;
          row.append(labelWrap, select);
          categoryList.appendChild(row);
        });
        categoryDetails.appendChild(categoryList);
        panel.appendChild(categoryDetails);
        var attribution = document.createElement('a');
        attribution.className = 'sponsorblock-attribution';
        attribution.href = 'https://sponsor.ajay.app/';
        attribution.target = '_blank';
        attribution.rel = 'noopener noreferrer';
        attribution.textContent = 'Community segments provided by SponsorBlock';
        panel.appendChild(attribution);
        container.appendChild(panel);
        allMenus.push(panel);

        var notice = document.createElement('div');
        notice.className = 'sponsorblock-notice';
        notice.hidden = true;
        notice.setAttribute('role', 'status');
        var noticeText = document.createElement('strong');
        var noticeAction = document.createElement('button');
        noticeAction.type = 'button';
        var noticeClose = document.createElement('button');
        noticeClose.type = 'button';
        noticeClose.className = 'sponsorblock-notice-close';
        noticeClose.title = 'Close';
        noticeClose.setAttribute('aria-label', 'Close SponsorBlock notice');
        noticeClose.textContent = '×';
        notice.append(noticeText, noticeAction, noticeClose);
        container.appendChild(notice);

        function categoryAction(segment) {
          return preferences.categories[segment.category] || 'disabled';
        }
        function segmentTarget(segment) {
          return Number(segment.segment[1]) || Number(segment.segment[0]) || 0;
        }
        function segmentActionName(segment) {
          if (segment.actionType === 'poi') return 'Skip to Highlight';
          if (segment.actionType === 'mute') return 'Mute ' + (categoryLabels[segment.category] || segment.category);
          return 'Skip ' + (categoryLabels[segment.category] || segment.category);
        }
        function scheduleNoticeClose() {
          if (noticeTimer) clearPlayerTimeout(noticeTimer);
          noticeTimer = setPlayerTimeout(function () {
            notice.hidden = true;
            noticeTimer = 0;
          }, 4000);
        }
        function hideNotice() {
          notice.hidden = true;
          if (noticeTimer) clearPlayerTimeout(noticeTimer);
          noticeTimer = 0;
        }
        function showNotice(segment, previousTime) {
          noticeSegment = segment;
          noticePreviousTime = previousTime;
          noticeUnskipped = false;
          notice.style.setProperty('--sponsorblock-category-color', categoryColors[segment.category] || '#00d400');
          noticeText.textContent = (segment.actionType === 'mute' ? 'Muted ' : 'Skipped ')
            + (categoryLabels[segment.category] || segment.category);
          noticeAction.textContent = (segment.actionType === 'mute' ? 'Unmute' : 'Unskip') + ' (Enter)';
          notice.hidden = false;
          scheduleNoticeClose();
        }
        function toggleNoticeSkip() {
          if (!noticeSegment) return;
          var key = segmentKey(noticeSegment);
          if (!noticeUnskipped) {
            ignored[key] = true;
            if (noticeSegment.actionType === 'mute') {
              video.muted = mutedBeforeSponsor;
              sponsorMuted = false;
            } else {
              playerSeekTo(noticePreviousTime, { resumeEnded: true });
            }
            noticeUnskipped = true;
            noticeAction.textContent = (noticeSegment.actionType === 'mute' ? 'Remute' : 'Reskip') + ' (Enter)';
          } else {
            delete ignored[key];
            if (noticeSegment.actionType === 'mute') {
              mutedBeforeSponsor = video.muted;
              video.muted = true;
              sponsorMuted = true;
            } else {
              playerSeekTo(segmentTarget(noticeSegment), { resumeEnded: true });
            }
            noticeUnskipped = false;
            noticeAction.textContent = (noticeSegment.actionType === 'mute' ? 'Unmute' : 'Unskip') + ' (Enter)';
          }
          scheduleNoticeClose();
        }
        function renderMarkers() {
          seekSegments.forEach(function (timelineSegment) {
            timelineSegment.sponsorMarkers.replaceChildren();
            timelineSegment.sponsorMarkers.hidden = !preferences.enabled;
          });
          var duration = Number(video.duration) || Number(window.__playerBootstrap && window.__playerBootstrap.duration) || 0;
          if (!duration || !isFinite(duration) || !preferences.enabled) return;
          function appendMarker(segment, timelineSegment, start, end, point) {
            var timelineDuration = timelineSegment.end - timelineSegment.start;
            if (!(timelineDuration > 0)) return;
            var marker = document.createElement('i');
            marker.className = 'sponsorblock-marker sponsorblock-' + segment.category;
            marker.dataset.segmentKey = segmentKey(segment);
            marker.dataset.category = segment.category;
            marker.style.left = ((start - timelineSegment.start) / timelineDuration * 100) + '%';
            marker.style.width = point
              ? '4px'
              : Math.max(0.15, (end - start) / timelineDuration * 100) + '%';
            if (point) marker.style.transform = 'translateX(-2px)';
            marker.style.backgroundColor = categoryColors[segment.category] || '#00d400';
            marker.title = 'SponsorBlock: ' + (categoryLabels[segment.category] || segment.category);
            timelineSegment.sponsorMarkers.appendChild(marker);
          }
          segments.forEach(function (segment) {
            if (categoryAction(segment) === 'disabled') return;
            if (segment.actionType === 'full') return;
            if (segment.actionType === 'poi') {
              var point = Math.max(0, Math.min(duration, segmentTarget(segment)));
              for (var i = 0; i < seekSegments.length; i++) {
                var pointTimeline = seekSegments[i];
                if (point >= pointTimeline.start
                    && (point < pointTimeline.end || (i === seekSegments.length - 1 && point <= pointTimeline.end))) {
                  appendMarker(segment, pointTimeline, point, point, true);
                  break;
                }
              }
              return;
            }
            var start = Math.max(0, Math.min(duration, segment.segment[0]));
            var end = Math.max(start, Math.min(duration, segmentTarget(segment)));
            seekSegments.forEach(function (timelineSegment) {
              var pieceStart = Math.max(start, timelineSegment.start);
              var pieceEnd = Math.min(end, timelineSegment.end);
              if (pieceEnd > pieceStart) appendMarker(segment, timelineSegment, pieceStart, pieceEnd, false);
            });
          });
        }
        renderTimelineOverlays = renderMarkers;
        function renderSegmentList() {
          segmentList.replaceChildren();
          if (!segments.length) {
            var empty = document.createElement('p');
            empty.className = 'sponsorblock-empty';
            empty.textContent = 'No community segments found for this video.';
            segmentList.appendChild(empty);
            return;
          }
          segments.forEach(function (segment) {
            var row = document.createElement('button');
            row.type = 'button';
            row.className = 'sponsorblock-segment-row';
            row.setAttribute('role', 'listitem');
            var swatch = document.createElement('i');
            swatch.style.backgroundColor = categoryColors[segment.category] || '#00d400';
            var text = document.createElement('span');
            var name = document.createElement('strong');
            name.textContent = categoryLabels[segment.category] || segment.category;
            var range = document.createElement('span');
            range.textContent = segment.actionType === 'full'
              ? 'Full video'
              : segment.actionType === 'poi'
                ? formatTime(segmentTarget(segment))
                : formatTime(segment.segment[0]) + ' – ' + formatTime(segment.segment[1]);
            if (segment.description) name.textContent += ': ' + segment.description;
            text.append(name, range);
            var behavior = document.createElement('span');
            behavior.className = 'sponsorblock-segment-behavior';
            behavior.textContent = segment.actionType === 'full'
              ? 'Full-video label'
              : actionLabels[categoryAction(segment)];
            row.append(swatch, text, behavior);
            row.addEventListener('click', function () {
              playerSeekTo(segment.actionType === 'poi' ? segmentTarget(segment) : segment.segment[0],
                { resumeEnded: true });
              closeAllMenus();
            });
            segmentList.appendChild(row);
          });
        }
        function updateUi() {
          enabled.setAttribute('aria-checked', preferences.enabled ? 'true' : 'false');
          enabled.classList.toggle('is-enabled', preferences.enabled);
          enabledText.textContent = preferences.enabled ? 'Skipping enabled' : 'Skipping disabled';
          control.classList.toggle('is-disabled', !preferences.enabled);
          control.setAttribute('aria-pressed', preferences.enabled ? 'true' : 'false');
          categoryOrder.forEach(function (category) {
            categorySelects[category].value = preferences.categories[category];
          });
          if (!preferences.enabled) {
            if (sponsorMuted) {
              video.muted = mutedBeforeSponsor;
              sponsorMuted = false;
            }
            manualSkip.hidden = true;
            manualSegment = null;
            hideNotice();
          }
          renderMarkers();
          renderSegmentList();
        }
        function clearIntervalState(currentTime) {
          segments.forEach(function (segment) {
            if (currentTime < segment.segment[0] - 0.1 || currentTime >= segment.segment[1] - 0.01) {
              delete skipped[segmentKey(segment)];
              delete ignored[segmentKey(segment)];
            }
          });
        }
        function updateSponsorMute(currentTime) {
          var inManagedMute = preferences.enabled && segments.some(function (segment) {
            var key = segmentKey(segment);
            return segment.actionType === 'mute' && !ignored[key]
              && (categoryAction(segment) === 'auto' || skipped[key])
              && currentTime >= segment.segment[0] && currentTime < segment.segment[1];
          });
          if (inManagedMute && !sponsorMuted) {
            mutedBeforeSponsor = video.muted;
            video.muted = true;
            sponsorMuted = true;
          } else if (!inManagedMute && sponsorMuted) {
            video.muted = mutedBeforeSponsor;
            sponsorMuted = false;
          }
        }
        function updateManualButton(currentTime) {
          manualSegment = null;
          if (preferences.enabled) {
            for (var i = 0; i < segments.length; i++) {
              var segment = segments[i];
              if (categoryAction(segment) !== 'manual' || ignored[segmentKey(segment)]
                  || segment.actionType === 'full') continue;
              if ((segment.actionType === 'poi' && currentTime < segmentTarget(segment) - 0.05)
                  || (segment.actionType !== 'poi' && currentTime >= segment.segment[0]
                    && currentTime < segment.segment[1] - 0.05)) {
                manualSegment = segment;
                break;
              }
            }
          }
          manualSkip.hidden = !manualSegment;
          if (manualSegment) manualText.textContent = segmentActionName(manualSegment) + ' (Enter)';
        }
        function skipSegment(segment, previousTime) {
          skipped[segmentKey(segment)] = true;
          if (segment.actionType === 'mute') {
            if (!sponsorMuted) mutedBeforeSponsor = video.muted;
            video.muted = true;
            sponsorMuted = true;
          } else {
            playerSeekTo(segmentTarget(segment), { resumeEnded: true });
          }
          showNotice(segment, previousTime);
        }
        function handlePlaybackPosition() {
          if (engine.isLive || isLive || video.seeking || !segments.length) return;
          var currentTime = Number(video.currentTime) || 0;
          clearIntervalState(currentTime);
          updateSponsorMute(currentTime);
          if (preferences.enabled) {
            for (var i = 0; i < segments.length; i++) {
              var segment = segments[i];
              var key = segmentKey(segment);
              if (categoryAction(segment) !== 'auto' || ignored[key] || skipped[key]
                  || segment.actionType === 'full') continue;
              if ((segment.actionType === 'poi' && currentTime < segmentTarget(segment) - 0.05)
                  || (segment.actionType !== 'poi' && currentTime >= segment.segment[0]
                    && currentTime < segment.segment[1] - 0.05)) {
                skipSegment(segment, currentTime);
                return;
              }
            }
          }
          updateManualButton(currentTime);
        }

        control.addEventListener('click', function () {
          if (panel.classList.contains('player-menu-hidden')) showPlayerMenu(panel);
          else closeAllMenus();
        });
        close.addEventListener('click', closeAllMenus);
        enabled.addEventListener('click', function () {
          preferences.enabled = !preferences.enabled;
          ignored = Object.create(null);
          skipped = Object.create(null);
          persistPreferences();
          updateUi();
          handlePlaybackPosition();
        });
        manualSkip.addEventListener('click', function () {
          if (manualSegment) skipSegment(manualSegment, Number(video.currentTime) || 0);
        });
        noticeAction.addEventListener('click', toggleNoticeSkip);
        noticeClose.addEventListener('click', hideNotice);
        notice.addEventListener('mouseenter', function () {
          if (noticeTimer) clearPlayerTimeout(noticeTimer);
          noticeTimer = 0;
        });
        notice.addEventListener('mouseleave', scheduleNoticeClose);
        function onKeydown(event) {
          var target = event.target;
          if (target && target.closest && target.closest('input, textarea, select, [contenteditable="true"]')) return;
          if (event.key === 'Enter' && !notice.hidden) {
            event.preventDefault();
            toggleNoticeSkip();
          } else if (event.key === 'Enter' && !manualSkip.hidden) {
            event.preventDefault();
            manualSkip.click();
          } else if (event.key === 'Backspace' && !notice.hidden) {
            event.preventDefault();
            hideNotice();
          }
        }
        document.addEventListener('keydown', onKeydown);

        function normalizeSegments(value) {
          if (!Array.isArray(value)) return [];
          return value.filter(function (segment) {
            return segment && Array.isArray(segment.segment) && segment.segment.length === 2
              && isFinite(Number(segment.segment[0])) && isFinite(Number(segment.segment[1]))
              && Number(segment.segment[0]) >= 0 && Number(segment.segment[1]) >= Number(segment.segment[0])
              && categoryOrder.indexOf(String(segment.category)) !== -1;
          }).map(function (segment) {
            return {
              segment: [Number(segment.segment[0]), Number(segment.segment[1])],
              UUID: String(segment.UUID || ''), category: String(segment.category),
              actionType: ['skip', 'mute', 'chapter', 'full', 'poi'].indexOf(String(segment.actionType)) !== -1
                ? String(segment.actionType) : 'skip',
              description: typeof segment.description === 'string' ? segment.description : ''
            };
          });
        }
        video.addEventListener('timeupdate', handlePlaybackPosition);
        video.addEventListener('seeked', handlePlaybackPosition);
        video.addEventListener('loadedmetadata', renderMarkers);
        video.addEventListener('durationchange', renderMarkers);
        addPlayerCleanup(function () {
          video.removeEventListener('timeupdate', handlePlaybackPosition);
          video.removeEventListener('seeked', handlePlaybackPosition);
          video.removeEventListener('loadedmetadata', renderMarkers);
          video.removeEventListener('durationchange', renderMarkers);
          document.removeEventListener('keydown', onKeydown);
          if (renderTimelineOverlays === renderMarkers) renderTimelineOverlays = null;
          if (noticeTimer) clearPlayerTimeout(noticeTimer);
          if (sponsorMuted) video.muted = mutedBeforeSponsor;
        });

        updateUi();
        withPlayerRequestDeadline(function (signal) {
          return fetch('/api/sponsorblock/' + videoId + '', {
            headers: { Accept: 'application/json' }, signal: signal
          }).then(function (response) {
            if (!response.ok) throw new Error('SponsorBlock HTTP ' + response.status);
            return response.json();
          });
        }, 8000, 'SponsorBlock lookup timed out').then(function (payload) {
          segments = normalizeSegments(payload && payload.segments);
          status.textContent = segments.length
            ? segments.length + (segments.length === 1 ? ' segment found' : ' segments found')
            : 'No segments found';
          renderMarkers();
          renderSegmentList();
          handlePlaybackPosition();
        }).catch(function (error) {
          console.warn('[SponsorBlock] segments unavailable:', error && error.message ? error.message : error);
          status.textContent = 'Segments unavailable';
          control.classList.add('is-unavailable');
          control.title = 'SponsorBlock segments are temporarily unavailable';
          renderSegmentList();
        });
      })();


      // --- Thumbnail preview on seek bar hover ---
      (function () {
        var tooltip = document.createElement('div');
        tooltip.className = 'seek-thumbnail';
        var thumbImg = document.createElement('div');
        thumbImg.className = 'seek-thumbnail-img';
        var tooltipInfo = document.createElement('div');
        tooltipInfo.className = 'seek-thumbnail-info';
        var chapterLabel = document.createElement('span');
        chapterLabel.className = 'seek-thumbnail-chapter';
        var timeLabel = document.createElement('span');
        timeLabel.className = 'seek-thumbnail-time';
        tooltipInfo.appendChild(chapterLabel);
        tooltipInfo.appendChild(timeLabel);
        tooltip.appendChild(thumbImg);
        tooltip.appendChild(tooltipInfo);
        container.appendChild(tooltip);

        var sbData = null;
        var sheetImages = {};
        var dw, dh, bgSize, framesPerSheet, halfW = 40, lastFrameIdx = -1, lastSheetIdx = -1;
        var visible = false;
        var rafId = 0;
        var pendingX = 0, pendingTime = 0;
        var showTimer = 0;
        var previewSource = 'none';
        var storyboardLoaded = false;
        var storyboardFailed = false;
        var storyboardLoadPromise = null;
        var iframeRequestId = 0;
        var iframePreviewPending = false;
        var lastIframePreviewKey = '';
        var lastIframePreview = null;
        // Resolved once during _loadStoryboard: maps sheet index -> URL
        var sheetUrl = function () { return ''; };

        function setPreviewSource(source) {
          previewSource = source || 'none';
          tooltip.dataset.previewSource = previewSource;
          setPlayerGlobal('_seekPreviewSource', previewSource);
        }
        setPreviewSource('none');

        function preloadSheet(idx) {
          if (sheetImages[idx]) return;
          var url = sheetUrl(idx);
          if (!url) return;
          var img = new Image();
          img.addEventListener('error', function () { delete sheetImages[idx]; }, { once: true });
          img.src = url;
          sheetImages[idx] = img;
        }

        function hasIFramePreviewSupport() {
          if (!player || !player.getIFramePreview) return false;
          if (!player.getIFrameTracks) return true;
          var tracks = safePlayerCall(function () { return player.getIFrameTracks(); }) || [];
          return tracks.length > 0;
        }

        function updateIFrameTooltipMetadata(preview) {
          if (!preview) {
            delete tooltip.dataset.previewStart;
            delete tooltip.dataset.previewEnd;
            delete tooltip.dataset.previewUrl;
            delete tooltip.dataset.previewRange;
            return;
          }
          tooltip.dataset.previewStart = String(preview.start || 0);
          tooltip.dataset.previewEnd = String(preview.end || preview.start || 0);
          tooltip.dataset.previewUrl = preview.url || '';
          tooltip.dataset.previewRange = preview.range ? (preview.range.start + '-' + preview.range.end) : '';
        }

        function requestIFramePreview(time) {
          if (!hasIFramePreviewSupport()) return;
          var key = String(Math.max(0, Math.round((Number(time) || 0) * 2) / 2));
          if (iframePreviewPending && key === lastIframePreviewKey) return;
          if (lastIframePreview && key === lastIframePreviewKey) return;
          lastIframePreviewKey = key;
          iframePreviewPending = true;
          var requestId = ++iframeRequestId;
          player.getIFramePreview(time).then(function (preview) {
            if (requestId !== iframeRequestId) return;
            iframePreviewPending = false;
            lastIframePreview = preview || null;
            updateIFrameTooltipMetadata(lastIframePreview);
            setPreviewSource(lastIframePreview ? 'iframe' : 'none');
          }).catch(function () {
            if (requestId !== iframeRequestId) return;
            iframePreviewPending = false;
            lastIframePreview = null;
            updateIFrameTooltipMetadata(null);
            setPreviewSource('none');
          });
        }

        function renderFrame() {
          rafId = 0;
          tooltip.style.transform = 'translateX(-50%) translateX(' + pendingX + 'px)';
          if (isLive) {
            var liveEnd = getLiveRange().end;
            var behind = liveEnd - pendingTime;
            timeLabel.textContent = behind < 1 ? 'Live' : '-' + formatTime(Math.round(behind));
          } else {
            timeLabel.textContent = formatTime(pendingTime);
          }
          // Show chapter name if available
          if (window._chapterList && window._chapterList.length > 1) {
            var chName = '';
            for (var ci = window._chapterList.length - 1; ci >= 0; ci--) {
              if (pendingTime >= window._chapterList[ci].start_time) {
                chName = window._chapterList[ci].title;
                break;
              }
            }
            chapterLabel.textContent = chName;
            chapterLabel.style.display = chName ? '' : 'none';
          } else {
            chapterLabel.style.display = 'none';
          }
          if (!sbData) {
            thumbImg.style.display = 'none';
            if (storyboardLoaded || storyboardFailed) requestIFramePreview(pendingTime);
            return;
          }
          setPreviewSource('storyboard');
          updateIFrameTooltipMetadata(null);
          thumbImg.style.display = '';
          var timeBase = isLive ? getLiveRange().start : 0;
          var frameIdx = Math.floor((pendingTime - timeBase) / sbData.interval);
          frameIdx = Math.max(0, sbData.totalFrames ? Math.min(sbData.totalFrames - 1, frameIdx) : frameIdx);
          var sheetIdx = Math.floor(frameIdx / framesPerSheet);
          if (frameIdx === lastFrameIdx) return;
          lastFrameIdx = frameIdx;
          var posInSheet = frameIdx % framesPerSheet;
          var col = posInSheet % sbData.cols;
          var row = Math.floor(posInSheet / sbData.cols);
          thumbImg.style.backgroundPosition = '-' + (col * dw) + 'px -' + (row * dh) + 'px';
          if (sheetIdx !== lastSheetIdx) {
            lastSheetIdx = sheetIdx;
            var img = sheetImages[sheetIdx];
            if (!img) { preloadSheet(sheetIdx); img = sheetImages[sheetIdx]; }
            var url = sheetUrl(sheetIdx);
            function applySheet(image) {
              if (lastSheetIdx !== sheetIdx) return;
              thumbImg.style.backgroundImage = 'url(' + url + ')';
              var scaleX = dw / sbData.thumbW;
              var scaleY = dh / sbData.thumbH;
              thumbImg.style.backgroundSize = Math.round(image.naturalWidth * scaleX) + 'px ' + Math.round(image.naturalHeight * scaleY) + 'px';
            }
            if (img.complete && img.naturalWidth) {
              applySheet(img);
            } else {
              img.addEventListener('load', function () { applySheet(img); }, { once: true });
            }
            preloadSheet(sheetIdx);
            preloadSheet(sheetIdx + 1);
          }
        }

        seekBarContainer.addEventListener('mousemove', function (e) {
          if (!video.duration && !isLive) return;
          pendingTime = seekTimeFromMouse(e);
          var containerRect = container.getBoundingClientRect();
          pendingX = e.clientX - containerRect.left;
          pendingX = Math.max(halfW, Math.min(containerRect.width - halfW, pendingX));
          if (!visible) {
            if (!showTimer) {
              showTimer = setPlayerTimeout(function () {
                tooltip.style.visibility = 'visible';
                visible = true;
                showTimer = 0;
                if (!rafId) rafId = requestAnimationFrame(renderFrame);
              }, 120);
            }
            return;
          }
          if (!rafId) rafId = requestAnimationFrame(renderFrame);
        });

        seekBarContainer.addEventListener('mouseleave', function () {
          if (showTimer) { clearTimeout(showTimer); showTimer = 0; }
          tooltip.style.visibility = 'hidden';
          visible = false;
          lastFrameIdx = -1;
          lastSheetIdx = -1;
          if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        });

        setPlayerGlobal('_loadStoryboard', function () {
          if (storyboardLoadPromise) return storyboardLoadPromise;
          storyboardLoadPromise = fetch('/api/stream/' + videoId + '/storyboard?token=' + streamToken)
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) {
              storyboardLoaded = true;
              if (!data) {
                storyboardFailed = true;
                setPreviewSource('none');
                return null;
              }
              sbData = data;
              storyboardFailed = false;
              setPreviewSource('storyboard');
              sheetUrl = data.live
                ? function (idx) { return data.urlTemplate + idx + '?token=' + streamToken; }
                : function (idx) { return idx < data.sheets.length ? data.sheets[idx] + '?token=' + streamToken : ''; };
              // Target ~192px wide regardless of source thumbnail size
              var scale = Math.min(192 / sbData.thumbW, 108 / sbData.thumbH);
              dw = Math.round(sbData.thumbW * scale);
              dh = Math.round(sbData.thumbH * scale);
              bgSize = (sbData.cols * dw) + 'px ' + (sbData.rows * dh) + 'px';
              framesPerSheet = sbData.cols * sbData.rows;
              halfW = dw / 2;
              thumbImg.style.width = dw + 'px';
              thumbImg.style.height = dh + 'px';
              thumbImg.style.backgroundSize = bgSize;
              tooltip.style.width = dw + 'px';
              preloadSheet(0);
              return data;
            })
            .catch(function () {
              storyboardLoaded = true;
              storyboardFailed = true;
              setPreviewSource('none');
              return null;
            });
          return storyboardLoadPromise;
        });

        // Storyboards are supplemental and can require an extra API lookup plus
        // an image. Start that work on the first real seek-preview interaction
        // instead of on every successful playback.
        function requestStoryboardOnInteraction() {
          if (window._loadStoryboard) window._loadStoryboard();
        }
        seekBarContainer.addEventListener('pointerenter', requestStoryboardOnInteraction, { once: true, passive: true });
        seekBarContainer.addEventListener('focusin', requestStoryboardOnInteraction, { once: true });
        seekBarContainer.addEventListener('touchstart', requestStoryboardOnInteraction, { once: true, passive: true });
      })();


      // --- Quality menu ---
      (function () {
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

        var _qualityRebuildPending = false;
        function scheduleQualityRebuild() {
          if (_qualityRebuildPending) return;
          _qualityRebuildPending = true;
          requestAnimationFrame(function () {
            _qualityRebuildPending = false;
            restoreSavedQuality();
            rebuildQualityMenu();
            updateQualityState();
          });
        }
        player.addEventListener('variantchanged', scheduleQualityRebuild);
        player.addEventListener('trackschanged', scheduleQualityRebuild);
        player.addEventListener('adaptation', scheduleQualityRebuild);
        player.addEventListener('loaded', scheduleQualityRebuild);
        player.addEventListener('audioonlychanged', function () {
          if (!isAudioOnlyActive()) _qualityRestored = false;
          scheduleQualityRebuild();
        });
        video.addEventListener('loadedmetadata', scheduleQualityRebuild);
        video.addEventListener('timeupdate', updateQualityState);
        addPlayerCleanup(function () {
          video.removeEventListener('timeupdate', updateQualityState);
        });
        qualityRow.button.addEventListener('click', function () {
          restoreSavedQuality();
          rebuildQualityMenu();
          updateQualityState();
        });
      })();


      // --- Playback rate menu ---
      (function () {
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

        video.addEventListener('ratechange', updateRateState);
        video.addEventListener('ratechange', function () {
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
      })();

      await new Promise(function (resolve) { setTimeout(resolve, 0); });
      if (engine.destroyed || window._playerEngine !== engine || !video.isConnected) return;

      // Configuration is handled by PlayerEngine.init() -- only add UI-specific overrides here

      var retryCount = parseInt((window.location.search.match(/[?&]retry=(\d+)/) || [])[1] || '0', 10);
      var manifestBaseUrl = '/api/stream/' + videoId + '/dash.mpd?token=' + streamToken + playbackAttemptQuery;
      var manifestUrl = manifestBaseUrl + (retryCount > 0 ? '&refresh=1' : '');
      var isServerLive = bootstrap.liveStatus === 'is_live';
      var startupPlaybackRetryAttached = false;
      var startupPlaybackRetryTimer = 0;
      var startupPlaybackRequestPending = false;
      var startupPlaybackSettled = false;
      var handledPlayerFailureGeneration = -1;
      var playerLoadTransactionGeneration = 0;
      var activePlayerLoadTransaction = null;
      var playerLoadTransactionTimeoutMs = Math.max(1000,
        Number(window.__playerLoadTransactionTimeoutMs) || 75000);
      var playlistPrevUrl = bootstrap.playlistPrevUrl || '';
      var playlistNextUrl = bootstrap.playlistNextUrl || '';
      var playbackQueueState = bootstrap.playbackQueue || null;
      var queueNextUrl = '';
      var recommendedNextUrl = '';
      var prefetchedPlaybackVideoIds = Object.create(null);
      var pendingPlaybackHandoff = null;
      var preparedPlaybackHandoff = null;
      var playbackHandoffGeneration = 0;
      var queueAdvancePending = false;
      // An adopted successor may already be playing before this page runtime
      // attaches its event listeners. Seed from media state so the following
      // queue item is prepared too, preserving seamless playback across a run.
      var currentPlaybackStarted = !video.paused && !video.ended;
      var playlistWatchUrls = bootstrap.playlistWatchUrls || {};
      var requestedPlaylistId = bootstrap.requestedPlaylistId || '';
      var requestedPlaylistIndex = Number(bootstrap.requestedPlaylistIndex) || 0;
      var playlistQueueContext = bootstrap.playlistQueueContext || null;
      var todayFeedParams = new URLSearchParams(window.location.search);
      var todayFeedSession = todayFeedParams.get('feed') === 'today'
        ? String(todayFeedParams.get('feedSession') || '')
        : '';
      var todayFeedStartedAt = Number(todayFeedParams.get('feedStart')) || 0;
      var hasTodayFeedContext = /^[0-9a-f-]{8,80}$/i.test(todayFeedSession)
        && todayFeedStartedAt > 0;
      if (todayFeedParams.has('feed') || todayFeedParams.has('feedSession')
        || todayFeedParams.has('feedStart')) {
        ['feed', 'feedSession', 'feedStart'].forEach(function (key) {
          todayFeedParams.delete(key);
        });
        var canonicalWatchUrl = window.location.pathname
          + (todayFeedParams.toString() ? '?' + todayFeedParams.toString() : '')
          + window.location.hash;
        window.history.replaceState(window.history.state, '', canonicalWatchUrl);
      }
      var todayNextUrl = '';
      var todayNextPromise = null;
      var todayNextController = null;
      var todaySeenVideoIds = [];
      if (hasTodayFeedContext) {
        var todayStateKey = 'today-autoplay:' + todayFeedSession;
        try {
          var referrer = document.referrer ? new URL(document.referrer) : null;
          if (referrer && referrer.origin === window.location.origin && referrer.pathname === '/') {
            sessionStorage.removeItem(todayStateKey);
          }
          var storedTodayState = JSON.parse(sessionStorage.getItem(todayStateKey) || '{}');
          if (Number(storedTodayState.startedAt) === todayFeedStartedAt && Array.isArray(storedTodayState.seen)) {
            todaySeenVideoIds = storedTodayState.seen.filter(function (id) {
              return /^[A-Za-z0-9_-]{11}$/.test(String(id || ''));
            }).slice(-1999);
          }
          if (todaySeenVideoIds.indexOf('' + videoId + '') === -1) {
            todaySeenVideoIds.push('' + videoId + '');
          }
          sessionStorage.setItem(todayStateKey, JSON.stringify({
            startedAt: todayFeedStartedAt,
            seen: todaySeenVideoIds
          }));
        } catch (e) {
          todaySeenVideoIds = ['' + videoId + ''];
        }
      }
      var refreshWatchCheckpointKey = 'watch-refresh-position-v1:' + videoId;
      function isReloadNavigation() {
        try {
          var navigationEntries = window.performance && window.performance.getEntriesByType
            ? window.performance.getEntriesByType('navigation')
            : [];
          if (navigationEntries && navigationEntries.length) {
            return navigationEntries[0].type === 'reload';
          }
          return !!(window.performance && window.performance.navigation
            && window.performance.navigation.type === 1);
        } catch (e) {
          return false;
        }
      }
      function readRefreshWatchCheckpoint() {
        if (!isReloadNavigation()) return 0;
        try {
          var rawCheckpoint = sessionStorage.getItem(refreshWatchCheckpointKey);
          sessionStorage.removeItem(refreshWatchCheckpointKey);
          if (!rawCheckpoint) return 0;
          var checkpoint = JSON.parse(rawCheckpoint);
          var checkpointPosition = Number(checkpoint.position);
          var checkpointDuration = Number(checkpoint.duration);
          var checkpointAge = Date.now() - Number(checkpoint.savedAt);
          if (!isFinite(checkpointPosition) || checkpointPosition <= 0
            || !isFinite(checkpointAge) || checkpointAge < 0 || checkpointAge > 10 * 60 * 1000) {
            return 0;
          }
          if (isFinite(checkpointDuration) && checkpointDuration > 0) {
            checkpointPosition = Math.min(checkpointPosition, checkpointDuration);
          }
          return checkpointPosition;
        } catch (e) {
          return 0;
        }
      }
      function writeRefreshWatchCheckpoint(position, duration) {
        try {
          position = Number(position);
          duration = Number(duration);
          if (!isFinite(position) || position <= 0 || !isFinite(duration) || duration <= 0) {
            sessionStorage.removeItem(refreshWatchCheckpointKey);
            return;
          }
          sessionStorage.setItem(refreshWatchCheckpointKey, JSON.stringify({
            position: position,
            duration: duration,
            savedAt: Date.now()
          }));
        } catch (e) {}
      }
      var watchLocationParams = new URLSearchParams(window.location.search);
      var explicitStartTime = Number(bootstrap.startTime) || 0;
      var hasExplicitStartTime = watchLocationParams.has('t');
      var refreshResumeTime = hasExplicitStartTime ? 0 : readRefreshWatchCheckpoint();
      var startupResumeTime = hasExplicitStartTime
        ? Math.max(0, explicitStartTime)
        : (refreshResumeTime > 0
          ? refreshResumeTime
          : (Number(bootstrap.savedPosition) || 0));
      if (isServerLive || startupResumeTime <= 0) startupResumeTime = 0;
      // `0` is an explicit seek in the player API, not "use the default".
      // Omit it so a manifest that turns out to be live can select its live
      // edge even when the page's cached liveStatus has not caught up yet.
      // Real VOD resume positions and explicit VOD ?t= values remain numeric.
      var playerLoadStartTime = startupResumeTime > 0 ? startupResumeTime : undefined;

      function playerLoadAbortError() {
        var err = new Error('player-load-aborted');
        err.name = 'AbortError';
        return err;
      }

      function isCurrentPlayerLoadTransaction(transaction) {
        return !!(
          transaction
          && activePlayerLoadTransaction === transaction
          && !transaction.signal.aborted
          && !engine.destroyed
          && video.isConnected
          && container.contains(video)
        );
      }

      function requireCurrentPlayerLoadTransaction(transaction) {
        if (!isCurrentPlayerLoadTransaction(transaction)) throw playerLoadAbortError();
        return transaction;
      }

      function beginPlayerLoadTransaction() {
        if (activePlayerLoadTransaction && !activePlayerLoadTransaction.signal.aborted) {
          activePlayerLoadTransaction.controller.abort();
        }
        var controller = new AbortController();
        activePlayerLoadTransaction = {
          generation: ++playerLoadTransactionGeneration,
          controller: controller,
          signal: controller.signal
        };
        if (playbackSession && playbackSession.controller) {
          var sessionSignal = playbackSession.controller.signal;
          if (sessionSignal.aborted) controller.abort();
          else sessionSignal.addEventListener('abort', function () { controller.abort(); }, { once: true });
        }
        return activePlayerLoadTransaction;
      }

      function boundPlayerLoadTransaction(promise, transaction) {
        var timer = 0;
        var deadline = new Promise(function (_resolve, reject) {
          timer = setPlayerTimeout(function () {
            var err = new Error('startup-load-timeout');
            err.name = 'TimeoutError';
            err.exhaustedSource = activePlaybackSourceType() || 'dash';
            transaction.timeoutError = err;
            reject(err);
            transaction.controller.abort();
            safePlayerCall(function () {
              if (player.unload) player.unload();
            });
            // unload() advances the engine generation synchronously. Tag the
            // terminal error with that generation so the UI accepts it while
            // stale work from the cancelled attempts is ignored.
            err.loadGeneration = engine._loadGeneration;
          }, playerLoadTransactionTimeoutMs);
        });
        var transactionPromise = Promise.race([promise, deadline]).finally(function () {
          if (timer) clearPlayerTimeout(timer);
        });
        // The transaction budget detects a source that has stopped making
        // startup progress and permits bounded source recovery. The session
        // budget wraps that work without restarting, so repeated fallbacks can
        // never extend the user-visible startup deadline indefinitely.
        return playbackSession
          ? playbackSession.bound(transactionPromise, 'source-load')
          : transactionPromise;
      }

      function isPlayerLoadAbort(err, transaction) {
        return !!(err && err.name === 'AbortError') || !isCurrentPlayerLoadTransaction(transaction);
      }

      addPlayerCleanup(function () {
        if (activePlayerLoadTransaction && !activePlayerLoadTransaction.signal.aborted) {
          activePlayerLoadTransaction.controller.abort();
        }
        activePlayerLoadTransaction = null;
      });

      function setMediaSessionAction(action, handler) {
        if (!('mediaSession' in navigator) || !navigator.mediaSession.setActionHandler) return false;
        try {
          navigator.mediaSession.setActionHandler(action, handler);
          return true;
        } catch (e) {
          return false;
        }
      }

      function cleanQueueItem(value) {
        if (!value || !/^[A-Za-z0-9_-]{11}$/.test(String(value.videoId || ''))) return null;
        if (String(value.liveStatus || '').toLowerCase() === 'is_upcoming') return null;
        return {
          videoId: String(value.videoId),
          title: String(value.title || ''),
          channelTitle: String(value.channelTitle || ''),
          channelId: String(value.channelId || ''),
          liveStatus: String(value.liveStatus || ''),
          publishedAt: String(value.publishedAt || '')
        };
      }

      function futureQueueItems() {
        if (!playbackQueueState || !Array.isArray(playbackQueueState.items)) return [];
        var currentIndex = Number(playbackQueueState.currentIndex);
        if (!isFinite(currentIndex)) currentIndex = -1;
        return playbackQueueState.items.slice(currentIndex + 1).map(cleanQueueItem).filter(Boolean);
      }

      function setPlaybackQueueStatus(message, isError) {
        var status = document.getElementById('player-queue-status');
        if (!status) return;
        status.textContent = message || '';
        status.classList.toggle('is-error', !!isError);
      }

      function playbackQueueItemUrl(item) {
        var itemVideoId = item && String(item.videoId || '');
        return (playbackQueueState && playbackQueueState.source === 'playlist'
          && playlistWatchUrls[itemVideoId])
          || '/watch?v=' + encodeURIComponent(itemVideoId);
      }

      function prefetchPlaybackVideo(item) {
        var nextVideoId = item && String(item.videoId || '');
        if (!/^[A-Za-z0-9_-]{11}$/.test(nextVideoId)
          || nextVideoId === '' + videoId + ''
          || prefetchedPlaybackVideoIds[nextVideoId]) return;
        prefetchedPlaybackVideoIds[nextVideoId] = true;
        // The endpoint acknowledges immediately and finishes the deduplicated
        // manifest build in the background. Do not bind this request to the
        // current player lifecycle: it must survive the navigation it prepares.
        fetch('/api/stream/' + encodeURIComponent(nextVideoId) + '/prefetch', {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          keepalive: true
        }).catch(function () {
          // Prefetch is opportunistic. Normal playback remains the fallback.
          delete prefetchedPlaybackVideoIds[nextVideoId];
        });
      }

      function disposePlaybackHandoff(handoff) {
        if (!handoff || handoff.adopting || handoff.adopted) return;
        handoff.cancelled = true;
        if (handoff.liveEdgeTimer) clearTimeout(handoff.liveEdgeTimer);
        handoff.liveEdgeTimer = 0;
        if (handoff.controller) handoff.controller.abort();
        if (handoff.engine && !handoff.engine.destroyed) handoff.engine.destroy();
        if (handoff.video && handoff.video.parentNode) handoff.video.parentNode.removeChild(handoff.video);
        if (window.__preparedPlaybackHandoff === handoff) window.__preparedPlaybackHandoff = null;
      }

      function abandonPlaybackHandoff() {
        playbackHandoffGeneration++;
        disposePlaybackHandoff(pendingPlaybackHandoff);
        if (preparedPlaybackHandoff !== pendingPlaybackHandoff) {
          disposePlaybackHandoff(preparedPlaybackHandoff);
        }
        pendingPlaybackHandoff = null;
        preparedPlaybackHandoff = null;
      }

      function playbackHandoffQualityHint() {
        var stats = {};
        var presented = null;
        var config = {};
        try { stats = player.getStats ? player.getStats() || {} : {}; } catch (e) {}
        try {
          presented = player.getPresentedVariantTrack
            ? player.getPresentedVariantTrack()
            : (player.getActiveVariantTrack ? player.getActiveVariantTrack() : null);
        } catch (e) {}
        try { config = player.getConfiguration ? player.getConfiguration() || {} : {}; } catch (e) {}

        var samples = Math.max(0, Number(stats.bandwidthSamples) || 0);
        var estimate = Number(stats.bandwidthEstimate) || 0;
        var savedQuality = localStorage.getItem('player-quality');
        var manualHeight = savedQuality && savedQuality !== 'auto'
          ? Math.max(0, parseInt(savedQuality, 10) || 0)
          : 0;
        var presentedHeight = Math.max(0, Number(presented && presented.height) || 0);
        var presentedBandwidth = Math.max(0, Number(presented && presented.bandwidth) || 0);

        // Successfully presenting this rendition is itself a conservative
        // session sample. It prevents a successor created just before the
        // first EWMA update from falling all the way back to the cold-start
        // prior. Manual quality remains explicit viewer intent on top of it.
        if (presentedBandwidth > 0) {
          estimate = Math.max(estimate, presentedBandwidth / 0.8);
          samples = Math.max(1, samples);
        }
        if (!(estimate > 0) && config.abr) estimate = Number(config.abr.defaultBandwidthEstimate) || 0;
        if (!samples) estimate = 0;
        if (estimate > 0) estimate = Math.max(128000, Math.min(200000000, Math.round(estimate)));

        return {
          bandwidthEstimate: estimate,
          bandwidthSamples: samples,
          targetHeight: manualHeight || presentedHeight,
          targetIsManual: !!manualHeight
        };
      }

      function preparePlaybackHandoff(item, targetUrl) {
        var nextVideoId = item && String(item.videoId || '');
        if (!seamlessPlaybackHandoffAllowed()
          || !currentPlaybackStarted
          || isLivePlayback()
          || !window.PlayerEngine
          || !/^[A-Za-z0-9_-]{11}$/.test(nextVideoId)) return;
        if ((pendingPlaybackHandoff && pendingPlaybackHandoff.videoId === nextVideoId)
          || (preparedPlaybackHandoff && preparedPlaybackHandoff.videoId === nextVideoId)) return;

        abandonPlaybackHandoff();
        var generation = ++playbackHandoffGeneration;
        var controller = new AbortController();
        var qualityHint = playbackHandoffQualityHint();
        var handoff = {
          videoId: nextVideoId,
          targetUrl: targetUrl,
          controller: controller,
          engine: null,
          video: null,
          ready: false,
          adopting: false,
          adopted: false,
          cancelled: false,
          isLive: false,
          qualityHint: qualityHint,
          preparedHeight: 0,
          qualityReady: false,
          liveEdgeTimer: 0
        };
        pendingPlaybackHandoff = handoff;

        fetch('/watch/token?v=' + encodeURIComponent(nextVideoId), {
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          signal: controller.signal
        }).then(function (response) {
          if (!response.ok) throw new Error('Playback handoff token unavailable');
          return response.json();
        }).then(function (data) {
          if (handoff.cancelled || generation !== playbackHandoffGeneration || !data.token) {
            throw new DOMException('Playback handoff cancelled', 'AbortError');
          }
          var nextVideo = document.createElement('video');
          nextVideo.className = 'player-video player-handoff-preload';
          nextVideo.preload = 'auto';
          nextVideo.playsInline = true;
          nextVideo.setAttribute('playsinline', '');
          nextVideo.setAttribute('aria-hidden', 'true');
          container.appendChild(nextVideo);

          var nextEngine = new window.PlayerEngine(nextVideo, {
            videoId: nextVideoId,
            streamToken: String(data.token),
            background: true
          });
          handoff.video = nextVideo;
          handoff.engine = nextEngine;
          var nextPlayer = nextEngine.getPlayer();
          nextPlayer.configure('streaming.audioOnly', audioOnlyEnabled);
          // Buffer only a short runway while the current video is playing.
          // The adopted page restores the normal 30-second forward buffer.
          nextPlayer.configure('streaming.bufferingGoal', 4);
          nextPlayer.configure('streaming.startupBufferGoal', 4);
          if (qualityHint.bandwidthEstimate > 0 && qualityHint.bandwidthSamples > 0) {
            nextPlayer.configure({ abr: {
              useNetworkInformation: false,
              defaultBandwidthEstimate: qualityHint.bandwidthEstimate,
              initialBandwidthSampleCount: qualityHint.bandwidthSamples
            } });
          }
          if (qualityHint.targetIsManual && qualityHint.targetHeight > 0) {
            nextPlayer.configure({ abr: {
              // Explicit quality is viewer intent, not an automatic viewport
              // optimization. Preserve it while the full-size successor is
              // hidden just as the visible player does after adoption.
              ignoreViewportSize: true,
              startupTargetHeight: qualityHint.targetHeight,
              startupTargetIsManual: true
            } });
          }
          return nextEngine.init().then(function () {
            var nextManifestUrl = '/api/stream/' + encodeURIComponent(nextVideoId)
              + '/dash.mpd?token=' + encodeURIComponent(String(data.token));
            return nextPlayer.load(nextManifestUrl).catch(function (manifestError) {
              // The manifest endpoint may select HLS or progressive playback
              // for this video. Resolve the same typed fallback as the visible
              // player, still into the hidden successor element.
              return fetch(nextManifestUrl, {
                headers: { Accept: 'application/dash+xml, application/json' },
                signal: controller.signal
              }).then(function (response) {
                var contentType = response.headers.get('content-type') || '';
                if (!response.ok || contentType.indexOf('json') === -1) throw manifestError;
                return response.json();
              }).then(function (manifestData) {
                var source = playbackSourceFromResponse(manifestData);
                if (!source) throw manifestError;
                return nextPlayer.loadSource(source);
              });
            });
          });
        }).then(function () {
          if (handoff.cancelled || generation !== playbackHandoffGeneration) return;
          var buffered = handoff.video && handoff.video.buffered;
          var playableSeconds = buffered && buffered.length
            ? buffered.end(buffered.length - 1) - buffered.start(0)
            : 0;
          if (!(playableSeconds > 0)) throw new Error('Playback handoff did not produce a playable range');
          var nextPlayer = handoff.engine.getPlayer();
          var preparedTrack = null;
          try {
            preparedTrack = nextPlayer.getPresentedVariantTrack
              ? nextPlayer.getPresentedVariantTrack()
              : (nextPlayer.getActiveVariantTrack ? nextPlayer.getActiveVariantTrack() : null);
          } catch (e) {}
          handoff.preparedHeight = Math.max(0, Number(preparedTrack && preparedTrack.height) || 0);
          handoff.qualityReady = !qualityHint.targetHeight
            || handoff.preparedHeight >= qualityHint.targetHeight;
          handoff.isLive = !!handoff.engine.isLive;
          try { handoff.isLive = handoff.isLive || !!(nextPlayer.isLive && nextPlayer.isLive()); } catch (e) {}
          if (handoff.isLive) {
            var refreshLiveEdge = function () {
              if (handoff.cancelled || handoff.adopting || handoff.adopted) return;
              try { if (nextPlayer.seekToLiveEdge) nextPlayer.seekToLiveEdge(); } catch (e) {}
              handoff.liveEdgeTimer = setTimeout(refreshLiveEdge, 3000);
            };
            refreshLiveEdge();
          }
          handoff.ready = true;
          pendingPlaybackHandoff = null;
          preparedPlaybackHandoff = handoff;
          window.__preparedPlaybackHandoff = handoff;
        }).catch(function (error) {
          if (error && error.name !== 'AbortError') {
            console.warn('[playback-handoff]', error.message || error);
          }
          if (pendingPlaybackHandoff === handoff) pendingPlaybackHandoff = null;
          disposePlaybackHandoff(handoff);
        });
      }

      function prepareCurrentQueueHead() {
        var items = futureQueueItems();
        if (!items.length) {
          abandonPlaybackHandoff();
          return;
        }
        // Reserve extraction slots for startup and skip speculative work for ongoing live playback.
        if (currentPlaybackStarted && !isLivePlayback()) prefetchPlaybackVideo(items[0]);
        var targetUrl = playbackQueueItemUrl(items[0]);
        preparePlaybackHandoff(items[0], targetUrl);
      }

      function promotePreparedPlayback(targetUrl) {
        var handoff = preparedPlaybackHandoff;
        var normalizedTarget = '';
        var normalizedHandoffTarget = '';
        try {
          var parsedTarget = new URL(targetUrl, window.location.origin);
          var parsedHandoffTarget = new URL(handoff && handoff.targetUrl || '', window.location.origin);
          normalizedTarget = parsedTarget.pathname + parsedTarget.search + parsedTarget.hash;
          normalizedHandoffTarget = parsedHandoffTarget.pathname + parsedHandoffTarget.search + parsedHandoffTarget.hash;
        } catch (e) {}
        if (!handoff
          || !handoff.ready
          || handoff.cancelled
          || normalizedHandoffTarget !== normalizedTarget
          || !window._navigatePreparedWatch) return false;
        handoff.adopting = true;
        if (handoff.liveEdgeTimer) clearTimeout(handoff.liveEdgeTimer);
        handoff.liveEdgeTimer = 0;
        if (handoff.isLive) {
          try {
            var handoffPlayer = handoff.engine.getPlayer();
            if (handoffPlayer.seekToLiveEdge) handoffPlayer.seekToLiveEdge();
          } catch (e) {}
        }
        handoff.video.muted = video.muted;
        handoff.video.volume = video.volume;
        handoff.video.playbackRate = video.playbackRate;
        handoff.video.id = 'player';
        handoff.video.className = 'player-video';
        handoff.video.removeAttribute('style');
        handoff.video.removeAttribute('aria-hidden');
        video.replaceWith(handoff.video);
        container.classList.add('player-ready');
        handoff.video.play().catch(function () {});
        Promise.resolve(window._navigatePreparedWatch(targetUrl, handoff)).catch(function (error) {
          console.warn('[playback-handoff]', error.message || error);
          window.location.assign(targetUrl);
        });
        return true;
      }

      function advanceToPlaybackUrl(targetUrl) {
        if (!targetUrl) return false;
        if (!promotePreparedPlayback(targetUrl)) window.location.href = targetUrl;
        return true;
      }

      function advanceQueueHead() {
        if (queueAdvancePending) return false;
        var item = futureQueueItems()[0];
        if (!item) return false;
        var targetUrl = playbackQueueItemUrl(item);
        queueAdvancePending = true;
        nextBtn.disabled = true;
        return advanceToPlaybackUrl(targetUrl);
      }

      addPlayerCleanup(function () {
        abandonPlaybackHandoff();
      });

      function persistPlaybackQueueOrder() {
        return syncPlaybackQueue('reorder', {
          videoIds: futureQueueItems().map(function (item) { return item.videoId; })
        });
      }

      function movePlaybackQueueItem(videoId, targetIndex) {
        if (!playbackQueueState || !Array.isArray(playbackQueueState.items)) return;
        var currentIndex = Math.max(-1, Number(playbackQueueState.currentIndex) || 0);
        var future = playbackQueueState.items.slice(currentIndex + 1).map(cleanQueueItem).filter(Boolean);
        var sourceIndex = future.findIndex(function (item) { return item.videoId === videoId; });
        if (sourceIndex < 0) return;
        targetIndex = Math.max(0, Math.min(future.length - 1, Number(targetIndex) || 0));
        if (sourceIndex === targetIndex) return;
        var moved = future.splice(sourceIndex, 1)[0];
        future.splice(targetIndex, 0, moved);
        playbackQueueState.items = playbackQueueState.items.slice(0, currentIndex + 1).concat(future);
        playbackQueueState.updatedAt = Date.now();
        renderPlaybackQueue();
        persistPlaybackQueueOrder();
      }

      function renderPlaybackQueue() {
        var surface = document.getElementById('player-queue');
        var list = document.getElementById('player-queue-list');
        var count = document.getElementById('player-queue-count');
        var items = futureQueueItems();
        queueNextUrl = items.length
          ? playbackQueueItemUrl(items[0])
          : '';
        var nextItem = items[0] || null;
        nextBtn.hidden = !nextItem;
        nextBtn.disabled = !nextItem;
        nextBtn.removeAttribute('data-video-id');
        if (nextItem) {
          var nextTitle = nextItem.title || nextItem.videoId;
          var nextLabel = 'Next: ' + nextTitle;
          nextBtn.dataset.videoId = nextItem.videoId;
          nextBtn.setAttribute('aria-label', nextLabel);
          nextBtn.title = nextLabel + ' (Shift+N)';
        } else {
          nextBtn.removeAttribute('aria-label');
          nextBtn.removeAttribute('title');
        }
        updateNextMediaActions();
        if (!surface || !list || !count) return;
        var playlistContext = document.getElementById('player-queue-context');
        var playlistSource = document.getElementById('player-queue-source');
        var playlistPosition = document.getElementById('player-queue-position');
        var isPlaylistQueue = playbackQueueState && playbackQueueState.source === 'playlist'
          && playlistQueueContext && playlistQueueContext.playlistId;
        surface.classList.toggle('is-playlist', !!isPlaylistQueue);
        if (playlistContext) playlistContext.hidden = !isPlaylistQueue;
        if (isPlaylistQueue && playlistSource && playlistPosition) {
          playlistSource.href = '/playlist?list=' + encodeURIComponent(playlistQueueContext.playlistId);
          playlistSource.textContent = playlistQueueContext.title || 'Playlist';
          playlistPosition.textContent = String(playlistQueueContext.currentIndex || 0)
            + ' / ' + String(playlistQueueContext.totalItems || playbackQueueState.items.length);
        }
        prepareCurrentQueueHead();
        count.textContent = items.length ? '· ' + items.length : '';
        var clear = document.getElementById('player-queue-clear');
        if (clear) clear.disabled = items.length === 0;
        list.replaceChildren();
        items.forEach(function (item, index) {
          var row = document.createElement('div');
          row.className = 'player-queue-item' + (index === 0 ? ' is-next' : '');
          row.draggable = true;
          row.dataset.videoId = item.videoId;
          var drag = document.createElement('span');
          drag.className = 'player-queue-drag';
          drag.textContent = '⋮';
          drag.title = 'Drag to reorder';
          drag.setAttribute('aria-hidden', 'true');
          var link = document.createElement('a');
          link.href = playbackQueueItemUrl(item);
          link.className = 'player-queue-link';
          if (index === 0) link.addEventListener('click', function (event) {
            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
              || event.shiftKey || event.altKey) return;
            if (promotePreparedPlayback(link.href)) event.preventDefault();
          });
          var thumb = document.createElement('img');
          thumb.src = '/api/stream/' + encodeURIComponent(item.videoId) + '/thumb';
          thumb.alt = '';
          thumb.loading = 'lazy';
          thumb.decoding = 'async';
          thumb.width = 96;
          thumb.height = 54;
          var text = document.createElement('span');
          text.className = 'player-queue-text';
          var title = document.createElement('strong');
          title.textContent = item.title || item.videoId;
          var channel = document.createElement('span');
          channel.textContent = item.channelTitle || '';
          text.append(title, channel);
          link.append(thumb, text);
          link.draggable = false;
          thumb.draggable = false;
          var actions = document.createElement('div');
          actions.className = 'player-queue-item-actions';
          var up = document.createElement('button');
          up.type = 'button';
          up.className = 'player-queue-move';
          up.textContent = '↑';
          up.title = 'Move earlier';
          up.setAttribute('aria-label', 'Move ' + (item.title || item.videoId) + ' earlier');
          up.disabled = index === 0;
          up.addEventListener('click', function () { movePlaybackQueueItem(item.videoId, index - 1); });
          var down = document.createElement('button');
          down.type = 'button';
          down.className = 'player-queue-move';
          down.textContent = '↓';
          down.title = 'Move later';
          down.setAttribute('aria-label', 'Move ' + (item.title || item.videoId) + ' later');
          down.disabled = index === items.length - 1;
          down.addEventListener('click', function () { movePlaybackQueueItem(item.videoId, index + 1); });
          var remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'player-queue-remove';
          remove.title = 'Remove from queue';
          remove.setAttribute('aria-label', 'Remove ' + (item.title || item.videoId) + ' from queue');
          remove.textContent = '×';
          remove.addEventListener('click', function () {
            playbackQueueState.items = playbackQueueState.items.filter(function (entry) {
              return entry.videoId !== item.videoId;
            });
            renderPlaybackQueue();
            updateNextMediaActions();
            syncPlaybackQueue('remove', { videoId: item.videoId });
          });
          actions.append(up, down, remove);
          row.append(drag, link, actions);
          row.addEventListener('dragstart', function (event) {
            row.classList.add('is-dragging');
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', item.videoId);
          });
          row.addEventListener('dragend', function () {
            row.classList.remove('is-dragging');
            list.querySelectorAll('.is-drag-target').forEach(function (target) {
              target.classList.remove('is-drag-target');
            });
          });
          row.addEventListener('dragover', function (event) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            row.classList.add('is-drag-target');
          });
          row.addEventListener('dragleave', function () { row.classList.remove('is-drag-target'); });
          row.addEventListener('drop', function (event) {
            event.preventDefault();
            row.classList.remove('is-drag-target');
            var sourceVideoId = event.dataTransfer.getData('text/plain');
            if (sourceVideoId) movePlaybackQueueItem(sourceVideoId, index);
          });
          list.appendChild(row);
        });
      }

      function setPlaybackQueueState(value) {
        if (value && Array.isArray(value.items)) playbackQueueState = value;
        renderPlaybackQueue();
      }

      function syncPlaybackQueue(action, data) {
        var payload = Object.assign({
          action: action,
          currentVideoId: '' + videoId + ''
        }, data || {});
        return fetch('/watch/queue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }).then(function (response) {
          return response.json().catch(function () { return {}; }).then(function (result) {
            if (!response.ok) throw new Error(result.error || 'Queue update failed');
            return result;
          });
        }).then(function (state) {
          setPlaybackQueueState(state);
          return state;
        }).catch(function (error) {
          console.warn('[playback-queue]', error.message || error);
          setPlaybackQueueStatus(error.message || 'Queue update failed', true);
          return null;
        });
      }

      function videoIdFromQueueInput(value) {
        value = String(value || '').trim();
        if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;
        try {
          var parsed = new URL(value, window.location.origin);
          var queryId = parsed.searchParams.get('v');
          if (queryId && /^[A-Za-z0-9_-]{11}$/.test(queryId)) return queryId;
          var pathMatch = parsed.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/)
            || (/youtu\.be$/i.test(parsed.hostname) ? parsed.pathname.match(/^\/([A-Za-z0-9_-]{11})(?:\/|$)/) : null);
          return pathMatch ? pathMatch[1] : '';
        } catch (error) {
          return '';
        }
      }

      (function bindPlaybackQueueControls() {
        var surface = document.getElementById('player-queue');
        var collapse = document.getElementById('player-queue-collapse');
        var clear = document.getElementById('player-queue-clear');
        var addForm = document.getElementById('player-queue-add');
        var addInput = document.getElementById('player-queue-input');
        if (!surface || !collapse || !clear || !addForm || !addInput) return;
        function setPlaybackQueueCollapsed(collapsed) {
          surface.classList.toggle('is-collapsed', collapsed);
          collapse.textContent = collapsed ? '+' : '−';
          collapse.title = collapsed ? 'Expand queue' : 'Collapse queue';
          collapse.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        }
        collapse.addEventListener('click', function () {
          setPlaybackQueueCollapsed(!surface.classList.contains('is-collapsed'));
        });
        addForm.addEventListener('submit', function (event) {
          event.preventDefault();
          var videoId = videoIdFromQueueInput(addInput.value);
          if (!videoId) {
            setPlaybackQueueStatus('Enter a valid video link or 11-character ID.', true);
            return;
          }
          var submit = addForm.querySelector('button[type="submit"]');
          submit.disabled = true;
          setPlaybackQueueStatus('Adding…', false);
          syncPlaybackQueue('add', { videoId: videoId }).then(function (state) {
            submit.disabled = false;
            if (!state) return;
            addInput.value = '';
            setPlaybackQueueStatus('Added to queue.', false);
          });
        });
        clear.addEventListener('click', function () {
          if (playbackQueueState && Array.isArray(playbackQueueState.items)) {
            playbackQueueState.items = playbackQueueState.items.slice(
              Math.max(0, Number(playbackQueueState.currentIndex) || 0),
              Math.max(0, Number(playbackQueueState.currentIndex) || 0) + 1
            );
            playbackQueueState.currentIndex = 0;
          }
          renderPlaybackQueue();
          syncPlaybackQueue('clear');
        });
        // BFCache restores mutated DOM, including an expanded queue. Collapse
        // before the document is frozen and again when it is restored so every
        // watch-page visit retains the default presentation state.
        function resetPlaybackQueuePresentation() {
          setPlaybackQueueCollapsed(true);
        }
        window.addEventListener('pagehide', resetPlaybackQueuePresentation);
        window.addEventListener('pageshow', resetPlaybackQueuePresentation);
        addPlayerCleanup(function () {
          window.removeEventListener('pagehide', resetPlaybackQueuePresentation);
          window.removeEventListener('pageshow', resetPlaybackQueuePresentation);
        });
        resetPlaybackQueuePresentation();
        renderPlaybackQueue();
      })();

      function nextPlaybackUrl() {
        return queueNextUrl || playlistNextUrl || (hasTodayFeedContext ? todayNextUrl : recommendedNextUrl);
      }

      function loadTodayNextUrl() {
        if (!hasTodayFeedContext || requestedPlaylistId) return Promise.resolve('');
        if (todayNextPromise) return todayNextPromise;
        todayNextController = new AbortController();
        var timeout = setPlayerTimeout(function () {
          if (todayNextController) todayNextController.abort();
        }, 8000);
        todayNextPromise = fetch('/watch/today-next', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: todayNextController.signal,
          body: JSON.stringify({
            videoId: '' + videoId + '',
            feedSession: todayFeedSession,
            startedAt: todayFeedStartedAt,
            seen: todaySeenVideoIds
          })
        }).then(function (response) {
          if (!response.ok) return null;
          return response.json();
        }).then(function (data) {
          var nextVideoId = data && String(data.videoId || '');
          if (!/^[A-Za-z0-9_-]{11}$/.test(nextVideoId)) return '';
          todayNextUrl = '/watch?v=' + encodeURIComponent(nextVideoId);
          updateNextMediaActions();
          return todayNextUrl;
        }).catch(function () {
          return '';
        }).finally(function () {
          clearPlayerTimeout(timeout);
          todayNextController = null;
          if (!todayNextUrl) todayNextPromise = null;
        });
        return todayNextPromise;
      }

      function advanceTodayFeed(requireEnded) {
        if (autoplayAdvancePending) return;
        autoplayAdvancePending = true;
        loadTodayNextUrl().then(function (nextUrl) {
          autoplayAdvancePending = false;
          if (!nextUrl
            || window._playerEngine !== engine
            || !video.isConnected
            || (requireEnded && !video.ended)) return;
          window.location.href = nextUrl;
        });
      }

      function updateNextMediaActions() {
        setMediaSessionAction('previoustrack', playlistPrevUrl ? function () { window.location.href = playlistPrevUrl; } : null);
        if (queueNextUrl) {
          setMediaSessionAction('nexttrack', function () { advanceQueueHead(); });
          return;
        }
        if (hasTodayFeedContext && !requestedPlaylistId) {
          setMediaSessionAction('nexttrack', function () { advanceTodayFeed(false); });
          return;
        }
        var nextUrl = nextPlaybackUrl();
        setMediaSessionAction('nexttrack', nextUrl ? function () { advanceToPlaybackUrl(nextUrl); } : null);
      }

      function setRecommendedNextVideo(candidate) {
        var candidateVideoId = candidate && String(candidate.videoId || '');
        recommendedNextUrl = candidateVideoId !== '' + videoId + '' && /^[A-Za-z0-9_-]{11}$/.test(candidateVideoId)
          ? '/watch?v=' + encodeURIComponent(candidateVideoId)
          : '';
        if (recommendedNextUrl && futureQueueItems().length === 0) {
          var currentItem = cleanQueueItem({
            videoId: '' + videoId + '',
            title: bootstrap.title || '',
            channelTitle: bootstrap.channelTitle || ''
          });
          playbackQueueState = {
            source: 'recommended',
            items: [currentItem, cleanQueueItem(candidate)].filter(Boolean),
            currentIndex: 0,
            updatedAt: Date.now()
          };
          renderPlaybackQueue();
          syncPlaybackQueue('set-next', { item: candidate });
        }
        updateNextMediaActions();
      }
      setPlayerGlobal('_setRecommendedNextVideo', setRecommendedNextVideo);
      addPlayerCleanup(function () {
        if (window._setRecommendedNextVideo === setRecommendedNextVideo) {
          window._setRecommendedNextVideo = null;
        }
        if (todayNextController) todayNextController.abort();
      });
      updateNextMediaActions();

      function renderPlaylistContext(data) {
        if (!data || !Array.isArray(data.items) || !data.items.length) return;
        var currentItem = data.items.find(function (item) {
          return item && item.videoId === '' + videoId + '';
        });
        if (currentItem) setResolvedPlayerTitle(currentItem.title);
        if (currentItem && Number(data.currentIndex) > 0) {
          var resolvedPlaylistUrl = new URL(window.location.href);
          resolvedPlaylistUrl.searchParams.set('list', data.playlistId);
          resolvedPlaylistUrl.searchParams.set('index', String(data.currentIndex));
          window.history.replaceState(
            window.history.state,
            '',
            resolvedPlaylistUrl.pathname + resolvedPlaylistUrl.search + resolvedPlaylistUrl.hash
          );
        }
        playlistPrevUrl = data.prevUrl || '';
        playlistNextUrl = data.nextUrl || '';
        playlistQueueContext = {
          playlistId: data.playlistId,
          title: data.title || 'Playlist',
          currentIndex: Number(data.currentIndex) || 0,
          totalItems: Number(data.totalItems) || data.items.length
        };
        updateNextMediaActions();
        var queueItems = data.items.filter(function (item) {
          return item && item.available && /^[A-Za-z0-9_-]{11}$/.test(String(item.videoId || ''));
        });
        queueItems.forEach(function (item) {
          if (item.watchUrl) playlistWatchUrls[item.videoId] = item.watchUrl;
        });
        var queueCurrentIndex = queueItems.findIndex(function (item) {
          return item.videoId === '' + videoId + '';
        });
        if (queueItems.length > 100) {
          var queueStart = queueCurrentIndex >= 0
            ? Math.max(0, Math.min(queueCurrentIndex - 50, queueItems.length - 100))
            : 0;
          queueItems = queueItems.slice(queueStart, queueStart + 100);
        }
        var replacement = {
          source: 'playlist',
          items: queueItems,
          currentIndex: queueItems.findIndex(function (item) { return item.videoId === '' + videoId + ''; }),
          updatedAt: Date.now()
        };
        if (replacement.currentIndex >= 0) {
          setPlaybackQueueState(replacement);
          syncPlaybackQueue('replace', { source: 'playlist', items: queueItems });
        }
      }

      // A server-resolved playlist has already populated both the queue and
      // its header metadata. Only fetch context in the browser when the
      // optional server lookup missed its startup budget.
      var playlistContextPromise = playlistQueueContext
        ? Promise.resolve(playlistQueueContext)
        : null;
      function loadPlaylistContext() {
        if (!requestedPlaylistId) return Promise.resolve(null);
        if (playlistContextPromise) return playlistContextPromise;
        var params = new URLSearchParams({
          v: '' + videoId + '',
          list: requestedPlaylistId,
          index: String(requestedPlaylistIndex || 0)
        });
        playlistContextPromise = fetch('/watch/playlist-context?' + params.toString())
          .then(function (response) {
            if (!response.ok) throw new Error('Playlist unavailable');
            return response.json();
          })
          .then(function (data) {
            renderPlaylistContext(data);
            return data;
          })
          .catch(function (err) {
            console.warn('[playlist-context]', err.message || err);
            return null;
          });
        return playlistContextPromise;
      }
      // Playlist navigation is document context, not player readiness state.
      // Start it independently so a slow or failed media provider cannot hide
      // the playlist or erase the viewer's requested position.
      if (requestedPlaylistId) setPlayerTimeout(loadPlaylistContext, 0);

      var supplementalLoadStarted = false;
      var supplementalLoadTimer = 0;
      var supplementalIdleCallback = 0;
      function startSupplementalPlayerData() {
        if (supplementalLoadStarted) return;
        supplementalLoadStarted = true;
        if (supplementalLoadTimer) {
          clearPlayerTimeout(supplementalLoadTimer);
          supplementalLoadTimer = 0;
        }
        function loadSupplementalData() {
          supplementalIdleCallback = 0;
          if (window._playerEngine !== engine) return;
          loadPlaylistContext();
          if (window._loadDetails) window._loadDetails();
        }
        if (window.requestIdleCallback) {
          supplementalIdleCallback = window.requestIdleCallback(
            loadSupplementalData,
            { timeout: 1000 }
          );
        } else {
          setPlayerTimeout(loadSupplementalData, 100);
        }
      }

      function scheduleSupplementalPlayerDataFallback() {
        if (supplementalLoadStarted || supplementalLoadTimer) return;
        supplementalLoadTimer = setPlayerTimeout(function () {
          supplementalLoadTimer = 0;
          startSupplementalPlayerData();
        }, 1500);
      }
      addPlayerCleanup(function () {
        if (supplementalIdleCallback && window.cancelIdleCallback) {
          window.cancelIdleCallback(supplementalIdleCallback);
        }
        supplementalIdleCallback = 0;
      });

      function isLivePlayback() {
        if (isServerLive || engine.isLive) return true;
        try { if (player.isLive && player.isLive()) return true; } catch {}
        return !isFinite(video.duration) && video.duration > 0;
      }

      function scheduleStartupPlaybackRetry() {
        if (startupPlaybackSettled || startupPlaybackRetryAttached) return;
        startupPlaybackRetryAttached = true;
        var retry = function () {
          video.removeEventListener('loadedmetadata', retry);
          video.removeEventListener('canplay', retry);
          video.removeEventListener('loadeddata', retry);
          video.removeEventListener('playing', retry);
          if (startupPlaybackRetryTimer) {
            clearPlayerTimeout(startupPlaybackRetryTimer);
            startupPlaybackRetryTimer = 0;
          }
          startupPlaybackRetryAttached = false;
          requestStartupPlayback('media-ready');
        };
        video.addEventListener('loadedmetadata', retry, { once: true });
        video.addEventListener('canplay', retry, { once: true });
        video.addEventListener('loadeddata', retry, { once: true });
        video.addEventListener('playing', retry, { once: true });
        // A play() request can be aborted after all readiness events have
        // already fired (for example while MSE finishes attaching). Do not
        // leave autoplay waiting for an event that will never fire.
        startupPlaybackRetryTimer = setPlayerTimeout(retry, 250);
        addPlayerCleanup(function () {
          video.removeEventListener('loadedmetadata', retry);
          video.removeEventListener('canplay', retry);
          video.removeEventListener('loadeddata', retry);
          video.removeEventListener('playing', retry);
          if (startupPlaybackRetryTimer) {
            clearPlayerTimeout(startupPlaybackRetryTimer);
            startupPlaybackRetryTimer = 0;
          }
        });
      }

      function requestStartupPlayback(reason) {
        if (startupPlaybackSettled || startupPlaybackRequestPending || !video.paused) return Promise.resolve();
        startupPlaybackRequestPending = true;
        try {
          var playPromise = video.play();
          return Promise.resolve(playPromise).then(function () {
            startupPlaybackRequestPending = false;
            if (!video.paused) startupPlaybackSettled = true;
            else scheduleStartupPlaybackRetry();
          }).catch(function (err) {
            startupPlaybackRequestPending = false;
            // AbortError means the media request changed while play() was
            // pending. It is transient, not an autoplay-policy rejection.
            var blocked = err && err.name === 'NotAllowedError';
            if (blocked) {
              // Respect browser policy and leave the selected video paused for
              // an explicit Play action. Never force a hidden policy mute.
              startupPlaybackSettled = true;
              return;
            }
            if (reason !== 'media-ready') scheduleStartupPlaybackRetry();
          });
        } catch {
          startupPlaybackRequestPending = false;
          scheduleStartupPlaybackRetry();
          return Promise.resolve();
        }
      }

      // --- Download button ---
      var dlBtn = document.getElementById('download-btn');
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
          if (dlStatusDeadline) clearPlayerTimeout(dlStatusDeadline);
          dlStatusDeadline = 0;
        }
        source.addEventListener('progress', function (event) {
          try {
            var data = JSON.parse(event.data);
            receivedStatus();
            updateDlButton('downloading', data.percent);
          } catch (e) {}
        });
        source.addEventListener('complete', function () { receivedStatus(); updateDlButton('complete', 100); });
        source.addEventListener('failed', function () { receivedStatus(); updateDlButton('error', 0); });
        source.addEventListener('none', function () { receivedStatus(); updateDlButton('idle', 0); });
        source.addEventListener('expired', function () { receivedStatus(); updateDlButton('error', 0); });
        source.onerror = function () {
          // Give EventSource a bounded reconnection window instead of either
          // failing on one transient disconnect or staying disabled forever.
          if (dlStatusDeadline) return;
          dlStatusDeadline = setPlayerTimeout(function () {
            dlStatusDeadline = 0;
            if (dlEventSource === source) updateDlButton('error', 0);
          }, 15000);
        };
      }

      startDlEvents();

      dlBtn.addEventListener('click', function () {
        dlBtn.disabled = true;
        dlStateSpan.textContent = 'Starting...';
        dlBtn.classList.add('downloading');
        var titleEl = document.querySelector('.player-title');
        var channelEl = document.querySelector('.player-channel');
        withPlayerRequestDeadline(function (signal) {
          return fetch('/api/stream/' + dlVideoId + '/cache?token=' + streamToken, {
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
          if (response.ok) startDlEvents();
          else updateDlButton('error', 0);
        }).catch(function () { updateDlButton('error', 0); });
      });

      // Startup has one owner: activateSuccessfulLoad() requests playback only
      // after the final load generation has a playable audio/video range.
      // Native autoplay can fire as soon as an audio buffer exists, which is
      // earlier than video readiness and can fire again across source retries.
      video.autoplay = false;
      video.removeAttribute('autoplay');
      video.playsInline = true;
      video.setAttribute('playsinline', '');

      // --- Media Session API (OS-level controls: lock screen, notification center, PiP) ---
      if ('mediaSession' in navigator) {
        if (typeof window.MediaMetadata === 'function') {
          try {
            navigator.mediaSession.metadata = new MediaMetadata({
              title: '' + (bootstrap.title || '') + '',
              artist: '' + (bootstrap.channelTitle || '') + '',
              artwork: [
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

      // Show spinner during rebuffering (debounced to avoid flash on quick seeks)
      var bufferTimer = 0;
      function clearBufferingIndicator(force) {
        clearTimeout(bufferTimer);
        bufferTimer = 0;
        if (force || !engine.isRecovering()) container.classList.remove('player-buffering');
      }
      video.addEventListener('waiting', function () {
        if (video.ended) return;
        if (engine.isRecovering()) {
          var buf = video.buffered;
          var ct = video.currentTime;
          var hasBuffer = false;
          for (var i = 0; i < buf.length; i++) {
            if (ct >= buf.start(i) && ct < buf.end(i) - 0.5) { hasBuffer = true; break; }
          }
          if (!hasBuffer) container.classList.add('player-buffering');
          return;
        }
        if (!bufferTimer) bufferTimer = setPlayerTimeout(function () { container.classList.add('player-buffering'); }, 300);
      });
      video.addEventListener('playing', function () {
        clearBufferingIndicator(false);
      });
      video.addEventListener('canplay', function () {
        clearBufferingIndicator(false);
      });
      video.addEventListener('seeked', function () {
        if (!video.paused) clearBufferingIndicator(false);
      });
      video.addEventListener('pause', function () { clearBufferingIndicator(true); });
      video.addEventListener('emptied', function () { clearBufferingIndicator(true); });
      video.addEventListener('ended', function () { clearBufferingIndicator(true); });

      // --- Chapter markers ---
      (function () {
        var chapters = [];
        var currentIdx = -1;
        var chapterIndicator = null;
        var chaptersList = null;

        function findChapter(time) {
          var lo = 0, hi = chapters.length - 1, result = -1;
          while (lo <= hi) {
            var mid = (lo + hi) >> 1;
            if (chapters[mid].start_time <= time) { result = mid; lo = mid + 1; }
            else { hi = mid - 1; }
          }
          return result;
        }

        function renderTicks() {
          if (!video.duration) return;
          buildSegments(chapters);
          renderSeekState();
        }

        function renderIndicator() {
          chapterIndicator = document.createElement('div');
          chapterIndicator.className = 'current-chapter';
          var chapterText = document.createElement('span');
          chapterText.className = 'current-chapter-text';
          chapterIndicator.appendChild(chapterText);
          var chapterCaret = document.createElement('span');
          chapterCaret.className = 'current-chapter-caret';
          chapterCaret.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6z" fill="#aaa"/></svg>';
          chapterIndicator.appendChild(chapterCaret);
          chapterIndicator.addEventListener('click', function () {
            var wasOpen = !chapterMenu.classList.contains('player-menu-hidden');
            if (wasOpen) closeAllMenus();
            else showPlayerMenu(chapterMenu);
          });
          controlsBar.insertBefore(chapterIndicator, timeDisplay.nextSibling);
        }

        // Chapter menu
        var chapterMenu = document.createElement('div');
        chapterMenu.className = 'player-chapter-menu player-menu-hidden';
        container.appendChild(chapterMenu);
        allMenus.push(chapterMenu);

        function renderChapterList() {
          chapterMenu.innerHTML = '';
          for (var i = 0; i < chapters.length; i++) {
            (function (idx) {
              var btn = document.createElement('button');
              btn.className = 'chapter-menu-item';
              btn.dataset.idx = idx;
              var timeSpan = document.createElement('span');
              timeSpan.className = 'chapter-menu-time';
              timeSpan.textContent = formatTime(chapters[idx].start_time);
              var titleSpan = document.createElement('span');
              titleSpan.className = 'chapter-menu-title';
              titleSpan.textContent = chapters[idx].title;
              btn.appendChild(timeSpan);
              btn.appendChild(titleSpan);
              btn.addEventListener('click', function () {
                playerSeekTo(chapters[idx].start_time);
                closeAllMenus();
              });
              chapterMenu.appendChild(btn);
            })(i);
          }
        }

        var _tsClickAttached = false;
        setPlayerGlobal('_linkifyDescriptionTimestamps', linkifyDescriptionTimestamps);
        function linkifyDescriptionTimestamps() {
          var pre = document.querySelector('.player-description pre');
          if (!pre || !pre.textContent.trim()) return;
          var tsRe = /(?:^|[\s(])(\d{1,2}:(?:\d{2}:)?\d{2})(?=[\s,.)!?\-]|$)/g;
          // Collect text nodes not inside <a> tags
          var textNodes = [];
          var walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
          var n;
          while ((n = walker.nextNode())) {
            if (n.parentNode.tagName !== 'A') textNodes.push(n);
          }
          for (var ti = 0; ti < textNodes.length; ti++) {
            var node = textNodes[ti];
            var text = node.textContent;
            tsRe.lastIndex = 0;
            var frag = document.createDocumentFragment();
            var lastIdx = 0;
            var m;
            while ((m = tsRe.exec(text)) !== null) {
              var ts = m[1];
              var idx = m.index + m[0].indexOf(ts);
              if (idx > lastIdx) frag.appendChild(document.createTextNode(text.slice(lastIdx, idx)));
              var parts = ts.split(':').map(Number);
              var sec = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
              var a = document.createElement('a');
              a.className = 'desc-timestamp';
              a.dataset.time = sec;
              a.textContent = ts;
              frag.appendChild(a);
              lastIdx = idx + ts.length;
            }
            if (lastIdx > 0) {
              if (lastIdx < text.length) frag.appendChild(document.createTextNode(text.slice(lastIdx)));
              node.parentNode.replaceChild(frag, node);
            }
          }
          if (!_tsClickAttached) {
            _tsClickAttached = true;
            pre.addEventListener('click', function (e) {
              var link = e.target.closest('.desc-timestamp');
              if (!link) return;
              e.preventDefault();
              playerSeekTo(parseFloat(link.dataset.time));
            });
          }
        }

        function updateCurrent() {
          var idx = findChapter(video.currentTime);
          if (idx === currentIdx) return;
          currentIdx = idx;
          if (chapterIndicator) {
            var textEl = chapterIndicator.querySelector('.current-chapter-text');
            if (textEl) textEl.textContent = idx >= 0 ? chapters[idx].title : '';
          }
          var prev = chapterMenu.querySelector('.chapter-menu-item.active');
          if (prev) prev.classList.remove('active');
          if (idx >= 0) {
            var el = chapterMenu.querySelector('.chapter-menu-item[data-idx="' + idx + '"]');
            if (el) el.classList.add('active');
          }
        }

        function escapeChapterText(s) {
          var d = document.createElement('div');
          d.textContent = s;
          return d.innerHTML;
        }

        setPlayerGlobal('_loadChapters', function () {
          fetch('/api/stream/' + videoId + '/chapters?token=' + streamToken)
            .then(function (r) { return r.ok ? r.json() : []; })
            .then(function (data) {
              if (!data || !data.length) return;
              chapters = data;
              setPlayerGlobal('_chapterList', data);
              renderTicks();
              renderIndicator();
              renderChapterList();
              linkifyDescriptionTimestamps();
              video.addEventListener('timeupdate', updateCurrent);
              updateCurrent();
            })
            .catch(function () {});
        });
      })();

      await new Promise(function (resolve) { setTimeout(resolve, 0); });
      if (engine.destroyed || window._playerEngine !== engine || !video.isConnected) return;

      // --- Subtitle loading ---
      setPlayerGlobal('_subtitleList', []);
      setPlayerGlobal('_captionCues', []);
      setPlayerGlobal('_captionsVisible', false);
      var captionCuePromises = {};
      var captionTrackLoadStates = {};
      function setCaptionTrackLoadState(track, state) {
        if (!track) return;
        track.loadState = state;
        if (track.id) captionTrackLoadStates[track.id] = state;
      }
      var captionPreferenceKey = 'player-captions-v1';
      function readCaptionPreference() {
        try {
          var parsed = JSON.parse(localStorage.getItem(captionPreferenceKey) || 'null');
          if (!parsed || typeof parsed !== 'object') return { enabled: false, language: '', label: '', id: '', autoGenerated: false };
          return {
            enabled: parsed.enabled === true,
            language: String(parsed.language || ''),
            label: String(parsed.label || ''),
            id: String(parsed.id || ''),
            autoGenerated: parsed.autoGenerated === true
          };
        } catch (e) {
          return { enabled: false, language: '', label: '', id: '', autoGenerated: false };
        }
      }
      var captionPreference = readCaptionPreference();
      function setCaptionPreference(enabled, track) {
        captionPreference = {
          enabled: !!enabled,
          language: track && track.language ? String(track.language) : captionPreference.language,
          label: track && track.label ? String(track.label) : captionPreference.label,
          id: track && track.id ? String(track.id) : captionPreference.id,
          autoGenerated: track ? track.autoGenerated === true : captionPreference.autoGenerated
        };
        try { localStorage.setItem(captionPreferenceKey, JSON.stringify(captionPreference)); } catch (e) {}
      }
      setPlayerGlobal('_setCaptionPreference', setCaptionPreference);
      var transcriptPanel = document.getElementById('player-transcript');
      var transcriptLanguage = document.getElementById('player-transcript-language');
      var transcriptLanguageLabel = document.querySelector('label[for="player-transcript-language"]');
      var transcriptCopy = document.getElementById('player-transcript-copy');
      var transcriptStatus = document.getElementById('player-transcript-status');
      var transcriptList = document.getElementById('player-transcript-list');
      var transcriptCues = [];
      var transcriptLoadSequence = 0;
      var activeTranscriptIndex = -1;
      var transcriptTracking = false;
      var transcriptCopyResetTimer = 0;

      function decodeCaptionText(text) {
        if (String(text || '').indexOf('&') === -1) return String(text || '');
        var el = document.createElement('textarea');
        el.innerHTML = String(text || '');
        return el.value;
      }

      function normalizeCaptionText(text) {
        var value = String(text || '').replace(/\r\n?/g, '\n');
        // Decode twice because upstream captions occasionally double-encode
        // entities (for example &amp;#39;). Encoded WebVTT markup is removed
        // after decoding instead of leaking into the visible caption.
        for (var pass = 0; pass < 2; pass++) {
          var decoded = decodeCaptionText(value);
          if (decoded === value) break;
          value = decoded;
        }
        value = value
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
          .replace(/<[^>]+>/g, '')
          .replace(/\u00a0/g, ' ')
          .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffd]/g, '')
          .replace(/[\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '')
          .replace(/[ \t]+/g, ' ')
          .replace(/ *\n */g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        return value;
      }

      function normalizeCaptionWord(text) {
        var raw = String(text || '');
        var leadingSpace = /^\s/.test(raw);
        var trailingSpace = /\s$/.test(raw);
        var value = normalizeCaptionText(raw);
        if (!value) return '';
        return (leadingSpace ? ' ' : '') + value + (trailingSpace ? ' ' : '');
      }

      function parseVTT(text) {
        var cues = [];
        var blocks = text.replace(/\r\n/g, '\n').split('\n\n');
        for (var i = 0; i < blocks.length; i++) {
          var lines = blocks[i].trim().split('\n');
          for (var j = 0; j < lines.length; j++) {
            var match = lines[j].match(/^(\d{2}:\d{2}[:\.][\d.]+)\s*-->\s*(\d{2}:\d{2}[:\.][\d.]+)/);
            if (match) {
              var raw = lines.slice(j + 1).join('\n').trim();
              if (!raw) break;
              var plainText = normalizeCaptionText(raw);
              if (!plainText) break;
              // Parse word-level <HH:MM:SS.mmm><c> tags from auto-captions
              var words = [];
              var cueStart = parseTimestamp(match[1]);
              var re = /<(\d{2}:\d{2}[:\.][\d.]+)><c>(.*?)<\/c>/g;
              var wm, firstTagIdx = -1;
              while ((wm = re.exec(raw)) !== null) {
                if (firstTagIdx < 0) firstTagIdx = wm.index;
                var wordText = normalizeCaptionWord(wm[2]);
                if (wordText) words.push({ time: parseTimestamp(wm[1]), text: wordText });
              }
              // Leading text before first <c> tag gets the cue start time
              if (words.length && firstTagIdx > 0) {
                var leading = normalizeCaptionText(raw.substring(0, firstTagIdx));
                if (leading) words.unshift({ time: cueStart, text: leading });
              }
              cues.push({
                start: cueStart,
                end: parseTimestamp(match[2]),
                text: plainText,
                words: words.length > 0 ? words : null
              });
              break;
            }
          }
        }
        return cues;
      }

      function parseTTML(text) {
        var cues = [];
        var doc = new DOMParser().parseFromString(text, 'application/xml');
        if (doc.querySelector('parsererror')) return cues;
        var nodes = doc.querySelectorAll('p');
        for (var i = 0; i < nodes.length; i++) {
          var p = nodes[i];
          var begin = parseTtmlTime(p.getAttribute('begin'));
          var endAttr = p.getAttribute('end');
          var durAttr = p.getAttribute('dur');
          var end = parseTtmlTime(endAttr);
          var dur = parseTtmlTime(durAttr);
          if (!isFinite(end) && isFinite(begin) && isFinite(dur)) end = begin + dur;
          var value = normalizeCaptionText(p.textContent || '');
          if (isFinite(begin) && isFinite(end) && end > begin && value) {
            cues.push({ start: begin, end: end, text: value, words: null });
          }
        }
        return cues;
      }

      function parseTimestamp(ts) {
        var parts = ts.replace('.', ':').split(':');
        if (parts.length === 3) parts.unshift('0');
        return (+parts[0]) * 3600 + (+parts[1]) * 60 + (+parts[2]) + (+parts[3]) / 1000;
      }

      function parseTtmlTime(value) {
        if (!value) return NaN;
        var text = String(value).trim();
        var clock = text.match(/^(\d+):(\d{2}):(\d{2})(?:[.,](\d+))?$/);
        if (clock) {
          return (+clock[1]) * 3600 + (+clock[2]) * 60 + (+clock[3]) + parseFloat('0.' + (clock[4] || '0'));
        }
        var offset = text.match(/^([\d.]+)(h|m|s|ms)$/);
        if (!offset) return NaN;
        var n = parseFloat(offset[1]);
        if (!isFinite(n)) return NaN;
        if (offset[2] === 'h') return n * 3600;
        if (offset[2] === 'm') return n * 60;
        if (offset[2] === 'ms') return n / 1000;
        return n;
      }

      function parseCaptionPayload(text, mimeType, url) {
        if (/ttml|xml/i.test(mimeType || url || '')) return parseTTML(text);
        return parseVTT(text);
      }

      function stampTextTrackUrl(url) {
        if (!url || url.indexOf('/api/stream/') === -1 || !streamToken) return url;
        var clean = url.replace(/[?&]token=[^&]*/g, '').replace(/[?&]$/, '');
        return clean + (clean.indexOf('?') === -1 ? '?' : '&') + 'token=' + streamToken;
      }

      function captionTrackUrl(track) {
        if (!track) return '';
        if (track.source === 'native-dash' || track.source === 'native-hls' || track.url) {
          return stampTextTrackUrl(track.url || '');
        }
        if (!track.language) return '';
        return '/api/stream/' + videoId + '/subtitles/'
          + encodeURIComponent(track.language) + '.vtt?token=' + streamToken;
      }

      function refreshedCaptionTrackUrl(url) {
        if (!url) return url;
        try {
          var parsed = new URL(url, window.location.href);
          parsed.searchParams.set('captionRefresh', String(Date.now()));
          if (parsed.origin === window.location.origin && /^\/api\/stream(?:\/|$)/.test(parsed.pathname)) {
            parsed.searchParams.set('refresh', '1');
          }
          return parsed.toString();
        } catch (e) {
          return url + (url.indexOf('?') === -1 ? '?' : '&') + 'captionRefresh=' + Date.now();
        }
      }

      function requestCaptionTrack(track, url, forceRefresh) {
        var requestUrl = forceRefresh ? refreshedCaptionTrackUrl(url) : url;
        return withPlayerRequestDeadline(function (signal) {
          return fetch(requestUrl, {
            cache: forceRefresh ? 'no-store' : 'default',
            signal: signal
          }).then(function (response) {
            if (!response.ok) throw new Error('Caption request failed (' + response.status + ')');
            return response.text();
          });
        }, 7000, 'Caption request timed out').then(function (payload) {
          var cues = payload ? parseCaptionPayload(payload, track.mimeType, url) : [];
          if (!cues.length) throw new Error('Caption track was empty');
          return cues;
        });
      }

      function loadCaptionTrackCues(track, options) {
        options = options || {};
        var url = captionTrackUrl(track);
        if (!url) return Promise.resolve([]);
        var key = String(track.id || track.language || url) + ':' + url;
        if (options.forceRefresh) delete captionCuePromises[key];
        if (captionCuePromises[key]) return captionCuePromises[key];
        captionCuePromises[key] = requestCaptionTrack(track, url, !!options.forceRefresh)
          .catch(function (error) {
            if (options.forceRefresh || error && error.name === 'AbortError') throw error;
            track.retryCount = (track.retryCount || 0) + 1;
            return requestCaptionTrack(track, url, true);
          })
          .catch(function (error) {
            delete captionCuePromises[key];
            throw error;
          });
        return captionCuePromises[key];
      }

      function nativeTextTracks() {
        try {
          if (engine && engine._provider && engine._provider.getTextTracks) {
            return engine._provider.getTextTracks().filter(function (track) {
              return track && track.url;
            });
          }
        } catch (e) {}
        return [];
      }

      var _lastCueKey = '';
      function renderCaptions() {
        if (!window._captionsVisible || !window._captionCues.length) {
          captionOverlay.textContent = '';
          _lastCueKey = '';
          return;
        }
        var t = video.currentTime;
        var activeCue = null;
        var visibleText = '';
        for (var i = 0; i < window._captionCues.length; i++) {
          var c = window._captionCues[i];
          if (t >= c.start && t < c.end) {
            activeCue = c;
            if (c.words) {
              var parts = [];
              for (var w = 0; w < c.words.length; w++) {
                if (t >= c.words[w].time) parts.push(c.words[w].text);
                else break;
              }
              visibleText = parts.join('');
            } else {
              visibleText = c.text;
            }
            break;
          }
        }
        if (!visibleText) {
          captionOverlay.textContent = '';
          _lastCueKey = '';
          return;
        }
        // New cue — replace span (triggers scroll-up animation)
        var cueKey = activeCue.start + ':' + activeCue.end;
        if (cueKey !== _lastCueKey) {
          _lastCueKey = cueKey;
          captionOverlay.innerHTML = '';
          var span = document.createElement('span');
          span.textContent = visibleText;
          captionOverlay.appendChild(span);
        } else {
          // Same cue — just update text (words appear in place)
          var span = captionOverlay.querySelector('span');
          if (!span) {
            span = document.createElement('span');
            captionOverlay.appendChild(span);
          }
          span.textContent = visibleText;
        }
      }

      var captionRaf;
      var _lastCaptionTime = -1;
      var liveCaptionRefreshPromise = null;
      var lastLiveCaptionRefreshAt = 0;
      var captionSelectionGeneration = 0;
      var captionRetryTimer = 0;
      var captionRetryDelays = [750, 2000, 5000];
      function clearCaptionRetry() {
        if (captionRetryTimer) clearPlayerTimeout(captionRetryTimer);
        captionRetryTimer = 0;
      }
      function scheduleCaptionRetry(track, generation, attempt) {
        clearCaptionRetry();
        if (!captionPreference.enabled || generation !== captionSelectionGeneration || attempt >= captionRetryDelays.length) return;
        setCaptionTrackLoadState(track, 'retrying');
        rebuildCaptionSubmenu();
        captionRetryTimer = setPlayerTimeout(function () {
          captionRetryTimer = 0;
          if (!captionPreference.enabled || generation !== captionSelectionGeneration) return;
          window._selectCaptionTrack(track, {
            generation: generation,
            recoveryAttempt: attempt + 1,
            forceRefresh: true
          });
        }, captionRetryDelays[attempt]);
      }
      function refreshLiveCaptionWindow() {
        if (document.hidden) return;
        if (liveCaptionRefreshPromise || !window._captionsVisible || !textController.activeTrackId) return;
        if (typeof isLivePlayback !== 'function' || !isLivePlayback()) return;
        if (Date.now() - lastLiveCaptionRefreshAt < 3000) return;
        var track = textController.getActiveTextTrack();
        if (!track) return;
        lastLiveCaptionRefreshAt = Date.now();
        liveCaptionRefreshPromise = loadCaptionTrackCues(track, { forceRefresh: true })
          .then(function (cues) {
            if (!cues.length || textController.activeTrackId !== track.id) return;
            window._captionCues = cues;
            setCaptionTrackLoadState(track, 'loaded');
            renderCaptions();
          })
          .catch(function () {})
          .finally(function () { liveCaptionRefreshPromise = null; });
      }
      function startCaptionLoop() {
        if (!window._captionsVisible) {
          captionRaf = null;
          return;
        }
        if (!window._captionCues || !window._captionCues.length) {
          refreshLiveCaptionWindow();
          captionRaf = requestAnimationFrame(startCaptionLoop);
          return;
        }
        var ct = video.currentTime;
        if (Math.abs(ct - _lastCaptionTime) > 0.05) {
          _lastCaptionTime = ct;
          renderCaptions();
        }
        var lastCue = window._captionCues[window._captionCues.length - 1];
        if (lastCue && ct >= lastCue.end - 1) refreshLiveCaptionWindow();
        captionRaf = requestAnimationFrame(startCaptionLoop);
      }
      function stopCaptionLoop() {
        if (captionRaf) { cancelAnimationFrame(captionRaf); captionRaf = null; }
        _lastCaptionTime = -1;
        captionOverlay.textContent = '';
      }

      var textController = {
        includesProviderTracks: true,
        ownsTextRendering: true,
        tracks: [],
        activeTrackId: '',
        visible: false,
        getTextTracks: function () {
          var activeId = this.activeTrackId;
          var out = this.tracks.map(function (track) {
            return {
              id: track.id,
              language: track.language,
              label: track.label,
              source: track.source || 'server',
              mimeType: track.mimeType || 'text/vtt',
              url: track.url || '',
              supported: track.supported !== false,
              loadState: captionTrackLoadStates[track.id] || track.loadState || 'idle',
              autoGenerated: Boolean(track.raw && track.raw.auto),
              active: activeId === track.id
            };
          });
          var seen = {};
          for (var s = 0; s < out.length; s++) {
            seen[(out[s].language || '') + ':' + (out[s].label || '')] = true;
            seen[out[s].id] = true;
          }
          var nativeTracks = nativeTextTracks();
          for (var n = 0; n < nativeTracks.length; n++) {
            var nativeTrack = nativeTracks[n];
            var key = (nativeTrack.language || '') + ':' + (nativeTrack.label || '');
            if (seen[nativeTrack.id] || seen[key]) continue;
            out.push({
              id: nativeTrack.id,
              language: nativeTrack.language || '',
              label: nativeTrack.label || nativeTrack.language || nativeTrack.id,
              source: nativeTrack.source || 'native-dash',
              mimeType: nativeTrack.mimeType || '',
              url: nativeTrack.url || '',
              supported: nativeTrack.supported !== false,
              loadState: captionTrackLoadStates[nativeTrack.id] || nativeTrack.loadState || 'idle',
              roles: nativeTrack.roles || [],
              accessibility: nativeTrack.accessibility || [],
              autoGenerated: nativeTrack.autoGenerated === true,
              active: activeId === nativeTrack.id
            });
          }
          return out;
        },
        getActiveTextTrack: function () {
          var tracks = this.getTextTracks();
          for (var i = 0; i < tracks.length; i++) {
            if (tracks[i].active) return tracks[i];
          }
          return null;
        },
        selectTextTrack: function (track) {
          var id = typeof track === 'string' ? track : track && track.id;
          var allTracks = this.getTextTracks();
          for (var i = 0; i < allTracks.length; i++) {
            if (allTracks[i].id === id || allTracks[i].language === id) return window._selectCaptionTrack(allTracks[i]);
          }
          return window._selectCaption(-1);
        },
        setTextTrackVisibility: function (visible) {
          this.visible = !!visible;
          window._captionsVisible = this.visible && !!window._captionCues.length;
          if (window._captionsVisible) startCaptionLoop();
          else stopCaptionLoop();
          if (window._ccUpdateVisual) window._ccUpdateVisual(this.visible);
          rebuildCaptionSubmenu();
          return Promise.resolve();
        }
      };
      if (engine.setTextController) engine.setTextController(textController);

      setPlayerGlobal('_selectCaptionTrack', function (track, options) {
        options = options || {};
        if (!track || track.supported === false) return Promise.resolve(false);
        var isNative = track.source === 'native-dash' || track.source === 'native-hls' || !!track.url;
        var url = captionTrackUrl(track);
        if (!url) return Promise.resolve(false);
        var generation = options.generation || ++captionSelectionGeneration;
        var recoveryAttempt = Number(options.recoveryAttempt) || 0;
        if (!options.generation) clearCaptionRetry();
        setCaptionPreference(true, track);
        setCaptionTrackLoadState(track, 'loading');
        rebuildCaptionSubmenu();
        return loadCaptionTrackCues(track, { forceRefresh: !!options.forceRefresh })
          .then(function (cues) {
            if (generation !== captionSelectionGeneration) return false;
            clearCaptionRetry();
            window._captionCues = cues;
            window._captionsVisible = true;
            textController.visible = true;
            textController.activeTrackId = track.id;
            window._activeCaptionIdx = textController.getTextTracks().findIndex(function (item) { return item.id === track.id; });
            setCaptionTrackLoadState(track, window._captionCues.length ? 'loaded' : 'empty');
            if (isNative && engine._provider) {
              if (engine._provider.syncTextTrackSelection) {
                engine._provider.syncTextTrackSelection(track, true);
              } else if (engine._provider.selectTextTrack) {
                engine._provider.selectTextTrack(track);
              }
            }
            if (window._ccUpdateVisual) window._ccUpdateVisual(true);
            startCaptionLoop();
            renderCaptions();
            rebuildCaptionSubmenu();
            player.emit('texttrackchanged', textController.getActiveTextTrack());
            return true;
          })
          .catch(function () {
            if (generation !== captionSelectionGeneration) return false;
            setCaptionTrackLoadState(track, 'error');
            window._captionCues = [];
            textController.activeTrackId = track.id;
            textController.visible = true;
            window._activeCaptionIdx = textController.getTextTracks().findIndex(function (item) { return item.id === track.id; });
            window._captionsVisible = false;
            stopCaptionLoop();
            scheduleCaptionRetry(track, generation, recoveryAttempt);
            if (window._ccUpdateVisual) window._ccUpdateVisual(true);
            rebuildCaptionSubmenu();
            player.emit('texttrackchanged', textController.getActiveTextTrack());
            return false;
          });
      });

      setPlayerGlobal('_selectCaption', function (idx) {
        var tracks = textController.getTextTracks();
        if (idx < 0 || idx >= tracks.length) {
          captionSelectionGeneration++;
          clearCaptionRetry();
          window._captionsVisible = false;
          window._captionCues = [];
          textController.activeTrackId = '';
          textController.visible = false;
          if (engine._provider) {
            if (engine._provider.syncTextTrackSelection) engine._provider.syncTextTrackSelection(null, false);
            else if (engine._provider.setTextTrackVisibility) engine._provider.setTextTrackVisibility(false);
          }
          stopCaptionLoop();
          window._activeCaptionIdx = -1;
          setCaptionPreference(false);
          rebuildCaptionSubmenu();
          player.emit('texttrackchanged', null);
          return Promise.resolve();
        }
        return window._selectCaptionTrack(tracks[idx]);
      });

      function onCaptionConnectivityRestored() {
        if (!captionPreference.enabled) return;
        var track = textController.getActiveTextTrack();
        if (!track) return;
        var state = captionTrackLoadStates[track.id] || track.loadState;
        if (state === 'loaded' || state === 'loading') return;
        window._selectCaptionTrack(track, { forceRefresh: true });
      }
      window.addEventListener('online', onCaptionConnectivityRestored);

      setPlayerGlobal('_activeCaptionIdx', -1);

      var captionRestorePromise = null;
      var captionPlayerLoaded = false;
      function restoreCaptionPreference() {
        if (!captionPlayerLoaded || !captionPreference.enabled || textController.visible) return Promise.resolve(false);
        if (captionRestorePromise) return captionRestorePromise;
        var tracks = textController.getTextTracks().filter(function (track) {
          return track && track.supported !== false && !!captionTrackUrl(track);
        });
        if (!tracks.length) return Promise.resolve(false);
        var languageMatches = captionPreference.language
          ? tracks.filter(function (track) { return track.language === captionPreference.language; }) : [];
        var track = languageMatches.find(function (item) {
          return item.autoGenerated === captionPreference.autoGenerated;
        }) || languageMatches[0]
          || tracks.find(function (item) { return captionPreference.label && item.label === captionPreference.label; })
          || tracks.find(function (item) { return captionPreference.id && item.id === captionPreference.id; })
          || tracks[0];
        captionRestorePromise = window._selectCaptionTrack(track)
          .then(function () { return textController.visible; })
          .finally(function () { captionRestorePromise = null; });
        return captionRestorePromise;
      }

      function rebuildCaptionSubmenu() {
        var children = captionMenu.querySelectorAll('button:not(.player-back-btn)');
        for (var i = 0; i < children.length; i++) children[i].remove();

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

        var langs = textController.getTextTracks();

        for (var j = 0; j < langs.length; j++) {
          (function (idx) {
            var btn = document.createElement('button');
            btn.disabled = langs[idx].supported === false;
            var span = document.createElement('span');
            var loadState = langs[idx].loadState || 'idle';
            var stateSuffix = loadState === 'loading' ? ' (loading…)'
              : loadState === 'retrying' ? ' (retrying…)'
                : loadState === 'error' ? ' (unavailable)' : '';
            span.textContent = (langs[idx].label || langs[idx].language) + stateSuffix;
            if (langs[idx].active) {
              span.classList.add('player-chosen-item');
              btn.appendChild(makeCheckmark());
            }
            btn.appendChild(span);
            btn.addEventListener('click', function () {
              player.selectTextTrack(langs[idx]);
              if (window._ccUpdateVisual) window._ccUpdateVisual(true);
            });
            captionMenu.appendChild(btn);
          })(j);
        }

        var offBtn = document.createElement('button');
        var offSpan = document.createElement('span');
        offSpan.textContent = 'Off';
        if (window._activeCaptionIdx === -1) {
          offSpan.classList.add('player-chosen-item');
          offBtn.appendChild(makeCheckmark());
        }
        offBtn.appendChild(offSpan);
        offBtn.addEventListener('click', function () {
          window._selectCaption(-1);
          if (window._ccUpdateVisual) window._ccUpdateVisual(false);
        });
        captionMenu.appendChild(offBtn);

        if (_captionOverflowStateSpan) {
          _captionOverflowStateSpan.textContent = window._activeCaptionIdx >= 0
            ? (langs[window._activeCaptionIdx].label || langs[window._activeCaptionIdx].language)
            : 'Off';
        }
      }

      function formatTranscriptTime(value) {
        var seconds = Math.max(0, Math.floor(Number(value) || 0));
        var hours = Math.floor(seconds / 3600);
        var minutes = Math.floor((seconds % 3600) / 60);
        var remainder = seconds % 60;
        return (hours ? hours + ':' + String(minutes).padStart(2, '0') : String(minutes))
          + ':' + String(remainder).padStart(2, '0');
      }

      function transcriptMetadataText(value) {
        return String(value || '').replace(/\s+/g, ' ').trim();
      }

      function selectedTranscriptTrack() {
        if (!transcriptLanguage) return null;
        return transcriptTracks().find(function (track) {
          return track.id === transcriptLanguage.value;
        }) || null;
      }

      function agentTranscriptSections(cues) {
        var sections = [];
        for (var i = 0; i < cues.length; i++) {
          var text = transcriptMetadataText(cues[i].text);
          if (!text) continue;
          var current = sections[sections.length - 1];
          var startsNewSection = !current
            || cues[i].start - current.start >= 30
            || cues[i].start - current.end > 8
            || current.text.length + text.length + 1 > 600;
          if (startsNewSection) {
            sections.push({ start: cues[i].start, end: cues[i].end, text: text });
          } else {
            current.text += ' ' + text;
            current.end = Math.max(current.end, cues[i].end);
          }
        }
        return sections;
      }

      // Markdown keeps provenance explicit and timestamps addressable while
      // avoiding caption-rendering markup and rolling auto-caption duplicates.
      // The result can be pasted directly into an LLM context or agent task.
      function buildAgentTranscript() {
        if (!transcriptCues.length) return '';
        var titleEl = document.querySelector('.player-title');
        var channelEl = document.querySelector('.player-channel');
        var title = transcriptMetadataText(titleEl && titleEl.textContent);
        var channel = transcriptMetadataText(channelEl && channelEl.textContent);
        var track = selectedTranscriptTrack();
        var languageLabel = transcriptMetadataText(track && (track.label || track.language));
        var languageCode = transcriptMetadataText(track && track.language);
        var language = languageLabel || languageCode || 'Unknown';
        if (languageCode && languageCode.toLowerCase() !== languageLabel.toLowerCase()) {
          language += ' (' + languageCode + ')';
        }
        var lines = ['# Video transcript', ''];
        if (title) lines.push('- Title: ' + title);
        if (channel) lines.push('- Channel: ' + channel);
        lines.push('- Video ID: ' + videoId + '');
        lines.push('- Source: https://www.youtube.com/watch?v=' + videoId + '');
        lines.push('- Language: ' + language);
        if (track && track.source === 'server') {
          lines.push('- Captions: ' + (track.autoGenerated ? 'Auto-generated' : 'Creator-provided'));
        }
        lines.push('', '## Transcript', '');
        var sections = agentTranscriptSections(transcriptCues);
        for (var i = 0; i < sections.length; i++) {
          lines.push('[' + formatTranscriptTime(sections[i].start) + '] ' + sections[i].text);
        }
        return lines.join('\n').trim() + '\n';
      }

      function fallbackCopyText(text) {
        return new Promise(function (resolve, reject) {
          var textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.setAttribute('readonly', '');
          textarea.style.position = 'fixed';
          textarea.style.opacity = '0';
          document.body.appendChild(textarea);
          textarea.select();
          try {
            if (!document.execCommand('copy')) throw new Error('Copy command unavailable');
            resolve();
          } catch (error) {
            reject(error);
          } finally {
            textarea.remove();
          }
        });
      }

      function writeTranscriptClipboard(text) {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(text).catch(function () {
            return fallbackCopyText(text);
          });
        }
        return fallbackCopyText(text);
      }

      function resetTranscriptCopyButton() {
        if (!transcriptCopy) return;
        transcriptCopy.textContent = 'Copy transcript';
        transcriptCopy.disabled = transcriptCues.length === 0;
      }

      function transcriptTokens(text, time) {
        var normalized = decodeCaptionText(String(text || '').replace(/<[^>]+>/g, ''))
          .replace(/\s+/g, ' ').trim();
        if (!normalized) return [];
        return normalized.split(' ').map(function (token) {
          return { text: token, key: token.toLowerCase(), time: time };
        });
      }

      function timedTranscriptTokens(cue) {
        var tokens = [];
        if (cue.words && cue.words.length) {
          for (var i = 0; i < cue.words.length; i++) {
            tokens = tokens.concat(transcriptTokens(cue.words[i].text, cue.words[i].time));
          }
        } else {
          tokens = transcriptTokens(cue.text, cue.start);
        }
        return tokens;
      }

      function transcriptOverlapLength(history, current) {
        var max = Math.min(history.length, current.length);
        for (var size = max; size > 0; size--) {
          var matches = true;
          for (var i = 0; i < size; i++) {
            if (history[history.length - size + i].key !== current[i].key) {
              matches = false;
              break;
            }
          }
          if (matches) return size;
        }
        return 0;
      }

      function normalizeTranscriptCues(cues) {
        var out = [];
        var history = [];
        var maxHistoryTokens = 200;
        for (var i = 0; i < cues.length; i++) {
          var cue = cues[i];
          if (!isFinite(cue.start) || !isFinite(cue.end) || cue.end <= cue.start) continue;
          var current = timedTranscriptTokens(cue);
          if (!current.length) continue;

          // Auto-generated VTT is a rolling caption display: every cue repeats
          // the previous line before appending newly spoken words. Treating
          // those presentation windows as transcript sections repeats text and
          // assigns it the timestamp of the later window. Build one monotonic
          // spoken-word timeline by removing the carried prefix first.
          var overlap = transcriptOverlapLength(history, current);
          if (!cue.words && overlap < 2 && overlap !== current.length) overlap = 0;
          var added = current.slice(overlap);
          if (!added.length) {
            if (out.length) out[out.length - 1].end = Math.max(out[out.length - 1].end, cue.end);
            continue;
          }

          var start = Number(added[0].time);
          if (!isFinite(start)) start = cue.start;
          start = Math.max(cue.start, Math.min(start, cue.end));
          var text = added.map(function (token) { return token.text; }).join(' ');
          var previous = out[out.length - 1];
          if (previous && start <= previous.start) {
            previous.text += ' ' + text;
            previous.end = Math.max(previous.end, cue.end);
          } else {
            out.push({ start: start, end: cue.end, text: text });
          }

          history = history.concat(added);
          if (history.length > maxHistoryTokens) history = history.slice(-maxHistoryTokens);
        }

        // Presentation cues may overlap, but transcript sections must not. Keep
        // real gaps while clipping a section at the next spoken section.
        for (var j = 0; j + 1 < out.length; j++) {
          out[j].end = Math.min(out[j].end, out[j + 1].start);
        }
        return out;
      }

      function renderTranscript(cues) {
        if (!transcriptList) return;
        transcriptList.innerHTML = '';
        var fragment = document.createDocumentFragment();
        for (var i = 0; i < cues.length; i++) {
          var button = document.createElement('button');
          button.type = 'button';
          button.className = 'player-transcript-cue';
          button.dataset.start = String(cues[i].start);
          button.dataset.end = String(cues[i].end);
          button.dataset.index = String(i);
          var time = document.createElement('span');
          time.className = 'player-transcript-time';
          time.textContent = formatTranscriptTime(cues[i].start);
          var text = document.createElement('span');
          text.className = 'player-transcript-text';
          text.textContent = cues[i].text;
          button.appendChild(time);
          button.appendChild(text);
          fragment.appendChild(button);
        }
        transcriptList.appendChild(fragment);
        activeTranscriptIndex = -1;
        updateActiveTranscriptCue();
      }

      function transcriptCueIndexAt(time) {
        var low = 0;
        var high = transcriptCues.length - 1;
        var candidate = -1;
        while (low <= high) {
          var middle = (low + high) >> 1;
          if (transcriptCues[middle].start <= time) {
            candidate = middle;
            low = middle + 1;
          } else {
            high = middle - 1;
          }
        }
        return candidate >= 0 && time < transcriptCues[candidate].end ? candidate : -1;
      }

      function updateActiveTranscriptCue() {
        if (!transcriptPanel || !transcriptPanel.open || !transcriptList) return;
        var nextIndex = transcriptCueIndexAt(video.currentTime);
        if (nextIndex === activeTranscriptIndex) return;
        if (activeTranscriptIndex >= 0 && transcriptList.children[activeTranscriptIndex]) {
          transcriptList.children[activeTranscriptIndex].classList.remove('active');
          transcriptList.children[activeTranscriptIndex].removeAttribute('aria-current');
        }
        activeTranscriptIndex = nextIndex;
        if (nextIndex >= 0 && transcriptList.children[nextIndex]) {
          transcriptList.children[nextIndex].classList.add('active');
          transcriptList.children[nextIndex].setAttribute('aria-current', 'true');
        }
      }

      function transcriptTracks() {
        return textController.getTextTracks().filter(function (track) {
          return track && track.supported !== false && !!captionTrackUrl(track);
        });
      }

      function refreshTranscriptLanguages() {
        if (!transcriptPanel || !transcriptLanguage) return [];
        var tracks = transcriptTracks();
        var selected = transcriptLanguage.value;
        transcriptLanguage.innerHTML = '';
        for (var i = 0; i < tracks.length; i++) {
          var option = document.createElement('option');
          option.value = tracks[i].id;
          option.textContent = tracks[i].label || tracks[i].language || ('Track ' + (i + 1));
          transcriptLanguage.appendChild(option);
        }
        transcriptPanel.hidden = tracks.length === 0;
        if (!tracks.length) return tracks;
        var selectedTrack = tracks.find(function (track) { return track.id === selected; });
        var activeTrack = textController.getActiveTextTrack();
        transcriptLanguage.value = selectedTrack ? selectedTrack.id
          : activeTrack && tracks.some(function (track) { return track.id === activeTrack.id; })
            ? activeTrack.id : tracks[0].id;
        transcriptLanguage.hidden = tracks.length < 2;
        if (transcriptLanguageLabel) transcriptLanguageLabel.hidden = tracks.length < 2;
        return tracks;
      }

      function loadTranscriptCuesWithRefresh(track, sequence) {
        return loadCaptionTrackCues(track).catch(function (originalError) {
          if (sequence !== transcriptLoadSequence || typeof window._loadSubtitles !== 'function') {
            throw originalError;
          }
          transcriptStatus.textContent = 'Refreshing transcript…';
          return window._loadSubtitles({ reload: true, forceRefresh: true }).then(function () {
            if (sequence !== transcriptLoadSequence) throw originalError;
            var refreshedTracks = refreshTranscriptLanguages();
            var refreshedTrack = refreshedTracks.find(function (item) {
              return item.id === track.id;
            }) || refreshedTracks.find(function (item) {
              return track.language && item.language === track.language;
            });
            if (!refreshedTrack) throw originalError;
            return loadCaptionTrackCues(refreshedTrack, { forceRefresh: true });
          });
        });
      }

      function loadTranscript() {
        if (!transcriptPanel || !transcriptLanguage || !transcriptList) return Promise.resolve([]);
        var tracks = refreshTranscriptLanguages();
        var track = tracks.find(function (item) { return item.id === transcriptLanguage.value; });
        if (!track) return Promise.resolve([]);
        var sequence = ++transcriptLoadSequence;
        if (transcriptCopyResetTimer) clearTimeout(transcriptCopyResetTimer);
        transcriptCopyResetTimer = 0;
        if (transcriptCopy) {
          transcriptCopy.textContent = 'Copy transcript';
          transcriptCopy.disabled = true;
        }
        transcriptPanel.setAttribute('aria-busy', 'true');
        transcriptStatus.textContent = 'Loading transcript…';
        return loadTranscriptCuesWithRefresh(track, sequence).then(function (cues) {
          if (sequence !== transcriptLoadSequence) return [];
          transcriptCues = normalizeTranscriptCues(cues);
          renderTranscript(transcriptCues);
          transcriptStatus.textContent = transcriptCues.length ? '' : 'Transcript unavailable.';
          resetTranscriptCopyButton();
          return transcriptCues;
        }).catch(function () {
          if (sequence !== transcriptLoadSequence) return [];
          transcriptCues = [];
          renderTranscript(transcriptCues);
          transcriptStatus.textContent = 'Transcript unavailable.';
          resetTranscriptCopyButton();
          return [];
        }).finally(function () {
          if (sequence === transcriptLoadSequence) transcriptPanel.removeAttribute('aria-busy');
        });
      }
      setPlayerGlobal('_loadTranscript', loadTranscript);

      function setTranscriptTracking(enabled) {
        if (transcriptTracking === enabled) return;
        transcriptTracking = enabled;
        if (enabled) {
          video.addEventListener('timeupdate', updateActiveTranscriptCue);
          video.addEventListener('seeked', updateActiveTranscriptCue);
          updateActiveTranscriptCue();
        } else {
          video.removeEventListener('timeupdate', updateActiveTranscriptCue);
          video.removeEventListener('seeked', updateActiveTranscriptCue);
        }
      }
      function onTranscriptToggle() {
        setTranscriptTracking(transcriptPanel.open);
        if (transcriptPanel.open) loadTranscript();
      }
      function onTranscriptLanguageChange() {
        loadTranscript();
      }
      function onTranscriptCopy() {
        var text = buildAgentTranscript();
        if (!text || !transcriptCopy) return;
        if (transcriptCopyResetTimer) clearTimeout(transcriptCopyResetTimer);
        transcriptCopy.disabled = true;
        transcriptCopy.textContent = 'Copying…';
        withPlayerRequestDeadline(function () {
          return writeTranscriptClipboard(text);
        }, 5000, 'Copying the transcript timed out').then(function () {
          transcriptCopy.textContent = 'Copied';
          transcriptCopyResetTimer = setPlayerTimeout(function () {
            transcriptCopyResetTimer = 0;
            resetTranscriptCopyButton();
          }, 2000);
        }).catch(function () {
          transcriptCopy.textContent = 'Copy failed';
          transcriptCopy.disabled = false;
          transcriptStatus.textContent = 'Unable to copy transcript.';
        });
      }
      function onTranscriptClick(event) {
        var cue = event.target.closest('.player-transcript-cue');
        if (!cue || !transcriptList.contains(cue)) return;
        var target = Number(cue.dataset.start);
        if (!isFinite(target)) return;
        playerSeekTo(target, { resumeEnded: true });
        video.play().catch(function () {});
      }
      if (transcriptPanel) transcriptPanel.addEventListener('toggle', onTranscriptToggle);
      if (transcriptLanguage) transcriptLanguage.addEventListener('change', onTranscriptLanguageChange);
      if (transcriptCopy) transcriptCopy.addEventListener('click', onTranscriptCopy);
      if (transcriptList) transcriptList.addEventListener('click', onTranscriptClick);
      addPlayerCleanup(function () {
        transcriptLoadSequence++;
        if (transcriptPanel) transcriptPanel.removeEventListener('toggle', onTranscriptToggle);
        if (transcriptLanguage) transcriptLanguage.removeEventListener('change', onTranscriptLanguageChange);
        if (transcriptCopy) transcriptCopy.removeEventListener('click', onTranscriptCopy);
        if (transcriptList) transcriptList.removeEventListener('click', onTranscriptClick);
        setTranscriptTracking(false);
        captionCuePromises = {};
        transcriptCues = [];
        if (transcriptCopyResetTimer) clearTimeout(transcriptCopyResetTimer);
        transcriptCopyResetTimer = 0;
        window._loadTranscript = null;
      });

      var _subtitleListPromise = null;
      function requestSubtitleList(forceRefresh) {
        var listUrl = '/api/stream/' + videoId + '/subtitles?token=' + streamToken
          + (forceRefresh ? '&refresh=1&captionListRefresh=' + Date.now() : '');
        return withPlayerRequestDeadline(function (signal) {
          return fetch(listUrl, {
            cache: forceRefresh ? 'no-store' : 'default',
            signal: signal
          }).then(function (response) {
            if (!response.ok) throw new Error('Subtitle listing unavailable');
            return response.json();
          });
        }, 15000, 'Subtitle listing timed out').then(function (langs) {
          if (!Array.isArray(langs)) throw new Error('Subtitle listing was malformed');
          return langs;
        });
      }
      setPlayerGlobal('_loadSubtitles', function (options) {
        options = options || {};
        if (options.reload || options.forceRefresh) _subtitleListPromise = null;
        if (_subtitleListPromise) return _subtitleListPromise;
        _subtitleListPromise = requestSubtitleList(!!options.forceRefresh)
          .catch(function () { return requestSubtitleList(true); })
          .then(function (langs) {
            window._subtitleList = langs;
            var mapped = langs.map(function (sub, idx) {
              return {
                id: sub.id || sub.lang || String(idx),
                language: sub.lang || '',
                label: sub.name || sub.lang || ('Track ' + (idx + 1)),
                source: 'server',
                mimeType: 'text/vtt',
                supported: true,
                raw: sub
              };
            });
            // A transient empty refresh must not erase already discovered
            // tracks or make the CC option disappear mid-playback.
            if (mapped.length || !textController.tracks.length) textController.tracks = mapped;
            rebuildCaptionSubmenu();
            updateCcVisual();
            refreshTranscriptLanguages();
            return restoreCaptionPreference().then(function () { return langs; });
          })
          .catch(function () {
            _subtitleListPromise = null;
            if (transcriptPanel && !transcriptTracks().length) transcriptPanel.hidden = true;
            return [];
          });
        return _subtitleListPromise;
      });

      // Resolve availability once during startup so an available-but-disabled
      // caption track uses the full-opacity outline before the first click.
      // This only lists tracks; caption content remains lazy until enabled.
      var releaseCaptionExtractionListener = null;
      window._loadSubtitles().then(function (langs) {
        if (langs.length || typeof _onExtractionDone !== 'function') return;
        releaseCaptionExtractionListener = _onExtractionDone(function () {
          window._loadSubtitles({ reload: true, forceRefresh: true });
        });
      });
      function onCaptionTracksChanged() {
        rebuildCaptionSubmenu();
        updateCcVisual();
        refreshTranscriptLanguages();
        restoreCaptionPreference();
      }
      function onCaptionPlayerLoaded() {
        captionPlayerLoaded = true;
        if (captionPreference.enabled && !textController.getTextTracks().length) {
          window._loadSubtitles({ forceRefresh: true });
        } else {
          restoreCaptionPreference();
        }
      }
      player.addEventListener('trackschanged', onCaptionTracksChanged);
      player.addEventListener('loaded', onCaptionPlayerLoaded);
      addPlayerCleanup(function () {
        player.removeEventListener('trackschanged', onCaptionTracksChanged);
        player.removeEventListener('loaded', onCaptionPlayerLoaded);
        if (releaseCaptionExtractionListener) releaseCaptionExtractionListener();
        window.removeEventListener('online', onCaptionConnectivityRestored);
        captionSelectionGeneration++;
        clearCaptionRetry();
        captionTrackLoadStates = {};
        window._captionsVisible = false;
        stopCaptionLoop();
        liveCaptionRefreshPromise = null;
      });


      // --- Load video ---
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
          statusWs = new WebSocket(wsUrl);
          statusWs.onmessage = function (e) {
            try { handleStatusMsg(JSON.parse(e.data)); } catch {}
          };
          statusWs.onerror = function () {
            // WebSocket failed -- fall back to SSE
            statusWs = null;
            if (statusStopped) return;
            statusFallbackStarted = true;
            startStatusSSE();
          };
          statusWs.onclose = function () {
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
        statusSource = new EventSource('/api/stream/' + videoId + '/status');
        statusSource.addEventListener('message', function (e) {
          try { handleStatusMsg(JSON.parse(e.data)); } catch {}
        });
        statusSource.addEventListener('done', function () {
          if (window._setLoadBarProgress) window._setLoadBarProgress(90);
          stopStatusEvents();
          _fireExtractionDone();
        });
        statusSource.addEventListener('error', function () {
          stopStatusEvents();
          _fireExtractionDone();
        });
      }
      function startStatusEvents() {
        if (statusSource || statusWs) return;
        statusStopped = false;
        statusFallbackStarted = false;
        setStreamVia('extracting...');
        armStatusTimeout();
        startStatusWs();
      }
      function stopStatusEvents() {
        statusStopped = true;
        if (statusTimeout) { clearPlayerTimeout(statusTimeout); statusTimeout = 0; }
        if (statusSource) { statusSource.close(); statusSource = null; }
        if (statusWs) { statusWs.close(); statusWs = null; }
      }
      setPlayerGlobal('_stopStatusEvents', stopStatusEvents);

      function isIncompletePlayerManifestBody(error, url) {
        if (!error || !/Unexpected end of JSON input|unexpected end of data|unterminated/i.test(error.message || '')) return false;
        try {
          var parsed = new URL(url, window.location.href);
          return parsed.origin === window.location.origin && /^\/api\/stream(?:\/|$)/.test(parsed.pathname);
        } catch (e) {
          return /^\/api\/stream(?:\/|$)/.test(String(url || ''));
        }
      }

      function fetchWithPlayerTimeout(url, timeoutMs, externalSignal, bodyRecoveryAttempt) {
        bodyRecoveryAttempt = bodyRecoveryAttempt || 0;
        var controller = new AbortController();
        var timedOut = false;
        var cleanedUp = false;
        function abortFromTransaction() { controller.abort(); }
        if (externalSignal) {
          if (externalSignal.aborted) controller.abort();
          else externalSignal.addEventListener('abort', abortFromTransaction, { once: true });
        }
        var timer = setPlayerTimeout(function () {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
        function cleanupAttempt() {
          if (cleanedUp) return;
          cleanedUp = true;
          clearTimeout(timer);
          if (externalSignal) externalSignal.removeEventListener('abort', abortFromTransaction);
        }
        return fetch(url, { signal: controller.signal }).then(function (resp) {
          var contentType = resp.headers.get('content-type') || '';
          if (!contentType.includes('json')) {
            // This request only probes the alternate JSON response. Release a
            // duplicate DASH body immediately instead of leaving it streaming.
            if (resp.body && resp.body.cancel) resp.body.cancel().catch(function () {});
            return { response: resp, data: null };
          }
          // Keep the deadline armed through body consumption. fetch() itself
          // resolves at headers and a stalled JSON body must not hold startup.
          return resp.text().then(function (body) {
            var data = JSON.parse(body);
            return { response: resp, data: data };
          });
        }).catch(function (err) {
          if (timedOut) {
            var timeoutErr = new Error('Manifest request timed out');
            timeoutErr.name = 'TimeoutError';
            throw timeoutErr;
          }
          if (
            bodyRecoveryAttempt < 2
            && isIncompletePlayerManifestBody(err, url)
            && engine
            && engine._enterServerDown
            && engine._waitForServerRecovery
          ) {
            cleanupAttempt();
            engine._enterServerDown('manifest-body-incomplete');
            return engine._waitForServerRecovery().then(function () {
              if (externalSignal && externalSignal.aborted) throw playerLoadAbortError();
              return fetchWithPlayerTimeout(url, timeoutMs, externalSignal, bodyRecoveryAttempt + 1);
            });
          }
          throw err;
        }).finally(function () {
          cleanupAttempt();
        });
      }

      function waitForPlayerLoadDelay(delayMs, transaction) {
        return new Promise(function (resolve, reject) {
          try { requireCurrentPlayerLoadTransaction(transaction); } catch (err) { reject(err); return; }
          var settled = false;
          var timer = setPlayerTimeout(function () { finish(); }, delayMs);
          function cleanup() {
            clearPlayerTimeout(timer);
            transaction.signal.removeEventListener('abort', abort);
          }
          function finish(err) {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) reject(err);
            else resolve();
          }
          function abort() { finish(playerLoadAbortError()); }
          transaction.signal.addEventListener('abort', abort, { once: true });
        });
      }

      function waitForExtractionCompletion(transaction) {
        return new Promise(function (resolve, reject) {
          try { requireCurrentPlayerLoadTransaction(transaction); } catch (err) { reject(err); return; }
          var settled = false;
          var removeExtractionListener = null;
          var timer = setPlayerTimeout(function () { finish(); }, 30000);
          function cleanup() {
            clearPlayerTimeout(timer);
            if (removeExtractionListener) removeExtractionListener();
            transaction.signal.removeEventListener('abort', abort);
          }
          function finish(err) {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) reject(err);
            else resolve();
          }
          function abort() { finish(playerLoadAbortError()); }
          transaction.signal.addEventListener('abort', abort, { once: true });
          removeExtractionListener = _onExtractionDone(function () { finish(); });
        });
      }

      function playbackSourceFromResponse(data) {
        data = data || {};
        if (data.source && data.source.url) return data.source;
        if (data.hls) {
          return {
            type: 'hls',
            url: data.hls,
            mimeType: 'application/x-mpegurl',
            via: data.via || 'yt-dlp'
          };
        }
        if (data.progressive) {
          return {
            type: 'progressive',
            url: data.progressive,
            mimeType: 'video/mp4',
            variants: data.progressiveFormats || [],
            via: data.via || 'yt-dlp'
          };
        }
        return null;
      }

      function loadPlaybackSource(source, startTime) {
        if (player.loadSource) return player.loadSource(source, startTime);
        // Rolling-deploy compatibility when the HTML and engine bundle are
        // briefly served from adjacent releases.
        return player.load(source.url, startTime, source.mimeType);
      }

      function playbackSourceVia(source) {
        var via = source.via || 'yt-dlp';
        return via.slice(-source.type.length - 1) === '/' + source.type
          ? via
          : via + '/' + source.type;
      }

      function isStartupTimeoutError(error) {
        return !!(error && /^startup-(?:load|buffer)-timeout$/.test(String(error.code || error.message || '')));
      }

      function activePlaybackSourceType(error) {
        var provider = String(error && (error.exhaustedSource || error.provider) || '');
        var mode = '';
        try {
          var stats = player.getStats ? player.getStats() : {};
          provider = provider || String(stats.provider || '');
          mode = String(stats.mode || '');
        } catch (e) {}
        if (/dash/i.test(provider) || mode === 'dash') return 'dash';
        if (/hls/i.test(provider) || mode === 'hls') return 'hls';
        if (/url|progressive/i.test(provider) || mode === 'progressive') return 'progressive';
        return '';
      }

      function sourceRecoveryDetail(error, phase, ticket) {
        var provider = ticket && ticket.selectedSource === 'hls' ? 'native-hls'
          : ticket && ticket.selectedSource === 'dash' ? 'native-dash'
            : ticket && ticket.selectedSource === 'progressive' ? 'native-url'
              : (error && error.provider) || engine._providerName || activePlaybackSourceType(error);
        return {
          error: error,
          reason: error && error.message || 'Native playback failed',
          phase: phase || error && error.phase || 'runtime',
          loadGeneration: engine._loadGeneration,
          provider: provider,
          failure: error && error.playbackFailure
        };
      }

      // Execute source commands chosen by the engine coordinator. Startup and
      // runtime use this same path, so failed sources and retry budgets cannot
      // diverge across the first playable frame.
      function executeSourceRecovery(detail, terminalError) {
        if (engine.destroyed || !video.isConnected || !container.contains(video)) return null;
        if (!engine.requestSourceRecovery || !engine.completeSourceRecovery || !engine.selectSourceRecovery) return null;
        var recoveryTicket = engine.requestSourceRecovery(detail);
        if (!recoveryTicket) return null;
        if (recoveryTicket.alreadyActive) return Promise.resolve({ alreadyActive: true });

        if (playbackSession) {
          if (recoveryTicket.avoidSource) {
            playbackSession.markSourceFailed(recoveryTicket.avoidSource,
              terminalError && terminalError.message || 'source-failed');
          }
          playbackSession.beginSource('alternate', {
            attempt: recoveryTicket.attempt,
            avoidedSources: recoveryTicket.avoidSources.slice()
          });
        }
        var resumeTime = isLivePlayback() ? undefined : Number(recoveryTicket.resumeTime);
        if (!(resumeTime > 0)) resumeTime = undefined;
        playerLoadStartTime = resumeTime;
        var fallbackUrl = manifestBaseUrl + '&refresh=1';
        var refreshCurrentSource = recoveryTicket.sourceRetryPolicy === 'refresh-current'
          && recoveryTicket.attempt === 1;
        if (!refreshCurrentSource) {
          fallbackUrl += '&avoid=' + encodeURIComponent(recoveryTicket.avoidSources.join(','));
        }
        var transaction = beginPlayerLoadTransaction();

        container.classList.remove('player-fallback');
        container.classList.add('player-buffering');
        setStreamVia('switching stream...');
        startStatusEvents();

        var recovery = fetchWithPlayerTimeout(fallbackUrl, 30000, transaction.signal).then(function (result) {
          requireCurrentPlayerLoadTransaction(transaction);
          var response = result.response;
          if ((response.headers.get('content-type') || '').includes('json')) {
            var data = result.data || {};
            var source = playbackSourceFromResponse(data);
            if (!source) {
              var noFallback = new Error(data.error || 'No alternate playback source is available');
              noFallback.serverError = true;
              throw noFallback;
            }
            engine.selectSourceRecovery(recoveryTicket, source.type);
            finalVia = playbackSourceVia(source);
            setStreamVia('buffering...');
            return loadPlaybackSource(source, playerLoadStartTime);
          }
          engine.selectSourceRecovery(recoveryTicket, 'dash');
          finalVia = response.headers.get('X-Stream-Via') || '';
          setStreamVia('buffering...');
          return player.load(fallbackUrl, playerLoadStartTime);
        }).then(function (value) {
          requireCurrentPlayerLoadTransaction(transaction);
          engine.completeSourceRecovery(recoveryTicket, true);
          handledPlayerFailureGeneration = -1;
          return value;
        });

        return boundPlayerLoadTransaction(recovery, transaction).catch(function (recoveryError) {
          engine.completeSourceRecovery(recoveryTicket, false, recoveryError);
          if (recoveryError !== transaction.timeoutError && isPlayerLoadAbort(recoveryError, transaction)) {
            throw playerLoadAbortError();
          }
          recoveryError = recoveryError || terminalError || new Error('Native playback recovery failed');
          if (recoveryError.loadGeneration == null) recoveryError.loadGeneration = engine._loadGeneration;
          var nextRecovery = executeSourceRecovery(
            sourceRecoveryDetail(recoveryError, detail && detail.phase || 'runtime', recoveryTicket),
            recoveryError
          );
          if (nextRecovery) return nextRecovery;
          throw recoveryError;
        });
      }

      function recoverStartupSource(error) {
        if (!isStartupTimeoutError(error)) return Promise.reject(error);
        if (playbackSession && playbackSession.terminal) return Promise.reject(error);
        var recovery = executeSourceRecovery(sourceRecoveryDetail(error, 'load'), error);
        return recovery || Promise.reject(error);
      }

      function loadVideo(retries, transaction) {
        retries = retries || 0;
        var rootTransaction = !transaction;
        transaction = transaction || beginPlayerLoadTransaction();
        if (rootTransaction && playbackSession) playbackSession.beginSource('dash');
        try { requireCurrentPlayerLoadTransaction(transaction); } catch (err) { return Promise.reject(err); }
        // Only use ?refresh=1 on the very first attempt -- retries reuse cached extraction
        var loadUrl = (retries === 0) ? manifestUrl : manifestBaseUrl;
        // If an inline MPD was embedded in the HTML, use it as a data URI to
        // skip the manifest fetch (BaseURLs are already fully qualified server-side)
        if (retries === 0 && window.__inlineMPD) {
          var inlineMpd = window.__inlineMPD;
          window.__inlineMPDConsumedAt = performance.now();
          window.__inlineMPD = null;
          loadUrl = 'data:application/dash+xml;base64,' + btoa(inlineMpd);
          // Inline MPD means extraction already completed — set via directly
          stopStatusEvents();
          _fireExtractionDone();
          if (bootstrap.inlineVia) finalVia = bootstrap.inlineVia;
          setStreamVia('buffering...');
        } else {
          startStatusEvents();
        }
        var loadPromise = player.load(loadUrl, playerLoadStartTime).then(function (value) {
          requireCurrentPlayerLoadTransaction(transaction);
          return value;
        }).catch(function (dashErr) {
          if (isPlayerLoadAbort(dashErr, transaction)) throw playerLoadAbortError();
          if (isStartupTimeoutError(dashErr)) throw dashErr;
          // Check if server returned HLS/progressive JSON (don't use ?refresh=1 here --
          // caches were just populated by the player.load above)
          return fetchWithPlayerTimeout(manifestBaseUrl, 15000, transaction.signal).then(function (result) {
            requireCurrentPlayerLoadTransaction(transaction);
            var resp = result.response;
            var ct = resp.headers.get('content-type') || '';
            if (ct.includes('json')) {
              return Promise.resolve(result.data).then(function (data) {
                requireCurrentPlayerLoadTransaction(transaction);
                var source = playbackSourceFromResponse(data);
                if (source) {
                  stopStatusEvents();
                  finalVia = playbackSourceVia(source);
                  setStreamVia('buffering...');
                  return loadPlaybackSource(source, playerLoadStartTime).then(function (value) {
                    requireCurrentPlayerLoadTransaction(transaction);
                    return value;
                  });
                }
                stopStatusEvents();
                var err = new Error(data.error || 'No suitable formats found');
                err.serverError = true;
                // Only mark as permanent for truly unavailable content (premieres, etc.)
                err.permanent = /live event|Premieres in|not currently live/i.test(data.error);
                if (data.scheduledStart) err.scheduledStart = data.scheduledStart;
                throw err;
              });
            }
            throw dashErr;
          });
        }).catch(function (err) {
          if (isPlayerLoadAbort(err, transaction)) throw playerLoadAbortError();
          if (err.permanent) throw err;
          if (isStartupTimeoutError(err)) throw err;
          // Only retry player load failures (not server extraction errors)
          if (retries < 2 && !err.serverError) {
            // If extraction is still in progress, wait for it to finish before retrying
            if (!_extractionDone) {
              return waitForExtractionCompletion(transaction)
                .then(function () { return loadVideo(retries + 1, transaction); });
            }
            return waitForPlayerLoadDelay(1000 * (retries + 1), transaction)
              .then(function () { return loadVideo(retries + 1, transaction); });
          }
          throw err;
        });
        return rootTransaction ? boundPlayerLoadTransaction(loadPromise, transaction) : loadPromise;
      }


      // Recovery cleanup for SPA navigation -- engine.destroy() handles full teardown

      // videoUnavailable is tracked by engine.videoUnavailable

      video.addEventListener('waiting', function () {
        if (engine.isRecovering()) return;
        var buf = video.buffered;
        var ranges = [];
        for (var i = 0; i < buf.length; i++) ranges.push(buf.start(i).toFixed(1) + '-' + buf.end(i).toFixed(1));
        console.log('[player] waiting at ' + video.currentTime.toFixed(1) + 's, buffered: [' + ranges.join(', ') + ']');
      });

      var expectedDuration = Number(bootstrap.duration) || 0;
      var autoplayAdvancePending = false;
      function requestAutoplayAdvance() {
        if (!autoplayNextEnabled || isLivePlayback() || autoplayAdvancePending) return;
        if (hasTodayFeedContext && !requestedPlaylistId) {
          advanceTodayFeed(true);
          return;
        }
        var target = nextPlaybackUrl();
        if (target) {
          advanceToPlaybackUrl(target);
          return;
        }

        // Normally these one-shot requests finished soon after playback began.
        // Very short videos can end first, so wait briefly for the same promises
        // instead of polling or issuing duplicate requests.
        var pending = [];
        if (requestedPlaylistId) pending.push(loadPlaylistContext());
        if (window._loadDetails) pending.push(window._loadDetails());
        if (!pending.length) return;
        autoplayAdvancePending = true;
        var deadline = new Promise(function (resolve) {
          setPlayerTimeout(resolve, 3000);
        });
        Promise.race([Promise.all(pending), deadline]).then(function () {
          autoplayAdvancePending = false;
          if (
            !autoplayNextEnabled
            || isLivePlayback()
            || window._playerEngine !== engine
            || !video.isConnected
            || !video.ended
          ) return;
          var readyTarget = nextPlaybackUrl();
          if (readyTarget) advanceToPlaybackUrl(readyTarget);
        });
      }
      video.addEventListener('ended', function () {
        var stats = safePlayerCall(function () { return player.getStats ? player.getStats() : null; }) || {};
        var providerFinalDuration = Number(stats.vodFinalDuration) || 0;
        var providerEndedCleanly = Number(stats.vodEndOfStreamCount) > 0
          && providerFinalDuration > 0
          && video.currentTime >= providerFinalDuration - 1;
        var realDur = providerEndedCleanly ? providerFinalDuration : (expectedDuration || video.duration);
        console.log('[player] ended at ' + video.currentTime.toFixed(1) + 's, video.duration=' + video.duration + ', expected=' + expectedDuration);
        if (!realDur || !isFinite(realDur)) {
          requestAutoplayAdvance();
          return;
        }
        if (video.currentTime < realDur - 5) {
          if (!engine.isRecovering()) engine.reportStall();
          return;
        }
        requestAutoplayAdvance();
      });

      // Stall watchdog
      var stallLastTime = -1;
      var stallLastCheck = 0;
      var stallTimer = null;
      function startStallWatch() {
        // Current native engines own startup and playback stall recovery so a
        // freeze before the first `playing` event is covered too. Retain this
        // timer only as a compatibility fallback for older cached engines.
        if (engine._internalStallWatch) return;
        if (stallTimer) return;
        stallTimer = setInterval(function () {
          if (video.paused || video.ended || engine.isRecovering()) {
            stallLastTime = -1;
            return;
          }
          var now = Date.now();
          var ct = video.currentTime;
          if (stallLastTime >= 0 && Math.abs(ct - stallLastTime) < 0.1 && now - stallLastCheck > 14000) {
            var buf = video.buffered;
            var ranges = [];
            for (var i = 0; i < buf.length; i++) ranges.push(buf.start(i).toFixed(1) + '-' + buf.end(i).toFixed(1));
            console.warn('[player] stall detected at ' + ct.toFixed(1) + 's, buffered: [' + ranges.join(', ') + '], readyState=' + video.readyState);
            stallLastTime = -1;
            engine.reportStall();
            return;
          } else if (Math.abs(ct - stallLastTime) >= 0.1) {
            stallLastTime = ct;
            stallLastCheck = now;
          }
        }, 3000);
      }
      video.addEventListener('playing', function () {
        currentPlaybackStarted = true;
        prepareCurrentQueueHead();
        startupPlaybackSettled = true;
        startupPlaybackRetryAttached = false;
        startStallWatch();
        startSupplementalPlayerData();
        if (window._stallTimer && window._stallTimer !== stallTimer) clearInterval(window._stallTimer);
        setPlayerGlobal('_stallTimer', stallTimer);
      });
      video.addEventListener('pause', function () { stallLastTime = -1; });

      video.addEventListener('error', function () {
        if (engine.isRecovering()) return;
        var e = video.error;
        if (e) console.error('[video element] code=' + e.code + ' message=' + e.message);
      });

      function onPlayerTerminalError(event) {
        var detail = event && event.detail ? event.detail : {};
        // Load-time terminal errors reject player.load() and are handled after
        // native alternate-format and extraction retries are exhausted.
        if (detail.phase === 'load') return;
        var err = detail.error || new Error(detail.reason || 'Native playback failed');
        if (detail.loadGeneration != null) err.loadGeneration = detail.loadGeneration;
        if (recoverRuntimeSource(detail, err)) return;
        handlePlayerFailure(err);
      }
      if (player.addEventListener) player.addEventListener('error', onPlayerTerminalError);
      addPlayerCleanup(function () {
        if (player.removeEventListener) player.removeEventListener('error', onPlayerTerminalError);
      });

      function recoverRuntimeSource(detail, terminalError) {
        var recovery = executeSourceRecovery(detail, terminalError);
        if (!recovery) return false;
        recovery.then(function (result) {
          if (result && result.alreadyActive) return;
          activateSuccessfulLoad({ reconnect: true });
        }).catch(handlePlayerFailure);
        return true;
      }

      var activatedLoadGeneration = -1;
      function activateSuccessfulLoad(options) {
        options = options || {};
        var successfulLoadGeneration = engine._loadGeneration;
        stopStatusEvents();
        // Clean retry param from URL after successful load
        if (retryCount > 0) {
          manifestUrl = manifestBaseUrl;
          var cleanUrl = new URL(window.location);
          cleanUrl.searchParams.delete('retry');
          history.replaceState({}, '', cleanUrl.toString());
        }
        var revealed = false;
        function reveal() {
          if (
            revealed
            || activatedLoadGeneration === successfulLoadGeneration
            || engine._state === 'error'
            || engine._loadGeneration !== successfulLoadGeneration
            || handledPlayerFailureGeneration === successfulLoadGeneration
            || !video.isConnected
            || !container.contains(video)
          ) return;
          revealed = true;
          activatedLoadGeneration = successfulLoadGeneration;
          if (playbackSession) playbackSession.markReady({
            loadGeneration: successfulLoadGeneration,
            provider: activePlaybackSourceType() || engine._providerName || ''
          });
          if (window._clearVisiblePlayerDeadline) window._clearVisiblePlayerDeadline();
          _playerReady = true;
          engine.videoUnavailable = false;
          container.classList.remove('player-fallback');
          container.classList.add('player-ready');
          if (finalVia) setStreamVia(finalVia);
          if (window._stopLoadTimer) window._stopLoadTimer();
          if (window._finishLoadingBar) window._finishLoadingBar();
          var idleCb = window.requestIdleCallback || function (fn) { setPlayerTimeout(fn, 100); };
          if (!isLivePlayback()) {
            idleCb(function () { if (window._loadChapters) window._loadChapters(); });
          }
          // Resume from ?t= param, saved watch position, or start
          var resumeTime = startupResumeTime;
          // Save watch position periodically
          if (window._watchTimeSaveTimer) clearInterval(window._watchTimeSaveTimer);
          var lastPersistedWatchPosition = resumeTime;
          var watchTimeRevision = Date.now() * 1024;
          var nextWatchTimeRevision = function () {
            watchTimeRevision = Math.max(watchTimeRevision + 1, Date.now() * 1024);
            return watchTimeRevision;
          };
          var _watchTimeSaveTimer = setPlayerGlobal('_watchTimeSaveTimer', setInterval(function () {
            if (video.paused || engine.isRecovering() || engine.isLive) return;
            var pos = video.currentTime;
            var dur = video.duration;
            if (pos > 0 && dur > 0 && Math.abs(pos - lastPersistedWatchPosition) >= 10) {
              lastPersistedWatchPosition = pos;
              fetch('/api/watch-time/' + videoId + '', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ position: pos, duration: dur, revision: nextWatchTimeRevision() })
              }).catch(function () {});
            }
          }, 30000));
          // pagehide preserves bfcache eligibility unlike beforeunload and also
          // covers ordinary full-document navigation.
          var saveWatchTimeOnExit = function () {
            if (!engine.isLive) {
              writeRefreshWatchCheckpoint(video.currentTime, video.duration);
            }
            if (video.currentTime > 0 && video.duration > 0 && !engine.isLive) {
              navigator.sendBeacon('/api/watch-time/' + videoId + '',
                new Blob([JSON.stringify({
                  position: video.currentTime,
                  duration: video.duration,
                  revision: nextWatchTimeRevision()
                })], { type: 'application/json' }));
            }
          };
          window.addEventListener('pagehide', saveWatchTimeOnExit);
          addPlayerCleanup(function () {
            window.removeEventListener('pagehide', saveWatchTimeOnExit);
            saveWatchTimeOnExit();
          });
          if (options.reconnect) {
            startupPlaybackSettled = false;
            startupPlaybackRequestPending = false;
            startupPlaybackRetryAttached = false;
          }
          requestStartupPlayback('reveal');
          scheduleSupplementalPlayerDataFallback();
          if (typeof options.onReveal === 'function') options.onReveal();
        }
        // player.load() now resolves only after the current generation has a
        // real playable startup range (or a native media-readiness event).
        reveal();
      }

      attachPromise.then(function () {
        // A queue successor already owns a playable MediaSource. Loading here
        // would discard precisely the buffer that made the handoff seamless.
        return adoptedPlaybackHandoff ? undefined : loadVideo();
      }).catch(function (error) {
        return recoverStartupSource(error);
      }).then(function () {
        activateSuccessfulLoad();
      }).catch(handlePlayerFailure);

      function replacePlayerWithError(message) {
        var errorDiv = document.createElement('div');
        errorDiv.className = 'player-error';
        errorDiv.textContent = String(message || 'Failed to load video');
        while (container.firstChild) container.removeChild(container.firstChild);
        container.appendChild(errorDiv);
        return errorDiv;
      }

      function handlePlayerFailure(err) {
        err = err || new Error('Native playback failed');
        if (err.name === 'AbortError' || engine.destroyed || !video.isConnected || !container.contains(video)) return;
        var failureGeneration = err.loadGeneration == null ? engine._loadGeneration : err.loadGeneration;
        if (failureGeneration !== engine._loadGeneration) return;
        if (handledPlayerFailureGeneration === failureGeneration) return;
        handledPlayerFailureGeneration = failureGeneration;
        if (engine._telemetry && isStartupTimeoutError(err)) {
          engine._telemetry.record('startup-load-timeout', {
            loadGeneration: failureGeneration,
            phase: playbackSession ? playbackSession.phase : 'page-load'
          });
        }
        var scheduledRecovery = !!(err.permanent && err.scheduledStart);
        if (playbackSession) {
          if (scheduledRecovery && playbackSession.pauseDeadline) {
            playbackSession.pauseDeadline('scheduled-wait', { scheduledStart: err.scheduledStart });
          } else {
            playbackSession.fail(err);
          }
        }
        if (window._clearVisiblePlayerDeadline) window._clearVisiblePlayerDeadline();
        startupPlaybackSettled = true;
        startupPlaybackRequestPending = false;
        startupPlaybackRetryAttached = false;
        if (startupPlaybackRetryTimer) {
          clearPlayerTimeout(startupPlaybackRetryTimer);
          startupPlaybackRetryTimer = 0;
        }
        console.error('Player load error:', err);
        stopStatusEvents();
        setStreamVia('');
        if (err.permanent) engine.videoUnavailable = true;
        if (window._stopLoadTimer) window._stopLoadTimer();
        if (window._finishLoadingBar) {
          window._finishLoadingBar();
        }
        _playerReady = false;
        container.classList.remove('player-ready');
        container.classList.remove('player-buffering');
        container.classList.add('player-fallback');
        // Upcoming live event / premiere — show poster with countdown
        if (err.permanent && err.scheduledStart) {
          var countdownEnd = new Date(err.scheduledStart).getTime();
          if (!isFinite(countdownEnd)) {
            replacePlayerWithError('Failed to load video: ' + (err.message || err));
            return;
          }
          var oldRecoverySurface = container.querySelector('.player-recovery-surface');
          if (oldRecoverySurface) oldRecoverySurface.remove();
          var recoverySurface = document.createElement('div');
          recoverySurface.className = 'player-recovery-surface';
          var posterImg = document.createElement('img');
          posterImg.className = 'player-recovery-poster';
          posterImg.src = '/api/stream/' + videoId + '/poster';
          recoverySurface.appendChild(posterImg);
          var overlay = document.createElement('div');
          overlay.className = 'player-recovery-overlay';
          var countdownLabel = document.createElement('div');
          countdownLabel.className = 'player-recovery-label';
          countdownLabel.textContent = 'Live in';
          overlay.appendChild(countdownLabel);
          var countdownEl = document.createElement('div');
          countdownEl.className = 'player-recovery-countdown';
          overlay.appendChild(countdownEl);
          recoverySurface.appendChild(overlay);
          container.appendChild(recoverySurface);
          function fmtCountdown(sec) {
            var h = Math.floor(sec / 3600);
            var m = Math.floor((sec % 3600) / 60);
            var s = sec % 60;
            if (h > 0) return h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
            return m + ':' + (s < 10 ? '0' : '') + s;
          }
          var connectAttempts = 0;
          var scheduledConnectSessionStarted = false;
          function tryConnect() {
            connectAttempts++;
            if (!scheduledConnectSessionStarted && playbackSession && playbackSession.resumeDeadline) {
              scheduledConnectSessionStarted = true;
              playbackSession.resumeDeadline(
                Math.max(1000, Number(window.__visiblePlayerTimeoutMs) || 95000),
                'scheduled-connect',
                { scheduledStart: err.scheduledStart }
              );
            }
            countdownLabel.textContent = 'Connecting...';
            countdownEl.textContent = '';
            // Force fresh extraction by using ?refresh=1
            manifestUrl = manifestBaseUrl + '&refresh=1';
            engine.videoUnavailable = false;
            if (window._resetLoadTimer) window._resetLoadTimer();
            if (window._startLoadTimer) window._startLoadTimer();
            if (window._startLoadBar) window._startLoadBar();
            withPlayerRequestDeadline(function (signal) {
              signal.addEventListener('abort', function () {
                if (activePlayerLoadTransaction && !activePlayerLoadTransaction.signal.aborted) {
                  activePlayerLoadTransaction.controller.abort();
                }
              }, { once: true });
              return loadVideo();
            }, 45000, 'Stream connection timed out').then(function () {
              activateSuccessfulLoad({
                reconnect: true,
                onReveal: function () {
                  if (recoverySurface.parentElement) recoverySurface.parentElement.removeChild(recoverySurface);
                }
              });
            }).catch(function (retryErr) {
              stopStatusEvents();
              if (window._stopLoadTimer) window._stopLoadTimer();
              if (window._finishLoadingBar) window._finishLoadingBar();
              container.classList.add('player-fallback');
              if (connectAttempts < 5) {
                // Stream not ready yet — wait and retry
                countdownLabel.textContent = 'Waiting for stream...';
                var retryDelay = Math.min(10, connectAttempts * 3);
                countdownEl.textContent = '';
                setPlayerTimeout(tryConnect, retryDelay * 1000);
              } else {
                // Give up — show error with manual retry
                countdownLabel.textContent = 'Stream not available yet';
                countdownEl.textContent = '';
                var manualBtn = document.createElement('button');
                manualBtn.textContent = 'Retry';
                manualBtn.className = 'player-recovery-retry';
                manualBtn.addEventListener('click', function () {
                  manualBtn.remove();
                  connectAttempts = 0;
                  tryConnect();
                });
                overlay.appendChild(manualBtn);
              }
            });
          }
          function tickCountdown() {
            var remaining = Math.max(0, Math.round((countdownEnd - Date.now()) / 1000));
            countdownEl.textContent = fmtCountdown(remaining);
            if (remaining <= 0) {
              tryConnect();
              return;
            }
            setPlayerTimeout(tickCountdown, 1000);
          }
          tickCountdown();
        } else if (err.permanent) {
          replacePlayerWithError('Failed to load video: ' + (err.message || err));
        } else if (retryCount === 0) {
          var retryDiv = replacePlayerWithError('Failed to load video: ' + (err.message || err));
          var retryBtn = document.createElement('button');
          retryBtn.textContent = 'Retry';
          retryBtn.style.cssText = 'margin-top:12px;padding:6px 18px;background:#333;color:#fff;border:1px solid #555;border-radius:4px;cursor:pointer';
          retryBtn.addEventListener('click', function () {
            retryBtn.disabled = true;
            retryBtn.textContent = 'Retrying...';
            var url = new URL(window.location);
            url.searchParams.set('retry', '1');
            window.location.href = url.toString();
          });
          retryDiv.appendChild(retryBtn);
        } else if (retryCount === 1) {
          // Second attempt: refresh cookies and retry automatically
          replacePlayerWithError('Refreshing cookies and retrying...');
          withPlayerRequestDeadline(function (signal) {
            return fetch('/api/cookies/refresh-auto', { method: 'POST', signal: signal });
          }, 15000, 'Cookie refresh timed out')
            .then(function () {
              var url = new URL(window.location);
              url.searchParams.set('retry', '2');
              window.location.href = url.toString();
            })
            .catch(function () {
              var url = new URL(window.location);
              url.searchParams.set('retry', '2');
              window.location.href = url.toString();
            });
        } else {
          replacePlayerWithError('Failed to load video: ' + (err.message || err));
        }
      }

      // --- Keyboard shortcuts ---
      function onKeydown(e) {
        var active = document.activeElement;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) return;
        if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
          && String(e.key || '').toLowerCase() === 'n') {
          if (advanceQueueHead()) e.preventDefault();
          return;
        }
        switch (e.key) {
          case ' ':
          case 'k':
            e.preventDefault();
            if (video.paused) { video.play(); showFlash(playSvg); }
            else { video.pause(); showFlash(pauseSvg); }
            break;
          case 'ArrowLeft':
          case 'j':
            e.preventDefault();
            playerSeekTo(Math.max(0, (engine.recovering ? engine.lastGoodTime : video.currentTime) - 5), { resumeEnded: true });
            break;
          case 'ArrowRight':
          case 'l':
            e.preventDefault();
            playerSeekTo(Math.min(video.duration || Infinity, (engine.recovering ? engine.lastGoodTime : video.currentTime) + 5));
            break;
          case 'ArrowUp':
            e.preventDefault();
            video.volume = Math.min(1, video.volume + 0.05);
            break;
          case 'ArrowDown':
            e.preventDefault();
            video.volume = Math.max(0, video.volume - 0.05);
            break;
          case 'f':
            if (document.fullscreenElement) document.exitFullscreen();
            else container.requestFullscreen();
            break;
          case 'm':
            video.muted = !video.muted;
            break;
          case 'c':
            // The button lazily loads the subtitle list on first use.
            ccBtn.click();
            break;
          case '>':
            e.preventDefault();
            safePlayerCall(function () {
              if (player.setPlaybackRate) player.setPlaybackRate((player.getPlaybackRate ? player.getPlaybackRate() : video.playbackRate) + 0.25);
              else {
                var nextRate = Math.min(2, video.playbackRate + 0.25);
                video.playbackRate = nextRate;
              }
            });
            break;
          case '<':
            e.preventDefault();
            safePlayerCall(function () {
              if (player.setPlaybackRate) player.setPlaybackRate((player.getPlaybackRate ? player.getPlaybackRate() : video.playbackRate) - 0.25);
              else {
                var previousRate = Math.max(0.25, video.playbackRate - 0.25);
                video.playbackRate = previousRate;
              }
            });
            break;
          case 'p':
            // Picture-in-Picture toggle
            if (document.pictureInPictureElement) {
              document.exitPictureInPicture().catch(function () {});
            } else if (video.requestPictureInPicture) {
              video.requestPictureInPicture().catch(function () {});
            }
            break;
          case '0': case '1': case '2': case '3': case '4':
          case '5': case '6': case '7': case '8': case '9':
            e.preventDefault();
            var pct = parseInt(e.key) / 10;
            var dur = video.duration || 0;
            if (dur && !isLive) {
              playerSeekTo(dur * pct);
            }
            break;
        }
      }
      // Clean up previous player's global listeners before adding new ones
      if (window._playerKeydown) {
        document.removeEventListener('keydown', window._playerKeydown);
      }
      if (window._stallTimer) {
        clearInterval(window._stallTimer);
        window._stallTimer = null;
      }
      document.addEventListener('keydown', onKeydown);
      setPlayerGlobal('_playerKeydown', onKeydown);
      // Cleanup function for SPA navigation / player reinit
      setPlayerGlobal('_cleanupPlayer', function () {
        document.removeEventListener('keydown', onKeydown);
        window.removeEventListener('resize', _invalidateSeekRects);
        document.removeEventListener('fullscreenchange', _invalidateSeekRects);
        if (window._stallTimer) { clearInterval(window._stallTimer); window._stallTimer = null; }
        if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
        if (bufferTimer) { clearPlayerTimeout(bufferTimer); bufferTimer = 0; }
        if (window._watchTimeSaveTimer) { clearInterval(window._watchTimeSaveTimer); window._watchTimeSaveTimer = null; }
        var detailsCleanup = playerRuntimeScope && playerRuntimeScope.resolve('detailsCleanup');
        if (typeof detailsCleanup === 'function') detailsCleanup();
        stopDlEvents();
        runPlayerCleanupTasks();
        stopCaptionLoop();
        stopStatusEvents();
        if (!engine.destroyed) engine.destroy();
        setPlayerGlobal('_playerEngine', null);
        window._playerSeekTo = null;
        window._player = null;
        window._playerKeydown = null;
      });
      if (playerRuntimeScope) {
        playerRuntimeScope.addCleanup(window._cleanupPlayer);
      }

    }
    var playerInitStarted = false;
    var playerEngineRetryAttempted = false;
    var playerEngineRetryTimer = 0;
    function showPlayerBootstrapError() {
      if (playerEngineRetryTimer) {
        clearTimeout(playerEngineRetryTimer);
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
      if (playerInitStarted) return;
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
      var retryScript = document.createElement('script');
      var nativePlayerUrl = String(bootstrap.nativePlayerUrl || '/native-player-engine.min.js');
      retryScript.src = nativePlayerUrl + (nativePlayerUrl.indexOf('?') === -1 ? '?' : '&') + 'retry=1';
      playerEngineRetryTimer = setPageTimeout(function () {
        playerEngineRetryTimer = 0;
        retryScript.remove();
        showPlayerBootstrapError();
      }, Math.max(1000, Number(window.__playerBundleRetryTimeoutMs) || 10000));
      retryScript.onload = function () {
        if (playerEngineRetryTimer) clearTimeout(playerEngineRetryTimer);
        playerEngineRetryTimer = 0;
        tryInitPlayer();
      };
      retryScript.onerror = showPlayerBootstrapError;
      document.head.appendChild(retryScript);
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', tryInitPlayer);
    } else {
      tryInitPlayer();
    }

    // Split optional details/enrichment initialization into its own task. On
    // low-end devices this prevents the deferred player bundle and metadata
    // helpers from becoming one large startup task, while the bounded idle
    // request below still guarantees cold-load metadata.
    setPageTimeout(function initializePlayerDetailsFeature() {
    if (playerRuntimeScope && !playerRuntimeScope.isCurrent()) return;
    // Lazy-load full video details
    function applyDetails(d) {
          if (Object.prototype.hasOwnProperty.call(d, 'autoplayNext') && window._setRecommendedNextVideo) {
            window._setRecommendedNextVideo(d.autoplayNext);
          }
          var statsEl = document.getElementById('player-stats');
          var dateEl = document.getElementById('player-date');
          var viewEl = document.getElementById('player-views');
          var likesEl = document.getElementById('player-likes');
          var descEl = document.getElementById('player-desc-text');
          var titleEl = document.querySelector('.player-title');
          var channelEl = document.querySelector('.player-channel');
          if (d.title) setResolvedPlayerTitle(d.title);
          if (channelEl && d.channelTitle) channelEl.textContent = d.channelTitle;
          if ('mediaSession' in navigator && typeof window.MediaMetadata === 'function' && (d.title || d.channelTitle)) {
            try {
              navigator.mediaSession.metadata = new MediaMetadata({
                title: d.title && d.title !== '' + videoId + '' ? d.title : titleEl && titleEl.textContent || '',
                artist: d.channelTitle || channelEl && channelEl.textContent || '',
                artwork: [
                  { src: '/api/stream/' + videoId + '/poster', sizes: '1280x720', type: 'image/jpeg' },
                  { src: '/api/stream/' + videoId + '/thumb', sizes: '320x180', type: 'image/jpeg' }
                ]
              });
            } catch (e) {}
          }

          // Each optional stat owns its DOM node. A response containing only a
          // publication date must not depend on views/likes, and a partial live
          // snapshot must not erase fields that are already authoritative.
          function ensureStatElement(id, className, before) {
            var el = document.getElementById(id);
            if (el || !statsEl) return el;
            el = document.createElement('span');
            el.id = id;
            el.className = 'stat-item ' + className;
            statsEl.insertBefore(el, before && before.parentNode === statsEl ? before : null);
            return el;
          }
          function setStatContents(el, icon, label) {
            if (!el) return;
            el.innerHTML = icon;
            el.appendChild(document.createTextNode(' ' + label));
          }
          function formatStatCount(value) {
            if (value == null) return '';
            if (typeof value === 'number' && (!Number.isFinite(value) || value < 0 || Math.floor(value) !== value)) return '';
            var text = String(value).trim();
            if (!text || /^(?:nan|[+-]?infinity|null|undefined)$/i.test(text)) return '';
            var digits = text.replace(/,/g, '');
            if (!/^\d+$/.test(digits)) return text;
            digits = digits.replace(/^0+(?=\d)/, '');
            return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
          }
          var viewIcon = '<svg class="stat-icon" viewBox="0 0 24 24" width="16" height="16"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>';
          var liveViewIcon = '<svg class="stat-icon" viewBox="0 0 24 24" width="16" height="16"><path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z" fill="currentColor"/></svg>';
          var likeIcon = '<svg class="stat-icon" viewBox="0 0 24 24" width="16" height="16"><path d="M1 21h4V9H1v12zm22-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
          var incomingViewCount = d.viewCount != null ? formatStatCount(d.viewCount) : '';
          if (statsEl && incomingViewCount) {
            viewEl = viewEl || ensureStatElement('player-views', 'player-views', likesEl || dateEl);
            viewEl.dataset.viewCount = String(d.viewCount);
          } else if (viewEl && d.viewCountKind === 'concurrent' && d.viewCount == null) {
            viewEl.remove();
            viewEl = null;
          }
          var detailsLiveStatus = d.liveStatus || (viewEl && viewEl.dataset.liveStatus)
            || (window.__playerBootstrap && window.__playerBootstrap.liveStatus) || 'not_live';
          var renderedViewCount = viewEl ? formatStatCount(viewEl.dataset.viewCount) : '';
          if (viewEl && renderedViewCount) {
            var isLive = detailsLiveStatus === 'is_live';
            viewEl.dataset.liveStatus = detailsLiveStatus;
            setStatContents(viewEl, isLive ? liveViewIcon : viewIcon,
              renderedViewCount + (isLive ? ' watching' : ''));
          }
          var incomingLikeCount = d.likeCount != null ? formatStatCount(d.likeCount) : '';
          if (statsEl && incomingLikeCount) {
            likesEl = likesEl || ensureStatElement('player-likes', 'player-likes', dateEl);
            likesEl.dataset.likeCount = String(d.likeCount);
            setStatContents(likesEl, likeIcon, incomingLikeCount);
          }
          // Use details publishedAt if available, otherwise preserve the
          // server-rendered value and refresh its live/VOD prefix independently.
          var pubDate = d.publishedAt || (dateEl && dateEl.dataset.published ? dateEl.dataset.published : '');
          if (statsEl && pubDate) {
            dateEl = dateEl || ensureStatElement('player-date', 'player-date', null);
            dateEl.dataset.published = pubDate;
            var datePrefix = detailsLiveStatus === 'is_live' ? 'Started '
              : detailsLiveStatus === 'was_live' ? 'Streamed '
              : detailsLiveStatus === 'post_live' ? 'Premiered ' : '';
            dateEl.dataset.datePrefix = datePrefix;
            dateEl.textContent = datePrefix + timeAgo(pubDate);
          }

          // Live metadata arrives on the shared event stream.
          if (d.liveStatus === 'is_live' || d.liveStatus === 'is_upcoming' || d.detailsComplete === false) {
            var cs = document.querySelector('.comments-section');
            if (cs) {
              var commentsWereHidden = cs.hidden;
              cs.hidden = d.liveStatus === 'is_live';
              if (commentsWereHidden && !cs.hidden && typeof initComments === 'function') initComments();
            }
            detailsShouldRefresh = true;
            startDetailsRefresh();
          } else {
            detailsShouldRefresh = false;
            stopDetailsRefresh();
          }

          // Live broadcasts show current chat; completed broadcasts and
          // premieres use timestamp-synchronized chat replay.
          var chatSection = document.getElementById('player-live-chat');
          var mediaRow = document.getElementById('player-media-row');
          if (chatSection) {
            var showChat = detailsLiveStatus === 'is_live'
              || detailsLiveStatus === 'was_live'
              || detailsLiveStatus === 'post_live';
            var nextChatMode = detailsLiveStatus === 'is_live' ? 'live' : 'replay';
            var chatModeChanged = chatSection.dataset.mode !== nextChatMode;
            if ((!showChat || chatModeChanged) && window._cleanupLiveChat) {
              window._cleanupLiveChat();
              window._cleanupLiveChat = null;
            }
            chatSection.dataset.mode = nextChatMode;
            chatSection.hidden = !showChat;
            if (mediaRow) mediaRow.classList.toggle('chat-visible', showChat);
            if (showChat && typeof initLiveChat === 'function') initLiveChat();
          }

          // Description
          if (d.description && descEl && descEl.textContent !== d.description) {
            delete descEl.dataset.linkified;
            descEl.textContent = d.description;
            linkifyDescription();
            if (window._linkifyDescriptionTimestamps) window._linkifyDescriptionTimestamps();
          }

          // @handle links
          if (d.descriptionLinks && d.descriptionLinks.length && descEl) {
            var walker = document.createTreeWalker(descEl, NodeFilter.SHOW_TEXT);
            var node;
            while ((node = walker.nextNode())) {
              for (var li = 0; li < d.descriptionLinks.length; li++) {
                var link = d.descriptionLinks[li];
                var idx = node.textContent.indexOf(link.text);
                if (idx === -1) continue;
                var before = node.textContent.slice(0, idx);
                var after = node.textContent.slice(idx + link.text.length);
                var a = document.createElement('a');
                a.href = link.channelHandle ? '/' + link.channelHandle : '/channel/' + link.channelId;
                a.textContent = link.text;
                var parent = node.parentNode;
                if (before) parent.insertBefore(document.createTextNode(before), node);
                parent.insertBefore(a, node);
                node.textContent = after;
                d.descriptionLinks.splice(li, 1);
                break;
              }
            }
          }

          // Channel link + avatar
          if (d.channelId) {
            var chEl = document.querySelector('.player-channel');
            var channelHref = d.channelHandle ? '/' + d.channelHandle : '/channel/' + d.channelId;
            if (chEl) {
              var row = chEl.closest('.player-channel-row');
              var channelLink = chEl.closest('a');
              if (channelLink) {
                channelLink.href = channelHref;
              } else {
                channelLink = document.createElement('a');
                channelLink.href = channelHref;
                channelLink.className = 'player-channel';
                channelLink.textContent = chEl.textContent;
                chEl.replaceWith(channelLink);
              }
              if (row) {
                var avatar = row.querySelector('.player-channel-avatar');
                if (!avatar) {
                  avatar = document.createElement('img');
                  avatar.alt = '';
                  avatar.className = 'player-channel-avatar';
                  avatar.loading = 'lazy';
                  avatar.width = 36;
                  avatar.height = 36;
                  row.insertBefore(avatar, row.firstChild);
                }
                var avatarSrc = '/channel/' + d.channelId + '/avatar';
                if (avatar.getAttribute('src') !== avatarSrc) avatar.src = avatarSrc;
              }
            }
          }
            if (d.subscriberCount != null) {
              var subsEl = document.getElementById('player-subs');
              var label = formatStatCount(d.subscriberCount);
              if (subsEl && label) {
                subsEl.dataset.subscriberCount = String(d.subscriberCount);
                subsEl.textContent = label + ' subscribers';
              }
            }
    }
    var detailsLoadPromise = null;
    function fetchPlayerDetails(attempt) {
      return fetch('/watch/details?v=' + videoId + '')
        .then(function(r) {
          if (!r.ok) {
            var error = new Error('Details unavailable');
            error.status = r.status;
            throw error;
          }
          return r.json();
        })
        .catch(function(err) {
          var status = Number(err && err.status) || 0;
          var transient = status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
          if (transient && attempt < 3) {
            return new Promise(function(resolve) {
              setPageTimeout(resolve, attempt * 500);
            }).then(function() { return fetchPlayerDetails(attempt + 1); });
          }
          throw err;
        });
    }
    setPlayerGlobal('_loadDetails', function() {
      if (detailsLoadPromise) return detailsLoadPromise;
      // Subscribe before the request so extraction or enrichment completing
      // during the REST response cannot be missed. This stream is demand-bound
      // to the visible watch page and closes after complete VOD details.
      detailsShouldRefresh = true;
      startDetailsRefresh();
      detailsLoadPromise = fetchPlayerDetails(1)
        .then(function(d) {
          applyDetails(d);
          return d;
        })
        .catch(function(err) {
          detailsLoadPromise = null;
          console.warn('[details] fetch failed:', err.message || err);
          return null;
        });
      return detailsLoadPromise;
    });
    // Initial details load is scheduled by the player after first playback (or
    // a bounded no-play fallback), keeping optional metadata off the startup
    // critical path. Live streams receive later snapshots through one SSE.
    setPlayerGlobal('_detailsSource', null);
    var detailsShouldRefresh = false;
    function stopDetailsRefresh() {
      if (!window._detailsSource) return;
      window._detailsSource.close();
      window._detailsSource = null;
    }
    if (playerRuntimeScope) {
      playerRuntimeScope.provide('detailsCleanup', stopDetailsRefresh);
      playerRuntimeScope.addCleanup(function () {
        stopDetailsRefresh();
        if (window._detailsVisibilityHandler) {
          document.removeEventListener('visibilitychange', window._detailsVisibilityHandler);
        }
      });
    }
    function startDetailsRefresh() {
      if (window._detailsSource || !window.EventSource || document.hidden || !detailsShouldRefresh) return;
      var source = new EventSource('/api/events/video-details/' + videoId + '');
      window._detailsSource = source;
      source.addEventListener('details', function(event) {
        try { applyDetails(JSON.parse(event.data)); } catch (e) {}
      });
      source.addEventListener('expired', function() {
        stopDetailsRefresh();
        startDetailsRefresh();
      });
      source.addEventListener('failed', function() {
        detailsShouldRefresh = false;
        stopDetailsRefresh();
      });
      source.onerror = function() {
        // EventSource owns bounded transport reconnection. Hidden pages release
        // the server watcher immediately instead of reconnecting in background.
        if (document.hidden) stopDetailsRefresh();
      };
    }
    if (window._detailsVisibilityHandler) {
      document.removeEventListener('visibilitychange', window._detailsVisibilityHandler);
    }
    setPlayerGlobal('_detailsVisibilityHandler', function() {
      if (document.hidden) stopDetailsRefresh();
      else {
        startDetailsRefresh();
        if (!detailsLoadPromise) window._loadDetails();
      }
    });
    document.addEventListener('visibilitychange', window._detailsVisibilityHandler);
    // Metadata must not depend on successful media startup. A slow manifest,
    // buffering live stream, or terminal playback error should never leave the
    // title metrics blank. Idle scheduling keeps this off the document's
    // critical render path while the timeout guarantees bounded progress.
    function loadInitialPlayerDetails() {
      if (!document.hidden) window._loadDetails();
    }
    if (playerRuntimeScope && window.requestIdleCallback) {
      playerRuntimeScope.idle(loadInitialPlayerDetails, { timeout: 1000 });
    } else {
      setPageTimeout(loadInitialPlayerDetails, 250);
    }
    }, 0);

  setPlayerGlobal('__playerPageRuntimeLoaded', true);
  setPlayerGlobal('__playerPageRuntimeLoading', false);
  if (window._clearVisiblePlayerDeadline) window._clearVisiblePlayerDeadline();
})();
