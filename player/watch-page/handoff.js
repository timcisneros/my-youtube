import { playbackSourceFromResponse } from './playback-source.js';

export function adoptPlaybackHandoff(bootstrap, videoId, initialVideo) {
  var adoptedPlaybackHandoff = window.__preparedPlaybackHandoff;
  if (!adoptedPlaybackHandoff
    || !adoptedPlaybackHandoff.ready
    || adoptedPlaybackHandoff.videoId !== videoId
    || !adoptedPlaybackHandoff.video
    || !adoptedPlaybackHandoff.engine
    || adoptedPlaybackHandoff.engine.destroyed) {
    adoptedPlaybackHandoff = null;
  }
  if (adoptedPlaybackHandoff && initialVideo !== adoptedPlaybackHandoff.video) {
    initialVideo.replaceWith(adoptedPlaybackHandoff.video);
  }
  if (adoptedPlaybackHandoff) {
    adoptedPlaybackHandoff.adopted = true;
    adoptedPlaybackHandoff.adopting = false;
    if (adoptedPlaybackHandoff.isLive) bootstrap.liveStatus = 'is_live';
    adoptedPlaybackHandoff.video.id = 'player';
    adoptedPlaybackHandoff.video.className = 'player-video';
    adoptedPlaybackHandoff.video.removeAttribute('style');
    adoptedPlaybackHandoff.video.removeAttribute('aria-hidden');
    adoptedPlaybackHandoff.engine.background = false;
    window._playerProvider = adoptedPlaybackHandoff.engine._providerName || '';
  }
  return adoptedPlaybackHandoff;
}

export function createPlaybackHandoff({ video, container, player, isAudioOnly, canPrepare }) {
  var pendingPlaybackHandoff = null;
  var preparedPlaybackHandoff = null;
  var playbackHandoffGeneration = 0;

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
    if (!canPrepare()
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
      nextPlayer.configure('streaming.audioOnly', isAudioOnly());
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
          if (manifestError.serverError || handoff.cancelled || controller.signal.aborted) throw manifestError;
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

  return { preparePlaybackHandoff, promotePreparedPlayback, abandonPlaybackHandoff };
}
