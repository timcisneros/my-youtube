import { safePlayerCall } from './lifecycle.js';

export function formatTime(s) {
  s = Math.floor(s);
  var h = Math.floor(s / 3600);
  var m = Math.floor((s % 3600) / 60);
  var sec = s % 60;
  var str = m + ':' + (sec < 10 ? '0' : '') + sec;
  if (h > 0) str = h + ':' + (m < 10 ? '0' : '') + str;
  return str;
}

export function createWatchSeek({ video, engine, player }) {
  return function playerSeekTo(target, opts) {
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
  };
}

export function installWatchTimeline({
  video, player, engine, controls, bootstrap, adoptedPlaybackHandoff,
  listen, addPlayerCleanup, clearPlayerTimeout, setPlayerTimeout
}) {
  var timeDisplay = controls.timeDisplay;

  // Seek bar container
  var seekBarContainer = document.createElement('div');
  seekBarContainer.className = 'player-seek-bar-container';
  var seekTrackRow = document.createElement('div');
  seekTrackRow.className = 'seek-track-row';
  // Default: single segment (no chapters)
  var seekSegments = [];
  var timelineChapters = null;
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
  controls.mountTimeline(seekBarContainer);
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
  listen(window, 'resize', _invalidateSeekRects);
  listen(document, 'fullscreenchange', _invalidateSeekRects);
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
  function eventClientX(e) {
    if (e && e.touches && e.touches.length) return e.touches[0].clientX;
    if (e && e.changedTouches && e.changedTouches.length) return e.changedTouches[0].clientX;
    return e ? e.clientX : 0;
  }
  function seekPctFromMouseRaw(e) {
    _refreshSeekRects();
    return Math.max(0, Math.min(1, (eventClientX(e) - _cachedRowRect.left) / _cachedRowRect.width));
  }
  function seekTimeFromMouse(e) {
    var clientX = eventClientX(e);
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
      if (clientX >= rect.left && clientX <= rect.right) {
        var localPct = (clientX - rect.left) / rect.width;
        return s.start + localPct * (s.end - s.start);
      }
      // A chapter separator has no duration. Both sides represent the
      // same boundary time, so do not reinterpret its pixels as content.
      var nextRect = _cachedSegRects[i + 1];
      if (nextRect && clientX > rect.right && clientX < nextRect.left) {
        return s.end;
      }
    }
    if (_cachedSegRects.length && clientX < _cachedSegRects[0].left) {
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
    if (controls.setScrubbing) controls.setScrubbing(true);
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
    if (controls.setScrubbing) controls.setScrubbing(false);
    if (seekDebounce) {
      clearPlayerTimeout(seekDebounce);
      seekDebounce = 0;
    }
    if (window._playerEngine !== engine) return;
    commitPlayerSeek(seekTargetFromValue(seekValue));
    if (video.ended) video.play().catch(function () {});
    isSeeking = false;
  }
  var activeTouchId = null;
  function findActiveTouch(touchList) {
    if (!touchList) return null;
    for (var i = 0; i < touchList.length; i++) {
      if (activeTouchId === null || touchList[i].identifier === activeTouchId) return touchList[i];
    }
    return null;
  }
  function onPlayerSeekTouchStart(e) {
    if (!e.touches || !e.touches.length) return;
    var touch = e.touches[0];
    activeTouchId = touch.identifier;
    isDragging = true;
    if (controls.setScrubbing) controls.setScrubbing(true);
    seekBarContainer.classList.add('expanded');
    _seekRectsStale = true;
    seekTo(seekPctFromMouse(touch));
    if (e.cancelable) e.preventDefault();
  }
  function onPlayerSeekTouchMove(e) {
    if (!isDragging || activeTouchId === null) return;
    var touch = findActiveTouch(e.touches);
    if (!touch) return;
    seekTo(seekPctFromMouse(touch));
    if (e.cancelable) e.preventDefault();
  }
  function onPlayerSeekTouchEnd(e) {
    if (!isDragging || activeTouchId === null) return;
    var touch = findActiveTouch(e.changedTouches);
    if (!touch) return;
    activeTouchId = null;
    isDragging = false;
    seekBarContainer.classList.remove('expanded');
    if (controls.setScrubbing) controls.setScrubbing(false);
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
  seekBarContainer.addEventListener('touchstart', onPlayerSeekTouchStart, { passive: false });
  document.addEventListener('touchmove', onPlayerSeekTouchMove, { passive: false });
  document.addEventListener('touchend', onPlayerSeekTouchEnd);
  document.addEventListener('touchcancel', onPlayerSeekTouchEnd);
  addPlayerCleanup(function () {
    document.removeEventListener('mousemove', onPlayerSeekMouseMove);
    document.removeEventListener('mouseup', onPlayerSeekMouseUp);
    seekBarContainer.removeEventListener('touchstart', onPlayerSeekTouchStart);
    document.removeEventListener('touchmove', onPlayerSeekTouchMove);
    document.removeEventListener('touchend', onPlayerSeekTouchEnd);
    document.removeEventListener('touchcancel', onPlayerSeekTouchEnd);
    activeTouchId = null;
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
    var chapters = timelineChapters;
    buildSegments(chapters);
    var duration = video.duration || Number(bootstrap.duration) || 0;
    if (duration > 0) seekValue = Math.max(0, Math.min(1, video.currentTime / duration));
    timeDisplay.textContent = formatTime(video.currentTime) + ' / ' + formatTime(duration);
    renderSeekState();
  }
  listen(video, 'timeupdate', function () {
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
  listen(video, 'progress', renderSeekState);
  listen(video, 'loadedmetadata', function () {
    checkLive();
    reconcileVodTimeline();
  });
  listen(video, 'durationchange', function () {
    checkLive();
    if (!isLive && seekSegments.length > 0) {
      var chapters = timelineChapters;
      buildSegments(chapters);
      renderSeekState();
    }
  });
  player.addEventListener('loaded', checkLive);
  addPlayerCleanup(function () { player.removeEventListener('loaded', checkLive); });
  // A buffered queue successor completed its media lifecycle while hidden,
  // before this page installed the live/VOD listeners. Reconcile from the
  // adopted provider so dynamic manifests get live controls immediately.
  if (adoptedPlaybackHandoff) {
    checkLive();
    reconcileVodTimeline();
  }

  // --- Seek lifecycle ---
  function onPlayerVideoSeeking() {
    beginPlayerSeek(video.currentTime || 0);
  }
  function onPlayerVideoSeeked() {
    safePlayerCall(function () {
      if (player.endSeek) player.endSeek();
    });
  }
  listen(video, 'seeking', onPlayerVideoSeeking);
  listen(video, 'seeked', onPlayerVideoSeeked);

  return {
    seekBarContainer,
    seekTimeFromMouse,
    getLiveRange,
    isLive: () => isLive,
    getSegments: () => seekSegments,
    getChapters: () => timelineChapters,
    setChapters(chapters) {
      timelineChapters = chapters.length > 1 ? chapters : null;
      if (!video.duration) return;
      buildSegments(chapters);
      renderSeekState();
    },
    setOverlayRenderer(render) {
      renderTimelineOverlays = render;
    }
  };
}
