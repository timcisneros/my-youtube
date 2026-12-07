import { SVG_NS } from './lifecycle.js';

// SponsorBlock owns its controls, category policies, and timeline markers.
export function installWatchSponsorBlock({
  controls, timeline, video, videoId, container, engine, playerSeekTo, signal,
  setPlayerTimeout, clearPlayerTimeout, addPlayerCleanup, withPlayerRequestDeadline
}) {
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
  controls.addBeforeCaptions(control);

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
  controls.addBeforeSpacer(manualSkip);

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
  controls.addMenu(panel);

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
    timeline.getSegments().forEach(function (timelineSegment) {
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
        for (var i = 0; i < timeline.getSegments().length; i++) {
          var pointTimeline = timeline.getSegments()[i];
          if (point >= pointTimeline.start
              && (point < pointTimeline.end || (i === timeline.getSegments().length - 1 && point <= pointTimeline.end))) {
            appendMarker(segment, pointTimeline, point, point, true);
            break;
          }
        }
        return;
      }
      var start = Math.max(0, Math.min(duration, segment.segment[0]));
      var end = Math.max(start, Math.min(duration, segmentTarget(segment)));
      timeline.getSegments().forEach(function (timelineSegment) {
        var pieceStart = Math.max(start, timelineSegment.start);
        var pieceEnd = Math.min(end, timelineSegment.end);
        if (pieceEnd > pieceStart) appendMarker(segment, timelineSegment, pieceStart, pieceEnd, false);
      });
    });
  }
  timeline.setOverlayRenderer(renderMarkers);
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
        controls.closeAllMenus();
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
    if (engine.isLive || timeline.isLive() || video.seeking || !segments.length) return;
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
    if (panel.classList.contains('player-menu-hidden')) controls.showPlayerMenu(panel);
    else controls.closeAllMenus();
  });
  close.addEventListener('click', controls.closeAllMenus);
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
    timeline.setOverlayRenderer(null);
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
    if (signal.aborted) return;
    segments = normalizeSegments(payload && payload.segments);
    status.textContent = segments.length
      ? segments.length + (segments.length === 1 ? ' segment found' : ' segments found')
      : 'No segments found';
    renderMarkers();
    renderSegmentList();
    handlePlaybackPosition();
  }).catch(function (error) {
    if (signal.aborted) return;
    console.warn('[SponsorBlock] segments unavailable:', error && error.message ? error.message : error);
    status.textContent = 'Segments unavailable';
    control.classList.add('is-unavailable');
    control.title = 'SponsorBlock segments are temporarily unavailable';
    renderSegmentList();
  });
}
