import { safePlayerCall } from './lifecycle.js';
import { formatTime } from './timeline.js';

export function installWatchPreviews({
  timeline, video, container, player, videoId, getStreamToken, signal,
  listen, addPlayerCleanup, setPlayerGlobal, setPlayerTimeout, clearPlayerTimeout
}) {
  var seekBarContainer = timeline.seekBarContainer;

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
  var sheetUrl = function (_index) { return ''; };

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
      if (signal.aborted || requestId !== iframeRequestId) return;
      iframePreviewPending = false;
      lastIframePreview = preview || null;
      updateIFrameTooltipMetadata(lastIframePreview);
      setPreviewSource(lastIframePreview ? 'iframe' : 'none');
    }).catch(function () {
      if (signal.aborted || requestId !== iframeRequestId) return;
      iframePreviewPending = false;
      lastIframePreview = null;
      updateIFrameTooltipMetadata(null);
      setPreviewSource('none');
    });
  }

  function renderFrame() {
    rafId = 0;
    tooltip.style.transform = 'translateX(-50%) translateX(' + pendingX + 'px)';
    if (timeline.isLive()) {
      var liveEnd = timeline.getLiveRange().end;
      var behind = liveEnd - pendingTime;
      timeLabel.textContent = behind < 1 ? 'Live' : '-' + formatTime(Math.round(behind));
    } else {
      timeLabel.textContent = formatTime(pendingTime);
    }
    // Show chapter name if available
    var chapters = timeline.getChapters();
    if (chapters) {
      var chName = '';
      for (var ci = chapters.length - 1; ci >= 0; ci--) {
        if (pendingTime >= chapters[ci].start_time) {
          chName = chapters[ci].title;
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
    var timeBase = timeline.isLive() ? timeline.getLiveRange().start : 0;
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

  function updatePreviewFromEvent(e, immediate) {
    if (!video.duration && !timeline.isLive()) return;
    var point = e.touches && e.touches.length ? e.touches[0] : e;
    pendingTime = timeline.seekTimeFromMouse(point);
    var containerRect = container.getBoundingClientRect();
    pendingX = point.clientX - containerRect.left;
    pendingX = Math.max(halfW, Math.min(containerRect.width - halfW, pendingX));
    if (!visible) {
      if (immediate) {
        if (showTimer) { clearPlayerTimeout(showTimer); showTimer = 0; }
        tooltip.style.visibility = 'visible';
        visible = true;
        if (!rafId) rafId = requestAnimationFrame(renderFrame);
        return;
      }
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
  }

  listen(seekBarContainer, 'mousemove', function (e) {
    updatePreviewFromEvent(e, false);
  });

  var touchPreviewActive = false;
  listen(seekBarContainer, 'touchstart', function (e) {
    touchPreviewActive = true;
    updatePreviewFromEvent(e, true);
  }, { passive: true });
  function onTouchPreviewMove(e) {
    if (!touchPreviewActive) return;
    updatePreviewFromEvent(e, true);
  }
  function onTouchPreviewEnd() {
    if (!touchPreviewActive) return;
    touchPreviewActive = false;
    hidePreview();
  }
  document.addEventListener('touchmove', onTouchPreviewMove, { passive: true });
  document.addEventListener('touchend', onTouchPreviewEnd);
  document.addEventListener('touchcancel', onTouchPreviewEnd);

  function hidePreview() {
    if (showTimer) { clearPlayerTimeout(showTimer); showTimer = 0; }
    tooltip.style.visibility = 'hidden';
    visible = false;
    lastFrameIdx = -1;
    lastSheetIdx = -1;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }
  listen(seekBarContainer, 'mouseleave', hidePreview);
  addPlayerCleanup(function () {
    document.removeEventListener('touchmove', onTouchPreviewMove);
    document.removeEventListener('touchend', onTouchPreviewEnd);
    document.removeEventListener('touchcancel', onTouchPreviewEnd);
    touchPreviewActive = false;
    hidePreview();
  });

  function loadStoryboard() {
    if (signal.aborted) return Promise.resolve(null);
    if (storyboardLoadPromise) return storyboardLoadPromise;
    storyboardLoadPromise = fetch('/api/stream/' + videoId + '/storyboard?token=' + getStreamToken(), { signal })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (signal.aborted) return null;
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
          ? function (idx) { return data.urlTemplate + idx + '?token=' + getStreamToken(); }
          : function (idx) { return idx < data.sheets.length ? data.sheets[idx] + '?token=' + getStreamToken() : ''; };
        // Target ~192px wide on desktop, ~144px wide on narrow phone viewports
        var maxThumbW = container.clientWidth > 0 && container.clientWidth < 480 ? 144 : 192;
        var maxThumbH = Math.round(maxThumbW * 9 / 16);
        var scale = Math.min(maxThumbW / sbData.thumbW, maxThumbH / sbData.thumbH);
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
        if (signal.aborted) return null;
        storyboardLoaded = true;
        storyboardFailed = true;
        setPreviewSource('none');
        return null;
      });
    return storyboardLoadPromise;
  }
  setPlayerGlobal('_loadStoryboard', loadStoryboard);

  // Storyboards are supplemental and can require an extra API lookup plus
  // an image. Start that work on the first real seek-preview interaction
  // instead of on every successful playback.
  function requestStoryboardOnInteraction() {
    loadStoryboard();
  }
  listen(seekBarContainer, 'pointerenter', requestStoryboardOnInteraction, { once: true, passive: true });
  listen(seekBarContainer, 'focusin', requestStoryboardOnInteraction, { once: true });
  listen(seekBarContainer, 'touchstart', requestStoryboardOnInteraction, { once: true, passive: true });
}
