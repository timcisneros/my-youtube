import { createPlaybackHandoff } from './handoff.js';

export function createWatchQueuePreferences() {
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

  return {
    get autoplayNextEnabled() { return autoplayNextEnabled; },
    get seamlessHandoffPolicy() { return seamlessHandoffPolicy; },
    dataSaverEnabled,
    seamlessPlaybackHandoffAllowed,
    toggleAutoplayNext() {
      autoplayNextEnabled = !autoplayNextEnabled;
      persistAutoplayNextPreference(autoplayNextEnabled);
    },
    setSeamlessHandoffPolicy(policy) {
      seamlessHandoffPolicy = policy;
      persistSeamlessHandoffPolicy(policy);
    }
  };
}

export function createWatchQueue({
  bootstrap, videoId, video, container, engine, player, nextBtn, preferences, isAudioOnly, isLivePlayback,
  playerRuntimeScope, addPlayerCleanup, setPlayerTimeout, clearPlayerTimeout,
  setMediaSessionAction, setPlayerGlobal, setResolvedPlayerTitle
}) {
  var playlistPrevUrl = bootstrap.playlistPrevUrl || '';
  var playlistNextUrl = bootstrap.playlistNextUrl || '';
  var playbackQueueState = bootstrap.playbackQueue || null;
  var queueNextUrl = '';
  var queueWrite = Promise.resolve();
  var queueWriteGeneration = 0;
  var pendingQueueEdit = null;
  var automaticQueueCleared = false;
  var removedQueueVideoIds = new Set();
  var prefetchedPlaybackVideoIds = Object.create(null);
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
    || todayFeedParams.has('feedStart') || todayFeedParams.has('todayCursor')) {
    ['feed', 'feedSession', 'feedStart', 'todayCursor'].forEach(function (key) {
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

  var { preparePlaybackHandoff, promotePreparedPlayback, abandonPlaybackHandoff } = createPlaybackHandoff({
    video, container, player, isAudioOnly,
    canPrepare: function () {
      return preferences.seamlessPlaybackHandoffAllowed() && currentPlaybackStarted && !isLivePlayback();
    }
  });

  function cleanQueueItem(value) {
    if (!value || !/^[A-Za-z0-9_-]{11}$/.test(String(value.videoId || ''))) return null;
    if (String(value.liveStatus || '').toLowerCase() === 'is_upcoming') return null;
    var item = {
      videoId: String(value.videoId),
      title: String(value.title || ''),
      channelTitle: String(value.channelTitle || ''),
      channelId: String(value.channelId || ''),
      liveStatus: String(value.liveStatus || ''),
      publishedAt: String(value.publishedAt || '')
    };
    if (value.automatic === true) item.automatic = true;
    return item;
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

  // On a small host, only ask for interruptible server-side work while the
  // current player is stable. Keep the normal prefetch and device handoff
  // near the end, even after a declined prediction or an expired cache.
  var deferQueuePreload = !!bootstrap.deferQueuePreload;
  var stableSince = performance.now();
  var earlyHead = null;
  function resetQueueStability() { stableSince = performance.now(); }
  function prepareStableSuccessor() {
    var head = earlyHead;
    if (!head || head.attempts >= 3 || performance.now() < head.nextCheck
        || !currentPlaybackStarted || !preferences.autoplayNextEnabled || isLivePlayback()
        || document.hidden || !navigator.onLine || video.paused || video.ended || video.seeking
        || video.readyState < 3 || performance.now() - stableSince < 8000) return;
    var network = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (network && (network.saveData || /^(slow-2g|2g|3g)$/.test(network.effectiveType))) return;
    var ranges = video.buffered;
    var buffered = false;
    for (var i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= video.currentTime && ranges.end(i) - video.currentTime >= 6 * video.playbackRate) {
        buffered = true;
        break;
      }
    }
    if (!buffered) return;
    head.attempts++;
    head.nextCheck = Infinity;
    fetch('/watch/prepare', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId: head.id, source: 'queue' }), credentials: 'same-origin', priority: 'low'
    }).then(function (response) {
      var seconds = Number(response.headers.get('Retry-After'));
      if (response.status === 204 && seconds > 0 && seconds <= 30) {
        head.nextCheck = performance.now() + seconds * 1000;
      }
    }).catch(function () { head.nextCheck = performance.now() + 10000; });
  }
  function checkQueuePreload() {
    if (!(video.duration > 0) || !isFinite(video.duration)) return;
    if (video.currentTime < 15 || video.duration - video.currentTime > 45) {
      prepareStableSuccessor();
      return;
    }
    deferQueuePreload = false;
    video.removeEventListener('timeupdate', checkQueuePreload);
    prepareCurrentQueueHead();
  }
  if (deferQueuePreload) {
    ['waiting', 'seeking', 'pause'].forEach(function (event) {
      video.addEventListener(event, resetQueueStability);
      addPlayerCleanup(function () { video.removeEventListener(event, resetQueueStability); });
    });
    video.addEventListener('timeupdate', checkQueuePreload);
    addPlayerCleanup(function () { video.removeEventListener('timeupdate', checkQueuePreload); });
  }

  function prepareCurrentQueueHead() {
    var items = futureQueueItems();
    if (!items.length || preferences.autoplayNextEnabled === false) {
      earlyHead = null;
      abandonPlaybackHandoff();
      return;
    }
    if (deferQueuePreload) {
      var item = items[0];
      if (item.liveStatus === 'is_live' || item.videoId === '' + videoId) earlyHead = null;
      else if (!earlyHead || earlyHead.id !== item.videoId) {
        earlyHead = { id: item.videoId, attempts: 0, nextCheck: 0 };
      }
      return;
    }
    // Give the current video the extraction slots until it starts. A live
    // stream has no known transition to prepare for while it is playing.
    if (currentPlaybackStarted && !isLivePlayback()) prefetchPlaybackVideo(items[0]);
    var targetUrl = playbackQueueItemUrl(items[0]);
    preparePlaybackHandoff(items[0], targetUrl);
  }

  function advanceToPlaybackUrl(targetUrl) {
    if (!targetUrl) return false;
    function navigate() {
      if (playerRuntimeScope && !playerRuntimeScope.isCurrent()) return;
      if (!promotePreparedPlayback(targetUrl)) window.location.href = targetUrl;
    }
    if (pendingQueueEdit) pendingQueueEdit.then(navigate);
    else navigate();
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
      link.addEventListener('click', function (event) {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey
          || event.shiftKey || event.altKey) return;
        if (advanceToPlaybackUrl(link.href)) event.preventDefault();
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
        removedQueueVideoIds.add(item.videoId);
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
    var current = value && Array.isArray(value.items) && value.items[value.currentIndex];
    if (current && current.videoId === videoId) playbackQueueState = value;
    renderPlaybackQueue();
  }

  function syncPlaybackQueue(action, data) {
    var payload = Object.assign({
      action: action,
      currentVideoId: '' + videoId + '',
      playbackAttemptId: bootstrap.playbackAttemptId
    }, data || {});
    var generation = ++queueWriteGeneration;
    function isLatest() {
      return generation === queueWriteGeneration && (!playerRuntimeScope || playerRuntimeScope.isCurrent());
    }
    // Submit edits in order, and keep newer optimistic edits visible while an
    // earlier request is still returning its snapshot.
    queueWrite = queueWrite.then(function () {
      return fetch('/watch/queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (result) {
        if (!response.ok) throw new Error(result.error || 'Queue update failed');
        return result;
      });
    }).then(function (state) {
      if (isLatest()) setPlaybackQueueState(state);
      return state;
    }).catch(function (error) {
      console.warn('[playback-queue]', error.message || error);
      if (isLatest()) setPlaybackQueueStatus(error.message || 'Queue update failed', true);
      return null;
    });
    if (action === 'add' || action === 'reorder' || action === 'remove' || action === 'clear') {
      var edit = pendingQueueEdit = queueWrite;
      edit.then(function () {
        if (pendingQueueEdit === edit) pendingQueueEdit = null;
      });
    }
    return queueWrite;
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
      automaticQueueCleared = true;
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
    if (automaticQueueCleared) return queueNextUrl;
    var playlistFallback = !(playbackQueueState && playbackQueueState.playlistEdited)
      ? playlistNextUrl : '';
    return queueNextUrl || playlistFallback || (hasTodayFeedContext ? todayNextUrl : '');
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
        playbackAttemptId: bootstrap.playbackAttemptId,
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
    if (autoplayAdvancePending || automaticQueueCleared) return;
    autoplayAdvancePending = true;
    loadTodayNextUrl().then(function (nextUrl) {
      autoplayAdvancePending = false;
      if (!nextUrl
        || automaticQueueCleared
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
    var next = cleanQueueItem(candidate);
    if (candidate !== null && (!next || next.videoId === videoId)) return;
    if (next && (automaticQueueCleared || (playbackQueueState && playbackQueueState.playlistEdited)
      || removedQueueVideoIds.has(next.videoId))) next = null;
    var upcoming = futureQueueItems();
    var automaticIndex = upcoming.findIndex(function (entry) { return entry.automatic; });
    var explicit = upcoming.filter(function (entry) { return !entry.automatic; });
    var alreadyQueued = next && explicit.some(function (entry) { return entry.videoId === next.videoId; });
    var addSuggestion = next && !alreadyQueued && (automaticIndex >= 0 || !explicit.length);
    if (automaticIndex < 0 && !addSuggestion) return;
    if (addSuggestion && automaticIndex >= 0 && upcoming[automaticIndex].videoId === next.videoId) return;
    if (addSuggestion) explicit.splice(Math.max(0, automaticIndex), 0, Object.assign(next, { automatic: true }));

    var prefix = playbackQueueState && Array.isArray(playbackQueueState.items)
      ? playbackQueueState.items.slice(0, Number(playbackQueueState.currentIndex) + 1)
      : [];
    if (!prefix.length) {
      prefix.push(cleanQueueItem({
        videoId: '' + videoId + '',
        title: bootstrap.title || '',
        channelTitle: bootstrap.channelTitle || ''
      }));
    }
    playbackQueueState = Object.assign({}, playbackQueueState, {
      source: (playbackQueueState && playbackQueueState.source) || 'recommended',
      items: prefix.concat(explicit),
      currentIndex: prefix.length - 1,
      updatedAt: Date.now()
    });
    renderPlaybackQueue();
    syncPlaybackQueue('set-next', { item: next });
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
    if (playerRuntimeScope && !playerRuntimeScope.isCurrent()) return;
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
    var playableItems = data.items.filter(function (item) {
      return item && item.available && /^[A-Za-z0-9_-]{11}$/.test(String(item.videoId || ''));
    });
    playableItems.forEach(function (item) {
      if (item.watchUrl) playlistWatchUrls[item.videoId] = item.watchUrl;
    });
    renderPlaybackQueue();
    if (!currentItem || !currentItem.available || automaticQueueCleared) return;
    var edited = playbackQueueState && playbackQueueState.playlistEdited;
    var through = playbackQueueState && playbackQueueState.playlistLoadedThrough;
    if (edited && typeof through !== 'number') return;
    var currentIndex = playableItems.indexOf(currentItem);
    var start = Math.max(0, Math.min(currentIndex - 50, playableItems.length - 100));
    var queueItems = edited
      ? [currentItem].concat(data.items.filter(function (item) { return item && item.index > through; }).slice(0, 100))
      : playableItems.slice(start, start + 100);
    return syncPlaybackQueue('replace', { source: 'playlist', playlistId: data.playlistId, items: queueItems });
  }

  // A server-resolved playlist has already populated both the queue and
  // its header metadata. Only fetch context in the browser when the
  // optional server lookup missed its startup budget.
  var playlistContextPromise = playlistQueueContext
    ? Promise.resolve(playlistQueueContext)
    : null;
  var playlistContinuation = null;
  function loadPlaylistContext(continueQueue) {
    if (!requestedPlaylistId) return Promise.resolve(null);
    var through = playbackQueueState && playbackQueueState.playlistLoadedThrough;
    var extending = continueQueue === true && !automaticQueueCleared && typeof through === 'number';
    if (!extending && playlistContextPromise) return playlistContextPromise;
    if (playlistContinuation && playlistContinuation.through === through) {
      return playlistContinuation.promise;
    }
    var params = new URLSearchParams({
      v: '' + videoId + '',
      list: requestedPlaylistId,
      index: String(requestedPlaylistIndex || 0)
    });
    if (typeof through === 'number') params.set('after', String(through));
    var promise = fetch('/watch/playlist-context?' + params.toString())
      .then(function (response) {
        if (!response.ok) throw new Error('Playlist unavailable');
        return response.json();
      })
      .then(function (data) {
        return Promise.resolve(renderPlaylistContext(data)).then(function (queue) {
          if (queue === null || (typeof through === 'number' && data.nextPageToken
            && !data.items.some(function (item) { return item && item.available && item.videoId && item.index > through; }))) {
            throw new Error('Playlist continuation is incomplete');
          }
          return data;
        });
      })
      .catch(function (err) {
        if (playlistContextPromise === promise) playlistContextPromise = null;
        if (playlistContinuation && playlistContinuation.promise === promise) playlistContinuation = null;
        console.warn('[playlist-context]', err.message || err);
        return null;
      });
    if (typeof through === 'number') playlistContinuation = { through: through, promise: promise };
    if (!extending) playlistContextPromise = promise;
    return promise;
  }
  // Playlist navigation is document context, not player readiness state.
  // Start it independently so a slow or failed media provider cannot hide
  // the playlist or erase the viewer's requested position.
  if (requestedPlaylistId) setPlayerTimeout(loadPlaylistContext, 0);

  var autoplayAdvancePending = false;
  function finishAutoplayWait(resume) {
    if (pendingQueueEdit) {
      pendingQueueEdit.then(function () { finishAutoplayWait(resume); });
      return;
    }
    autoplayAdvancePending = false;
    if (preferences.autoplayNextEnabled && !isLivePlayback()
      && window._playerEngine === engine && video.isConnected && video.ended) resume();
  }

  function requestAutoplayAdvance() {
    if (!preferences.autoplayNextEnabled || isLivePlayback() || autoplayAdvancePending) return;
    if (pendingQueueEdit) {
      autoplayAdvancePending = true;
      finishAutoplayWait(requestAutoplayAdvance);
      return;
    }
    if (automaticQueueCleared && !queueNextUrl) return;
    if (hasTodayFeedContext && !requestedPlaylistId && !automaticQueueCleared) {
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
    var playlistPending = requestedPlaylistId ? loadPlaylistContext(true).then(function (data) {
      // The video may end while the initial context request is still in
      // flight. Give an unsuccessful lookup one fresh attempt.
      if (data || automaticQueueCleared || !preferences.autoplayNextEnabled || !video.isConnected
        || !video.ended || window._playerEngine !== engine) return data;
      return loadPlaylistContext(true);
    }) : null;
    var continuingEditedPlaylist = playlistPending && !automaticQueueCleared
      && playbackQueueState && playbackQueueState.playlistEdited
      && typeof playbackQueueState.playlistLoadedThrough === 'number';
    if (playlistPending) pending.push(playlistPending);
    if (window._loadDetails) pending.push(window._loadDetails());
    if (!pending.length) return;
    autoplayAdvancePending = true;
    var deadline = continuingEditedPlaylist ? null : new Promise(function (resolve) {
      setPlayerTimeout(resolve, 3000);
    });
    var ready = deadline ? Promise.race([Promise.all(pending), deadline]) : playlistPending;
    ready.then(function () {
      finishAutoplayWait(function () {
        var readyTarget = nextPlaybackUrl();
        if (readyTarget) advanceToPlaybackUrl(readyTarget);
      });
    });
  }

  function onPlaybackStarted() {
    resetQueueStability();
    currentPlaybackStarted = true;
    prepareCurrentQueueHead();
  }

  return {
    abandonPlaybackHandoff,
    advanceQueueHead,
    loadPlaylistContext,
    onPlaybackStarted,
    prepareCurrentQueueHead,
    requestAutoplayAdvance,
    updateNextMediaActions
  };
}
