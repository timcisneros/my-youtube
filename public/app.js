// Offline detection — badge only, no navigation blocking
// PJAX responses are rendered with their own response nonce, which is not
// valid under the already-loaded document's CSP. Retain the nonce that
// authorized this runtime so trusted same-origin page scripts can be replayed
// after an in-place navigation without being blocked by the current policy.
var _documentScriptNonce = document.currentScript && document.currentScript.nonce || '';
var _appScriptPath = document.currentScript && document.currentScript.getAttribute('src');

var _isOffline = !navigator.onLine;

// Runtime dependencies are resolved through the page-owned context. Window
// properties remain a read-only compatibility facade for older cached pages.
function resolvePlayerRuntime(name, legacyName) {
  if (window.PlayerRuntimeRegistry && window.PlayerRuntimeRegistry.resolve) {
    var value = window.PlayerRuntimeRegistry.resolve(name);
    if (value != null) return value;
  }
  return legacyName ? window[legacyName] : undefined;
}

// User-visible requests must always have a terminal path. This helper keeps
// the deadline armed while callers consume the response body (the callback's
// complete promise), not merely until fetch() receives headers.
function withUiRequestDeadline(run, timeoutMs, message) {
  timeoutMs = Math.max(250, Number(timeoutMs) || 15000);
  var controller = window.AbortController ? new AbortController() : null;
  var timer = 0;
  var timedOut = false;
  var deadline = new Promise(function (_resolve, reject) {
    timer = setTimeout(function () {
      timedOut = true;
      if (controller) controller.abort();
      var error = new Error(message || 'The request took too long. Please try again.');
      error.name = 'TimeoutError';
      reject(error);
    }, timeoutMs);
  });
  var request = Promise.resolve().then(function () {
    return run(controller ? controller.signal : undefined);
  });
  return Promise.race([request, deadline]).catch(function (error) {
    if (timedOut && error && error.name === 'AbortError') {
      var timeoutError = new Error(message || 'The request took too long. Please try again.');
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }
    throw error;
  }).finally(function () {
    if (timer) clearTimeout(timer);
  });
}
window._withUiRequestDeadline = withUiRequestDeadline;

function showOfflineBadge() {
  _isOffline = true;
  var status = document.querySelector('.nav-status');
  if (status && !document.getElementById('offline-badge')) {
    var badge = document.createElement('span');
    badge.id = 'offline-badge';
    badge.className = 'offline-badge';
    badge.textContent = 'Offline';
    status.insertBefore(badge, status.firstChild);
  }
}

function hideOfflineBadge() {
  _isOffline = false;
  var badge = document.getElementById('offline-badge');
  if (badge) badge.remove();
}

window.addEventListener('online', hideOfflineBadge);
window.addEventListener('offline', showOfflineBadge);

function setNavStreamVia(text) {
  var el = document.getElementById('stream-via');
  if (el) el.textContent = text || '';
}

function finishShellLoad() {
  if (window._stopLoadTimer) window._stopLoadTimer();
  if (window._finishLoadingBar) window._finishLoadingBar();
}

function resetShellLoadState() {
  if (window._resetLoadTimer) window._resetLoadTimer();
  setNavStreamVia('');
}

// Request durable storage so IDB data isn't evicted under storage pressure
if (navigator.storage && navigator.storage.persist) {
  navigator.storage.persist().catch(function () {});
}

// Migrate the old synchronous localStorage catalog once, then keep all offline
// library state beside the media chunks in IndexedDB. Per-record writes avoid
// reparsing and serializing a user's complete library on every page visit.
var _legacyOfflineCatalogMigration = null;
function migrateLegacyOfflineCatalog() {
  if (_legacyOfflineCatalogMigration) return _legacyOfflineCatalogMigration;
  if (typeof IDBHelpers === 'undefined' || !IDBHelpers.upsertDownloadRecords) {
    return Promise.resolve();
  }
  var legacyDownloads = [];
  var legacyPrepared = {};
  try { legacyDownloads = JSON.parse(localStorage.getItem('offline_downloads') || '[]'); } catch (e) {}
  try { legacyPrepared = JSON.parse(localStorage.getItem('offline_prefetched') || '{}'); } catch (e) {}
  var records = Array.isArray(legacyDownloads) ? legacyDownloads.map(function (item) {
    return {
      video_id: item && item.video_id,
      title: item && item.title,
      channel_title: item && item.channel_title,
      prepared: item && legacyPrepared[item.video_id] ? 1 : 0
    };
  }).filter(function (item) { return item.video_id; }) : [];
  _legacyOfflineCatalogMigration = IDBHelpers.upsertDownloadRecords(records).then(function () {
    try {
      localStorage.removeItem('offline_downloads');
      localStorage.removeItem('offline_prefetched');
    } catch (e) {}
  }).catch(function (error) {
    _legacyOfflineCatalogMigration = null;
    throw error;
  });
  return _legacyOfflineCatalogMigration;
}

var OFFLINE_DOWNLOAD_PAGE_SIZE = 50;

function preparedOfflineDownloadPage(cursor) {
  if (typeof IDBHelpers === 'undefined' || !IDBHelpers.getPreparedDownloadPage) {
    return Promise.resolve({ items: [], nextCursor: null });
  }
  return migrateLegacyOfflineCatalog().then(function () {
    return IDBHelpers.getPreparedDownloadPage({
      limit: OFFLINE_DOWNLOAD_PAGE_SIZE,
      cursor: cursor || null
    });
  });
}

function downloadRecordsForIds(videoIds) {
  if (typeof IDBHelpers === 'undefined' || !IDBHelpers.getDownloadRecords) {
    return Promise.resolve([]);
  }
  return migrateLegacyOfflineCatalog().then(function () {
    return IDBHelpers.getDownloadRecords(videoIds || []);
  });
}

function offlineDownloadCardHtml(download) {
  var videoId = String(download && download.video_id || '');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(videoId)) return '';
  var liveStatus = String(download.live_status || 'not_live');
  var durationSeconds = Number(download.duration_seconds) || 0;
  var viewCount = Number(download.view_count);
  var viewCountKnown = Boolean(download.view_count_known);
  var publishedAt = String(download.published_at || '');
  var title = String(download.title || videoId);
  var channelTitle = String(download.channel_title || '');
  var badge = liveStatus === 'is_live'
    ? '<span class="video-badge live" data-video-id="' + videoId + '" data-live-status="is_live">LIVE</span>'
    : liveStatus === 'is_upcoming'
      ? '<span class="video-badge upcoming" data-video-id="' + videoId + '" data-live-status="is_upcoming">UPCOMING</span>'
      : '<span class="video-duration" data-video-id="' + videoId + '" data-live-status="' + escapeHtml(liveStatus)
        + '" data-duration-seconds="' + durationSeconds + '">' + (durationSeconds > 0 ? formatDuration(durationSeconds) : '') + '</span>';
  return '<div class="video-card download-card" data-video-id="' + videoId + '">'
    + '<a href="/watch?v=' + encodeURIComponent(videoId) + '">'
    + '<div class="video-thumb-wrap">'
    + '<img data-src="/api/stream/' + encodeURIComponent(videoId) + '/thumb" class="video-thumb lazy-thumb">'
    + badge
    + '</div>'
    + '<div class="video-info">'
    + '<div class="video-title"><span class="video-title-name" data-video-id="' + videoId + '" data-metadata-fill="false">' + escapeHtml(title) + '</span></div>'
    + '<div class="video-channel"><span class="video-channel-name" data-video-id="' + videoId
      + '" data-channel-id="' + escapeHtml(download.channel_id || '') + '" data-metadata-fill="false">' + escapeHtml(channelTitle) + '</span></div>'
    + '<div class="video-time" data-video-id="' + videoId + '"'
      + (publishedAt ? ' data-published="' + escapeHtml(publishedAt) + '"' : '') + '>'
      + (publishedAt ? timeAgo(publishedAt) : '') + '</div>'
    + '<div class="video-views" data-video-id="' + videoId + '" data-view-count-known="'
      + (viewCountKnown ? 'true' : 'false') + '"'
      + (viewCountKnown && Number.isFinite(viewCount) ? ' data-view-count="' + viewCount + '"' : '') + '>'
      + (viewCountKnown && Number.isFinite(viewCount) ? _formatThumbnailViewCount(viewCount, liveStatus) : '') + '</div>'
    + '</div></a></div>';
}

function renderOfflineDownloadPage(main, page, append) {
  var items = page && Array.isArray(page.items) ? page.items : [];
  if (!append) {
    if (!items.length) {
      main.innerHTML = '<h1>Downloads</h1><p class="empty">No videos are available offline on this device.</p>';
      return;
    }
    main.innerHTML = '<h1>Downloads</h1><div class="video-grid" id="offline-download-grid"></div>'
      + '<button type="button" class="load-more-btn" id="offline-download-more">Load more</button>';
  }
  var grid = main.querySelector('#offline-download-grid');
  if (!grid) return;
  var html = '';
  for (var i = 0; i < items.length; i++) html += offlineDownloadCardHtml(items[i]);
  grid.insertAdjacentHTML('beforeend', html);
  loadThumbnails();
  startTimestampRefresh();

  var more = main.querySelector('#offline-download-more');
  if (!more) return;
  if (!page.nextCursor) {
    more.remove();
    return;
  }
  more.hidden = false;
  more.disabled = false;
  more.textContent = 'Load more';
  more.onclick = function () {
    more.disabled = true;
    more.textContent = 'Loading...';
    withUiRequestDeadline(function () {
      return preparedOfflineDownloadPage(page.nextCursor);
    }, 10000, 'Offline downloads took too long to load.').then(function (nextPage) {
      renderOfflineDownloadPage(main, nextPage, true);
    }).catch(function () {
      more.disabled = false;
      more.textContent = 'Retry';
    });
  };
}

function renderDefaultFallback(main, html) {
  resetShellLoadState();
  if (html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var newMain = doc.querySelector('main');
    if (newMain) main.innerHTML = newMain.innerHTML;
  } else {
    main.innerHTML = '<div class="offline-message"><h2>You are offline</h2>'
      + '<p>Connect to the internet to browse videos.</p>'
      + '<p><a href="/downloads">View your downloads</a></p></div>';
  }
}

function normalizeOfflineVideoMetadata(input, videoId) {
  var source = input && input.videoMetadata ? input.videoMetadata : (input || {});
  var rawViewCount = source.viewCount !== undefined ? source.viewCount : source.view_count;
  var viewCountKnown = source.viewCountKnown === true || source.view_count_known === true
    || source.view_count_known === 1;
  return {
    video_id: String(videoId || source.videoId || source.video_id || ''),
    title: String(source.title || ''),
    channel_title: String(source.channelTitle || source.channel_title || ''),
    channel_id: String(source.channelId || source.channel_id || ''),
    duration_seconds: Math.max(0, Number(source.durationSeconds !== undefined
      ? source.durationSeconds : source.duration_seconds) || 0),
    live_status: String(source.liveStatus || source.live_status || 'not_live'),
    view_count_known: viewCountKnown,
    view_count: viewCountKnown && Number.isFinite(Number(rawViewCount))
      ? Math.max(0, Math.floor(Number(rawViewCount))) : null,
    published_at: String(source.publishedAt || source.published_at || '')
  };
}

function renderOfflineWatch(main, videoId, input) {
  var metadata = normalizeOfflineVideoMetadata(input, videoId);
  var isLive = metadata.live_status === 'is_live';
  var publishedAt = Number.isFinite(Date.parse(metadata.published_at)) ? metadata.published_at : '';
  var channel = escapeHtml(metadata.channel_title);
  var channelHtml = metadata.channel_id
    ? '<a href="/channel/' + encodeURIComponent(metadata.channel_id) + '" class="player-channel">' + channel + '</a>'
    : '<span class="player-channel">' + channel + '</span>';
  var viewsHtml = metadata.view_count_known && metadata.view_count != null
    ? '<span class="stat-item player-views" id="player-views" data-view-count="' + metadata.view_count
      + '" data-live-status="' + escapeHtml(metadata.live_status) + '">'
      + Number(metadata.view_count).toLocaleString() + (isLive ? ' watching' : '') + '</span>'
    : '';
  var dateText = publishedAt
    ? (isLive ? 'Started ' : metadata.live_status === 'was_live' ? 'Streamed '
      : metadata.live_status === 'post_live' ? 'Premiered ' : '') + timeAgo(publishedAt)
    : '';
  setNavStreamVia('offline...');
  main.innerHTML = '<div class="player-embed" id="player-container">'
    + '<div class="player-loading"><div class="player-spinner"></div></div>'
    + '<video id="player" class="player-video" playsinline poster="/api/stream/' + videoId + '/poster"'
    + ' data-duration-seconds="' + metadata.duration_seconds + '" data-live-status="'
    + escapeHtml(metadata.live_status) + '"></video>'
    + '</div>'
    + '<div class="player-primary"><h1 class="player-title">' + escapeHtml(metadata.title) + '</h1>'
    + '<div class="player-channel-row"><div class="player-channel-info">' + channelHtml + '</div></div>'
    + '<div class="player-toolbar"><span class="player-stats" id="player-stats">' + viewsHtml
    + '<span class="stat-item player-date" id="player-date" data-published="'
    + escapeHtml(publishedAt) + '">' + escapeHtml(dateText) + '</span></span></div></div>';
  if (window._armVisiblePlayerDeadline) window._armVisiblePlayerDeadline();
  var container = document.getElementById('player-container');
  function showOfflinePlayerError(message) {
    if (window._clearVisiblePlayerDeadline) window._clearVisiblePlayerDeadline();
    setNavStreamVia('');
    finishShellLoad();
    if (!container) return;
    container.classList.remove('player-ready', 'player-buffering');
    container.classList.add('player-fallback');
    var error = document.createElement('div');
    error.className = 'player-error';
    error.textContent = message || 'This video is not available offline.';
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Try again';
    retry.addEventListener('click', function () { window.location.reload(); });
    error.appendChild(document.createElement('br'));
    error.appendChild(retry);
    container.replaceChildren(error);
  }
  if (window.PlayerRuntime) {
    var video = document.getElementById('player');
    var offlineRuntime = window.PlayerRuntime.create({
      owner: 'offline-watch-player',
      video: video,
      videoId: videoId,
      streamToken: '',
      deadlineMs: Number(window.__offlinePlayerTimeoutMs) || undefined
    });
    if (!offlineRuntime) {
      showOfflinePlayerError('The offline video player could not be loaded.');
      return Promise.resolve();
    }
    var engine = offlineRuntime.engine;
    offlineRuntime.beginSource('offline');
    var offlineLoad = engine.init().then(function () { return engine.load(); });
    offlineLoad = offlineRuntime.bound(offlineLoad, 'offline-load');
    return offlineLoad.then(function () {
      offlineRuntime.markReady({ provider: engine._providerName || 'offline' });
      if (window._clearVisiblePlayerDeadline) window._clearVisiblePlayerDeadline();
      if (container) container.classList.add('player-ready');
      setNavStreamVia('offline');
      finishShellLoad();
    }).catch(function (err) {
      console.error('[player-engine] offline fallback load failed:', err);
      offlineRuntime.dispose('offline-load-failed');
      showOfflinePlayerError(err && err.name === 'TimeoutError'
        ? 'Offline playback took too long to start.'
        : 'This video is not available offline.');
    });
  }
  showOfflinePlayerError('The offline video player could not be loaded.');
  return Promise.resolve();
}

// Handle SW fallback responses (server unreachable). The SW sets
// X-SW-Fallback when serving /offline as a substitute.
function handleFallback(html) {
  var main = document.querySelector('main');
  if (!main) {
    resetShellLoadState();
    if (window._finishLoadingBar) window._finishLoadingBar();
    return Promise.resolve();
  }
  // Only videos whose format files and bundle completed are advertised while
  // offline. Server-side downloads that were not copied to this device remain
  // available when the server is reachable.
  if (window.location.pathname === '/downloads') {
    resetShellLoadState();
    return withUiRequestDeadline(function () {
      return preparedOfflineDownloadPage(null);
    }, 10000, 'Offline downloads took too long to load.').then(function (page) {
      renderOfflineDownloadPage(main, page, false);
    }).catch(function () { renderDefaultFallback(main, html); });
  }
  // Watch page: render minimal player — MPD + segments may be cached by SW
  var videoMatch = window.location.search.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  if (window.location.pathname === '/watch' && videoMatch) {
    var videoId = videoMatch[1];
    var recordPromise = typeof IDBHelpers !== 'undefined' && IDBHelpers.getDownloadRecord
      ? migrateLegacyOfflineCatalog().then(function () { return IDBHelpers.getDownloadRecord(videoId); })
      : Promise.resolve(null);
    return withUiRequestDeadline(function () {
      return recordPromise;
    }, 10000, 'Offline video metadata took too long to load.').then(function (record) {
      return renderOfflineWatch(main, videoId, record || {});
    }).catch(function () { return renderOfflineWatch(main, videoId, {}); });
  }
  renderDefaultFallback(main, html);
  return Promise.resolve();
}

// Download a format file to IDB with streaming and resume support
function downloadFormatToIDB(videoId, formatId, token) {
  if (typeof IDBHelpers === 'undefined') return Promise.reject(new Error('IndexedDB helpers unavailable'));
  var key = videoId + ':' + formatId;
  var CHUNK_SIZE = IDBHelpers.CHUNK_SIZE; // 2MB

  return withUiRequestDeadline(function () {
    return IDBHelpers.getMeta(key);
  }, 10000, 'Offline storage did not respond.').then(function (meta) {
    if (meta && meta.done && meta.chunkSize) return; // already downloaded with chunk format

    var downloadedChunks = (meta && meta.downloadedChunks) || 0;
    var resumeOffset = downloadedChunks * CHUNK_SIZE;
    var headers = {};
    if (resumeOffset > 0) {
      headers['Range'] = 'bytes=' + resumeOffset + '-';
    }

    return withUiRequestDeadline(function (signal) {
      return fetch('/api/stream/' + videoId + '/fmt/' + formatId + '?token=' + token + '&offline=1', {
        headers: headers,
        signal: signal
      });
    }, 20000, 'Offline download did not start.')
      .then(function (resp) {
        if (!resp.ok && resp.status !== 206) throw new Error('Offline format request failed: HTTP ' + resp.status);
        // A server/CDN that ignores Range cannot be appended to a partial
        // format: doing so corrupts all subsequent byte offsets. Restart just
        // this format from zero while preserving the other format's progress.
        if (resumeOffset > 0 && resp.status !== 206) {
          if (resp.body) resp.body.cancel().catch(function () {});
          return withUiRequestDeadline(function () {
            return IDBHelpers.deleteFormat(key);
          }, 30000, 'Offline storage cleanup timed out.').then(function () {
            return downloadFormatToIDB(videoId, formatId, token);
          });
        }
        if (!resp.body) throw new Error('Offline format response had no body');
        var contentType = resp.headers.get('Content-Type') || 'application/octet-stream';
        var contentLength = resp.headers.get('Content-Length');
        var totalSize = resumeOffset + (contentLength ? parseInt(contentLength, 10) : 0);
        var totalChunks = Math.ceil(totalSize / CHUNK_SIZE) || 1;

        var reader = resp.body.getReader();
        var buffer = []; // array of Uint8Arrays
        var bufferBytes = 0;
        var chunkIndex = downloadedChunks;
        var chunksSinceMetaUpdate = 0;
        var receivedBytes = 0;
        var META_INTERVAL = 3; // update meta every 3 chunks

        function flushChunk(size) {
          // Assemble exactly `size` bytes from buffer into a Blob
          var parts = [];
          var needed = size;
          while (needed > 0 && buffer.length > 0) {
            var piece = buffer[0];
            if (piece.byteLength <= needed) {
              parts.push(piece);
              needed -= piece.byteLength;
              buffer.shift();
            } else {
              parts.push(piece.slice(0, needed));
              buffer[0] = piece.slice(needed);
              needed = 0;
            }
          }
          bufferBytes -= size;
          var blob = new Blob(parts, { type: contentType });
          var idx = chunkIndex;
          chunkIndex++;
          chunksSinceMetaUpdate++;

          var p = withUiRequestDeadline(function () {
            return IDBHelpers.putChunk(key, idx, blob);
          }, 30000, 'Writing the offline video timed out.');

          // Update meta periodically
          if (chunksSinceMetaUpdate >= META_INTERVAL) {
            chunksSinceMetaUpdate = 0;
            p = p.then(function () {
              return withUiRequestDeadline(function () {
                return IDBHelpers.putMeta(key, {
                  videoId: videoId,
                  formatId: formatId,
                  chunkSize: CHUNK_SIZE,
                  totalSize: totalSize,
                  contentType: contentType,
                  downloadedChunks: chunkIndex,
                  totalChunks: totalChunks,
                  done: false
                });
              }, 10000, 'Saving offline progress timed out.');
            });
          }
          return p;
        }

        function pump() {
          return withUiRequestDeadline(function () {
            return reader.read();
          }, 30000, 'Offline download stopped making progress.').catch(function (error) {
            try { reader.cancel(error).catch(function () {}); } catch (e) {}
            throw error;
          }).then(function (result) {
            if (result.done) {
              // Content-Length is not guaranteed on streamed/ranged responses.
              // The observed byte count is authoritative for the final range.
              totalSize = resumeOffset + receivedBytes;
              // Write remaining buffer as final chunk
              var finalPromise = Promise.resolve();
              if (bufferBytes > 0) {
                finalPromise = flushChunk(bufferBytes);
              }
              return finalPromise.then(function () {
                return withUiRequestDeadline(function () {
                  return IDBHelpers.putMeta(key, {
                    videoId: videoId,
                    formatId: formatId,
                    chunkSize: CHUNK_SIZE,
                    totalSize: totalSize,
                    contentType: contentType,
                    downloadedChunks: chunkIndex,
                    totalChunks: chunkIndex, // actual final count
                    done: true
                  });
                }, 10000, 'Finishing the offline copy timed out.');
              });
            }

            buffer.push(result.value);
            bufferBytes += result.value.byteLength;
            receivedBytes += result.value.byteLength;

            // Drain one full chunk at a time. The old synchronous `while`
            // appended promises without executing flushChunk(), so bufferBytes
            // never changed and the tab locked up once it reached 2 MB.
            function flushFullChunks() {
              if (bufferBytes < CHUNK_SIZE) return Promise.resolve();
              return flushChunk(CHUNK_SIZE).then(flushFullChunks);
            }
            return flushFullChunks().then(pump);
          });
        }

        // Write initial meta if starting fresh
        var initPromise = downloadedChunks === 0
          ? withUiRequestDeadline(function () {
              return IDBHelpers.putMeta(key, {
                videoId: videoId,
                formatId: formatId,
                chunkSize: CHUNK_SIZE,
                totalSize: totalSize,
                contentType: contentType,
                downloadedChunks: 0,
                totalChunks: totalChunks,
                done: false
              });
            }, 10000, 'Starting offline storage timed out.')
          : Promise.resolve();

        return initPromise.then(pump);
      });
  });
}

// Prepare a downloaded video for offline playback via the offline-bundle endpoint.
// Sends bundle to SW for caching (watch page HTML + MPD), downloads format files to IDB.
var _offlinePreparationInflight = {};
var _offlinePreparationQueue = [];
var _offlinePreparationActive = 0;
var OFFLINE_PREPARATION_CONCURRENCY = 1;
var OFFLINE_FORMAT_CONCURRENCY = 2;

function drainOfflinePreparationQueue() {
  while (_offlinePreparationActive < OFFLINE_PREPARATION_CONCURRENCY && _offlinePreparationQueue.length) {
    var job = _offlinePreparationQueue.shift();
    _offlinePreparationActive++;
    Promise.resolve().then(job.run).then(job.resolve, job.reject).then(function () {
      _offlinePreparationActive--;
      drainOfflinePreparationQueue();
    });
  }
}

function enqueueOfflinePreparation(run) {
  return new Promise(function (resolve, reject) {
    _offlinePreparationQueue.push({ run: run, resolve: resolve, reject: reject });
    drainOfflinePreparationQueue();
  });
}

function withOfflinePreparationLock(run) {
  // Keep separate tabs from copying the same large files at the same time.
  if (navigator.locks && navigator.locks.request) {
    return navigator.locks.request('my-youtube-offline-preparation', {
      mode: 'exclusive',
      ifAvailable: true
    }, function (lock) {
      if (!lock) throw new Error('Another tab is preparing an offline video');
      return run();
    });
  }
  return run();
}

function downloadOfflineFormats(videoId, formats, token) {
  var nextIndex = 0;
  var workerCount = Math.min(OFFLINE_FORMAT_CONCURRENCY, formats.length);
  var workers = [];

  function worker() {
    var index = nextIndex++;
    if (index >= formats.length) return Promise.resolve();
    return downloadFormatToIDB(videoId, formats[index], token).then(worker);
  }

  for (var i = 0; i < workerCount; i++) workers.push(worker());
  return Promise.all(workers);
}

function cacheOfflineBundleInWorker(bundle) {
  if (!navigator.serviceWorker) return Promise.reject(new Error('Service worker unavailable'));
  return withUiRequestDeadline(function () {
    return navigator.serviceWorker.ready;
  }, 10000, 'Service worker startup timed out.').then(function (registration) {
    var worker = navigator.serviceWorker.controller || registration.active;
    if (!worker) throw new Error('Service worker is not active');
    return new Promise(function (resolve, reject) {
      var channel = new MessageChannel();
      var timer = setTimeout(function () { reject(new Error('Offline bundle cache timed out')); }, 10000);
      channel.port1.onmessage = function (event) {
        clearTimeout(timer);
        if (event.data && event.data.ok) resolve();
        else reject(new Error(event.data && event.data.error || 'Offline bundle cache failed'));
      };
      worker.postMessage({ type: 'cache-offline-bundle', bundle: bundle }, [channel.port2]);
    });
  });
}

function runOfflinePreparation(videoId, token) {
  return withUiRequestDeadline(function (signal) {
    return fetch('/api/stream/' + videoId + '/offline-bundle?token=' + encodeURIComponent(token), {
      signal: signal
    }).then(function (r) { return r.ok ? r.json() : null; });
  }, 30000, 'Offline preparation took too long to start.')
    .then(function (bundle) {
      if (!bundle || !bundle.mpd || !bundle.formats || !bundle.formats.length) {
        throw new Error('Offline bundle is incomplete');
      }

      // Check storage quota before downloading format files
      var totalFormatSize = 0;
      if (bundle.formatSizes) {
        for (var f = 0; f < bundle.formats.length; f++) {
          totalFormatSize += (bundle.formatSizes[bundle.formats[f]] || 0);
        }
      }

      var startDownloads = function () {
        if (typeof IDBHelpers === 'undefined') throw new Error('IndexedDB helpers unavailable');
        var metadataRecord = normalizeOfflineVideoMetadata(bundle, videoId);
        metadataRecord.updated_at = Date.now();
        return withUiRequestDeadline(function () {
          return IDBHelpers.upsertDownloadRecords([metadataRecord]);
        }, 10000, 'Offline catalog update timed out.')
          .then(function () { return downloadOfflineFormats(videoId, bundle.formats, bundle.streamToken); })
          .then(function () { return cacheOfflineBundleInWorker(bundle); });
      };

      // Refuse partial writes under quota pressure. A failed preparation remains
      // retryable and is never marked as prefetched below.
      if (totalFormatSize > 0 && navigator.storage && navigator.storage.estimate) {
        return withUiRequestDeadline(function () {
          return navigator.storage.estimate();
        }, 10000, 'Browser storage check timed out.').then(function (est) {
          var available = (est.quota || 0) - (est.usage || 0);
          if (est.quota && available < totalFormatSize * 1.2) {
            throw new Error('Not enough browser storage for this offline video');
          }
          return startDownloads();
        });
      }
      return startDownloads();
    });
}

function prepareForOffline(videoId, token) {
  if (_offlinePreparationInflight[videoId]) return _offlinePreparationInflight[videoId];
  var task = enqueueOfflinePreparation(function () {
    return withOfflinePreparationLock(function () { return runOfflinePreparation(videoId, token); });
  });
  task = task.then(function (value) {
    delete _offlinePreparationInflight[videoId];
    return value;
  }, function (error) {
    delete _offlinePreparationInflight[videoId];
    throw error;
  });
  _offlinePreparationInflight[videoId] = task;
  return task;
}

function updateOfflinePreparationButton(button, state) {
  if (!button) return;
  button.classList.remove('preparing', 'ready', 'error');
  button.disabled = false;
  if (state === 'preparing') {
    button.classList.add('preparing');
    button.disabled = true;
    button.textContent = 'Preparing offline...';
  } else if (state === 'ready') {
    button.classList.add('ready');
    button.disabled = true;
    button.textContent = 'Available offline';
  } else if (state === 'error') {
    button.classList.add('error');
    button.textContent = 'Retry offline copy';
  } else {
    button.textContent = 'Make available offline';
  }
}

function bindOfflinePreparationButtons(preparedRecords) {
  var prepared = {};
  (preparedRecords || []).forEach(function (record) { prepared[record.video_id] = true; });
  document.querySelectorAll('.offline-prepare').forEach(function (button) {
    var card = button.closest('.download-card');
    var videoId = card && card.dataset.videoId;
    var streamToken = card && card.dataset.streamToken;
    if (!videoId || !streamToken) return;
    updateOfflinePreparationButton(button, prepared[videoId] ? 'ready' : 'idle');
    if (button.dataset.offlineBound) return;
    button.dataset.offlineBound = '1';
    button.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      updateOfflinePreparationButton(button, 'preparing');
      prepareForOffline(videoId, streamToken).then(function () {
        if (typeof IDBHelpers === 'undefined' || !IDBHelpers.setDownloadPrepared) {
          throw new Error('IndexedDB catalog unavailable');
        }
        return withUiRequestDeadline(function () {
          return IDBHelpers.setDownloadPrepared(videoId, true);
        }, 10000, 'Finishing the offline catalog timed out.');
      }).then(function () {
        updateOfflinePreparationButton(button, 'ready');
      }).catch(function (error) {
        updateOfflinePreparationButton(button, 'error');
        console.warn('[offline] preparation failed for ' + videoId + ':', error && error.message || error);
      });
    });
  });
}

function downloadCardMetadataRecord(card) {
  if (!card) return null;
  var videoId = card.dataset.videoId;
  if (!videoId) return null;
  var titleEl = card.querySelector('.video-title-name');
  var channelEl = card.querySelector('.video-channel-name');
  var badge = card.querySelector('.video-duration[data-video-id], .video-badge[data-video-id]');
  var views = card.querySelector('.video-views[data-video-id]');
  var published = card.querySelector('.video-time[data-video-id]');
  var record = {
    video_id: videoId,
    title: titleEl && titleEl.dataset.metadataFill !== 'true' ? titleEl.textContent : '',
    channel_title: channelEl && channelEl.dataset.metadataFill !== 'true' ? channelEl.textContent : '',
    channel_id: channelEl ? channelEl.dataset.channelId || '' : '',
    live_status: badge ? badge.dataset.liveStatus || 'not_live' : 'not_live',
    published_at: published ? published.dataset.published || '' : ''
  };
  var durationSeconds = Number(badge && badge.dataset.durationSeconds);
  if (Number.isFinite(durationSeconds) && durationSeconds >= 0) {
    record.duration_seconds = durationSeconds;
  }
  if (views && views.dataset.viewCountKnown === 'true') {
    record.view_count_known = true;
    var viewCount = Number(views.dataset.viewCount);
    record.view_count = Number.isFinite(viewCount) && viewCount >= 0 ? Math.floor(viewCount) : null;
  }
  return record;
}

var _offlineMetadataTimers = {};
function persistDownloadCardMetadata(videoId) {
  if (window.location.pathname !== '/downloads' || typeof IDBHelpers === 'undefined'
      || !IDBHelpers.upsertDownloadRecords) return;
  clearTimeout(_offlineMetadataTimers[videoId]);
  _offlineMetadataTimers[videoId] = setTimeout(function () {
    delete _offlineMetadataTimers[videoId];
    var card = document.querySelector('.download-card[data-video-id="' + videoId + '"]');
    var record = downloadCardMetadataRecord(card);
    if (record) IDBHelpers.upsertDownloadRecords([record]).catch(function () {});
  }, 100);
}

function cacheDownloadMetadata() {
  if (window.location.pathname !== '/downloads') return;
  var cards = document.querySelectorAll('.download-card');
  if (typeof IDBHelpers === 'undefined' || !IDBHelpers.upsertDownloadRecords) return;
  var records = [];
  cards.forEach(function (card) {
    var record = downloadCardMetadataRecord(card);
    if (record) records.push(record);
  });
  migrateLegacyOfflineCatalog()
    .then(function () { return IDBHelpers.upsertDownloadRecords(records); })
    .then(function () { return downloadRecordsForIds(records.map(function (record) { return record.video_id; })); })
    .then(bindOfflinePreparationButtons)
    .catch(function (error) {
      console.warn('[offline] catalog update failed:', error && error.message || error);
      bindOfflinePreparationButtons([]);
    });
}

// Relative time formatting ("8 hours ago", "3 days ago", etc.)
function timeAgo(date) {
  var timestamp = new Date(date).getTime();
  if (!Number.isFinite(timestamp)) return '';
  var s = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (s < 60) return 'just now';
  var m = Math.floor(s / 60);
  if (m < 60) return m + (m === 1 ? ' minute ago' : ' minutes ago');
  var h = Math.floor(m / 60);
  if (h < 24) return h + (h === 1 ? ' hour ago' : ' hours ago');
  var d = Math.floor(h / 24);
  if (d < 7) return d + (d === 1 ? ' day ago' : ' days ago');
  var w = Math.floor(d / 7);
  if (d < 30) return w + (w === 1 ? ' week ago' : ' weeks ago');
  var current = new Date();
  var published = new Date(timestamp);
  var mo = (current.getUTCFullYear() - published.getUTCFullYear()) * 12
    + current.getUTCMonth() - published.getUTCMonth();
  var currentProgress = [current.getUTCDate(), current.getUTCHours(), current.getUTCMinutes(), current.getUTCSeconds(), current.getUTCMilliseconds()];
  var publishedProgress = [published.getUTCDate(), published.getUTCHours(), published.getUTCMinutes(), published.getUTCSeconds(), published.getUTCMilliseconds()];
  for (var i = 0; i < currentProgress.length; i++) {
    if (currentProgress[i] === publishedProgress[i]) continue;
    if (currentProgress[i] < publishedProgress[i]) mo--;
    break;
  }
  mo = Math.max(0, mo);
  if (mo === 0) return w + (w === 1 ? ' week ago' : ' weeks ago');
  if (mo < 12) return mo + (mo === 1 ? ' month ago' : ' months ago');
  var y = Math.floor(mo / 12);
  return y + (y === 1 ? ' year ago' : ' years ago');
}

// Keep relative timestamps fresh — re-run timeAgo every 60s
var _timestampTimer = null;
function startTimestampRefresh() {
  if (_timestampTimer) clearInterval(_timestampTimer);
  function refreshTimestamps() {
    document.querySelectorAll('[data-published]').forEach(function (el) {
      if (!el.dataset.published) return;
      var prefix = el.dataset.datePrefix || '';
      if (!prefix) {
        var prefixMatch = String(el.textContent || '').match(/^(Started|Streamed|Premiered)\s+/);
        prefix = prefixMatch ? prefixMatch[0] : '';
      }
      el.dataset.datePrefix = prefix;
      el.textContent = prefix + timeAgo(el.dataset.published);
    });
  }
  refreshTimestamps();
  _timestampTimer = setInterval(refreshTimestamps, 60000);
}

// Format seconds as H:MM:SS or M:SS
function formatDuration(s) {
  s = Math.floor(s);
  var h = Math.floor(s / 3600);
  var m = Math.floor((s % 3600) / 60);
  var sec = s % 60;
  if (h > 0) return h + ':' + (m < 10 ? '0' : '') + m + ':' + (sec < 10 ? '0' : '') + sec;
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}

// Lazy-load thumbnails — only fetch when the image enters the viewport.
// Templates render <img data-src="..." class="lazy-thumb"> instead of src,
// so the browser doesn't fire 45+ requests on initial parse.
function _loadThumb(img) {
  img.onerror = function () { img.classList.add('thumb-error'); };
  img.src = img.dataset.src;
  img.removeAttribute('data-src');
  img.classList.remove('lazy-thumb');
}

var _thumbObserver = null;
function loadThumbnails() {
  var imgs = document.querySelectorAll('img.lazy-thumb[data-src]');
  if (!imgs.length) return;

  if ('IntersectionObserver' in window) {
    if (_thumbObserver) _thumbObserver.disconnect();
    _thumbObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          var img = entry.target;
          _loadThumb(img);
          _thumbObserver.unobserve(img);
        }
      });
    }, { rootMargin: '400px' });
    imgs.forEach(function (img) { _thumbObserver.observe(img); });
  } else {
    // Fallback: load all immediately
    imgs.forEach(function (img) {
      _loadThumb(img);
    });
  }
}

// Load the shared metadata envelope for visible video cards through a bounded
// one-shot stream. Display identity is requested only for cards that lack it;
// only time-sensitive live/upcoming cards retain a demand-driven status stream.
var _durationSources = [];
var _durationObserver = null;
var _videoStatusSources = [];
var _videoStatusIds = {};
var _videoStatusObserver = null;
var _pendingVideoStatusIds = {};
var _videoStatusFetchTimer = null;
function _closeDurationSources() {
  _durationSources.forEach(function (source) { source.close(); });
  _durationSources = [];
}
function _closeVideoStatusSources() {
  _videoStatusSources.forEach(function (entry) { entry.source.close(); });
  _videoStatusSources = [];
  _videoStatusIds = {};
  _pendingVideoStatusIds = {};
  clearTimeout(_videoStatusFetchTimer);
  _videoStatusFetchTimer = null;
  if (_videoStatusObserver) _videoStatusObserver.disconnect();
  _videoStatusObserver = null;
}
function _formatThumbnailViewCount(viewCount, liveStatus) {
  var count = Number(viewCount);
  if (!Number.isFinite(count) || count < 0) return '';
  return Math.floor(count).toLocaleString()
    + (liveStatus === 'is_live' ? ' watching' : ' views');
}
function _applyThumbnailMetadata(metadata) {
  var videoId = metadata && metadata.id;
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) return;
  var duration = Number(metadata.duration) || 0;
  var liveStatus = metadata.liveStatus || 'not_live';
  document.querySelectorAll('.video-duration[data-video-id="' + videoId + '"], .video-badge[data-video-id="' + videoId + '"]').forEach(function (badge) {
    badge.dataset.liveStatus = liveStatus;
    badge.dataset.durationSeconds = duration;
    if (liveStatus === 'is_live') {
      badge.className = 'video-badge live';
      badge.textContent = 'LIVE';
    } else if (liveStatus === 'is_upcoming') {
      badge.className = 'video-badge upcoming';
      badge.textContent = 'UPCOMING';
    } else {
      badge.className = 'video-duration';
      badge.textContent = duration > 0 ? formatDuration(duration) : '';
    }
  });
  if (metadata.viewCountKnown) {
    document.querySelectorAll('.video-views[data-video-id="' + videoId + '"]').forEach(function (views) {
      views.dataset.viewCountKnown = 'true';
      var viewCount = Number(metadata.viewCount);
      if (Number.isFinite(viewCount) && viewCount >= 0) views.dataset.viewCount = Math.floor(viewCount);
      else delete views.dataset.viewCount;
      views.textContent = _formatThumbnailViewCount(metadata.viewCount, liveStatus);
    });
  }
  var publishedAtMs = Date.parse(String(metadata.publishedAt || ''));
  if (Number.isFinite(publishedAtMs)) {
    var normalizedPublishedAt = new Date(publishedAtMs).toISOString();
    document.querySelectorAll('.video-time[data-video-id="' + videoId + '"]').forEach(function (date) {
      date.dataset.published = normalizedPublishedAt;
      date.textContent = timeAgo(normalizedPublishedAt);
    });
  }
  if (metadata.title) {
    document.querySelectorAll('.video-title-name[data-video-id="' + videoId + '"][data-metadata-fill="true"]').forEach(function (title) {
      title.textContent = metadata.title;
      title.dataset.metadataFill = 'false';
    });
  }
  document.querySelectorAll('.video-channel-name[data-video-id="' + videoId + '"]').forEach(function (channel) {
    if (metadata.channelId) channel.dataset.channelId = metadata.channelId;
    if (metadata.channelTitle && channel.dataset.metadataFill === 'true') {
      channel.textContent = metadata.channelTitle;
      channel.dataset.metadataFill = 'false';
    }
  });
  if (metadata.categoryId) {
    document.querySelectorAll('.video-card[data-video-id="' + videoId + '"]').forEach(function (card) {
      card.dataset.uploadCategoryId = metadata.categoryId;
      if (metadata.categoryTitle) card.dataset.uploadCategoryTitle = metadata.categoryTitle;
    });
  }
  persistDownloadCardMetadata(videoId);
}
function _applyVideoBadgeState(videoId, duration, liveStatus) {
  _applyThumbnailMetadata({ id: videoId, duration: duration, liveStatus: liveStatus });
}
function _openVideoStatusSources(ids) {
  if (!window.EventSource || document.hidden) return;
  var freshIds = ids.filter(function (id) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || _videoStatusIds[id]) return false;
    _videoStatusIds[id] = true;
    return true;
  });
  for (var i = 0; i < freshIds.length; i += 20) {
    (function (chunk) {
      var source = new EventSource('/api/events/video-status?ids=' + chunk.join(','));
      var entry = { source: source, ids: {} };
      chunk.forEach(function (id) { entry.ids[id] = true; });
      _videoStatusSources.push(entry);
      function removeSource() {
        source.close();
        var index = _videoStatusSources.indexOf(entry);
        if (index !== -1) _videoStatusSources.splice(index, 1);
        Object.keys(entry.ids).forEach(function (id) { delete _videoStatusIds[id]; });
        entry.ids = {};
      }
      source.addEventListener('status', function (event) {
        try {
          var status = JSON.parse(event.data);
          if (!entry.ids[status.id]) return;
          status.viewCountKnown = status.viewCountKnown !== false;
          _applyThumbnailMetadata(status);
          if (status.liveStatus !== 'is_live' && status.liveStatus !== 'is_upcoming') {
            delete entry.ids[status.id];
            delete _videoStatusIds[status.id];
            if (!Object.keys(entry.ids).length) removeSource();
          }
        } catch (err) {}
      });
      source.addEventListener('expired', function () {
        removeSource();
        _monitorVideoStatuses();
      });
    })(freshIds.slice(i, i + 20));
  }
}
function _flushVideoStatusIds() {
  _videoStatusFetchTimer = null;
  var ids = Object.keys(_pendingVideoStatusIds);
  _pendingVideoStatusIds = {};
  if (ids.length) _openVideoStatusSources(ids);
}
function _monitorVideoStatuses() {
  if (!window.EventSource || document.hidden) return;
  var badges = Array.from(document.querySelectorAll('.video-badge.live[data-video-id], .video-badge.upcoming[data-video-id]'));
  badges = badges.filter(function (badge) { return !_videoStatusIds[badge.dataset.videoId]; });
  if (!badges.length) return;
  if ('IntersectionObserver' in window) {
    if (!_videoStatusObserver) {
      _videoStatusObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          var videoId = entry.target.dataset.videoId;
          if (videoId && !_videoStatusIds[videoId]) _pendingVideoStatusIds[videoId] = true;
          _videoStatusObserver.unobserve(entry.target);
        });
        clearTimeout(_videoStatusFetchTimer);
        _videoStatusFetchTimer = setTimeout(_flushVideoStatusIds, 100);
      }, { rootMargin: '300px' });
    }
    badges.forEach(function (badge) { _videoStatusObserver.observe(badge); });
  } else {
    _openVideoStatusSources(badges.map(function (badge) { return badge.dataset.videoId; }));
  }
}
function loadDurations(refreshAll) {
  // A fresh page/runtime owns a fresh set of streams. Individual chunks opened
  // by this invocation must coexist, otherwise the 51st visible badge cancels
  // the first 50-item request before it can finish.
  _closeDurationSources();
  _closeVideoStatusSources();
  _monitorVideoStatuses();
  var badges = Array.from(document.querySelectorAll('.video-duration[data-video-id], .video-badge[data-video-id]'));
  var pending = badges.filter(function (badge) {
    if (!badge.dataset.videoId) return false;
    if (refreshAll || !badge.textContent.trim()) return true;
    return Boolean(document.querySelector(
      '.video-views[data-video-id="' + badge.dataset.videoId + '"]'
    ));
  });
  if (!pending.length) return;

  // Use Intersection Observer to only fetch durations for visible badges
  if ('IntersectionObserver' in window && !refreshAll) {
    if (_durationObserver) _durationObserver.disconnect();
    var visibleIds = {};
    var allBadgeMap = {};
    pending.forEach(function (badge) {
      var vid = badge.dataset.videoId;
      if (!allBadgeMap[vid]) allBadgeMap[vid] = [];
      allBadgeMap[vid].push(badge);
    });
    var fetchTimer = null;
    function flushVisible() {
      var ids = Object.keys(visibleIds);
      if (!ids.length) return;
      visibleIds = {};
      // Keep cosmetic enrichment batches small so abandoned navigations do not
      // leave a large amount of metadata work behind on the server.
      for (var i = 0; i < ids.length; i += 20) {
        var chunk = ids.slice(i, i + 20);
        var batchMap = {};
        chunk.forEach(function (id) { batchMap[id] = allBadgeMap[id] || []; });
        _fetchDurations(chunk, batchMap);
      }
    }
    _durationObserver = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          var vid = entry.target.dataset.videoId;
          if (vid) visibleIds[vid] = true;
          _durationObserver.unobserve(entry.target);
        }
      });
      // Batch: wait 100ms for more entries before fetching
      clearTimeout(fetchTimer);
      fetchTimer = setTimeout(flushVisible, 100);
    }, { rootMargin: '300px' });
    pending.forEach(function (badge) { _durationObserver.observe(badge); });
    return;
  }

  // Fallback: fetch all at once, chunked to the server enrichment budget
  var ids = [];
  var badgeMap = {};
  pending.forEach(function (badge) {
    var vid = badge.dataset.videoId;
    if (!badgeMap[vid]) { badgeMap[vid] = []; ids.push(vid); }
    badgeMap[vid].push(badge);
  });
  for (var i = 0; i < ids.length; i += 20) {
    var chunk = ids.slice(i, i + 20);
    var chunkMap = {};
    chunk.forEach(function (id) { chunkMap[id] = badgeMap[id]; });
    _fetchDurations(chunk, chunkMap);
  }
}

function _fetchDurations(ids, badgeMap) {
  var identityIds = ids.filter(function (id) {
    return Boolean(document.querySelector(
      '.video-title-name[data-video-id="' + id + '"][data-metadata-fill="true"], '
      + '.video-channel-name[data-video-id="' + id + '"][data-metadata-fill="true"]'
    ));
  });
  var url = '/api/stream/durations-live?ids=' + ids.join(',');
  if (identityIds.length) url += '&identity=' + identityIds.join(',');
  var es = new EventSource(url);
  _durationSources.push(es);
  function removeSource() {
    var index = _durationSources.indexOf(es);
    if (index !== -1) _durationSources.splice(index, 1);
  }
  es.onmessage = function (e) {
    try {
      var d = JSON.parse(e.data);
      _applyThumbnailMetadata({
        id: d.id,
        duration: Number(d.duration) || 0,
        liveStatus: d.live_status || 'not_live',
        viewCount: d.view_count,
        viewCountKnown: d.view_count_known === true || d.view_count !== undefined,
        publishedAt: d.published_at,
        title: d.title,
        channelTitle: d.channel_title,
        channelId: d.channel_id,
        categoryId: d.category_id,
        categoryTitle: d.category_title
      });
      if (d.live_status === 'is_live' || d.live_status === 'is_upcoming') _monitorVideoStatuses();
    } catch (err) {}
  };
  es.addEventListener('done', function () {
    es.close();
    removeSource();
  });
  es.onerror = function () {
    es.close();
    removeSource();
  };
}

document.addEventListener('visibilitychange', function () {
  if (document.hidden) _closeVideoStatusSources();
  else _monitorVideoStatuses();
});
window.addEventListener('pagehide', _closeVideoStatusSources);

// Load watch progress bars for video thumbnails
function loadWatchProgress(root) {
  var scope = root && root.querySelectorAll ? root : document;
  var els = scope.querySelectorAll('[data-progress-id]');
  if (!els.length) return;
  var ids = [];
  var elMap = {};
  els.forEach(function (el) {
    var vid = el.dataset.progressId;
    if (!elMap[vid]) { elMap[vid] = []; ids.push(vid); }
    elMap[vid].push(el);
  });
  for (var i = 0; i < ids.length; i += 50) {
    var chunk = ids.slice(i, i + 50);
    (function (batch) {
      fetch('/api/watch-times', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: batch })
      }).then(function (r) { return r.json(); }).then(function (data) {
        for (var vid in data) {
          var wt = data[vid];
          if (!wt || !wt.last_position || !wt.duration) continue;
          var pct = Math.min(100, (wt.last_position / wt.duration) * 100);
          (elMap[vid] || []).forEach(function (el) {
            el.style.width = pct + '%';
          });
        }
      }).catch(function () {});
    })(chunk);
  }
}

// A page opens one bounded event stream only while it has background work.
// Native EventSource reconnects a broken transport; this is not an application
// poll, and the deadline below prevents a permanently orphaned connection.
function initPageRefresh() {
  if (window._pageRefreshCleanup) window._pageRefreshCleanup();
  var marker = document.querySelector('[data-page-refresh-events]');
  if (!marker) return;
  function showRefreshFailure() {
    var statusId = marker.dataset.pageRefreshStatus;
    var status = statusId ? document.getElementById(statusId) : null;
    if (!status) return;
    status.setAttribute('role', 'alert');
    status.replaceChildren();
    var message = document.createElement('p');
    message.className = 'error';
    message.textContent = 'Subscription refresh took too long.';
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Try again';
    retry.addEventListener('click', function () { window.location.reload(); });
    status.appendChild(message);
    status.appendChild(retry);
  }
  if (!window.EventSource) {
    showRefreshFailure();
    return;
  }
  var source = new EventSource(marker.dataset.pageRefreshEvents);
  var settled = false;
  var maxAgeMs = Number(window.__pageRefreshMaxAgeMs) || 11 * 60 * 1000;
  var deadline = setTimeout(failRefresh, maxAgeMs);
  window._pageRefreshSource = source;
  function cleanup() {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    source.close();
    window.removeEventListener('pagehide', cleanup);
    if (window._pageRefreshSource === source) window._pageRefreshSource = null;
    if (window._pageRefreshCleanup === cleanup) window._pageRefreshCleanup = null;
  }
  function refreshPage() {
    cleanup();
    if (!marker.isConnected) return;
    if (window._refreshCurrentPage) window._refreshCurrentPage();
    else window.location.reload();
  }
  function failRefresh() {
    cleanup();
    if (marker.isConnected) showRefreshFailure();
  }
  window._pageRefreshCleanup = cleanup;
  source.addEventListener('changed', function () {
    // Today uses the first partial batch to replace its cold empty state. Once
    // cards are visible, keep the same stream open and wait for `ready` rather
    // than blinking the grid for every later progress batch.
    if (marker.dataset.pageRefreshOnChange === 'if-empty'
        && document.querySelector('.video-grid')) return;
    refreshPage();
  });
  source.addEventListener('ready', refreshPage);
  source.addEventListener('failed', failRefresh);
  source.addEventListener('expired', failRefresh);
  // Let EventSource recover a transient disconnect and resume the same
  // one-shot task stream. Terminal events and the deadline still close it.
  source.onerror = function () {};
  window.addEventListener('pagehide', cleanup, { once: true });
}

// Pjax navigation + loading bar
(function () {
  var bar, fastInterval, slowInterval, finishTimeout;

  function clearBarTimers() {
    if (fastInterval) { clearInterval(fastInterval); fastInterval = null; }
    if (slowInterval) { clearInterval(slowInterval); slowInterval = null; }
    if (finishTimeout) { clearTimeout(finishTimeout); finishTimeout = null; }
  }

  function appendBar() {
    if (!bar) return;
    if (document.body) { document.body.appendChild(bar); return; }
    // Body not ready yet (script in <head>) — wait for it
    var observer = new MutationObserver(function () {
      if (document.body) { observer.disconnect(); document.body.appendChild(bar); }
    });
    observer.observe(document.documentElement, { childList: true });
  }

  function startBar() {
    clearBarTimers();
    if (bar) bar.remove();
    bar = document.createElement('div');
    bar.className = 'top-loading-bar';
    bar.style.width = '0%';
    appendBar();
    var width = 0;
    // Fast phase: 0 → 70%
    fastInterval = setInterval(function () {
      if (!bar) { clearInterval(fastInterval); fastInterval = null; return; }
      width += 3;
      if (width >= 70) {
        clearInterval(fastInterval);
        fastInterval = null;
        // Slow phase: trickle toward 95%
        slowInterval = setInterval(function () {
          if (!bar) { clearInterval(slowInterval); slowInterval = null; return; }
          width += 0.3;
          if (width >= 95) { clearInterval(slowInterval); slowInterval = null; }
          bar.style.width = width + '%';
        }, 100);
      }
      if (bar) bar.style.width = width + '%';
    }, 30);
  }

  function finishBar() {
    clearBarTimers();
    if (!bar) return;
    var finishedBar = bar;
    bar.style.width = '100%';
    bar.classList.add('done');
    finishTimeout = setTimeout(function () {
      finishTimeout = null;
      finishedBar.remove();
      if (bar === finishedBar) bar = null;
    }, 600);
  }

  // Set bar to a specific percentage (used by player to reflect extraction progress)
  window._setLoadBarProgress = function (pct) {
    if (fastInterval) { clearInterval(fastInterval); fastInterval = null; }
    if (slowInterval) { clearInterval(slowInterval); slowInterval = null; }
    if (!bar) return;
    bar.style.width = Math.min(95, pct) + '%';
  };

  window._startLoadBar = startBar;
  window._finishLoadingBar = finishBar;
  window._resetLoadingBar = function () {
    clearBarTimers();
    if (bar) { bar.remove(); bar = null; }
    window._finishLoadingBar = finishBar;
  };

  function scrollActiveNavIntoView() {
    var navLinks = document.querySelector('.nav-links');
    var activeLink = navLinks && navLinks.querySelector('a.active');
    if (!navLinks || !activeLink || navLinks.scrollWidth <= navLinks.clientWidth) return;
    var targetLeft = activeLink.offsetLeft - (navLinks.clientWidth - activeLink.offsetWidth) / 2;
    navLinks.scrollLeft = Math.max(0, Math.min(targetLeft, navLinks.scrollWidth - navLinks.clientWidth));
  }

  function updateActiveNav() {
    var path = window.location.pathname;
    document.querySelectorAll('.nav-links a:not(.nav-logout)').forEach(function (a) {
      var href = a.getAttribute('href');
      if (href === '/' && path === '/') {
        a.classList.add('active');
      } else if (href !== '/' && path.startsWith(href)) {
        a.classList.add('active');
      } else {
        a.classList.remove('active');
      }
    });
    scrollActiveNavIntoView();
  }
  window._scrollActiveNavIntoView = scrollActiveNavIntoView;

  // Destroy active player before navigating away to stop buffering
  function destroyPlayer() {
    if (window.PlayerRuntimeRegistry && window.PlayerRuntimeRegistry.dispose) {
      if (window.PlayerRuntimeRegistry.dispose('navigation')) {
        clearVisiblePlayerDeadline();
        return;
      }
    } else if (window._cleanupPlayer) {
      try { window._cleanupPlayer(); } catch (e) {}
      window._cleanupPlayer = null;
    }
    var activeEngine = resolvePlayerRuntime('engine', '_playerEngine');
    if (activeEngine) {
      if (activeEngine.destroy) activeEngine.destroy();
      window._playerEngine = null;
    }
    window._player = null;
    window._playerSeekTo = null;
    window.__inlineMPD = null;
    window.__inlineMPDConsumedAt = 0;
    window.__engine = null;
    window.__player = null;
    if (window._playerKeydown) {
      document.removeEventListener('keydown', window._playerKeydown);
      window._playerKeydown = null;
    }
    if (window._stallTimer) {
      clearInterval(window._stallTimer);
      window._stallTimer = null;
    }
    if (window._detailsSource) {
      window._detailsSource.close();
      window._detailsSource = null;
    }
    if (window._detailsVisibilityHandler) {
      document.removeEventListener('visibilitychange', window._detailsVisibilityHandler);
      window._detailsVisibilityHandler = null;
    }
    if (window._cleanupLiveChat) {
      try { window._cleanupLiveChat(); } catch (e) {}
      window._cleanupLiveChat = null;
    }
    _closeVideoStatusSources();
    if (window._watchTimeSaveTimer) {
      clearInterval(window._watchTimeSaveTimer);
      window._watchTimeSaveTimer = null;
    }
    window._chapterList = null;
    window._subtitleList = null;
    window._captionCues = null;
    window._linkifyDescriptionTimestamps = null;
    if (window._stopStatusEvents) { window._stopStatusEvents(); window._stopStatusEvents = null; }
    _closeDurationSources();
  }

  var navigationTimeoutMs = Number(window.__navigationTimeoutMs) || 12000;
  var headResourceTimeoutMs = Number(window.__headResourceTimeoutMs) || 10000;

  function waitForHeadResource(el, key) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timeout = setTimeout(function () {
        if (settled) return;
        settled = true;
        el.dataset.pjaxResourceState = 'failed';
        el.remove();
        reject(new Error('Timed out loading ' + key));
      }, headResourceTimeoutMs);

      function finish(ok) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        el.dataset.pjaxResourceState = ok ? 'loaded' : 'failed';
        if (!ok) el.remove();
        if (ok) resolve();
        else reject(new Error('Failed to load ' + key));
      }

      el.addEventListener('load', function () { finish(true); }, { once: true });
      el.addEventListener('error', function () { finish(false); }, { once: true });
    });
  }

  // Inject <head> resources from a fetched page. In-flight scripts must be
  // awaited by later navigations; merely finding their element is not proof
  // that the runtime is ready yet.
  function injectHeadResources(doc) {
    var promises = [];
    doc.querySelectorAll('head link[rel="stylesheet"], head script[src]').forEach(function (el) {
      var key = el.tagName === 'LINK' ? el.getAttribute('href') : el.getAttribute('src');
      if (!key) return;
      var selector = el.tagName === 'LINK'
        ? 'link[rel="stylesheet"][href="' + key + '"]'
        : 'script[src="' + key + '"]';
      var existing = document.head.querySelector(selector);
      if (existing) {
        if (existing.dataset.pjaxResourceState === 'loading') {
          promises.push(waitForHeadResource(existing, key));
        } else if (el.tagName === 'SCRIPT'
          && key.indexOf('/native-player-engine.js') !== -1
          && !window.PlayerEngine
          && document.readyState !== 'loading') {
          // A completed script element without its expected global most likely
          // failed. Remove it so this navigation gets a real retry.
          existing.remove();
          existing = null;
        } else {
          return;
        }
      }
      if (existing) return;
      var clone = document.createElement(el.tagName);
      if (el.tagName === 'LINK') {
        clone.rel = 'stylesheet';
        clone.href = key;
      } else {
        clone.src = key;
        clone.async = false;
      }
      clone.dataset.pjaxResourceState = 'loading';
      promises.push(waitForHeadResource(clone, key));
      document.head.appendChild(clone);
    });
    return promises.length > 0 ? Promise.all(promises) : Promise.resolve();
  }

  var navigationSeq = 0;
  var navigationController = null;
  var navigationTimeoutId = 0;

  function clearNavigationRequest(controller, timeoutId) {
    if (timeoutId) clearTimeout(timeoutId);
    if (navigationTimeoutId === timeoutId) navigationTimeoutId = 0;
    if (navigationController === controller) navigationController = null;
  }

  function abortNavigationRequest() {
    if (navigationTimeoutId) {
      clearTimeout(navigationTimeoutId);
      navigationTimeoutId = 0;
    }
    if (navigationController) {
      try { navigationController.abort(); } catch (e) {}
      navigationController = null;
    }
  }

  function invalidateNavigation() {
    navigationSeq++;
    abortNavigationRequest();
  }

  function resetNavigationLoadState() {
    if (window._resetLoadingBar) window._resetLoadingBar();
    resetShellLoadState();
  }

  function isWatchDocumentUrl(url) {
    return url.pathname === '/watch'
      || url.pathname.startsWith('/watch/')
      || url.pathname.startsWith('/live/');
  }

  function recordWatchTap(url, timestamp, link) {
    var videoId = url.searchParams.get('v') || url.pathname.split('/').pop();
    if (!/^[\w-]{11}$/.test(videoId)) return;
    var now = performance.now();
    var elapsed = timestamp > 0 && timestamp <= now ? timestamp : now;
    if (watchPress && watchPress.href === url.href && now - watchPress.at < 2000) elapsed = watchPress.at;
    watchPress = null;
    var title = link.querySelector('.video-title-name');
    try {
      sessionStorage.setItem('watchTap', JSON.stringify({ id: videoId, at: performance.timeOrigin + elapsed,
        title: title ? title.textContent.trim().slice(0, 300) : '' }));
    } catch (ignore) {}
    return elapsed;
  }

  function authenticationRedirectUrl(response) {
    if (!response || !response.redirected || !response.url) return '';
    try {
      var finalUrl = new URL(response.url, window.location.origin);
      if (finalUrl.origin !== window.location.origin) return '';
      return finalUrl.pathname === '/auth/login' ? finalUrl.href : '';
    } catch (e) {
      return '';
    }
  }

  function swapContent(html, seq, options) {
    options = options || {};
    var playbackHandoff = options.playbackHandoff || null;
    var selection = options.selection;
    if (seq && seq !== navigationSeq) return Promise.resolve(false);
    if (!playbackHandoff) destroyPlayer();
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var playerRuntimeScript = playbackHandoff || selection
      ? doc.querySelector('head script[src*="player-page"]')
      : null;
    if (selection) {
      var bootstrap = doc.querySelector('main #player-bootstrap');
      var app = doc.querySelector('head script[src*="/app.js"]');
      if (!playerRuntimeScript || !bootstrap || !doc.querySelector('main video#player')
          || JSON.parse(bootstrap.content.textContent).videoId !== selection.id
          || (app && _appScriptPath && app.getAttribute('src') !== _appScriptPath)) {
        throw new Error('Watch document requires a full navigation');
      }
    }
    // The watch runtime must execute only after the buffered video is installed
    // in the new main. A rolling deploy may give it a new asset URL, so remove
    // it from generic head injection and run it explicitly below.
    if (playerRuntimeScript) playerRuntimeScript.remove();
    var resourcesReady = injectHeadResources(doc);
    var newMain = doc.querySelector('main');
    if (!newMain) return Promise.reject(new Error('Navigation response did not contain <main>'));
    var newTitle = doc.querySelector('title');
    if (newTitle) {
      document.title = newTitle.textContent;
    }
    // Wait for all head resources (CSS + JS) before swapping DOM and running scripts
    // so the page is never shown unstyled
    return resourcesReady.then(function () {
      if (seq && seq !== navigationSeq) return false;
      if (playbackHandoff) {
        playbackHandoff.adopting = true;
        window.__preparedPlaybackHandoff = playbackHandoff;
        // Keep the successor alive while disposing the completed player. The
        // handoff video may already be visible in the old player container.
        if (playbackHandoff.video && playbackHandoff.video.parentNode) {
          playbackHandoff.video.parentNode.removeChild(playbackHandoff.video);
        }
        destroyPlayer();
      }
      var currentMain = document.querySelector('main');
      if (!currentMain) throw new Error('Current page did not contain <main>');
      if (selection) {
        history.pushState({}, '', selection.href);
        selection.pushed = true;
      }
      currentMain.className = newMain.className;
      currentMain.innerHTML = newMain.innerHTML;
      if (selection) {
        var slot = currentMain.querySelector('video#player');
        selection.video.removeAttribute('style');
        Array.from(slot.attributes).forEach(function (attr) {
          if (attr.name !== 'src') selection.video.setAttribute(attr.name, attr.value);
        });
        slot.replaceWith(selection.video);
        window.scrollTo(0, 0);
        armVisiblePlayerDeadline();
      }
      if (playbackHandoff && playbackHandoff.video) {
        var placeholderVideo = currentMain.querySelector('#player');
        if (!placeholderVideo) throw new Error('Prepared watch response did not contain a player');
        playbackHandoff.video.id = 'player';
        playbackHandoff.video.className = 'player-video';
        playbackHandoff.video.removeAttribute('style');
        playbackHandoff.video.removeAttribute('aria-hidden');
        placeholderVideo.replaceWith(playbackHandoff.video);
      }
      updateActiveNav();
      initComments();
      initLiveChat();
      initTags();
      initDismiss();
      initBoost();
      initWatchLater();
      initMute();
      initRating();
      initTopicFilters();
      initResetRecommendations();
      initExploreClickTracking();
      initViewportImpressions();
      loadThumbnails();
      loadDurations();
      loadWatchProgress();
      initPageRefresh();
      startTimestampRefresh();
      cacheDownloadMetadata();
      var scripts = document.querySelectorAll('main script');
      scripts.forEach(function (s) {
        var ns = document.createElement('script');
        if (_documentScriptNonce) ns.nonce = _documentScriptNonce;
        ns.textContent = s.textContent;
        s.parentNode.replaceChild(ns, s);
      });
      if (!playerRuntimeScript) return true;
      return new Promise(function (resolve, reject) {
        var script = document.createElement('script');
        if (_documentScriptNonce) script.nonce = _documentScriptNonce;
        var source = playerRuntimeScript.getAttribute('src') || '';
        script.src = selection ? source : source + (source.indexOf('?') === -1 ? '?' : '&')
          + 'handoff=' + encodeURIComponent(String(seq || Date.now()));
        script.async = false;
        script.onload = function () { script.remove(); resolve(true); };
        script.onerror = function () {
          script.remove();
          reject(new Error('Prepared player runtime failed to initialize'));
        };
        document.head.appendChild(script);
      });
    });
  }

  // WebKit needs play() in the original click handler. Start the actual media
  // element and source here, then give both to the watch runtime on this page.
  function startTappedWatch(link, url, event) {
    var ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (!ios || !event.isTrusted || _isOffline || !navigator.onLine || document.hidden
        || document.getElementById('player') || url.pathname !== '/watch'
        || !link.closest('main') || !window.AbortController) return false;
    var id = url.searchParams.get('v');
    if (!/^[\w-]{11}$/.test(id || '')) return false;
    var Source = [window.MediaSource, window.ManagedMediaSource].find(function (item) {
      return typeof item === 'function' && typeof item.isTypeSupported === 'function';
    });
    if (!Source) return false;
    var video = document.createElement('video');
    var selection = { video: video, id: id, href: url.href, managed: Source !== window.MediaSource };
    selection.release = function () {
      if (selection.objectUrl) URL.revokeObjectURL(selection.objectUrl);
      selection.objectUrl = null;
      selection.source = null;
      if (selection.managed) {
        video.disableRemotePlayback = false;
        video.removeAttribute('disableremoteplayback');
      }
    };
    function discard(cancelled) {
      if (selection.adopted || selection.discarded) return;
      selection.discarded = true;
      if (cancelled) {
        try {
          var tap = JSON.parse(sessionStorage.getItem('watchTap'));
          if (tap && tap.id === id && tap.at === performance.timeOrigin + selection.tapAt) {
            sessionStorage.removeItem('watchTap');
          }
        } catch (ignore) {}
      }
      selection.release();
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
    }
    try {
      video.playsInline = true;
      video.preload = 'auto';
      try { video.muted = localStorage.getItem('player-muted-v2') === '1'; } catch (ignore) {}
      if (selection.managed) {
        video.disableRemotePlayback = true;
        video.setAttribute('disableremoteplayback', '');
      }
      selection.source = new Source();
      selection.objectUrl = URL.createObjectURL(selection.source);
      var thumb = link.querySelector('img');
      var rect = (thumb || link).getBoundingClientRect();
      if (thumb && thumb.currentSrc) video.poster = thumb.currentSrc;
      Object.assign(video.style, { position: 'fixed', pointerEvents: 'none', objectFit: 'cover',
        top: rect.top + 'px', left: rect.left + 'px', width: rect.width + 'px', height: rect.height + 'px' });
      document.body.appendChild(video);
      video._watchSelection = selection;
      video.src = selection.objectUrl;
      video.addEventListener('play', function () { selection.playAt = performance.now(); }, { once: true });
      selection.requestAt = performance.now();
      selection.result = Promise.resolve(video.play()).then(function () { return 'accepted'; }, function (error) {
        return error && error.name === 'NotAllowedError' ? 'blocked' : 'interrupted';
      }).then(function (result) {
        selection.outcome = result;
        selection.resultAt = performance.now();
        return result;
      });
    } catch (error) {
      discard();
      return false;
    }
    event.preventDefault();
    if (window._pageRefreshCleanup) window._pageRefreshCleanup();
    startBar();
    if (window._startLoadTimer) window._startLoadTimer();
    selection.tapAt = recordWatchTap(url, event.timeStamp, link);
    abortNavigationRequest();
    var seq = ++navigationSeq;
    var controller = navigationController = new AbortController();
    var timedOut = false;
    controller.signal.addEventListener('abort', function () { discard(!timedOut); }, { once: true });
    var timeout = navigationTimeoutId = setTimeout(function () {
      timedOut = true;
      controller.abort();
    }, navigationTimeoutMs);
    fetch(url.href, { headers: { Accept: 'text/html' }, signal: controller.signal, priority: 'high' })
      .then(function (response) {
        if (!response.ok || response.redirected || response.headers.get('X-SW-Fallback') === '1') {
          throw new Error('Watch document unavailable');
        }
        return response.text();
      }).then(function (html) {
        if (seq !== navigationSeq) return;
        clearTimeout(timeout);
        return swapContent(html, seq, { selection: selection });
      }).then(function () {
        if (seq !== navigationSeq) return;
        if (!selection.adopted) throw new Error('Watch runtime unavailable');
        clearNavigationRequest(controller, timeout);
      }).catch(function () {
        discard();
        if (seq !== navigationSeq) return;
        clearNavigationRequest(controller, timeout);
        if (selection.pushed) window.location.replace(url.href);
        else window.location.assign(url.href);
      });
    return true;
  }

  // Promote an already-buffered queue successor while its watch document is
  // fetched in the background. The media element remains alive across the DOM
  // swap, so the new page adopts the existing MediaSource instead of loading it
  // again from an empty buffer.
  window._navigatePreparedWatch = async function (href, playbackHandoff) {
    var targetUrl = new URL(href, window.location.origin);
    if (targetUrl.origin !== window.location.origin
      || !isWatchDocumentUrl(targetUrl)
      || !playbackHandoff
      || !playbackHandoff.ready
      || !playbackHandoff.video
      || !playbackHandoff.engine) {
      throw new Error('Invalid prepared watch navigation');
    }
    abortNavigationRequest();
    var seq = ++navigationSeq;
    var controller = window.AbortController ? new AbortController() : null;
    navigationController = controller;
    var timeoutId = controller ? setTimeout(function () { controller.abort(); }, navigationTimeoutMs) : 0;
    navigationTimeoutId = timeoutId;
    try {
      var fetchOptions = { headers: { Accept: 'text/html' } };
      if (controller) fetchOptions.signal = controller.signal;
      var response = await fetch(targetUrl.href, fetchOptions);
      if (seq !== navigationSeq) return false;
      var authRedirect = authenticationRedirectUrl(response);
      if (authRedirect) throw new Error('Prepared watch authentication expired');
      if (!response.ok || response.headers.get('X-SW-Fallback') === '1') {
        throw new Error('Prepared watch document unavailable');
      }
      var html = await response.text();
      clearNavigationRequest(controller, timeoutId);
      timeoutId = 0;
      if (seq !== navigationSeq) return false;
      history.pushState({}, '', targetUrl.href);
      await swapContent(html, seq, { playbackHandoff: playbackHandoff });
      if (seq !== navigationSeq) return false;
      window.scrollTo(0, 0);
      return true;
    } catch (error) {
      clearNavigationRequest(controller, timeoutId);
      throw error;
    }
  };

  async function navigate(href, options) {
    options = options || {};
    var targetUrl = new URL(href, window.location.origin);
    if (isWatchDocumentUrl(targetUrl)) {
      window.location.assign(targetUrl.href);
      return;
    }
    abortNavigationRequest();
    var seq = ++navigationSeq;
    var controller = window.AbortController ? new AbortController() : null;
    navigationController = controller;
    var navigationTimedOut = false;
    var navigationTimeout = controller ? setTimeout(function () {
      navigationTimedOut = true;
      controller.abort();
    }, navigationTimeoutMs) : 0;
    navigationTimeoutId = navigationTimeout;
    // Event-driven page refreshes replace already-visible content in the
    // background. Keep the current navigation bounded, but do not flash a
    // second foreground loading bar immediately after the first one finishes.
    if (!options.suppressLoadingBar) startBar();
    try {
      var fetchOpts = { headers: { 'Accept': 'text/html' } };
      if (controller) fetchOpts.signal = controller.signal;
      var network = navigator.connection;
      if (!options.suppressLoadingBar && targetUrl.origin === location.origin
          && (targetUrl.pathname === '/' || targetUrl.pathname === '/explore')
          && !document.hidden && navigator.onLine && !document.getElementById('player')
          && !(network && (network.saveData || /^(slow-2g|2g|3g)$/.test(network.effectiveType)))) {
        fetchOpts.headers['X-Playback-Feed'] = 'visible';
      }
      var res = await fetch(href, fetchOpts);
      if (seq !== navigationSeq) return;
      var authRedirect = authenticationRedirectUrl(res);
      if (authRedirect) {
        clearNavigationRequest(controller, navigationTimeout);
        finishShellLoad();
        window.location.assign(authRedirect);
        return;
      }
      if (!res.ok) {
        clearNavigationRequest(controller, navigationTimeout);
        finishShellLoad();
        window.location.href = href;
        return;
      }
      var isFallback = res.headers.get('X-SW-Fallback') === '1';
      var html = await res.text();
      clearNavigationRequest(controller, navigationTimeout);
      navigationTimeout = 0;
      if (seq !== navigationSeq) return;
      if (options.replaceHistory) history.replaceState({}, '', href);
      else history.pushState({}, '', href);
      if (isFallback) {
        finishBar();
        destroyPlayer();
        updateActiveNav();
        handleFallback(html);
      } else {
        if (_isOffline) hideOfflineBadge();
        await swapContent(html, seq);
        if (seq !== navigationSeq) return;
        cacheDownloadMetadata();
        finishBar();
        if (window._resetLoadTimer) window._resetLoadTimer();
        var svel = document.getElementById('stream-via');
        if (svel) svel.textContent = '';
      }
      if (!options.preserveScroll) window.scrollTo(0, 0);
    } catch (e) {
      clearNavigationRequest(controller, navigationTimeout);
      if (e && e.name === 'AbortError' && !navigationTimedOut) return;
      if (seq !== navigationSeq) return;
      if (navigationTimedOut) {
        finishShellLoad();
        // A full document navigation consumes the server's streamed shell as
        // soon as it arrives and avoids leaving the current page stuck forever.
        window.location.assign(href);
        return;
      }
      finishBar();
      if (options.replaceHistory) history.replaceState({}, '', href);
      else history.pushState({}, '', href);
      destroyPlayer();
      updateActiveNav();
      handleFallback('');
      if (!options.preserveScroll) window.scrollTo(0, 0);
    }
  }

  // Event-driven feed changes use the regular bounded navigation pipeline,
  // replacing the current document in place without growing browser history.
  window._refreshCurrentPage = function () {
    return navigate(window.location.href, {
      replaceHistory: true,
      preserveScroll: true,
      suppressLoadingBar: true
    });
  };

  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target.closest('a');
    if (!a) return;
    if (a.hasAttribute('download') || (a.target && a.target !== '_self')) return;
    var href = a.getAttribute('href');
    if (!href || href.startsWith('#')) return;
    // Only intercept same-origin, non-auth links
    try {
      var url = new URL(href, window.location.origin);
      if (url.origin !== window.location.origin) return;
      if (url.pathname.startsWith('/auth/')) return;
      if (url.pathname === '/watch') {
        scheduleFeedPreparation.confirm(a);
        if (startTappedWatch(a, url, e)) return;
      }
      // Retain streamed document navigation for other platforms, unsupported
      // sources, offline playback and links from an existing player.
      if (isWatchDocumentUrl(url)) {
        startBar();
        if (window._startLoadTimer) window._startLoadTimer();
        recordWatchTap(url, e.timeStamp, a);
        return;
      }
    } catch (err) { return; }
    e.preventDefault();
    navigate(href);
  });

  window.addEventListener('popstate', function () {
    if (isWatchDocumentUrl(new URL(window.location.href))) {
      window.location.reload();
      return;
    }
    abortNavigationRequest();
    var seq = ++navigationSeq;
    var controller = window.AbortController ? new AbortController() : null;
    navigationController = controller;
    var navigationTimedOut = false;
    var navigationTimeout = controller ? setTimeout(function () {
      navigationTimedOut = true;
      controller.abort();
    }, navigationTimeoutMs) : 0;
    navigationTimeoutId = navigationTimeout;
    destroyPlayer();
    startBar();
    var fetchOpts = { headers: { 'Accept': 'text/html' } };
    if (controller) fetchOpts.signal = controller.signal;
    fetch(window.location.href, fetchOpts)
      .then(function (r) {
        if (seq !== navigationSeq) return null;
        var authRedirect = authenticationRedirectUrl(r);
        if (authRedirect) return { authRedirect: authRedirect };
        var fallback = r.headers.get('X-SW-Fallback') === '1';
        return r.ok ? r.text().then(function (t) { return { html: t, fallback: fallback }; }) : null;
      })
      .then(function (result) {
        clearNavigationRequest(controller, navigationTimeout);
        navigationTimeout = 0;
        if (seq !== navigationSeq) return;
        if (result && result.authRedirect) {
          finishShellLoad();
          window.location.assign(result.authRedirect);
          return;
        }
        if (!result) {
          finishShellLoad();
          window.location.reload();
          return;
        }
        if (result.fallback) {
          finishBar();
          updateActiveNav();
          handleFallback(result.html);
        } else {
          if (_isOffline) hideOfflineBadge();
          return swapContent(result.html, seq).then(function () {
            if (seq !== navigationSeq) return;
            cacheDownloadMetadata();
            finishBar();
            if (window._resetLoadTimer) window._resetLoadTimer();
            var svel = document.getElementById('stream-via');
            if (svel) svel.textContent = '';
          });
        }
      })
      .catch(function (err) {
        clearNavigationRequest(controller, navigationTimeout);
        if (err && err.name === 'AbortError' && !navigationTimedOut) return;
        if (seq !== navigationSeq) return;
        if (navigationTimedOut) {
          finishShellLoad();
          window.location.reload();
          return;
        }
        finishBar();
        updateActiveNav();
        handleFallback('');
      });
  });

  // A full-document watch navigation can preserve the page being left in the
  // browser's back-forward cache. Cancel this document's request generation
  // and loading UI before it is frozen, then defensively reset it again if the
  // document is restored. Player BFCache handling remains separate so a watch
  // page can preserve and resume playback without reviving stale shell state.
  window.addEventListener('pagehide', function () {
    invalidateNavigation();
    resetNavigationLoadState();
  });
  window.addEventListener('pageshow', function (event) {
    if (!event.persisted) return;
    invalidateNavigation();
    resetNavigationLoadState();
  });
})();

// Live chat and live chat replay
function initLiveChat() {
  var section = document.getElementById('player-live-chat');
  if (!section || section.hidden || section.dataset.chatInitialized === '1') return;
  if (window._cleanupLiveChat) {
    try { window._cleanupLiveChat(); } catch (e) {}
  }
  section.dataset.chatInitialized = '1';

  var videoId = section.dataset.videoId || '';
  var mode = section.dataset.mode === 'replay' ? 'replay' : 'live';
  var list = section.querySelector('.player-live-chat-list');
  var status = section.querySelector('.player-live-chat-status');
  var heading = section.querySelector('h2');
  var video = document.getElementById('player');
  if (!list || !status || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return;
  if (heading) heading.textContent = mode === 'replay' ? 'Live chat replay' : 'Live chat';
  list.setAttribute('aria-label', mode === 'replay' ? 'Live chat replay messages' : 'Live chat messages');

  var continuation = '';
  var disposed = false;
  var timer = null;
  var controller = null;
  var liveSource = null;
  var liveStreamFailures = 0;
  var lastStreamSequence = 0;
  var failureCount = 0;
  var unchangedReplayPolls = 0;
  var generation = 0;
  var seen = new Set();
  var seenOrder = [];
  var seenStart = 0;
  var nodesById = new Map();
  var messageNodeCache = new Map();
  var replayQueue = [];
  var queuedReplayIds = new Set();
  var replayQueueDirty = false;
  var autoFollow = true;
  var followFrame = 0;
  var applyingFollow = false;
  var appliedFollowTop = 0;
  var initialIdleHandle = 0;
  var parserWorker = null;
  var parserWorkerUnavailable = typeof Worker !== 'function';
  var parserRequestId = 0;
  var pendingParserRequests = new Map();
  var pendingRenderMessages = [];
  var pendingRenderStart = 0;
  var removedBeforeRender = new Set();
  var renderScheduled = false;
  var renderFrame = 0;
  var messageHistory = [];
  var historyById = new Map();
  var measuredMessageHeights = new Map();
  // DOM construction and image decode share the main thread with MSE. Keep
  // each virtual-list commit small, particularly on narrow/mobile players.
  var virtualNodeCreateBudget = window.matchMedia
    && window.matchMedia('(max-width: 600px)').matches ? 2 : 4;
  var virtualRenderFrame = 0;
  var virtualMeasureFrame = 0;
  var deferredChatImages = new Set();
  var deferredChatImageTimer = 0;
  var virtualTopSpacer = document.createElement('div');
  var virtualBottomSpacer = document.createElement('div');
  virtualTopSpacer.className = 'live-chat-virtual-spacer';
  virtualBottomSpacer.className = 'live-chat-virtual-spacer';
  virtualTopSpacer.setAttribute('aria-hidden', 'true');
  virtualBottomSpacer.setAttribute('aria-hidden', 'true');
  list.replaceChildren(virtualTopSpacer, virtualBottomSpacer);
  list.dataset.messageCount = '0';

  function setStatus(text) {
    status.textContent = text;
  }

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function parseChatPayloadOnMain(source) {
    return JSON.parse(typeof source === 'string' ? source : new TextDecoder().decode(source));
  }

  function rejectPendingParserRequests(error) {
    pendingParserRequests.forEach(function (pending) { pending.reject(error); });
    pendingParserRequests.clear();
  }

  function getParserWorker() {
    if (parserWorker || parserWorkerUnavailable) return parserWorker;
    try {
      var bootstrap = window.__playerBootstrap || {};
      parserWorker = new Worker(bootstrap.liveChatWorkerUrl || '/live-chat-worker.js');
      parserWorker.addEventListener('message', function (event) {
        var result = event.data || {};
        var pending = pendingParserRequests.get(result.id);
        if (!pending) return;
        pendingParserRequests.delete(result.id);
        if (result.error) pending.reject(new Error(result.error));
        else pending.resolve(result.data);
      });
      parserWorker.addEventListener('error', function () {
        parserWorkerUnavailable = true;
        rejectPendingParserRequests(new Error('Live chat parser unavailable'));
        if (parserWorker) parserWorker.terminate();
        parserWorker = null;
      });
    } catch (error) {
      parserWorkerUnavailable = true;
      parserWorker = null;
    }
    return parserWorker;
  }

  function parseChatPayload(source) {
      var byteLength = typeof source === 'string' ? source.length * 2 : source.byteLength;
      if (byteLength > 4 * 1024 * 1024) throw new Error('Live chat response is too large');
      var worker = getParserWorker();
      if (!worker) return Promise.resolve(parseChatPayloadOnMain(source));
      return new Promise(function (resolve, reject) {
        var requestId = ++parserRequestId;
        pendingParserRequests.set(requestId, { resolve: resolve, reject: reject });
        try {
          if (typeof source === 'string') worker.postMessage({ id: requestId, source: source });
          else worker.postMessage({ id: requestId, buffer: source }, [source]);
        } catch (error) {
          pendingParserRequests.delete(requestId);
          reject(error);
        }
      });
  }

  function parseChatResponse(response) {
    return response.arrayBuffer().then(function (buffer) {
      return parseChatPayload(buffer);
    });
  }

  function formatOffset(offsetMs) {
    var seconds = Math.max(0, Math.floor(offsetMs / 1000));
    var hours = Math.floor(seconds / 3600);
    var minutes = Math.floor((seconds % 3600) / 60);
    var remainder = seconds % 60;
    return (hours ? hours + ':' + String(minutes).padStart(2, '0') : minutes)
      + ':' + String(remainder).padStart(2, '0');
  }

  function rememberMessage(id) {
    if (!id || seen.has(id)) return false;
    seen.add(id);
    seenOrder.push(id);
    while (seenOrder.length - seenStart > 1_200) {
      seen.delete(seenOrder[seenStart++]);
    }
    if (seenStart > 600) {
      seenOrder = seenOrder.slice(seenStart);
      seenStart = 0;
    }
    return true;
  }

  function isNearLatestMessage() {
    return list.scrollHeight - list.scrollTop - list.clientHeight <= 120;
  }

  function onListScroll() {
    // Setting scrollTop for autoscroll emits a scroll event synchronously with
    // layout. The virtual window has already been committed in that path, so
    // reading scrollHeight again only forces redundant style/layout work.
    if (applyingFollow && Math.abs(list.scrollTop - appliedFollowTop) <= 1) return;
    // Capture genuine/manual movement immediately so an arriving chat batch
    // cannot overtake the user's decision to leave the live edge. DOM work is
    // still coalesced by scheduleVirtualRender's animation-frame guard.
    autoFollow = isNearLatestMessage();
    scheduleVirtualRender();
    if (!autoFollow && followFrame) {
      cancelAnimationFrame(followFrame);
      followFrame = 0;
    }
  }

  function onListScrollIntent() {
    autoFollow = false;
    if (followFrame) {
      cancelAnimationFrame(followFrame);
      followFrame = 0;
    }
  }

  function scheduleFollow(skipVirtualRender) {
    if (!autoFollow || followFrame) return;
    if (!skipVirtualRender) scheduleVirtualRender();
    followFrame = requestAnimationFrame(function () {
      followFrame = 0;
      if (!disposed && autoFollow) {
        applyingFollow = true;
        appliedFollowTop = list.scrollHeight;
        list.scrollTop = appliedFollowTop;
        requestAnimationFrame(function () { applyingFollow = false; });
      }
    });
  }

  function proxiedChatImage(url) {
    return url ? '/api/comments/avatar/' + encodeURIComponent(url) : '';
  }

  function playbackBufferAhead() {
    if (!video || !video.buffered) return Infinity;
    var currentTime = Number(video.currentTime) || 0;
    for (var rangeIndex = 0; rangeIndex < video.buffered.length; rangeIndex++) {
      if (video.buffered.start(rangeIndex) <= currentTime + 0.05
        && video.buffered.end(rangeIndex) >= currentTime) {
        return Math.max(0, video.buffered.end(rangeIndex) - currentTime);
      }
    }
    return 0;
  }

  function chatImagesCanLoad() {
    if (!video || video.paused || video.ended) return true;
    return video.readyState >= 3 && playbackBufferAhead() >= 4;
  }

  function scheduleDeferredChatImages(delay) {
    if (disposed || deferredChatImageTimer || !deferredChatImages.size) return;
    deferredChatImageTimer = setTimeout(hydrateDeferredChatImages, delay == null ? 250 : delay);
  }

  function hydrateDeferredChatImages() {
    deferredChatImageTimer = 0;
    if (disposed || !deferredChatImages.size) return;
    if (!chatImagesCanLoad()) {
      scheduleDeferredChatImages(1_000);
      return;
    }
    var hydrated = 0;
    deferredChatImages.forEach(function (image) {
      if (hydrated >= 4) return;
      deferredChatImages.delete(image);
      if (!image.isConnected) return;
      var source = image.dataset.chatImageSrc || '';
      delete image.dataset.chatImageSrc;
      if (source) image.src = source;
      hydrated++;
    });
    if (deferredChatImages.size) scheduleDeferredChatImages(250);
  }

  function setChatImageSource(image, source) {
    if (!source) return;
    image.fetchPriority = 'low';
    // Rows may leave the virtual window before the next frame. Deferring even
    // on a healthy buffer avoids fetching and decoding images that never
    // become visible, and keeps chat bursts out of player input callbacks.
    image.dataset.chatImageSrc = source;
    deferredChatImages.add(image);
    scheduleDeferredChatImages(chatImagesCanLoad() ? 250 : 1_000);
  }

  function inferredBadgeType(label) {
    var value = String(label || '').toLowerCase();
    if (value.indexOf('owner') !== -1) return 'owner';
    if (value.indexOf('moderator') !== -1) return 'moderator';
    if (value.indexOf('member') !== -1 || value.indexOf('sponsor') !== -1) return 'member';
    if (value.indexOf('verified') !== -1) return 'verified';
    if (/top.?fan|leaderboard|rank/.test(value)) return 'top-fan';
    return 'other';
  }

  function appendBadgeSymbol(badge, type) {
    var paths = {
      owner: 'M12 2 9.1 8.1 2.5 9l4.8 4.6-1.2 6.4L12 17l5.9 3-1.2-6.4L21.5 9l-6.6-.9z',
      moderator: 'M14.7 6.3a5 5 0 0 0-6.6 6.6L3 18l3 3 5.1-5.1a5 5 0 0 0 6.6-6.6l-3 3-3-3z',
      verified: 'M12 2.5 14.2 5l3.3-.2.7 3.2 2.8 1.8-1.5 3 1.5 3-2.8 1.8-.7 3.2-3.3-.2L12 21.5l-2.2-2.5-3.3.2-.7-3.2L3 14.2l1.5-3L3 8.2l2.8-1.8.7-3.2 3.3.2zM10.7 16l5.5-5.5-1.4-1.4-4.1 4.1-1.8-1.8-1.4 1.4z',
      member: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 5 1.5 3 3.5.5-2.5 2.4.6 3.5-3.1-1.7-3.1 1.7.6-3.5L7 10.5l3.5-.5z',
      'top-fan': 'M3 18h18l-1.5-10-4.5 4-3-7-3 7-4.5-4z'
    };
    var pathData = paths[type];
    if (!pathData) return false;
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', pathData);
    svg.appendChild(path);
    badge.appendChild(svg);
    return true;
  }

  function appendMessageContents(container, message) {
    var runs = Array.isArray(message.messageRuns) ? message.messageRuns : [];
    if (!runs.length) {
      container.textContent = message.message || '';
      return;
    }
    for (var runIndex = 0; runIndex < runs.length; runIndex++) {
      var run = runs[runIndex] || {};
      var label = String(run.text || '');
      if (run.type !== 'emoji' && run.url) {
        var link = document.createElement('a');
        var localUrl = youtubeUrlToLocal(run.url);
        link.href = localUrl || run.url;
        link.textContent = label || run.url;
        link.title = run.url;
        if (!localUrl) {
          link.target = '_blank';
          link.rel = 'noopener';
        }
        container.appendChild(link);
        continue;
      }
      if (run.type !== 'emoji' || !run.isCustomEmoji || !run.imageUrl) {
        container.appendChild(document.createTextNode(label));
        continue;
      }
      var emoji = document.createElement('img');
      emoji.className = 'live-chat-emoji' + (run.isCustomEmoji ? ' is-custom' : '');
      emoji.alt = label;
      emoji.title = label;
      emoji.loading = 'lazy';
      emoji.decoding = 'async';
      setChatImageSource(emoji, proxiedChatImage(run.imageUrl));
      emoji.addEventListener('error', function (event) {
        var failed = event.currentTarget;
        deferredChatImages.delete(failed);
        failed.replaceWith(document.createTextNode(failed.alt || ''));
      }, { once: true });
      container.appendChild(emoji);
    }
  }

  function applyMessageColors(row, message) {
    var colors = message.colors || {};
    var properties = {
      headerBackground: '--chat-header-background',
      headerText: '--chat-header-text',
      bodyBackground: '--chat-body-background',
      bodyText: '--chat-body-text',
      authorText: '--chat-author-text',
      amountText: '--chat-amount-text',
      timestampText: '--chat-timestamp-text'
    };
    Object.keys(properties).forEach(function (key) {
      var value = String(colors[key] || '');
      if (/^#[0-9a-f]{6}$/i.test(value) || /^rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (?:0|1|0?\.\d{1,3})\)$/.test(value)) {
        row.style.setProperty(properties[key], value);
      }
    });
  }

  function createMessageNode(message) {
    if (!message) return null;
    var row = document.createElement('div');
    row.className = 'live-chat-message is-' + (message.type || 'message');
    row.dataset.chatId = message.id;
    applyMessageColors(row, message);

    if (message.type !== 'system') {
      var avatar = document.createElement('img');
      avatar.className = 'live-chat-avatar';
      avatar.alt = '';
      avatar.loading = 'lazy';
      avatar.decoding = 'async';
      avatar.fetchPriority = 'low';
      if (message.authorImage) {
        // Only virtualized viewport rows are mounted, so native lazy loading
        // already bounds traffic. Assign avatars immediately to avoid every
        // visible row popping in after the artificial hydration delay.
        avatar.src = message.avatarSrc || proxiedChatImage(message.authorImage);
        avatar.addEventListener('error', function () {
          deferredChatImages.delete(avatar);
          avatar.classList.add('avatar-broken');
        }, { once: true });
      } else {
        avatar.classList.add('avatar-broken');
      }
      row.appendChild(avatar);
    }

    var body = document.createElement('div');
    body.className = 'live-chat-body';
    var meta = document.createElement('span');
    meta.className = 'live-chat-meta';
    if (mode === 'replay' && Number.isFinite(message.offsetMs)) {
      var offset = document.createElement('button');
      offset.type = 'button';
      offset.className = 'live-chat-offset';
      offset.textContent = formatOffset(message.offsetMs);
      offset.title = 'Jump to ' + offset.textContent;
      offset.setAttribute('aria-label', offset.title);
      offset.addEventListener('click', function () {
        var seconds = Math.max(0, Number(message.offsetMs) / 1000);
        var seekPlayer = resolvePlayerRuntime('seekTo', '_playerSeekTo');
        if (seekPlayer) seekPlayer(seconds, { begin: false });
        else if (video) video.currentTime = seconds;
      });
      meta.appendChild(offset);
    }
    if (message.author) {
      var author = document.createElement('span');
      author.className = 'live-chat-author';
      if (message.authorChannelId) {
        var authorLink = document.createElement('a');
        authorLink.href = message.authorHref || '/channel/' + encodeURIComponent(message.authorChannelId);
        authorLink.textContent = message.author;
        author.appendChild(authorLink);
      } else {
        author.textContent = message.author;
      }
      meta.appendChild(author);
    }
    for (var badgeIndex = 0; badgeIndex < (message.authorBadges || []).length; badgeIndex++) {
      var badgeData = message.authorBadges[badgeIndex];
      var badgeLabel = typeof badgeData === 'string' ? badgeData : String(badgeData.label || 'Badge');
      var badgeType = typeof badgeData === 'string'
        ? inferredBadgeType(badgeData) : String(badgeData.type || inferredBadgeType(badgeLabel));
      var badge = document.createElement('span');
      badge.className = 'live-chat-badge is-' + badgeType;
      badge.title = badgeLabel;
      badge.setAttribute('aria-label', badgeLabel);
      var badgeImage = typeof badgeData === 'string' ? '' : String(badgeData.imageUrl || '');
      if (badgeImage) {
        var badgeIcon = document.createElement('img');
        badgeIcon.alt = '';
        badgeIcon.loading = 'lazy';
        badgeIcon.decoding = 'async';
        setChatImageSource(badgeIcon, proxiedChatImage(badgeImage));
        badge.appendChild(badgeIcon);
      } else if (!appendBadgeSymbol(badge, badgeType)) {
        badge.textContent = badgeLabel;
      }
      meta.appendChild(badge);
    }
    if (message.amount) {
      var amount = document.createElement('span');
      amount.className = 'live-chat-amount';
      amount.textContent = message.amount;
      meta.appendChild(amount);
    }
    body.appendChild(meta);
    var text = document.createElement('span');
    text.className = 'live-chat-text';
    text.setAttribute('aria-label', message.message || '');
    appendMessageContents(text, message);
    body.appendChild(text);
    if (message.stickerImage) {
      var sticker = document.createElement('img');
      sticker.className = 'live-chat-sticker';
      sticker.alt = message.stickerLabel || message.message || 'Super Sticker';
      sticker.loading = 'lazy';
      sticker.decoding = 'async';
      setChatImageSource(sticker, proxiedChatImage(message.stickerImage));
      body.appendChild(sticker);
    }
    row.appendChild(body);
    return row;
  }

  function estimatedMessageHeight(message) {
    var measured = measuredMessageHeights.get(message.id);
    if (measured) return measured;
    return message.type === 'paid' || message.type === 'membership' || message.type === 'sticker' ? 62 : 44;
  }

  function measureVirtualWindow() {
    virtualMeasureFrame = 0;
    if (disposed) return;
    var changed = false;
    nodesById.forEach(function (node, id) {
      var height = node.getBoundingClientRect().height;
      var previous = measuredMessageHeights.get(id) || 0;
      if (height > 0 && Math.abs(height - previous) > 0.5) {
        measuredMessageHeights.set(id, height);
        changed = true;
      }
    });
    if (changed) scheduleVirtualRender();
  }

  function renderVirtualWindow() {
    virtualRenderFrame = 0;
    if (disposed) return;
    var count = messageHistory.length;
    if (!count) {
      nodesById.clear();
      virtualTopSpacer.style.height = '0px';
      virtualBottomSpacer.style.height = '0px';
      reconcileVirtualChildren([]);
      list.dataset.renderedCount = '0';
      return;
    }

    var heights = new Array(count);
    var offsets = new Array(count + 1);
    offsets[0] = 0;
    var totalHeight = 0;
    for (var heightIndex = 0; heightIndex < count; heightIndex++) {
      heights[heightIndex] = estimatedMessageHeight(messageHistory[heightIndex]);
      totalHeight += heights[heightIndex];
      offsets[heightIndex + 1] = totalHeight;
    }
    var viewportTop = autoFollow
      ? Math.max(0, totalHeight - list.clientHeight)
      : Math.max(0, list.scrollTop);
    var minimumOffset = Math.max(0, viewportTop - 600);
    var maximumOffset = viewportTop + list.clientHeight + 600;
    var start = 0;
    var cursor = 0;
    while (start < count && cursor + heights[start] < minimumOffset) {
      cursor += heights[start++];
    }
    var end = start;
    while (end < count && cursor < maximumOffset && end - start < 120) {
      cursor += heights[end++];
    }
    if (end === start && end < count) cursor += heights[end++];

    var previousNodes = nodesById;
    var nextNodes = new Map();
    var visibleEntries = [];
    var newNodesCreated = 0;
    var nodeCreateBudget = autoFollow ? virtualNodeCreateBudget : 24;
    var needsMoreNodes = false;
    var firstMessageIndex = autoFollow ? end - 1 : start;
    var finalMessageIndex = autoFollow ? start - 1 : end;
    var messageStep = autoFollow ? -1 : 1;
    for (var messageIndex = firstMessageIndex; messageIndex !== finalMessageIndex; messageIndex += messageStep) {
      var message = messageHistory[messageIndex];
      var row = previousNodes.get(message.id) || messageNodeCache.get(message.id);
      if (!row) {
        if (newNodesCreated >= nodeCreateBudget) {
          needsMoreNodes = true;
          continue;
        }
        row = createMessageNode(message);
        messageNodeCache.set(message.id, row);
        newNodesCreated++;
      }
      row.setAttribute('role', 'listitem');
      row.setAttribute('aria-posinset', String(messageIndex + 1));
      row.setAttribute('aria-setsize', String(count));
      nextNodes.set(message.id, row);
      visibleEntries.push({ index: messageIndex, row: row });
    }
    visibleEntries.sort(function (left, right) { return left.index - right.index; });
    var visibleRows = visibleEntries.map(function (entry) { return entry.row; });
    nodesById = nextNodes;
    var renderedStart = visibleEntries.length ? visibleEntries[0].index : start;
    var renderedEnd = visibleEntries.length ? visibleEntries[visibleEntries.length - 1].index + 1 : start;
    virtualTopSpacer.style.height = offsets[renderedStart] + 'px';
    virtualBottomSpacer.style.height = Math.max(0, totalHeight - offsets[renderedEnd]) + 'px';
    reconcileVirtualChildren(visibleRows);
    list.dataset.renderedCount = String(nextNodes.size);
    if (virtualMeasureFrame) cancelAnimationFrame(virtualMeasureFrame);
    virtualMeasureFrame = requestAnimationFrame(measureVirtualWindow);
    if (autoFollow) scheduleFollow(true);
    if (needsMoreNodes) scheduleVirtualRender();
  }

  function reconcileVirtualChildren(rows) {
    var desired = [virtualTopSpacer].concat(rows, [virtualBottomSpacer]);
    var cursor = list.firstChild;
    for (var desiredIndex = 0; desiredIndex < desired.length; desiredIndex++) {
      var desiredNode = desired[desiredIndex];
      if (cursor === desiredNode) {
        cursor = cursor.nextSibling;
      } else {
        list.insertBefore(desiredNode, cursor);
      }
    }
    while (cursor) {
      var next = cursor.nextSibling;
      list.removeChild(cursor);
      cursor = next;
    }
  }

  function scheduleVirtualRender() {
    if (disposed || virtualRenderFrame) return;
    virtualRenderFrame = requestAnimationFrame(renderVirtualWindow);
  }

  function processRenderQueue() {
    renderScheduled = false;
    if (disposed || pendingRenderStart >= pendingRenderMessages.length) return;
    var started = performance.now();
    var admitted = 0;
    var removedHeight = 0;
    while (pendingRenderStart < pendingRenderMessages.length && admitted < 48 && performance.now() - started < 6) {
      var message = pendingRenderMessages[pendingRenderStart++];
      if (removedBeforeRender.delete(message.id)) continue;
      messageHistory.push(message);
      historyById.set(message.id, message);
      admitted++;
    }
    if (messageHistory.length > 400) {
      var overflow = messageHistory.length - 400;
      var expired = messageHistory.splice(0, overflow);
      for (var expiredIndex = 0; expiredIndex < expired.length; expiredIndex++) {
        var expiredMessage = expired[expiredIndex];
        removedHeight += estimatedMessageHeight(expiredMessage);
        historyById.delete(expiredMessage.id);
        measuredMessageHeights.delete(expiredMessage.id);
        messageNodeCache.delete(expiredMessage.id);
      }
    }
    var queueDrained = pendingRenderStart >= pendingRenderMessages.length;
    if (admitted) {
      list.dataset.messageCount = String(messageHistory.length);
      if (!autoFollow && removedHeight) list.scrollTop = Math.max(0, list.scrollTop - removedHeight);
      // Admit large responses in bounded background chunks, then make one DOM
      // commit for the completed poll instead of relaying out on every chunk.
      if (queueDrained) {
        scheduleVirtualRender();
        scheduleFollow();
      }
    }
    if (queueDrained) {
      pendingRenderMessages = [];
      pendingRenderStart = 0;
    } else if (pendingRenderStart > 128) {
      pendingRenderMessages = pendingRenderMessages.slice(pendingRenderStart);
      pendingRenderStart = 0;
    }
    scheduleRender();
  }

  function scheduleRender() {
    if (renderScheduled || disposed || pendingRenderStart >= pendingRenderMessages.length) return;
    renderScheduled = true;
    // Admit one bounded history chunk per frame. The virtual window then
    // mounts only viewport rows, so a burst never becomes one large hit-test.
    renderFrame = requestAnimationFrame(function () {
      renderFrame = 0;
      if (disposed) { renderScheduled = false; return; }
      if (window.scheduler && typeof window.scheduler.postTask === 'function') {
        window.scheduler.postTask(processRenderQueue, { priority: 'background' }).catch(function () {
          renderScheduled = false;
          if (!disposed) setTimeout(processRenderQueue, 0);
        });
      } else {
        processRenderQueue();
      }
    });
  }

  function appendMessages(messages) {
    if (!Array.isArray(messages) || !messages.length) return 0;
    var appended = 0;
    for (var messageIndex = 0; messageIndex < messages.length; messageIndex++) {
      var message = messages[messageIndex];
      if (!message || !rememberMessage(message.id)) continue;
      pendingRenderMessages.push(message);
      appended++;
    }
    if (!appended) return 0;
    // History admission is split into short background tasks; DOM creation is
    // separately limited to the measured viewport window.
    scheduleRender();
    return appended;
  }

  function removeMessage(id) {
    var node = nodesById.get(id);
    var message = historyById.get(id);
    if (message) {
      var historyIndex = messageHistory.indexOf(message);
      if (historyIndex !== -1) messageHistory.splice(historyIndex, 1);
      historyById.delete(id);
      measuredMessageHeights.delete(id);
      messageNodeCache.delete(id);
      list.dataset.messageCount = String(messageHistory.length);
      scheduleVirtualRender();
    } else if (seen.has(id)) {
      removedBeforeRender.add(id);
    }
    if (node) node.remove();
    nodesById.delete(id);
  }

  function flushReplayQueue() {
    if (mode !== 'replay' || !video) return;
    var currentOffset = Math.max(0, video.currentTime * 1000);
    if (replayQueueDirty) {
      replayQueue.sort(function (a, b) { return (a.offsetMs || 0) - (b.offsetMs || 0); });
      replayQueueDirty = false;
    }
    var ready = [];
    var consumed = 0;
    while (consumed < replayQueue.length) {
      var message = replayQueue[consumed];
      if (Number.isFinite(message.offsetMs) && message.offsetMs > currentOffset + 500) break;
      consumed++;
      queuedReplayIds.delete(message.id);
      // After a far seek, discard messages from the old playback neighborhood.
      if (Number.isFinite(message.offsetMs) && message.offsetMs < currentOffset - 60_000) {
        rememberMessage(message.id);
        continue;
      }
      ready.push(message);
    }
    if (consumed) replayQueue = replayQueue.slice(consumed);
    return appendMessages(ready);
  }

  function appendPage(data) {
    var removedIds = data.removedIds || [];
    for (var i = 0; i < removedIds.length; i++) {
      removeMessage(removedIds[i]);
      queuedReplayIds.delete(removedIds[i]);
    }
    if (mode === 'replay' && removedIds.length && replayQueue.length) {
      var removedSet = new Set(removedIds);
      replayQueue = replayQueue.filter(function (message) { return !removedSet.has(message.id); });
    }
    if (mode === 'replay') {
      var queued = 0;
      var messages = data.messages || [];
      for (var messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        var message = messages[messageIndex];
        if (!message || !message.id || seen.has(message.id) || queuedReplayIds.has(message.id)) continue;
        queuedReplayIds.add(message.id);
        replayQueue.push(message);
        queued++;
      }
      replayQueueDirty = replayQueueDirty || queued > 0;
      flushReplayQueue();
      return queued;
    } else {
      return appendMessages(data.messages || []);
    }
  }

  function applyPage(data, streamed) {
    if (disposed) return;
    failureCount = 0;
    var newMessageCount = appendPage(data);
    if (mode === 'replay') {
      unchangedReplayPolls = newMessageCount > 0 ? 0 : Math.min(4, unchangedReplayPolls + 1);
    }
    continuation = data.continuation || '';
    if (data.status === 'unavailable') {
      setStatus(mode === 'replay' ? 'Replay unavailable' : 'Chat unavailable');
      return;
    }
    if (data.status === 'ended' || (!streamed && !continuation)) {
      setStatus(mode === 'replay' ? 'Replay ended' : 'Chat ended');
      if (streamed) closeLiveSource();
      return;
    }
    setStatus('');
    if (streamed || (mode === 'replay' && video && video.paused)) return;
    var nextDelay = Math.max(1_000, Math.min(10_000, Number(data.timeoutMs) || 2_000));
    if (mode === 'live') {
      if (!chatImagesCanLoad()) nextDelay = Math.max(nextDelay, 2_500);
      else if (newMessageCount >= 200) nextDelay = Math.max(nextDelay, 2_000);
      else if (newMessageCount >= 100) nextDelay = Math.max(nextDelay, 1_500);
    }
    if (mode === 'replay' && unchangedReplayPolls) {
      nextDelay = Math.max(nextDelay, Math.min(10_000, 1_000 * Math.pow(2, unchangedReplayPolls)));
    }
    schedule(nextDelay);
  }

  function closeLiveSource() {
    if (liveSource) liveSource.close();
    liveSource = null;
  }

  function startLiveStream() {
    if (disposed || document.hidden || liveSource || typeof EventSource !== 'function') return false;
    liveSource = new EventSource('/api/live-chat/' + videoId + '/stream');
    liveSource.addEventListener('open', function () {
      liveStreamFailures = 0;
      if (!disposed) setStatus('');
    });
    liveSource.addEventListener('page', function (event) {
      var requestGeneration = generation;
      parseChatPayload(event.data).then(function (data) {
        if (disposed || requestGeneration !== generation) return;
        var sequence = Number(data.sequence) || 0;
        if (sequence && sequence <= lastStreamSequence) return;
        if (sequence) lastStreamSequence = sequence;
        liveStreamFailures = 0;
        applyPage(data, true);
      }).catch(function () {
        if (!disposed) setStatus('Reconnecting…');
      });
    });
    liveSource.addEventListener('failed', function () {
      closeLiveSource();
      setStatus('Reconnecting…');
      schedule(1_000);
    });
    liveSource.addEventListener('error', function () {
      if (disposed || document.hidden) return;
      liveStreamFailures++;
      setStatus('Reconnecting…');
      // EventSource reconnects automatically. Fall back to the bounded polling
      // endpoint only when the streaming transport repeatedly cannot open.
      if (liveStreamFailures >= 3) {
        closeLiveSource();
        schedule(1_000);
      }
    });
    return true;
  }

  function schedule(delay) {
    clearTimer();
    if (disposed || document.hidden) return;
    timer = setTimeout(loadPage, Math.max(0, delay || 0));
  }

  function loadPage() {
    if (disposed || document.hidden || controller) return;
    var requestGeneration = generation;
    var params = new URLSearchParams({ mode: mode });
    if (continuation) params.set('continuation', continuation);
    if (mode === 'replay' && video) params.set('offsetMs', String(Math.max(0, Math.floor(video.currentTime * 1000))));
    var requestController = new AbortController();
    var requestTimedOut = false;
    var requestTimeout = setTimeout(function () {
      requestTimedOut = true;
      requestController.abort();
    }, Math.max(1000, Number(window.__liveChatRequestTimeoutMs) || 15000));
    controller = requestController;
    fetch('/api/live-chat/' + videoId + '?' + params.toString(), { signal: requestController.signal })
      .then(function (response) {
        if (!response.ok) {
          var error = new Error('Live chat request failed');
          error.status = response.status;
          throw error;
        }
        return parseChatResponse(response);
      })
      .then(function (data) {
        if (disposed || requestGeneration !== generation) return;
        applyPage(data, false);
      })
      .catch(function (error) {
        if (disposed || requestGeneration !== generation) return;
        if (error.name === 'AbortError' && !requestTimedOut) return;
        failureCount++;
        setStatus('Reconnecting…');
        schedule(Math.min(10_000, 1_000 * Math.pow(2, Math.min(3, failureCount))));
      })
      .finally(function () {
        clearTimeout(requestTimeout);
        if (controller === requestController) controller = null;
      });
  }

  function resetReplayPosition() {
    if (mode !== 'replay' || disposed) return;
    generation++;
    continuation = '';
    replayQueue = [];
    queuedReplayIds.clear();
    replayQueueDirty = false;
    unchangedReplayPolls = 0;
    seen.clear();
    seenOrder = [];
    seenStart = 0;
    nodesById.clear();
    messageNodeCache.clear();
    pendingRenderMessages = [];
    pendingRenderStart = 0;
    removedBeforeRender.clear();
    messageHistory = [];
    historyById.clear();
    measuredMessageHeights.clear();
    virtualTopSpacer.style.height = '0px';
    virtualBottomSpacer.style.height = '0px';
    list.replaceChildren(virtualTopSpacer, virtualBottomSpacer);
    list.dataset.messageCount = '0';
    list.dataset.renderedCount = '0';
    autoFollow = true;
    if (followFrame) cancelAnimationFrame(followFrame);
    followFrame = 0;
    if (renderFrame) cancelAnimationFrame(renderFrame);
    renderFrame = 0;
    renderScheduled = false;
    if (virtualRenderFrame) cancelAnimationFrame(virtualRenderFrame);
    virtualRenderFrame = 0;
    if (virtualMeasureFrame) cancelAnimationFrame(virtualMeasureFrame);
    virtualMeasureFrame = 0;
    clearTimer();
    if (controller) controller.abort();
    controller = null;
    setStatus('Syncing…');
    schedule(0);
  }

  function onVisibilityChange() {
    if (document.hidden) {
      clearTimer();
      closeLiveSource();
      if (controller) controller.abort();
      controller = null;
    } else {
      if (!(mode === 'live' && section.dataset.transport === 'stream' && startLiveStream())) schedule(0);
    }
  }

  function onReplayPlay() {
    schedule(0);
  }

  function onReplayPause() {
    clearTimer();
  }

  if (video && mode === 'replay') {
    video.addEventListener('timeupdate', flushReplayQueue);
    video.addEventListener('seeked', resetReplayPosition);
    video.addEventListener('play', onReplayPlay);
    video.addEventListener('pause', onReplayPause);
  }
  function onPlaybackCanHydrateImages() {
    scheduleDeferredChatImages(chatImagesCanLoad() ? 0 : 1_000);
  }
  if (video) {
    video.addEventListener('playing', onPlaybackCanHydrateImages);
    video.addEventListener('canplay', onPlaybackCanHydrateImages);
    video.addEventListener('progress', onPlaybackCanHydrateImages);
  }
  list.addEventListener('scroll', onListScroll, { passive: true });
  list.addEventListener('wheel', onListScrollIntent, { passive: true });
  list.addEventListener('touchstart', onListScrollIntent, { passive: true });
  document.addEventListener('visibilitychange', onVisibilityChange);
  var cleanupLiveChat = function () {
    disposed = true;
    clearTimer();
    if (initialIdleHandle && typeof cancelIdleCallback === 'function') cancelIdleCallback(initialIdleHandle);
    initialIdleHandle = 0;
    if (followFrame) cancelAnimationFrame(followFrame);
    followFrame = 0;
    if (renderFrame) cancelAnimationFrame(renderFrame);
    renderFrame = 0;
    renderScheduled = false;
    if (virtualRenderFrame) cancelAnimationFrame(virtualRenderFrame);
    virtualRenderFrame = 0;
    if (virtualMeasureFrame) cancelAnimationFrame(virtualMeasureFrame);
    virtualMeasureFrame = 0;
    if (deferredChatImageTimer) clearTimeout(deferredChatImageTimer);
    deferredChatImageTimer = 0;
    deferredChatImages.clear();
    if (controller) controller.abort();
    controller = null;
    closeLiveSource();
    rejectPendingParserRequests(new DOMException('Live chat closed', 'AbortError'));
    if (parserWorker) parserWorker.terminate();
    parserWorker = null;
    pendingRenderMessages = [];
    pendingRenderStart = 0;
    removedBeforeRender.clear();
    list.removeEventListener('scroll', onListScroll);
    list.removeEventListener('wheel', onListScrollIntent);
    list.removeEventListener('touchstart', onListScrollIntent);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (video) {
      video.removeEventListener('playing', onPlaybackCanHydrateImages);
      video.removeEventListener('canplay', onPlaybackCanHydrateImages);
      video.removeEventListener('progress', onPlaybackCanHydrateImages);
      video.removeEventListener('timeupdate', flushReplayQueue);
      video.removeEventListener('seeked', resetReplayPosition);
      video.removeEventListener('play', onReplayPlay);
      video.removeEventListener('pause', onReplayPause);
    }
    section.dataset.chatInitialized = '0';
  };
  if (window.PlayerRuntimeRegistry) {
    window.PlayerRuntimeRegistry.provide('liveChatCleanup', cleanupLiveChat);
    window.PlayerRuntimeRegistry.addCleanup(cleanupLiveChat);
    window.PlayerRuntimeRegistry.setGlobal('_cleanupLiveChat', cleanupLiveChat);
  } else {
    window._cleanupLiveChat = cleanupLiveChat;
  }
  // Let player startup and its controls become interactive before chat parsing
  // begins. The timeout still guarantees a prompt first chat page on a busy
  // main thread or browsers that rarely expose an idle period.
  if (typeof requestIdleCallback === 'function') {
    initialIdleHandle = requestIdleCallback(function () {
      initialIdleHandle = 0;
      if (!(mode === 'live' && section.dataset.transport === 'stream' && startLiveStream())) schedule(0);
    }, { timeout: 750 });
  } else {
    setTimeout(function () {
      if (!(mode === 'live' && section.dataset.transport === 'stream' && startLiveStream())) schedule(0);
    }, 150);
  }
}

// Comments
function youtubeUrlToLocal(url) {
  try {
    var u = new URL(url);
    var host = u.hostname.replace(/^(www|m)\./, '');
    function localWatchUrl(videoId) {
      var params = new URLSearchParams({ v: videoId });
      ['list', 'index', 't'].forEach(function(key) {
        var value = u.searchParams.get(key);
        if (value) params.set(key, value);
      });
      return '/watch?' + params.toString();
    }
    if (host === 'youtube.com') {
      var v = u.searchParams.get('v');
      if (u.pathname === '/watch' && v) return localWatchUrl(v);
      if (u.pathname === '/playlist' && u.searchParams.get('list')) {
        return '/playlist?list=' + encodeURIComponent(u.searchParams.get('list'));
      }
      if (u.pathname.startsWith('/channel/')) return u.pathname;
      if (u.pathname.startsWith('/@')) return u.pathname;
      if (u.pathname.startsWith('/shorts/')) return localWatchUrl(u.pathname.slice(8));
      if (u.pathname.startsWith('/live/') && u.pathname.length > 6) return localWatchUrl(u.pathname.slice(6));
    }
    if (host === 'youtu.be') {
      var id = u.pathname.slice(1);
      if (id) return localWatchUrl(id);
    }
  } catch {}
  return null;
}
window.youtubeUrlToLocal = youtubeUrlToLocal;

function linkifyCommentText(text) {
  // Linkify URLs — route YouTube links through our app
  text = text.replace(/(https?:\/\/[^\s<]+)/g, function (url) {
    var local = youtubeUrlToLocal(url);
    if (local) return '<a href="' + escapeHtml(local) + '">' + escapeHtml(url) + '</a>';
    return '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener">' + escapeHtml(url) + '</a>';
  });
  // Linkify timestamps (e.g. 1:23, 01:23, 1:23:45)
  text = text.replace(/(?:^|[\s(])(\d{1,2}:\d{2}(?::\d{2})?)(?=[\s,.)!?]|$)/g, function (match, ts) {
    var parts = ts.split(':').map(Number);
    var secs = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
    return match.replace(ts, '<a href="#" class="comment-timestamp" data-time="' + secs + '">' + ts + '</a>');
  });
  return text;
}

function commentMetaHtml(comment) {
  var likeCount = String(comment && comment.likeCount || '0');
  var publishedAt = comment && comment.publishedAt || '';
  var publishedLabel = publishedAt && !isNaN(new Date(publishedAt))
    ? new Date(publishedAt).toLocaleDateString()
    : String(publishedAt || '');
  var likeLabel = likeCount + (likeCount === '1' ? ' like' : ' likes');
  return '<div class="comment-meta">' +
    '<span class="comment-like-count" aria-label="' + escapeHtml(likeLabel) + '">' +
      '<svg class="comment-like-icon" viewBox="0 0 18 18" width="14" height="14" fill="currentColor" aria-hidden="true" focusable="false">' +
        '<use href="#thumb-up-small"/>' +
      '</svg><span>' + escapeHtml(likeCount) + '</span>' +
    '</span>' +
    (publishedLabel
      ? '<span class="comment-meta-separator" aria-hidden="true">&middot;</span><span>' + escapeHtml(publishedLabel) + '</span>'
      : '') +
  '</div>';
}

function initComments() {
  var section = document.querySelector('.comments-section');
  if (!section || section.hidden) return;

  // Lazy-load comments when section scrolls into view
  if (section.dataset.lazy === '1') {
    section.dataset.lazy = '0';
    if ('IntersectionObserver' in window) {
      var observer = new IntersectionObserver(function (entries) {
        if (entries[0].isIntersecting) {
          observer.disconnect();
          _initCommentsInner(section);
        }
      }, { rootMargin: '200px' });
      observer.observe(section);
      return;
    }
    // Fallback: load immediately if no IntersectionObserver
  }
  _initCommentsInner(section);
}

function _initCommentsInner(section) {
  if (section.dataset.commentsInitialized === '1') return;
  section.dataset.commentsInitialized = '1';
  // Delegated click handler for timestamp links in comments
  section.addEventListener('click', function (e) {
    var ts = e.target.closest('.comment-timestamp');
    if (!ts) return;
    e.preventDefault();
    var video = document.getElementById('player');
    if (video) {
      video.currentTime = parseFloat(ts.dataset.time);
      if (video.paused) video.play().catch(function () {});
    }
  });

  var videoId = section.dataset.videoId;
  var heading = section.querySelector('h3');
  var list = section.querySelector('.comments-list');
  var btn = section.querySelector('.load-more-btn');
  var status = section.querySelector('.comments-status');
  var nextPageToken = null;
  var commentsLoading = false;

  // Clear previous content and listeners by replacing button
  list.innerHTML = '';
  var newBtn = btn.cloneNode(true);
  btn.parentNode.replaceChild(newBtn, btn);
  btn = newBtn;
  btn.style.display = 'none';

  function showCommentLoadFailure(temporary) {
    status.textContent = temporary
      ? 'Comments are temporarily unavailable.'
      : 'Comments are unavailable.';
    btn.style.display = temporary ? 'block' : 'none';
    btn.disabled = false;
    btn.textContent = 'Try again';
  }

  async function loadComments(pageToken) {
    if (commentsLoading) return;
    commentsLoading = true;
    btn.disabled = true;
    btn.textContent = 'Loading…';
    status.textContent = pageToken ? '' : 'Loading comments…';
    var url = '/api/comments/' + videoId + (pageToken ? '?pageToken=' + pageToken : '');
    try {
      var result = await withUiRequestDeadline(function (signal) {
        return fetch(url, { signal: signal }).then(function (res) {
          return res.json().then(function (data) { return { res: res, data: data }; });
        });
      }, Number(window.__commentsRequestTimeoutMs) || 15000, 'Comments took too long to load.');
      var res = result.res;
      var data = result.data;
      if (!res.ok && !data.error) throw new Error('Comments request failed');

      if (data.disabled) {
        status.textContent = 'Comments are disabled for this video.';
        btn.style.display = 'none';
        return;
      }
      if (data.error) {
        showCommentLoadFailure(data.error === 'temporarily_unavailable');
        return;
      }

      var comments = Array.isArray(data.comments) ? data.comments : [];
      for (var i = 0; i < comments.length; i++) {
      var c = comments[i];
      var div = document.createElement('div');
      div.className = 'comment';
      div.innerHTML =
        (c.authorUrl ? '<a href="' + escapeHtml(c.authorUrl) + '">' : '') +
        '<img src="' + (c.authorImage ? '/api/comments/avatar/' + encodeURIComponent(c.authorImage) : '') + '" alt="" class="comment-avatar" loading="lazy" onerror="this.classList.add(\'avatar-broken\')">' +
        (c.authorUrl ? '</a>' : '') +
        '<div class="comment-body">' +
          '<div class="comment-author">' + (c.authorUrl ? '<a href="' + escapeHtml(c.authorUrl) + '">' + escapeHtml(c.author) + '</a>' : escapeHtml(c.author)) + '</div>' +
          '<div class="comment-text">' + linkifyCommentText(c.text) + '</div>' +
          commentMetaHtml(c) +
        '</div>';
      list.appendChild(div);
      if (c.replyContinuation) {
        (function (token, commentDiv) {
          var body = commentDiv.querySelector('.comment-body');
          var replyBtn = document.createElement('button');
          replyBtn.className = 'show-replies-btn';
          replyBtn.textContent = c.replyCount ? c.replyCount + (c.replyCount === 1 ? ' reply' : ' replies') : 'Show replies';
          var replyContainer = document.createElement('div');
          replyContainer.className = 'replies-container';
          body.appendChild(replyBtn);
          body.appendChild(replyContainer);
          var currentToken = token;
          var loaded = false;

          function appendReplies(d) {
            for (var j = 0; j < d.replies.length; j++) {
              var r = d.replies[j];
              var rdiv = document.createElement('div');
              rdiv.className = 'comment comment-reply';
              rdiv.innerHTML =
                (r.authorUrl ? '<a href="' + escapeHtml(r.authorUrl) + '">' : '') +
                '<img src="' + (r.authorImage ? '/api/comments/avatar/' + encodeURIComponent(r.authorImage) : '') + '" alt="" class="comment-avatar" loading="lazy" onerror="this.classList.add(\'avatar-broken\')">' +
                (r.authorUrl ? '</a>' : '') +
                '<div class="comment-body">' +
                  '<div class="comment-author">' + (r.authorUrl ? '<a href="' + escapeHtml(r.authorUrl) + '">' + escapeHtml(r.author) + '</a>' : escapeHtml(r.author)) + '</div>' +
                  '<div class="comment-text">' + linkifyCommentText(r.text) + '</div>' +
                  commentMetaHtml(r) +
                '</div>';
              replyContainer.appendChild(rdiv);
            }
            currentToken = d.nextReplyToken || null;
          }

          function loadReplies() {
            replyBtn.textContent = 'Loading...';
            replyBtn.disabled = true;
            withUiRequestDeadline(function (signal) {
              return fetch('/api/comments/replies?token=' + encodeURIComponent(currentToken), { signal: signal })
                .then(function (r) {
                  if (!r.ok) throw new Error('Replies request failed');
                  return r.json();
                });
            }, Number(window.__commentsRequestTimeoutMs) || 15000, 'Replies took too long to load.')
              .then(function (d) {
                if (!d || !Array.isArray(d.replies)) throw new Error('Invalid replies response');
                appendReplies(d);
                loaded = true;
                if (currentToken) {
                  replyBtn.textContent = 'Show more replies';
                  replyBtn.disabled = false;
                } else {
                  replyBtn.textContent = 'Hide replies';
                  replyBtn.disabled = false;
                }
              })
              .catch(function () {
                replyBtn.textContent = 'Show replies';
                replyBtn.disabled = false;
              });
          }

          replyBtn.addEventListener('click', function () {
            if (!loaded) { loadReplies(); return; }
            if (currentToken) { loadReplies(); return; }
            var visible = replyContainer.style.display !== 'none';
            replyContainer.style.display = visible ? 'none' : '';
            replyBtn.textContent = visible ? 'Show replies' : 'Hide replies';
          });
        })(c.replyContinuation, div);
      }
      }

      if (data.totalCount) heading.textContent = data.totalCount;
      nextPageToken = data.nextPageToken;
      status.textContent = '';
      btn.style.display = nextPageToken ? 'block' : 'none';
    } finally {
      commentsLoading = false;
      if (btn.style.display !== 'none' && btn.textContent !== 'Try again') {
        btn.disabled = false;
        btn.textContent = 'Load More';
      }
    }
  }

  btn.addEventListener('click', function () {
    loadComments(nextPageToken).catch(function () { showCommentLoadFailure(true); });
  });
  loadComments(null).catch(function () { showCommentLoadFailure(true); });
}

// Dismiss — "Not interested" button on Explore cards
function initDismiss() {
  var btns = document.querySelectorAll('.dismiss-btn[data-dismiss-id]');
  btns.forEach(function (btn) {
    // Avoid double-binding
    if (btn.dataset.dismissBound) return;
    btn.dataset.dismissBound = '1';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var videoId = btn.dataset.dismissId;
      var card = btn.closest('.video-card');
      var channelId = card ? (card.dataset.channelId || '') : '';
      fetch('/api/dismissals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: videoId, channelId: channelId })
      }).then(function (r) { return r.json(); }).then(function (data) {
        if (data && data.channelMuted && channelId) {
          // Auto-muted: remove all cards from this channel
          document.querySelectorAll('.video-card[data-channel-id="' + channelId + '"]').forEach(function (c) {
            c.style.transition = 'opacity 0.3s ease';
            c.style.opacity = '0';
            setTimeout(function () { c.remove(); }, 300);
          });
        }
      }).catch(function () {});
      if (card) {
        card.style.transition = 'opacity 0.3s ease';
        card.style.opacity = '0';
        setTimeout(function () { card.remove(); }, 300);
      }
    });
  });
}

// Boost — channel boost button on Explore cards
function initBoost() {
  var btns = document.querySelectorAll('.boost-btn[data-boost-channel]');
  btns.forEach(function (btn) {
    if (btn.dataset.boostBound) return;
    btn.dataset.boostBound = '1';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var channelId = btn.dataset.boostChannel;
      var isBoosted = btn.classList.contains('boosted');
      fetch('/api/boosts', {
        method: isBoosted ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelId: channelId })
      }).catch(function () {});
      // Toggle all boost buttons for this channel
      document.querySelectorAll('.boost-btn[data-boost-channel="' + channelId + '"]').forEach(function (b) {
        b.classList.toggle('boosted');
      });
    });
  });
}

// Watch later — the pinned local playlist quick action on Explore cards
function initWatchLater() {
  var btns = document.querySelectorAll('.watch-later-btn[data-watch-later-id]');
  btns.forEach(function (btn) {
    if (btn.dataset.watchLaterBound) return;
    btn.dataset.watchLaterBound = '1';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var videoId = btn.dataset.watchLaterId;
      var isAdded = btn.classList.contains('added');
      var matchingButtons = document.querySelectorAll('.watch-later-btn[data-watch-later-id="' + videoId + '"]');
      matchingButtons.forEach(function (b) { b.disabled = true; });
      withUiRequestDeadline(function (signal) {
        return fetch('/playlists/local_watch_later/items', {
          method: isAdded ? 'DELETE' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: signal,
          body: JSON.stringify({
            videoId: videoId,
            title: btn.dataset.watchLaterTitle || '',
            channelTitle: btn.dataset.watchLaterChannel || '',
            channelId: btn.dataset.watchLaterChannelId || ''
          })
        });
      }, 15000, 'Watch later update timed out.').then(function (response) {
        if (!response.ok) throw new Error('Watch later update failed');
        matchingButtons.forEach(function (b) {
          b.classList.toggle('added', !isAdded);
          b.setAttribute('aria-pressed', isAdded ? 'false' : 'true');
          b.title = isAdded ? 'Add to Watch later' : 'Remove from Watch later';
        });
      }).catch(function () {
        // Keep the rendered state unchanged when the server rejects the mutation.
      }).finally(function () {
        matchingButtons.forEach(function (b) { b.disabled = false; });
      });
    });
  });
}

// Mute — channel mute button on Explore cards
function initMute() {
  var btns = document.querySelectorAll('.mute-btn[data-mute-channel]');
  btns.forEach(function (btn) {
    if (btn.dataset.muteBound) return;
    btn.dataset.muteBound = '1';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var channelId = btn.dataset.muteChannel;
      var isMuted = btn.classList.contains('muted');
      if (isMuted) {
        fetch('/api/mutes', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channelId: channelId })
        }).catch(function () {});
        document.querySelectorAll('.mute-btn[data-mute-channel="' + channelId + '"]').forEach(function (b) {
          b.classList.remove('muted');
        });
      } else {
        fetch('/api/mutes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channelId: channelId })
        }).catch(function () {});
        // Remove all cards from this channel (muted = hard exclude)
        document.querySelectorAll('.video-card[data-channel-id="' + channelId + '"]').forEach(function (card) {
          card.style.transition = 'opacity 0.3s ease';
          card.style.opacity = '0';
          setTimeout(function () { card.remove(); }, 300);
        });
        // Also remove boost state for this channel
        document.querySelectorAll('.boost-btn[data-boost-channel="' + channelId + '"]').forEach(function (b) {
          b.classList.remove('boosted');
        });
      }
    });
  });
}

// Rating — thumbs up/down on Explore cards and player page
function initRating() {
  var btns = document.querySelectorAll('[data-rate-id]');
  btns.forEach(function (btn) {
    if (btn.dataset.rateBound) return;
    btn.dataset.rateBound = '1';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var videoId = btn.dataset.rateId;
      var value = parseInt(btn.dataset.rateValue, 10);
      var isActive = btn.getAttribute('aria-pressed') === 'true';
      fetch('/api/ratings', {
        method: isActive ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isActive ? { videoId: videoId } : { videoId: videoId, rating: value })
      }).catch(function () {});
      document.querySelectorAll('[data-rate-id="' + videoId + '"]').forEach(function (b) {
        b.setAttribute('aria-pressed', String(!isActive && b.dataset.rateValue === btn.dataset.rateValue));
      });
    });
  });
}

// Topic filters — add/remove topic filter pills on Explore page
function initTopicFilters() {
  var toggle = document.getElementById('topic-filter-toggle');
  var form = document.getElementById('topic-filter-form');
  if (!toggle || !form) return;
  if (toggle.dataset.tfBound) return;
  toggle.dataset.tfBound = '1';

  toggle.addEventListener('click', function () {
    form.style.display = form.style.display === 'none' ? 'flex' : 'none';
  });

  var cancel = document.getElementById('topic-filter-cancel');
  if (cancel) cancel.addEventListener('click', function () { form.style.display = 'none'; });

  var save = document.getElementById('topic-filter-save');
  if (save) save.addEventListener('click', function () {
    var input = document.getElementById('topic-filter-input');
    var select = document.getElementById('topic-filter-type');
    var topic = (input.value || '').trim().toLowerCase();
    if (topic.length < 2) return;
    fetch('/api/topic-filters', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: topic, filter: select.value })
    }).then(function () { window.location.reload(); }).catch(function () {});
  });

  document.querySelectorAll('.topic-pill-remove[data-topic]').forEach(function (btn) {
    if (btn.dataset.tfRemoveBound) return;
    btn.dataset.tfRemoveBound = '1';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      var topic = btn.dataset.topic;
      var pill = btn.closest('.topic-pill');
      fetch('/api/topic-filters', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic: topic })
      }).catch(function () {});
      if (pill) pill.remove();
    });
  });
}

// Reset recommendations — clear all user recommendation data for simulation runs
function initResetRecommendations() {
  var btn = document.getElementById('reset-recommendations-btn');
  if (!btn || btn.dataset.resetBound) return;
  btn.dataset.resetBound = '1';
  btn.addEventListener('click', function () {
    if (!confirm('Reset all recommendation data? This clears watch history, ratings, boosts, mutes, dismissals, queue, topic filters, and explore events.')) return;
    fetch('/explore/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }).then(function (r) {
      if (r.ok) window.location.reload();
    }).catch(function () {});
  });
}

// Only a click commits a press to the next page's startup measurement.
var watchPress = null;

// Prepare one likely selection on the server without adding a player, fetching
// media on the phone, recording a view or changing the displayed feed.
var scheduleFeedPreparation = (function () {
  var timer = 0;
  var generation = 0;
  var pending = false;
  var nextCheck = 0;
  var last = {};
  var key = 'lastFeedPreparation';
  var selector = 'main .video-card, main .playlist-row';
  var sentPress = null;
  var pressTimer = 0;
  function confirm(link) {
    clearTimeout(pressTimer);
    if (sentPress && sentPress.link === link && performance.now() - sentPress.at < 2000) return;
    var item = candidate(link.closest(selector), link);
    if (!item || !eligible()) return;
    sentPress = { link: link, at: performance.now() };
    send({ videoId: item.videoId, source: 'touch' }, true).catch(function () {});
  }
  function cancel() {
    generation++;
    clearTimeout(timer);
    timer = 0;
  }
  function eligible() {
    var network = navigator.connection;
    if (_isOffline || !navigator.onLine || document.hidden || document.getElementById('player')
        || (network && (network.saveData || /^(slow-2g|2g|3g)$/.test(network.effectiveType)))) return false;
    try { last = JSON.parse(sessionStorage.getItem(key)) || last; } catch (e) {}
    return true;
  }
  function centered() {
    var el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    return el && el.closest(selector);
  }
  function candidate(card, pressedLink) {
    if (!card || !card.isConnected || !card.matches(selector)
        || card.matches('.playlist-row-unavailable') || card.querySelector('.live, .upcoming')) return;
    var badge = card.querySelector('.video-duration[data-live-status="not_live"], .video-duration[data-live-status="was_live"]');
    var link = card.matches('a') ? card : card.querySelector('a[href^="/watch?"]');
    if (!badge || !link || (pressedLink && pressedLink !== link)
        || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
    var id = card.dataset.videoId || badge.dataset.videoId;
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || (badge.dataset.videoId && badge.dataset.videoId !== id)) return;
    var url = new URL(link.href, location.href);
    if (url.origin !== location.origin || url.pathname !== '/watch' || url.searchParams.get('v') !== id) return;
    // 'started' can still time out or lose its slot. Only an acknowledged
    // cache hit warrants the long suppression window.
    if (!pressedLink && last.id === id && Date.now() - last.at < (last.cached ? 600000 : 15000)) return;
    var channel = card.querySelector('.video-channel-name[data-channel-id]');
    return { videoId: id, channelId: card.dataset.channelId || (channel && channel.dataset.channelId) || '' };
  }
  function nearby() {
    var cards = document.querySelectorAll(selector);
    var choices = [];
    function add(card) {
      var item = candidate(card);
      if (item && !choices.some(function (choice) { return choice.videoId === item.videoId; })) choices.push(item);
    }
    if (window.innerWidth <= 600) add(centered());
    for (var i = 0; i < cards.length && choices.length < 8; i++) {
      var rect = cards[i].getBoundingClientRect();
      if (rect.top >= window.innerHeight * 2) break;
      if (rect.width && rect.height && rect.bottom > 0 && rect.left < window.innerWidth && rect.right > 0) add(cards[i]);
    }
    return choices;
  }
  function send(body, touch) {
    return fetch('/watch/prepare', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), credentials: 'same-origin',
      priority: touch ? 'high' : 'low', keepalive: touch
    });
  }
  function schedule(target, initial) {
    cancel();
    if (!eligible() || (!initial && !target && window.innerWidth > 600)) return;
    var card = target || (!initial && centered());
    var current = generation;
    function prepare(retry, followup) {
      if (current !== generation || pending || !eligible()) return;
      if (!initial && (target ? !card.matches(':hover, :focus-within') : centered() !== card)) return;
      var ranked = initial || followup;
      var choices = ranked ? nearby() : [candidate(card)];
      if (!choices[0]) return;
      var id = choices[0].videoId;
      var body = ranked ? { videoId: id, source: 'ranked', candidates: choices } : { videoId: id };
      pending = true;
      send(body, false).then(function (response) {
        if (response.status !== 204) return;
        var state = response.headers.get('X-Playback-Preparation');
        if (!state || state === 'started' || state === 'cached') {
          last = { id: response.headers.get('X-Playback-Video') || id, at: Date.now(), cached: state === 'cached' };
          try { sessionStorage.setItem(key, JSON.stringify(last)); } catch (e) {}
          if (state !== 'cached') nextCheck = Date.now() + 12000;
          // One more prediction if the viewer keeps browsing this phone
          // viewport. Re-read the cards then, respecting the server spacing.
          if (!followup && !target && current === generation && window.innerWidth <= 600) {
            timer = setTimeout(function () { prepare(false, true); }, Math.max(6000, nextCheck - Date.now()));
          }
          return;
        }
        // Re-check a declined request once, only while the same view is settled.
        var seconds = Number(response.headers.get('Retry-After'));
        if (!(seconds > 0 && seconds <= 30)) return;
        nextCheck = Date.now() + seconds * 1000;
        if (!retry && current === generation && state !== 'limited') {
          timer = setTimeout(function () { prepare(true, followup); }, seconds * 1000);
        }
      }).catch(function () {}).finally(function () { pending = false; });
    }
    var dwell = initial ? 0 : target ? 700 : 400;
    timer = setTimeout(function () { prepare(false); }, Math.max(dwell, nextCheck - Date.now()));
  }
  function onInterest(event) {
    if (event.pointerType === 'touch' || event.target.closest('button')) return;
    var card = event.target.closest(selector);
    if (card && !card.contains(event.relatedTarget)) schedule(card, false);
  }
  function clearPress() {
    clearTimeout(pressTimer);
    watchPress = null;
    cancel();
  }
  function onPress(event) {
    clearPress();
    sentPress = null;
    if (event.button !== 0 || !event.isPrimary || event.defaultPrevented || event.metaKey || event.ctrlKey
        || event.altKey || event.shiftKey || event.target.closest('button, input, select, [role="button"]')) return;
    var link = event.target.closest('a');
    if (!link) return;
    var now = performance.now();
    watchPress = { href: link.href, at: event.timeStamp > 0 && event.timeStamp <= now ? event.timeStamp : now,
      x: event.clientX, y: event.clientY, pointer: event.pointerId };
    if (!eligible()) return;
    var card = link.closest(selector);
    if (!card) return;
    // A brief movement guard keeps a scroll from spending an extraction.
    // A quick tap flushes on release, without ever delaying navigation.
    watchPress.prepare = function () {
      if (!watchPress || !eligible()) return;
      watchPress.prepare = null;
      confirm(link);
    };
    if (event.pointerType === 'touch') pressTimer = setTimeout(watchPress.prepare, 45);
    else watchPress.prepare();
  }
  window.addEventListener('scroll', function () {
    clearPress();
    if (window.innerWidth <= 600) timer = setTimeout(function () { schedule(null, false); }, 75);
  }, { passive: true });
  document.addEventListener('pointerover', onInterest);
  document.addEventListener('focusin', onInterest);
  document.addEventListener('pointerdown', onPress, { passive: true, capture: true });
  // Some WebKit versions deliver a touch sequence without pointer events.
  document.addEventListener('touchstart', function (event) {
    if (event.touches.length !== 1) { clearPress(); return; }
    if (watchPress) return;
    var finger = event.touches[0];
    onPress({ target: event.target, button: 0, isPrimary: true, pointerType: 'touch',
      timeStamp: event.timeStamp, clientX: finger.clientX, clientY: finger.clientY });
  }, { passive: true, capture: true });
  document.addEventListener('touchmove', function (event) {
    var finger = event.touches[0];
    if (finger && watchPress && Math.hypot(finger.clientX - watchPress.x, finger.clientY - watchPress.y) > 10) clearPress();
  }, { passive: true });
  document.addEventListener('touchcancel', clearPress);
  document.addEventListener('pointermove', function (event) {
    if (watchPress && event.pointerId === watchPress.pointer
        && Math.hypot(event.clientX - watchPress.x, event.clientY - watchPress.y) > 10) clearPress();
  }, { passive: true });
  document.addEventListener('pointerup', function (event) {
    if (watchPress && event.pointerId === watchPress.pointer && watchPress.prepare) {
      clearTimeout(pressTimer);
      watchPress.prepare();
    }
  }, { passive: true });
  document.addEventListener('pointercancel', clearPress);
  document.addEventListener('visibilitychange', function () {
    clearPress();
    if (!document.hidden && window.innerWidth <= 600) schedule(null, true);
  });
  window.addEventListener('pagehide', clearPress);
  function initial() { sentPress = null; schedule(null, true); }
  initial.confirm = confirm;
  return initial;
})();

// Viewport impressions — log only when Explore cards are actually seen
function initViewportImpressions() {
  scheduleFeedPreparation();
  var grid = document.querySelector('.video-grid');
  if (!grid || grid.dataset.impBound) return;
  grid.dataset.impBound = '1';
  if (!('IntersectionObserver' in window)) return;
  var pending = {};
  var visibility = new WeakMap();
  var flushTimer = null;
  function flush() {
    var items = [];
    for (var key in pending) items.push(pending[key]);
    pending = {};
    if (!items.length) return;
    fetch('/api/explore-events/impressions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ impressions: items }),
      keepalive: true
    }).catch(function () {});
  }
  function queueVisibleCard(card, startedAt) {
    var href = card.getAttribute('href');
    if (!href) return;
    var m = href.match(/[?&]v=([A-Za-z0-9_-]+)/);
    if (!m) return;
    var videoId = m[1];
    pending[videoId] = {
      videoId: videoId,
      channelId: card.dataset.channelId || '',
      position: parseInt(card.dataset.explorePos, 10) || 0,
      requestId: grid.dataset.recommendationRequestId || '',
      sessionId: grid.dataset.sessionId || '',
      surface: grid.dataset.recommendationSurface || 'explore',
      shelf: grid.dataset.recommendationShelf || 'main',
      topicKey: grid.dataset.recommendationTopic || '',
      visibleMs: Math.max(750, Date.now() - startedAt)
    };
    observer.unobserve(card);
    visibility.delete(card);
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, 2000);
  }
  var observer = new IntersectionObserver(function (entries) {
    entries.forEach(function (entry) {
      var card = entry.target;
      var state = visibility.get(card);
      if (!entry.isIntersecting || (entry.intersectionRatio != null && entry.intersectionRatio < 0.5)) {
        if (state) clearTimeout(state.timer);
        visibility.delete(card);
        return;
      }
      if (state) return;
      var startedAt = Date.now();
      var timer = setTimeout(function () { queueVisibleCard(card, startedAt); }, 750);
      visibility.set(card, { timer: timer, startedAt: startedAt });
    });
  }, { threshold: 0.5 });
  grid.querySelectorAll('.video-card[data-explore-pos]').forEach(function (card) {
    observer.observe(card);
  });
  window.addEventListener('pagehide', flush, { once: true });
}

// Explore click tracking — log clicks on Explore video cards for CTR-based scoring
function initExploreClickTracking() {
  var grid = document.querySelector('.video-grid[data-recommendation-surface="explore"]');
  if (!grid || grid.dataset.clickTrackBound) return;
  grid.dataset.clickTrackBound = '1';

  // Check for bounce or return from previous Explore click
  try {
    var last = sessionStorage.getItem('lastExploreClick');
    if (last) {
      var parsed = JSON.parse(last);
      var timeDelta = (Date.now() - parsed.timestamp) / 1000;
      if (timeDelta < 60) {
        // Quick bounce — fire bounce event
        fetch('/api/explore-events/bounce', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ videoId: parsed.videoId, channelId: parsed.channelId, bounceSeconds: Math.round(timeDelta) }),
          keepalive: true
        }).catch(function () {});
      } else {
        // Return visit — user watched and came back for more
        fetch('/api/explore-events/return', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ videoId: parsed.videoId, channelId: parsed.channelId }),
          keepalive: true
        }).catch(function () {});
      }
      sessionStorage.removeItem('lastExploreClick');
    }
  } catch (_e) { /* ignore */ }

  function trackExploreCardClick(e) {
    if (e.defaultPrevented || e.target.closest('button')) return;
    var card = e.target.closest('.video-card');
    if (!card) return;
    var href = card.getAttribute('href');
    if (!href) return;
    var m = href.match(/[?&]v=([A-Za-z0-9_-]+)/);
    if (!m) return;
    var videoId = m[1];
    var channelId = card.dataset.channelId || '';
    var sessionId = grid.dataset.sessionId || '';
    var payload = { videoId: videoId, channelId: channelId };
    if (sessionId) payload.sessionId = sessionId;
    // Bounce and return tracking follows navigation in this tab.
    if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
      try {
        sessionStorage.setItem('lastExploreClick', JSON.stringify({ videoId: videoId, channelId: channelId, timestamp: Date.now() }));
      } catch (_e2) { /* ignore */ }
    }
    fetch('/api/explore-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true
    }).catch(function () {});
  }
  grid.addEventListener('click', trackExploreCardClick);
  grid.addEventListener('auxclick', function (e) {
    if (e.button === 1) trackExploreCardClick(e);
  });
}

// Tags
function initTags() {
  var section = document.querySelector('.tags-section');
  if (!section) return;

  var videoId = section.dataset.videoId;
  var tagsList = section.querySelector('.tags-list');
  var form = section.querySelector('.tag-form');
  var input = form.querySelector('input[name="tag"]');

  // Replace form to clear old listeners
  var newForm = form.cloneNode(true);
  form.parentNode.replaceChild(newForm, form);
  form = newForm;
  input = form.querySelector('input[name="tag"]');
  var toggle = section.querySelector('.tag-toggle');
  if (toggle) {
    toggle.onclick = function () {
      var open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.textContent = open ? 'Cancel' : '+ Tag';
      if (open) input.focus();
    };
  }

  function addTagBadge(tag) {
    var span = document.createElement('span');
    span.className = 'tag-badge';
    span.textContent = tag;
    var btn = document.createElement('button');
    btn.className = 'tag-remove';
    btn.dataset.tag = tag;
    btn.textContent = '\u00d7';
    btn.addEventListener('click', function () { removeTag(tag, span); });
    span.appendChild(btn);
    tagsList.appendChild(span);
  }

  async function removeTag(tag, el) {
    await fetch('/api/tags', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId: videoId, tag: tag })
    });
    el.remove();
  }

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    var tag = input.value.trim();
    if (!tag) return;
    var res = await fetch('/api/tags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId: videoId, tag: tag })
    });
    var data = await res.json();
    if (data.ok) {
      addTagBadge(data.tag);
      input.value = '';
    } else {
      alert(data.error || 'Failed to add tag');
    }
  });

  // Wire up existing remove buttons
  tagsList.querySelectorAll('.tag-remove').forEach(function (btn) {
    btn.addEventListener('click', function () { removeTag(btn.dataset.tag, btn.parentElement); });
  });
}

function escapeHtml(str) {
  var div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// Load timer — measures time from click/navigation to video ready
(function () {
  var timerEl, rafId, startTime = null;

  function getEl() {
    if (!timerEl || !document.contains(timerEl)) timerEl = document.getElementById('load-timer');
    return timerEl;
  }

  function tick() {
    if (startTime === null) { rafId = 0; return; }
    var el = getEl();
    if (!el) {
      rafId = 0;
      startTime = null;
      return;
    }
    if (el.className.indexOf('running') === -1) el.className = 'load-timer running';
    var elapsed = ((performance.now() - startTime) / 1000).toFixed(2);
    el.textContent = elapsed + 's';
    rafId = requestAnimationFrame(tick);
  }

  window._startLoadTimer = function () {
    if (rafId) cancelAnimationFrame(rafId);
    startTime = performance.now();
    var el = getEl();
    if (el) { el.textContent = '0.00s'; el.className = 'load-timer running'; }
    rafId = requestAnimationFrame(tick);
  };

  window._stopLoadTimer = function () {
    var el = getEl();
    if (startTime === null) return;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (!el) { startTime = null; return; }
    var secs = (performance.now() - startTime) / 1000;
    el.textContent = secs.toFixed(2) + 's';
    var grade = secs < 4 ? 'green' : secs < 17 ? 'yellow' : 'red';
    el.className = 'load-timer done-' + grade;
    startTime = null;
  };

  window._resetLoadTimer = function () {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    startTime = null;
    var el = getEl();
    if (el) {
      el.textContent = '';
      el.className = 'load-timer';
    }
  };

  // Start on direct page load if this is a video page
  if (/[?&]v=/.test(window.location.search)) {
    window._startLoadTimer();
    if (window._startLoadBar) window._startLoadBar();
  }
})();

// Last-resort guard for the whole watch runtime. It also covers failures where
// player-page.js itself never executes, so no bundle-local error handler exists.
var visiblePlayerDeadline = 0;
var playerRuntimeRetryAttempted = false;
function clearVisiblePlayerDeadline() {
  if (visiblePlayerDeadline) clearTimeout(visiblePlayerDeadline);
  visiblePlayerDeadline = 0;
}
function playerPageRuntimeUrl() {
  var scripts = document.querySelectorAll('script[src]');
  for (var index = scripts.length - 1; index >= 0; index--) {
    var source = scripts[index].getAttribute('src') || '';
    try {
      var url = new URL(source, window.location.href);
      if (/^(?:\/assets\/[a-f0-9]{16})?\/player-page(?:\.min)?\.js$/.test(url.pathname)) return url;
    } catch (e) {}
  }
  return null;
}
function showPlayerRuntimeBootError(container) {
  if (!container || !container.isConnected || window.__playerPageRuntimeLoaded) return;
  container.classList.remove('player-buffering');
  container.classList.add('player-fallback');
  var error = document.createElement('div');
  error.className = 'player-error';
  error.textContent = 'The video player failed to initialize. ';
  var retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Try again';
  retry.addEventListener('click', function () { window.location.reload(); });
  error.appendChild(retry);
  container.replaceChildren(error);
  setNavStreamVia('');
  finishShellLoad();
}
function retryPlayerPageRuntime(container, sourceUrl) {
  playerRuntimeRetryAttempted = true;
  sourceUrl.searchParams.set('runtime-retry', String(Date.now()));
  var retryScript = document.createElement('script');
  retryScript.src = sourceUrl.href;
  retryScript.async = false;
  retryScript.onload = function () {
    if (!window.__playerPageRuntimeLoaded) showPlayerRuntimeBootError(container);
  };
  retryScript.onerror = function () { showPlayerRuntimeBootError(container); };
  document.head.appendChild(retryScript);
}
function visiblePlayerHasStarted(container, video) {
  if (!container || !video || !video.isConnected || !container.contains(video)) return false;
  if (Number(video.currentTime) > 0) return true;
  if (!video.paused && Number(video.readyState) >= 2) return true;
  try {
    return video.buffered.length > 0;
  } catch (e) {
    return false;
  }
}
function armVisiblePlayerDeadline() {
  clearVisiblePlayerDeadline();
  var container = document.getElementById('player-container');
  var video = document.getElementById('player');
  if (!container || !video) return;
  if (window.__playerRuntimeOwnsStartupDeadline) return;
  var hasWatchBootstrap = !!document.getElementById('player-bootstrap');
  if (hasWatchBootstrap) {
    if (window.__playerPageRuntimeLoaded) return;
    var runtimeBootDeadlineMs = Math.min(
      Math.max(100, Number(window.__playerRuntimeBootTimeoutMs) || 3000),
      Math.max(100, Number(window.__visiblePlayerTimeoutMs) || 95000)
    );
    visiblePlayerDeadline = setTimeout(function () {
      visiblePlayerDeadline = 0;
      if (!container.isConnected || window.__playerPageRuntimeLoaded) return;
      var sourceUrl = playerPageRuntimeUrl();
      if (sourceUrl && !playerRuntimeRetryAttempted) {
        retryPlayerPageRuntime(container, sourceUrl);
        return;
      }
      showPlayerRuntimeBootError(container);
    }, runtimeBootDeadlineMs);
    return;
  }
  visiblePlayerDeadline = setTimeout(function () {
    visiblePlayerDeadline = 0;
    if (!container.isConnected
      || container.classList.contains('player-ready')
      || container.classList.contains('player-fallback')) return;
    // The shell deadline is a last-resort startup guard, not an authority to
    // tear down established playback. Minimal and transitional player
    // runtimes may not own the normal readiness class, but advancing media or
    // a real buffered range proves that the video (and its timeline) is live.
    if (visiblePlayerHasStarted(container, video)) {
      container.classList.remove('player-buffering');
      container.classList.add('player-ready');
      setNavStreamVia('');
      finishShellLoad();
      return;
    }
    try {
      var activeEngine = resolvePlayerRuntime('engine', '_playerEngine');
      if (activeEngine && activeEngine.destroy) activeEngine.destroy();
    } catch (e) {}
    container.classList.remove('player-buffering');
    container.classList.add('player-fallback');
    var error = document.createElement('div');
    error.className = 'player-error';
    error.textContent = 'The video took too long to start. ';
    var retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Try again';
    retry.addEventListener('click', function () { window.location.reload(); });
    error.appendChild(retry);
    container.replaceChildren(error);
    setNavStreamVia('');
    finishShellLoad();
  }, Math.max(1000, Number(window.__visiblePlayerTimeoutMs) || 95000));
}
window._armVisiblePlayerDeadline = armVisiblePlayerDeadline;
window._clearVisiblePlayerDeadline = clearVisiblePlayerDeadline;

// On full page load, if URL is a watch page but the SW served /offline
// (no player element), build a minimal player from IDB chunks.
function tryOfflineWatchRecovery() {
  if (window.location.pathname !== '/watch') return;
  var vMatch = window.location.search.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  if (!vMatch) return;
  // If a player already exists, the page loaded correctly
  if (document.getElementById('player')) return;
  var videoId = vMatch[1];
  handleFallback('');
}

// Initial page load — wait for DOM
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function () {
    if (_isOffline) showOfflineBadge();
    if (window._scrollActiveNavIntoView) window._scrollActiveNavIntoView();
    tryOfflineWatchRecovery();
    armVisiblePlayerDeadline();
    initComments();
    initLiveChat();
    initTags();
    initDismiss();
    initBoost();
    initWatchLater();
    initMute();
    initRating();
    initTopicFilters();
    initExploreClickTracking();
    initViewportImpressions();
    loadThumbnails();
    loadDurations();
    loadWatchProgress();
    initPageRefresh();
    startTimestampRefresh();
    cacheDownloadMetadata();
  });
} else {
  if (_isOffline) showOfflineBadge();
  if (window._scrollActiveNavIntoView) window._scrollActiveNavIntoView();
  tryOfflineWatchRecovery();
  armVisiblePlayerDeadline();
  initComments();
  initLiveChat();
  initTags();
  initBoost();
  initWatchLater();
  initMute();
  initRating();
  initTopicFilters();
  initResetRecommendations();
  initExploreClickTracking();
  initViewportImpressions();
  loadThumbnails();
  loadDurations();
  loadWatchProgress();
  initPageRefresh();
  startTimestampRefresh();
  cacheDownloadMetadata();
}
