// RUNTIME_ASSET_URLS_START
var RUNTIME_ASSET_URLS = {"idbHelpers":"/assets/4524b91f47e936e5/idb-helpers.js","playerRuntimeRegistry":"/assets/7200e6123198364c/player-runtime-registry.js","playbackSession":"/assets/4811ccb7debeb782/playback-session.js","playerRuntime":"/assets/244c9d9b46f2db84/player-runtime.js","playerRecoveryCoordinator":"/assets/936eae34f5fe464f/player-recovery-coordinator.js","playerAbrController":"/assets/83e6e309a640c8be/player-abr-controller.js","app":"/assets/f853520228417d37/app.js","liveChatWorker":"/assets/881c552c0c0b91b5/live-chat-worker.js","style":"/assets/f2867b507d3f5cd2/style.css","serviceWorkerMediaPolicy":"/assets/aeac1a8e2465273d/sw-media-policy.js","nativePlayer":"/assets/1213a7fdb5ce7838/native-player-engine.min.js","playerTelemetry":"/assets/c2f56a4c0c72b551/player-telemetry.min.js","playerPage":"/assets/4fb63dd1066cb757/player-page.min.js","revision":"1439a47371b42cec"};
// RUNTIME_ASSET_URLS_END
importScripts(RUNTIME_ASSET_URLS.idbHelpers);
importScripts(RUNTIME_ASSET_URLS.serviceWorkerMediaPolicy);
// Service Worker — cache-first for static assets, segment caching for video proxy
var STATIC_CACHE = 'my-youtube-static-' + RUNTIME_ASSET_URLS.revision;
var SEGMENT_CACHE = 'my-youtube-segments-v7';
var IMAGE_CACHE = 'my-youtube-images-v1';
// Navigation and manifest fallbacks are coupled to the currently deployed
// player runtime. Revisioning this cache prevents a truncated manifest from a
// previous server process from surviving a deploy/restart indefinitely.
var RUNTIME_CACHE = 'my-youtube-runtime-' + RUNTIME_ASSET_URLS.revision;
var OFFLINE_CACHE = 'my-youtube-offline-v1';
var MAX_SEGMENT_CACHE_SIZE = 200; // max cached segment responses
var MAX_SEGMENT_CACHE_BYTES = 256 * 1024 * 1024;
var MAX_CACHEABLE_MEDIA_OBJECT_BYTES = 8 * 1024 * 1024;
var MAX_CACHEABLE_PLAYLIST_BYTES = 2 * 1024 * 1024;
var MAX_CACHEABLE_MANIFEST_BYTES = 2 * 1024 * 1024;
var MAX_IMAGE_CACHE_SIZE = 500; // max cached poster/thumb responses
var MAX_RUNTIME_CACHE_SIZE = 100;
var segmentPutsSinceTrim = 0;
var segmentBytesSinceTrim = 0;
var segmentCacheLedger = null;
var segmentCacheLedgerPromise = null;
var imagePutsSinceTrim = 0;
var offlineFormatMetaCache = new Map();
var offlineFormatMetaInflight = new Map();
var MAX_OFFLINE_FORMAT_META_CACHE_SIZE = 256;
var OFFLINE_FORMAT_META_TTL_MS = 5 * 60 * 1000;
var OFFLINE_FORMAT_META_NEGATIVE_TTL_MS = 30 * 1000;
var MAX_OFFLINE_RANGE_BYTES = 16 * 1024 * 1024;

function cacheOfflineFormatMeta(formatKey, meta) {
  offlineFormatMetaCache.delete(formatKey);
  offlineFormatMetaCache.set(formatKey, {
    meta: meta || null,
    expiresAt: Date.now() + (meta ? OFFLINE_FORMAT_META_TTL_MS : OFFLINE_FORMAT_META_NEGATIVE_TTL_MS)
  });
  while (offlineFormatMetaCache.size > MAX_OFFLINE_FORMAT_META_CACHE_SIZE) {
    offlineFormatMetaCache.delete(offlineFormatMetaCache.keys().next().value);
  }
  return meta || null;
}

function invalidateOfflineFormatMeta(prefix) {
  offlineFormatMetaCache.forEach(function (_entry, key) {
    if (key.indexOf(prefix) === 0) offlineFormatMetaCache.delete(key);
  });
}

function getOfflineFormatMeta(formatKey) {
  var cached = offlineFormatMetaCache.get(formatKey);
  if (cached && cached.expiresAt > Date.now()) {
    offlineFormatMetaCache.delete(formatKey);
    offlineFormatMetaCache.set(formatKey, cached);
    return Promise.resolve(cached.meta);
  }
  offlineFormatMetaCache.delete(formatKey);
  if (offlineFormatMetaInflight.has(formatKey)) return offlineFormatMetaInflight.get(formatKey);
  if (typeof IDBHelpers === 'undefined' || !IDBHelpers.getMeta) return Promise.resolve(null);
  var lookup = IDBHelpers.getMeta(formatKey)
    .then(function (meta) { return cacheOfflineFormatMeta(formatKey, meta); })
    .catch(function () { return cacheOfflineFormatMeta(formatKey, null); })
    .then(function (meta) {
      offlineFormatMetaInflight.delete(formatKey);
      return meta;
    }, function (error) {
      offlineFormatMetaInflight.delete(formatKey);
      throw error;
    });
  offlineFormatMetaInflight.set(formatKey, lookup);
  return lookup;
}

var INSTALL_ASSETS = [
  '/favicon.svg',
  '/manifest.json?v=3',
  '/install/red/apple-touch-icon.png?v=3',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/icon-monochrome-512.png',
  '/install/tinted/manifest.json?v=3',
  '/install/tinted/apple-touch-icon.png?v=3',
  '/install/tinted/icon-192.png',
  '/install/tinted/icon-512.png'
];
var STATIC_ASSETS = [
  RUNTIME_ASSET_URLS.idbHelpers,
  RUNTIME_ASSET_URLS.serviceWorkerMediaPolicy,
  RUNTIME_ASSET_URLS.playerRuntimeRegistry,
  RUNTIME_ASSET_URLS.playbackSession,
  RUNTIME_ASSET_URLS.playerRecoveryCoordinator,
  RUNTIME_ASSET_URLS.playerAbrController,
  RUNTIME_ASSET_URLS.playerRuntime,
  RUNTIME_ASSET_URLS.app,
  RUNTIME_ASSET_URLS.style,
  '/fonts/roboto.css',
  '/fonts/roboto-latin.woff2'
].concat(INSTALL_ASSETS);
var VERSIONED_RUNTIME_ASSETS = [
  RUNTIME_ASSET_URLS.idbHelpers,
  RUNTIME_ASSET_URLS.serviceWorkerMediaPolicy,
  RUNTIME_ASSET_URLS.playerRuntimeRegistry,
  RUNTIME_ASSET_URLS.playbackSession,
  RUNTIME_ASSET_URLS.playerRecoveryCoordinator,
  RUNTIME_ASSET_URLS.playerRuntime,
  RUNTIME_ASSET_URLS.app,
  RUNTIME_ASSET_URLS.style,
  RUNTIME_ASSET_URLS.nativePlayer,
  RUNTIME_ASSET_URLS.playerTelemetry,
  RUNTIME_ASSET_URLS.playerPage
];
var CURRENT_RUNTIME_ASSET_BY_NAME = {};
VERSIONED_RUNTIME_ASSETS.forEach(function (assetUrl) {
  var parsed = new URL(assetUrl, self.location.origin);
  CURRENT_RUNTIME_ASSET_BY_NAME[parsed.pathname.split('/').pop()] = parsed.href;
});
var STATIC_PATHS = [
  '/idb-helpers.js',
  '/player-runtime-registry.js',
  '/playback-session.js',
  '/player-abr-controller.js',
  '/app.js',
  '/native-player-engine.js',
  '/native-player-engine.min.js',
  '/player-telemetry.js',
  '/player-telemetry.min.js',
  '/player-page.js',
  '/player-page.min.js',
  '/style.css',
  '/fonts/roboto.css',
  '/fonts/roboto-latin.woff2'
].concat(INSTALL_ASSETS.map(function (url) { return url.split('?')[0]; }));

function runtimeAssetName(pathname) {
  var match = String(pathname || '').match(/^\/assets\/[a-f0-9]{16}\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
  return match ? match[1] : '';
}

// Strip auth token from URL so cached content is token-agnostic.
// This way segments/MPDs cached during online play are found during offline play
// regardless of which token (or no token) the player uses.
function stripToken(urlStr) {
  try {
    var url = new URL(urlStr, self.location.origin);
    url.searchParams.delete('token');
    return url.href;
  } catch (e) {
    return urlStr.replace(/[?&]token=[^&]*/g, '').replace(/\?$/, '');
  }
}

function cacheKeyWithRange(request) {
  var range = request.headers.get('Range') || '';
  var baseUrl = stripToken(request.url);
  var cacheUrl = baseUrl + (range ? (baseUrl.indexOf('?') === -1 ? '?' : '&') + '_r=' + encodeURIComponent(range) : '');
  return new Request(cacheUrl);
}

function requestRequiresRevalidation(request) {
  if (!request) return false;
  var directive = request.headers && request.headers.get
    ? String(request.headers.get('Cache-Control') || '').toLowerCase()
    : '';
  return request.cache === 'reload'
    || request.cache === 'no-store'
    || /(?:^|,)\s*(?:no-cache|no-store|max-age=0)\s*(?:,|$)/.test(directive);
}

function withSourceHeaders(response, source, offline) {
  var headers = new Headers(response.headers);
  headers.set('X-SW-Cached', '1');
  headers.set('X-SW-Cache', '1');
  headers.set('X-SW-Source', source);
  if (offline) headers.set('X-SW-Offline', '1');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: headers
  });
}

// Synthetic 503 for network-unreachable cache misses. X-SW-Offline is only stamped
// when the browser itself is offline — when the server is down but the browser is
// online, the player must see a plain server error so its network-hold/probe
// recovery engages (an X-SW-Offline stamp would veto the hold and stall playback).
function networkMissResponse() {
  // Do not claim the browser is offline unless the worker can positively observe it.
  // Older worker implementations may not expose Navigator.onLine.
  var offline = !!(self.navigator && 'onLine' in self.navigator && self.navigator.onLine === false);
  var headers = {
    'X-SW-Cached': '0',
    'X-SW-Source': 'miss'
  };
  if (offline) headers['X-SW-Offline'] = '1';
  return new Response('', { status: 503, headers: headers });
}

function isValidStreamManifestBody(body, contentType) {
  var text = String(body || '').replace(/^\uFEFF/, '').trim();
  if (!text) return false;
  var type = String(contentType || '').toLowerCase();
  if (type.indexOf('json') !== -1 || text.charAt(0) === '{') {
    try {
      var parsed = JSON.parse(text);
      return !!(parsed && typeof parsed === 'object'
        && ((typeof parsed.hls === 'string' && parsed.hls)
          || (typeof parsed.progressive === 'string' && parsed.progressive)));
    } catch (e) {
      return false;
    }
  }
  return /<MPD(?:\s|>)/i.test(text) && /<\/MPD\s*>\s*$/i.test(text);
}

function isValidHlsPlaylistBody(body) {
  var text = String(body || '').replace(/^\uFEFF/, '').trim();
  return text.indexOf('#EXTM3U') === 0
    && /#EXT-X-(?:STREAM-INF|I-FRAME-STREAM-INF|MEDIA|MAP|PART)|#EXTINF:/i.test(text);
}

function readValidatedStreamManifest(response) {
  if (!response || !response.ok) return Promise.resolve(null);
  return readResponseBufferBounded(response.clone(), MAX_CACHEABLE_MANIFEST_BYTES).then(function (buffer) {
    if (!buffer) return null;
    var body = new TextDecoder().decode(buffer);
    return isValidStreamManifestBody(body, response.headers.get('Content-Type')) ? body : null;
  }).catch(function () { return null; });
}

function cacheValidStreamManifest(cache, cacheKey, response) {
  return readValidatedStreamManifest(response).then(function (body) {
    if (!body) return cache.delete(cacheKey).then(function () { return false; });
    var headers = new Headers(response.headers);
    headers.set('Content-Length', String(new TextEncoder().encode(body).byteLength));
    return cache.put(cacheKey, new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: headers
    })).then(function () { return trimRuntimeCache(cache); }).then(function () { return true; });
  });
}

function markOfflineManifestSources(body) {
  return String(body || '').replace(/<BaseURL>([^<]+)<\/BaseURL>/g, function (match, sourceUrl) {
    if (/(?:[?&]|&amp;)source=offline(?:[&#]|$)/.test(sourceUrl)) return match;
    var separator = sourceUrl.indexOf('?') === -1 ? '?' : '&amp;';
    return '<BaseURL>' + sourceUrl + separator + 'source=offline</BaseURL>';
  });
}

function validatedCachedStreamManifest(cache, cacheKey) {
  return cache.match(cacheKey).then(function (response) {
    if (!response) return null;
    return readValidatedStreamManifest(response).then(function (body) {
      if (body) return response;
      return cache.delete(cacheKey).then(function () { return null; });
    });
  });
}

function readValidatedHlsPlaylist(response) {
  if (!response || !response.ok) return Promise.resolve(null);
  return readResponseBufferBounded(response.clone(), MAX_CACHEABLE_PLAYLIST_BYTES).then(function (buffer) {
    if (!buffer) return null;
    var body = new TextDecoder().decode(buffer);
    return isValidHlsPlaylistBody(body) ? body : null;
  }).catch(function () { return null; });
}

function cacheValidHlsPlaylist(cache, cacheKey, response) {
  return readValidatedHlsPlaylist(response).then(function (body) {
    if (!body) return cache.delete(cacheKey).then(function () { return false; });
    var headers = new Headers(response.headers);
    headers.set('Content-Length', String(new TextEncoder().encode(body).byteLength));
    return cache.put(cacheKey, new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: headers
    })).then(function () { return trimRuntimeCache(cache); }).then(function () { return true; });
  });
}

function validatedCachedHlsPlaylist(cache, cacheKey) {
  return cache.match(cacheKey).then(function (response) {
    if (!response) return null;
    return readValidatedHlsPlaylist(response).then(function (body) {
      if (body) return response;
      return cache.delete(cacheKey).then(function () { return null; });
    });
  });
}

function responseBytes(response) {
  var markedHeader = response && response.headers && response.headers.get('X-SW-Cache-Bytes');
  if (markedHeader !== null && markedHeader !== '') {
    var marked = Number(markedHeader);
    if (Number.isFinite(marked) && marked >= 0) return marked;
  }
  var declaredHeader = response && response.headers && response.headers.get('Content-Length');
  if (declaredHeader !== null && declaredHeader !== '') {
    var declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared >= 0) return declared;
  }
  return -1;
}

function loadSegmentCacheLedger(cache) {
  if (segmentCacheLedger) return Promise.resolve(segmentCacheLedger);
  if (segmentCacheLedgerPromise) return segmentCacheLedgerPromise;
  segmentCacheLedgerPromise = cache.keys().then(function (keys) {
    return Promise.all(keys.map(function (key) {
      return cache.match(key).then(function (response) {
        return { key: key, url: key.url, bytes: responseBytes(response) };
      });
    }));
  }).then(function (entries) {
    segmentCacheLedger = entries;
    return entries;
  }).catch(function (error) {
    segmentCacheLedgerPromise = null;
    throw error;
  });
  return segmentCacheLedgerPromise;
}

function recordSegmentCacheWrite(cache, cacheKey, response) {
  return loadSegmentCacheLedger(cache).then(function (entries) {
    var url = cacheKey.url || String(cacheKey);
    for (var i = entries.length - 1; i >= 0; i--) {
      if (entries[i].url === url) entries.splice(i, 1);
    }
    entries.push({ key: cacheKey, url: url, bytes: responseBytes(response) });
  });
}

function readResponseBufferBounded(response, maxBytes) {
  var declared = responseBytes(response);
  if (declared > maxBytes) return Promise.resolve(null);
  if (!response.body || !response.body.getReader) return Promise.resolve(null);
  var reader = response.body.getReader();
  var chunks = [];
  var total = 0;
  function readNext() {
    return reader.read().then(function (result) {
      if (result.done) {
        var combined = new Uint8Array(total);
        var offset = 0;
        chunks.forEach(function (chunk) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        });
        return combined.buffer;
      }
      total += result.value.byteLength;
      if (total > maxBytes) {
        // Do not await cancellation of a cloned/teed body: its sibling is the
        // response being returned to the player and may still be consuming.
        reader.cancel('service-worker-media-object-too-large').catch(function () {});
        return null;
      }
      chunks.push(result.value);
      return readNext();
    });
  }
  return readNext();
}

function putBoundedMediaResponse(cache, cacheKey, response) {
  if (response.status === 206) {
    if (responseBytes(response) > MAX_CACHEABLE_MEDIA_OBJECT_BYTES) return Promise.resolve(false);
    return readResponseBufferBounded(response.clone(), MAX_CACHEABLE_MEDIA_OBJECT_BYTES).then(function (buf) {
      if (!buf) return false;
      var headers = new Headers(response.headers);
      headers.delete('Content-Range');
      headers.set('Content-Length', String(buf.byteLength));
      headers.set('X-SW-Cache-Bytes', String(buf.byteLength));
      return cache.put(cacheKey, new Response(buf, {
        status: 200,
        headers: headers
      })).then(function () { return true; });
    });
  }
  var bytes = responseBytes(response);
  if (!response.ok || bytes < 0 || bytes > MAX_CACHEABLE_MEDIA_OBJECT_BYTES) return Promise.resolve(false);
  var clone = response.clone();
  var headers = new Headers(clone.headers);
  headers.set('X-SW-Cache-Bytes', String(bytes));
  return cache.put(cacheKey, new Response(clone.body, {
    status: clone.status,
    statusText: clone.statusText,
    headers: headers
  })).then(function () { return true; });
}

function stampPlaylistBodyToken(body, requestUrl) {
  var token = '';
  try { token = new URL(requestUrl).searchParams.get('token') || ''; } catch (e) {}
  if (!token) return body;
  return body.replace(/\/api\/stream\/[^\s"]+/g, function (value) {
    try {
      var url = new URL(value, self.location.origin);
      url.searchParams.set('token', token);
      return url.pathname + url.search + url.hash;
    } catch (e) {
      return value;
    }
  });
}

function cachedHlsPlaylistResponse(response, requestUrl) {
  return response.text().then(function (body) {
    var headers = new Headers(response.headers);
    headers.set('X-SW-Cached', '1');
    headers.set('X-SW-Cache', '1');
    headers.set('X-SW-Source', 'hls-playlist-cache');
    var offline = !!(self.navigator && 'onLine' in self.navigator && self.navigator.onLine === false);
    if (offline) headers.set('X-SW-Offline', '1');
    return new Response(stampPlaylistBodyToken(body, requestUrl), {
      status: response.status,
      statusText: response.statusText,
      headers: headers
    });
  });
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    Promise.all([
      caches.open(STATIC_CACHE).then(function (cache) {
        return cache.addAll(STATIC_ASSETS);
      }),
      caches.open(RUNTIME_CACHE).then(function (cache) {
        return cache.add('/offline');
      })
    ]).then(function () {
      // The runtime assets are content-addressed, so the new worker can safely
      // take over existing tabs without forcing a disruptive page reload.
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      // Keep the immediately preceding runtime generation alive for tabs that
      // were already parsing its watch document when this worker activated.
      // Deleting it here used to strand those tabs between adapter/engine
      // generations and made every subsequent video fail until a hard reload.
      var priorStatic = keys.filter(function (key) {
        return key.indexOf('my-youtube-static-') === 0 && key !== STATIC_CACHE;
      }).slice(-1);
      var priorRuntime = keys.filter(function (key) {
        return key.indexOf('my-youtube-runtime-') === 0 && key !== RUNTIME_CACHE;
      }).slice(-1);
      var keep = [STATIC_CACHE, SEGMENT_CACHE, IMAGE_CACHE, RUNTIME_CACHE, OFFLINE_CACHE]
        .concat(priorStatic, priorRuntime);
      return Promise.all(
        keys.filter(function (k) { return keep.indexOf(k) === -1; })
            .map(function (k) { return caches.delete(k); })
      );
    })
  );
  self.clients.claim();
});

// Handle messages from the client
self.addEventListener('message', function (event) {
  if (!event.data) return;

  // Delete offline video data from IDB + caches
  if (event.data.type === 'delete-offline-video') {
    var delVideoId = event.data.videoId;
    if (!delVideoId) return;
    var idbDelete = typeof IDBHelpers !== 'undefined'
      ? IDBHelpers.deleteAllForVideo(delVideoId)
      : Promise.resolve();
    invalidateOfflineFormatMeta(delVideoId + ':');
    idbDelete = idbDelete.then(function (result) {
      invalidateOfflineFormatMeta(delVideoId + ':');
      return result;
    });
    var delWatchUrl = self.location.origin + '/watch?v=' + delVideoId;
    var delMpdUrl = self.location.origin + '/api/stream/' + delVideoId + '/dash.mpd';
    event.waitUntil(Promise.all([
      idbDelete,
      caches.open(OFFLINE_CACHE).then(function (cache) {
        return Promise.all([
          cache.delete(new Request(delWatchUrl)),
          cache.delete(new Request(delMpdUrl)),
          cache.delete(new Request(self.location.origin + '/api/stream/' + delVideoId + '/poster'))
        ]);
      }),
      caches.open(RUNTIME_CACHE).then(function (cache) {
        return Promise.all([
          cache.delete(new Request(delWatchUrl)),
          cache.delete(new Request(delMpdUrl))
        ]);
      })
    ]));
    return;
  }

  if (event.data.type !== 'cache-offline-bundle') return;
  var bundle = event.data.bundle;
  if (!bundle || !bundle.videoId) return;
  (bundle.formats || []).forEach(function (formatId) {
    invalidateOfflineFormatMeta(bundle.videoId + ':' + formatId);
  });
  var bundleTask = Promise.resolve().then(function () {

    if (!isValidStreamManifestBody(bundle.mpd, 'application/dash+xml')) {
      throw new Error('Offline bundle manifest is incomplete');
    }

    var watchPageHtml = buildOfflineWatchPage(bundle, event.data.tintedIcon === true);
    var watchUrl = self.location.origin + '/watch?v=' + bundle.videoId;
    var mpdUrl = self.location.origin + '/api/stream/' + bundle.videoId + '/dash.mpd';
    var posterUrl = self.location.origin + '/api/stream/' + bundle.videoId + '/poster';

    return caches.open(OFFLINE_CACHE).then(function (cache) {
      var writes = [cache.put(new Request(watchUrl), new Response(watchPageHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      }))];
      if (bundle.mpd) {
        writes.push(cache.put(new Request(mpdUrl), new Response(markOfflineManifestSources(bundle.mpd), {
          status: 200,
          headers: {
            'Content-Type': 'application/dash+xml',
            'X-SW-Cached': '1',
            'X-SW-Cache': '1',
            'X-SW-Source': 'offline-bundle',
            'X-SW-Offline': '1'
          }
        })));
      }
      writes.push(fetch(posterUrl).then(function (resp) {
        return resp.ok ? cache.put(new Request(posterUrl), resp) : undefined;
      }).catch(function () {}));
      return Promise.all(writes);
    });
  });
  event.waitUntil(bundleTask.then(function () {
    if (event.ports && event.ports[0]) event.ports[0].postMessage({ ok: true });
  }).catch(function (error) {
    if (event.ports && event.ports[0]) event.ports[0].postMessage({ ok: false, error: String(error && error.message || error) });
    throw error;
  }));
});

function escapeOfflineHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function normalizeOfflineVideoMetadata(bundle) {
  var source = bundle && bundle.videoMetadata ? bundle.videoMetadata : (bundle || {});
  var rawViewCount = source.viewCount !== undefined ? source.viewCount : source.view_count;
  var viewCountKnown = source.viewCountKnown === true || source.view_count_known === true
    || source.view_count_known === 1;
  return {
    title: String(source.title || bundle && bundle.videoId || 'Video'),
    channelTitle: String(source.channelTitle || source.channel_title || ''),
    channelId: String(source.channelId || source.channel_id || ''),
    durationSeconds: Math.max(0, Number(source.durationSeconds !== undefined
      ? source.durationSeconds : source.duration_seconds) || 0),
    liveStatus: String(source.liveStatus || source.live_status || 'not_live'),
    viewCountKnown: viewCountKnown,
    viewCount: viewCountKnown && Number.isFinite(Number(rawViewCount))
      ? Math.max(0, Math.floor(Number(rawViewCount))) : null,
    publishedAt: String(source.publishedAt || source.published_at || '')
  };
}

function buildOfflineWatchPage(bundle, tintedIcon) {
  var iconBase = tintedIcon ? '/install/tinted/' : '/';
  var metadata = normalizeOfflineVideoMetadata(bundle);
  var title = escapeOfflineHtml(metadata.title);
  var channelTitle = escapeOfflineHtml(metadata.channelTitle);
  var channelHtml = metadata.channelId
    ? '<a href="/channel/' + encodeURIComponent(metadata.channelId) + '" class="player-channel">' + channelTitle + '</a>'
    : '<span class="player-channel">' + channelTitle + '</span>';
  var publishedAt = Number.isFinite(Date.parse(metadata.publishedAt)) ? metadata.publishedAt : '';
  var viewsHtml = metadata.viewCountKnown && metadata.viewCount != null
    ? '<span class="stat-item player-views" id="player-views" data-view-count="' + metadata.viewCount
      + '" data-live-status="' + escapeOfflineHtml(metadata.liveStatus) + '">'
      + Number(metadata.viewCount).toLocaleString() + (metadata.liveStatus === 'is_live' ? ' watching' : '') + '</span>'
    : '';
  var serializedMetadata = JSON.stringify(metadata).replace(/</g, '\\u003c');
  return '<!DOCTYPE html>\n'
    + '<html lang="en">\n'
    + '<head>\n'
    + '  <meta charset="utf-8">\n'
    + '  <meta name="viewport" content="width=device-width, initial-scale=1">\n'
    + '  <title>' + title + '</title>\n'
    + '  <link rel="stylesheet" href="' + RUNTIME_ASSET_URLS.style + '">\n'
    + '  <link rel="manifest" href="' + iconBase + 'manifest.json?v=3">\n'
    + '  <link rel="apple-touch-icon" sizes="180x180" href="' + (tintedIcon ? '/install/tinted/' : '/install/red/') + 'apple-touch-icon.png?v=3">\n'
    + '  <link rel="icon" href="' + (tintedIcon ? '/install/tinted/icon-192.png' : '/favicon.svg') + '">\n'
    + '</head>\n'
    + '<body>\n'
    + '<nav class="main-nav">\n'
    + '  <div class="nav-left">\n'
    + '    <a href="/" class="nav-logo">my-youtube</a>\n'
    + '    <a href="/">Today</a>\n'
    + '    <a href="/explore">Explore</a>\n'
    + '    <a href="/subscriptions">Subscriptions</a>\n'
    + '    <a href="/playlists">Playlists</a>\n'
    + '    <a href="/downloads">Downloads</a>\n'
    + '  </div>\n'
    + '  <div class="nav-right"><div class="nav-status"></div></div>\n'
    + '</nav>\n'
    + '<main class="player-page">\n'
    + '  <div id="player-container" class="player-container">\n'
    + '    <video id="player" class="player-video" poster="/api/stream/' + bundle.videoId + '/poster" data-duration-seconds="' + metadata.durationSeconds + '" data-live-status="' + escapeOfflineHtml(metadata.liveStatus) + '"></video>\n'
    + '  </div>\n'
    + '  <div class="player-primary">\n'
    + '    <h1 class="player-title">' + title + '</h1>\n'
    + '    <div class="player-channel-row"><div class="player-channel-info">' + channelHtml + '</div></div>\n'
    + '    <div class="player-toolbar"><span class="player-stats" id="player-stats">' + viewsHtml
    + '<span class="stat-item player-date" id="player-date" data-published="' + escapeOfflineHtml(publishedAt) + '"></span></span></div>\n'
    + '  </div>\n'
    + '</main>\n'
    + '<script>window.__offlineVideoMetadata = ' + serializedMetadata + ';<\/script>\n'
    + '<script src="' + RUNTIME_ASSET_URLS.playerTelemetry + '"><\/script>\n'
    + '<script src="' + RUNTIME_ASSET_URLS.playbackSession + '"><\/script>\n'
    + '<script src="' + RUNTIME_ASSET_URLS.playerRecoveryCoordinator + '"><\/script>\n'
    + '<script src="' + RUNTIME_ASSET_URLS.nativePlayer + '"><\/script>\n'
    + '<script src="' + RUNTIME_ASSET_URLS.idbHelpers + '"><\/script>\n'
    + '<script src="' + RUNTIME_ASSET_URLS.playerRuntimeRegistry + '"><\/script>\n'
    + '<script src="' + RUNTIME_ASSET_URLS.playerRuntime + '"><\/script>\n'
    + '<script>window.__playerRuntimeOwnsStartupDeadline = true;<\/script>\n'
    + '<script src="' + RUNTIME_ASSET_URLS.app + '"><\/script>\n'
    + '<script>\n'
    + '(function() {\n'
    + '  var date = document.getElementById("player-date");\n'
    + '  var metadata = window.__offlineVideoMetadata || {};\n'
    + '  if (date && date.dataset.published && typeof timeAgo === "function") {\n'
    + '    var prefix = metadata.liveStatus === "is_live" ? "Started " : metadata.liveStatus === "was_live" ? "Streamed " : metadata.liveStatus === "post_live" ? "Premiered " : "";\n'
    + '    date.textContent = prefix + timeAgo(date.dataset.published);\n'
    + '  }\n'
    + '  var container = document.getElementById("player-container");\n'
    + '  var video = document.getElementById("player");\n'
    + '  function showError(message) {\n'
    + '    if (!container) return;\n'
    + '    var error = document.createElement("div");\n'
    + '    error.className = "player-error";\n'
    + '    error.textContent = message || "This video is not available offline.";\n'
    + '    var retry = document.createElement("button");\n'
    + '    retry.type = "button"; retry.textContent = "Try again";\n'
    + '    retry.onclick = function() { window.location.reload(); };\n'
    + '    error.appendChild(document.createElement("br")); error.appendChild(retry);\n'
    + '    container.replaceChildren(error);\n'
    + '  }\n'
    + '  if (!container || !video) return;\n'
    + '  if (!window.PlayerRuntime) { showError("The offline video player could not be loaded."); return; }\n'
    + '  var runtime = window.PlayerRuntime.create({ owner: "offline-watch-player", video: video, videoId: "' + bundle.videoId + '", streamToken: "' + bundle.streamToken + '" });\n'
    + '  if (!runtime) { showError("The offline video player could not be loaded."); return; }\n'
    + '  var engine = runtime.engine;\n'
    + '  engine.manifestUrl += "&source=offline";\n'
    + '  runtime.beginSource("offline");\n'
    + '  var load = engine.init().then(function () { return engine.load(); });\n'
    + '  load = runtime.bound(load, "offline-load");\n'
    + '  load.then(function() {\n'
    + '    runtime.markReady({ provider: "offline" });\n'
    + '  }).catch(function (err) {\n'
    + '    runtime.fail(err); runtime.dispose("offline-load-failed");\n'
    + '    console.error("[player-engine] offline load failed:", err); showError();\n'
    + '  });\n'
    + '})();\n'
    + '<\/script>\n'
    + '</body>\n'
    + '</html>';
}

// Evict oldest entries until both the entry and persisted-byte budgets hold.
// Every v7 media write carries a trusted X-SW-Cache-Bytes marker; legacy or
// unknown-size responses are removed instead of silently escaping the budget.
function trimSegmentCache() {
  return caches.open(SEGMENT_CACHE).then(function (cache) {
    return Promise.all([
      loadSegmentCacheLedger(cache),
      self.navigator && self.navigator.storage && self.navigator.storage.estimate
        ? self.navigator.storage.estimate().catch(function () { return null; })
        : Promise.resolve(null)
    ]).then(function (values) {
      var entries = values[0];
      var estimate = values[1];
      var quotaPressure = estimate && estimate.quota > 0 && estimate.usage / estimate.quota > 0.8;
      var totalBytes = 0;
      entries.forEach(function (entry) {
        if (entry.bytes >= 0) totalBytes += entry.bytes;
      });
      var targetCount = quotaPressure ? Math.floor(MAX_SEGMENT_CACHE_SIZE * 0.75) : MAX_SEGMENT_CACHE_SIZE;
      var targetBytes = quotaPressure ? Math.floor(MAX_SEGMENT_CACHE_BYTES * 0.75) : MAX_SEGMENT_CACHE_BYTES;
      var deletes = [];
      var deleteCount = 0;
      var retained = [];
      for (var i = 0; i < entries.length; i++) {
        var entry = entries[i];
        var remainingCount = entries.length - deleteCount;
        if (entry.bytes < 0 || remainingCount > targetCount || totalBytes > targetBytes) {
          deletes.push(cache.delete(entry.key));
          deleteCount++;
          if (entry.bytes > 0) totalBytes -= entry.bytes;
        } else {
          retained.push(entry);
        }
      }
      if (deleteCount > 0) {
        entries.splice(0, entries.length);
        Array.prototype.push.apply(entries, retained);
      }
      segmentBytesSinceTrim = 0;
      return Promise.all(deletes);
    });
  });
}

function maybeTrimSegmentCache(cache, cacheKey, response) {
  segmentPutsSinceTrim++;
  var contentLength = response && Number(response.headers && response.headers.get('Content-Length'));
  if (contentLength > 0) segmentBytesSinceTrim += contentLength;
  var overByteBudget = segmentBytesSinceTrim >= MAX_SEGMENT_CACHE_BYTES;
  recordSegmentCacheWrite(cache, cacheKey, response).then(function () {
    if (segmentPutsSinceTrim < 20 && !overByteBudget) return;
    segmentPutsSinceTrim = 0;
    return trimSegmentCache();
  }).catch(function () {});
}

function trimRuntimeCache(cache) {
  return cache.keys().then(function (keys) {
    var removable = keys.filter(function (key) {
      var path = new URL(key.url).pathname;
      return path !== '/offline' && path !== '/downloads';
    });
    var excess = Math.max(0, keys.length - MAX_RUNTIME_CACHE_SIZE);
    return Promise.all(removable.slice(0, excess).map(function (key) { return cache.delete(key); }));
  });
}

function maybeTrimImageCache(cache) {
  imagePutsSinceTrim++;
  if (imagePutsSinceTrim < 25) return;
  imagePutsSinceTrim = 0;
  cache.keys().then(function (keys) {
    if (keys.length > MAX_IMAGE_CACHE_SIZE) {
      for (var i = 0; i < keys.length - MAX_IMAGE_CACHE_SIZE; i++) cache.delete(keys[i]);
    }
  });
}

// Check if a request is a navigation (HTML page request)
function isNavigationRequest(request) {
  if (request.mode === 'navigate') return true;
  var accept = request.headers.get('Accept') || '';
  return accept.indexOf('text/html') !== -1 && request.method === 'GET';
}

// Check if a URL is an offline-capable page (downloads or watch)
function isOfflineCapablePage(url) {
  return url.pathname === '/downloads' || (url.pathname === '/watch' && url.search.indexOf('v=') !== -1);
}

var EXPLICIT_OFFLINE_PARAM = '_offline';

function serviceWorkerIsDefinitelyOffline() {
  return !!(self.navigator && 'onLine' in self.navigator && self.navigator.onLine === false);
}

function navigationCacheUrl(url) {
  var cleanUrl = new URL(url.href || String(url), self.location.origin);
  cleanUrl.searchParams.delete(EXPLICIT_OFFLINE_PARAM);
  if (cleanUrl.pathname === '/watch') {
    cleanUrl.searchParams.delete('exploreSession');
    cleanUrl.searchParams.delete('todayCursor');
  }
  return cleanUrl.href;
}

function cachedNavigationResponse(url) {
  var cacheKey = navigationCacheUrl(url);
  return caches.open(OFFLINE_CACHE).then(function (offlineCache) {
    return offlineCache.match(cacheKey).then(function (durable) {
      if (durable) return withSourceHeaders(durable, 'offline-navigation', true);
      return caches.open(RUNTIME_CACHE).then(function (cache) {
        // Authenticated navigation HTML contains user-owned tags, ratings,
        // resume state, and queue state. It must never be reused across a
        // logout/login boundary. Only the sanitized watch document written by
        // cache-offline-bundle is durable; every other offline navigation is
        // rebuilt client-side from device-local IndexedDB state.
        return cache.match('/offline').then(function (offlinePage) {
          if (!offlinePage) {
            return new Response('<h1>Offline</h1>', {
              status: 503,
              headers: {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-SW-Offline': '1'
              }
            });
          }
          return offlinePage.text().then(function (body) {
            return new Response(body, {
              status: 200,
              headers: {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-SW-Cached': '1',
                'X-SW-Source': 'offline-fallback',
                'X-SW-Offline': '1',
                'X-SW-Fallback': '1'
              }
            });
          });
        });
      });
    });
  });
}

function escapeRecoveryHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// A server restart is not an offline session. Returning a cached navigation here
// can boot an old HTML/runtime revision and leave the tab stuck until a hard reload.
// Keep the requested URL in place and probe the network until the current server is
// ready, then perform a real navigation so redirects (including login) are honored.
function serverRestartRecoveryResponse(url) {
  var target = navigationCacheUrl(url);
  var targetJson = JSON.stringify(target)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  var cleanUrl = new URL(target);
  var offlineLink = '';
  if (isOfflineCapablePage(cleanUrl)) {
    cleanUrl.searchParams.set(EXPLICIT_OFFLINE_PARAM, '1');
    offlineLink = '<a class="offline-link" href="' + escapeRecoveryHtml(cleanUrl.href)
      + '">Use the saved offline copy</a>';
  }

  var body = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>Reconnecting…</title><style>'
    + ':root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;'
    + 'background:#0f0f0f;color:#f1f1f1;font:14px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}'
    + 'main{width:min(420px,calc(100% - 40px));text-align:center}.spinner{width:34px;height:34px;margin:0 auto 20px;'
    + 'border:3px solid #3f3f3f;border-top-color:#fff;border-radius:50%;animation:spin .8s linear infinite}'
    + 'h1{margin:0 0 8px;font-size:20px}p{margin:0;color:#aaa}.offline-link{display:inline-block;margin-top:22px;color:#3ea6ff}'
    + '@keyframes spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.spinner{animation-duration:1.8s}}'
    + '</style></head><body><main><div class="spinner" aria-hidden="true"></div>'
    + '<h1>Reconnecting to the server</h1><p id="status" role="status" aria-live="polite">The server may be restarting. Your page will resume automatically.</p>'
    + offlineLink + '</main><script>(function(){'
    + 'var target=' + targetJson + ';var delay=700;var timer=null;var probing=false;var attempts=0;'
    + 'var status=document.getElementById("status");'
    + 'function schedule(wait){if(timer)clearTimeout(timer);timer=setTimeout(probe,wait);}'
    + 'function probe(){if(probing)return;probing=true;attempts+=1;'
    + 'fetch(target,{cache:"no-store",credentials:"same-origin",redirect:"follow",headers:{Accept:"application/x-my-youtube-recovery-probe"}})'
    + '.then(function(response){var destination=target;try{var responseUrl=new URL(response.url);'
    + 'if(response.redirected&&responseUrl.origin===location.origin)destination=responseUrl.href;}catch(error){}'
    + 'if(response.status>=500)throw new Error("server-not-ready");location.replace(destination);})'
    + '.catch(function(){probing=false;status.textContent="Still reconnecting… attempt "+attempts;'
    + 'delay=Math.min(5000,Math.round(delay*1.6));schedule(delay);});}'
    + 'addEventListener("online",function(){delay=700;schedule(0);});'
    + 'document.addEventListener("visibilitychange",function(){if(!document.hidden)schedule(0);});schedule(350);'
    + '}());<\/script></body></html>';

  return new Response(body, {
    status: 503,
    statusText: 'Service Unavailable',
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      'Referrer-Policy': 'same-origin',
      'X-SW-Recovery': 'server-restart'
    }
  });
}

self.addEventListener('fetch', function (event) {
  var url = new URL(event.request.url);
  var mediaPolicy = self.ServiceWorkerMediaPolicy.classify(event.request);

  // Only handle same-origin
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/auth/')) return;

  // Navigation requests: network-first. A cached page is only selected when the
  // browser is truly offline or the user explicitly requests its offline copy.
  if (isNavigationRequest(event.request)) {
    if (url.searchParams.get(EXPLICIT_OFFLINE_PARAM) === '1' && isOfflineCapablePage(url)) {
      event.respondWith(cachedNavigationResponse(url));
      return;
    }
    event.respondWith(
      fetch(event.request).then(function (response) {
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          return serverRestartRecoveryResponse(url);
        }
        return response;
      }).catch(function () {
        if (serviceWorkerIsDefinitelyOffline()) return cachedNavigationResponse(url);
        return serverRestartRecoveryResponse(url);
      })
    );
    return;
  }

  // DASH MPD manifests: network-first with cache fallback
  // Cache by pathname only (strip token) so offline playback works
  if (mediaPolicy.kind === 'dash-manifest') {
    var mpdCacheKey = new Request(url.origin + url.pathname);
    if (url.searchParams.get('source') === 'offline') {
      event.respondWith(caches.open(OFFLINE_CACHE).then(function (cache) {
        return validatedCachedStreamManifest(cache, mpdCacheKey).then(function (cached) {
          return cached ? withSourceHeaders(cached, 'offline-bundle', true) : networkMissResponse();
        });
      }));
      return;
    }
    var finishManifestWrite;
    var manifestWriteLifetime = new Promise(function (resolve) { finishManifestWrite = resolve; });
    event.waitUntil(manifestWriteLifetime);
    event.respondWith(
      fetch(event.request).then(function (response) {
        if (response.ok) {
          caches.open(RUNTIME_CACHE).then(function (cache) {
            return cacheValidStreamManifest(cache, mpdCacheKey, response);
          }).then(finishManifestWrite, finishManifestWrite);
        } else finishManifestWrite();
        return response;
      }).catch(function () {
        finishManifestWrite();
        return caches.open(OFFLINE_CACHE).then(function (offlineCache) {
          return validatedCachedStreamManifest(offlineCache, mpdCacheKey).then(function (durable) {
            if (durable) return withSourceHeaders(durable, 'offline-bundle', true);
            return caches.open(RUNTIME_CACHE).then(function (cache) {
              return validatedCachedStreamManifest(cache, mpdCacheKey).then(function (cached) {
                if (!cached) return networkMissResponse();
                var online = self.navigator && 'onLine' in self.navigator ? self.navigator.onLine : false;
                return withSourceHeaders(cached, 'runtime', !online);
              });
            });
          });
        });
      })
    );
    return;
  }

  // HLS playlists: network-first with cache fallback, matching DASH MPD behavior.
  if (mediaPolicy.kind === 'hls-playlist') {
    var hlsPlaylistCacheKey = new Request(stripToken(event.request.url));
    var finishHlsPlaylistWrite;
    var hlsPlaylistWriteLifetime = new Promise(function (resolve) { finishHlsPlaylistWrite = resolve; });
    event.waitUntil(hlsPlaylistWriteLifetime);
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(function (cache) {
        return fetch(event.request).then(function (response) {
          if (response.ok) {
            cacheValidHlsPlaylist(cache, hlsPlaylistCacheKey, response)
              .then(finishHlsPlaylistWrite, finishHlsPlaylistWrite);
          } else finishHlsPlaylistWrite();
          return response;
        }).catch(function () {
          finishHlsPlaylistWrite();
          return validatedCachedHlsPlaylist(cache, hlsPlaylistCacheKey).then(function (cached) {
            if (!cached) return networkMissResponse();
            var online = self.navigator && 'onLine' in self.navigator ? self.navigator.onLine : false;
            return withSourceHeaders(cached, 'runtime', !online);
          });
        });
      }).catch(function () {
        finishHlsPlaylistWrite();
        return fetch(event.request).catch(function () { return networkMissResponse(); });
      })
    );
    return;
  }

  // Poster/thumbnail images: cache-first (immutable per video)
  if (mediaPolicy.kind === 'media-image') {
    event.respondWith(
      caches.open(OFFLINE_CACHE).then(function (offlineCache) {
        return offlineCache.match(event.request).then(function (durable) {
          if (durable) return durable;
          return caches.open(IMAGE_CACHE).then(function (cache) {
            return cache.match(event.request).then(function (cached) {
          if (cached) return cached;
          return fetch(event.request).then(function (response) {
            if (response.ok) {
              cache.put(event.request, response.clone());
              maybeTrimImageCache(cache);
            }
            return response;
          }).catch(function () {
            return new Response('', { status: 503 });
          });
            });
          });
        });
      })
    );
    return;
  }

  // HLS proxied sub-manifests and fMP4 segments. Cache by token-stripped URL plus Range,
  // since HLS byte-range media requests share one object URL across many segments.
  if (mediaPolicy.kind === 'hls-proxy') {
    var hlsProxyCacheKey = cacheKeyWithRange(event.request);
    // Playlist URLs are marked by the server-side manifest rewriter. Keep them
    // network-first so live windows always advance. Only finalized VOD
    // playlists are retained as an offline fallback; media segments and keys
    // continue through the cache-first branch below.
    if (url.searchParams.get('kind') === 'playlist') {
      event.respondWith(
        caches.open(SEGMENT_CACHE).then(function (cache) {
          return fetch(event.request).then(function (response) {
            if (!response.ok) return response;
            return readResponseBufferBounded(response.clone(), MAX_CACHEABLE_PLAYLIST_BYTES).then(function (buffer) {
              if (!buffer) return response;
              var body = new TextDecoder().decode(buffer);
              if (body.indexOf('#EXT-X-ENDLIST') !== -1 && isValidHlsPlaylistBody(body)) {
                var headers = new Headers(response.headers);
                var playlistBytes = new TextEncoder().encode(body).byteLength;
                headers.set('Content-Length', String(playlistBytes));
                headers.set('X-SW-Cache-Bytes', String(playlistBytes));
                cache.put(hlsProxyCacheKey, new Response(body, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: headers
                })).then(function () { maybeTrimSegmentCache(cache, hlsProxyCacheKey, response); }).catch(function () {});
              } else {
                cache.delete(hlsProxyCacheKey).catch(function () {});
              }
              return response;
            }, function () { return response; });
          }).catch(function () {
            return validatedCachedHlsPlaylist(cache, hlsProxyCacheKey).then(function (cached) {
              return cached ? cachedHlsPlaylistResponse(cached, event.request.url) : networkMissResponse();
            });
          });
        })
      );
      return;
    }
    if (requestRequiresRevalidation(event.request)) {
      event.respondWith(
        caches.open(SEGMENT_CACHE).then(function (cache) {
          return fetch(event.request).then(function (response) {
            if (response.ok || response.status === 206) {
              putBoundedMediaResponse(cache, hlsProxyCacheKey, response).then(function (stored) {
                if (stored) maybeTrimSegmentCache(cache, hlsProxyCacheKey, response);
              }).catch(function () {});
            }
            return response;
          }).catch(function () {
            return cache.match(hlsProxyCacheKey).then(function (cached) {
              return cached ? withSourceHeaders(cached, 'segment-cache', true) : networkMissResponse();
            });
          });
        })
      );
      return;
    }
    event.respondWith(
      caches.open(SEGMENT_CACHE).then(function (cache) {
        return cache.match(hlsProxyCacheKey).then(function (cached) {
          if (cached) return withSourceHeaders(cached, 'segment-cache', false);
          return fetch(event.request).then(function (response) {
            if (response.ok || response.status === 206) {
              putBoundedMediaResponse(cache, hlsProxyCacheKey, response).then(function (stored) {
                if (stored) maybeTrimSegmentCache(cache, hlsProxyCacheKey, response);
              }).catch(function () {});
            }
            return response;
          }).catch(function () {
            return cache.match(hlsProxyCacheKey).then(function (retry) {
              return retry ? withSourceHeaders(retry, 'segment-cache', true) : networkMissResponse();
            });
          });
        });
      })
    );
    return;
  }

  // Video segment proxy: cache successful 200 responses for re-watches
  // Match /api/stream/{videoId}/proxy/{itag} with range requests
  // Cache keys strip the auth token so segments work offline with any/no token
  if (mediaPolicy.kind === 'segment-proxy') {
    var cacheKey = cacheKeyWithRange(event.request);
    event.respondWith(
      caches.open(SEGMENT_CACHE).then(function (cache) {
        return cache.match(cacheKey).then(function (cached) {
          if (cached) return withSourceHeaders(cached, 'segment-cache', false);
          return fetch(event.request).then(function (response) {
            if (response.status === 200) {
              putBoundedMediaResponse(cache, cacheKey, response).then(function (stored) {
                if (stored) maybeTrimSegmentCache(cache, cacheKey, response);
              }).catch(function () {});
            }
            return response;
          }).catch(function () {
            return networkMissResponse();
          });
        });
      })
    );
    return;
  }

  // DASH format segments: check durable IDB chunks first, then use network.
  if (mediaPolicy.kind === 'format') {
    var fmtVideoId = mediaPolicy.params.videoId;
    var fmtFormatId = mediaPolicy.params.formatId;
    var fmtIdbKey = fmtVideoId + ':' + fmtFormatId;
    var fmtRange = event.request.headers.get('Range');
    // Explicit offline downloads are already persisted in chunked IndexedDB.
    // Bypass Cache Storage so the same multi-hundred-megabyte format is never
    // retained twice in the browser.
    if (url.searchParams.get('offline') === '1') {
      event.respondWith(fetch(event.request).catch(function () { return networkMissResponse(); }));
      return;
    }
    var explicitOfflineSource = url.searchParams.get('source') === 'offline';
    if (!explicitOfflineSource && !serviceWorkerIsDefinitelyOffline()) return;
    event.respondWith(
      // 1. Check IDB for chunk-based format data
      // One indexed metadata lookup per format is cached with bounded LRU/TTL
      // state. This avoids both a transaction per media range and materializing
      // the complete offline library when the worker starts.
      getOfflineFormatMeta(fmtIdbKey)
        .then(function (meta) {
          if (!meta || !meta.done || !meta.downloadedChunks || !meta.chunkSize) return null;
          var ct = meta.contentType || 'application/octet-stream';
          var totalSize = meta.totalSize || 0;

          // Range request — serve from chunks
          if (fmtRange) {
            var rangeMatch = fmtRange.match(/^bytes=(\d+)-(\d*)$/);
            if (rangeMatch && totalSize > 0) {
              var start = parseInt(rangeMatch[1], 10);
              var end = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : totalSize - 1;
              if (start >= totalSize || end < start) {
                return new Response('', {
                  status: 416,
                  headers: { 'Content-Range': 'bytes */' + totalSize }
                });
              }
              if (end >= totalSize) end = totalSize - 1;
              // Bound memory and IndexedDB work even when a client asks for an
              // open-ended or whole-file range.
              end = Math.min(end, start + MAX_OFFLINE_RANGE_BYTES - 1);
              var rangeStream = IDBHelpers.createChunkStream(fmtIdbKey, start, end, meta);
              return new Response(rangeStream, {
                status: 206,
                headers: {
                  'Content-Type': ct,
                  'Content-Length': String(end - start + 1),
                  'Content-Range': 'bytes ' + start + '-' + end + '/' + totalSize,
                  'Accept-Ranges': 'bytes',
                  'X-SW-Cached': '1',
                  'X-SW-Cache': '1',
                  'X-SW-Source': 'idb',
                  'X-SW-Offline': '1'
                }
              });
            }
          }

          // No Range + fully downloaded — serve all chunks as 200
          if (meta.done) {
            var fullStream = IDBHelpers.createChunkStream(fmtIdbKey, 0, totalSize - 1, meta);
            return new Response(fullStream, {
              status: 200,
              headers: {
                'Content-Type': ct,
                'Content-Length': String(totalSize),
                'X-SW-Cached': '1',
                'X-SW-Cache': '1',
                'X-SW-Source': 'idb',
                'X-SW-Offline': '1'
              }
            });
          }

          return null; // partial download, no Range — can't serve
        })
        .then(function (idbResponse) {
          if (idbResponse) return idbResponse;
          return explicitOfflineSource
            ? networkMissResponse()
            : fetch(event.request).catch(function () { return networkMissResponse(); });
        })
        .catch(function () {
          return explicitOfflineSource
            ? networkMissResponse()
            : fetch(event.request).catch(function () { return networkMissResponse(); });
        })
    );
    return;
  }

  // Skip remaining API routes
  if (mediaPolicy.kind === 'api') return;

  // Cache-first for known static assets and vendor files
  var addressedRuntimeAsset = runtimeAssetName(url.pathname);
  var isStatic = !!addressedRuntimeAsset || STATIC_PATHS.indexOf(url.pathname) !== -1
    || url.pathname.startsWith('/vendor/');

  if (isStatic) {
    var runtimeVersion = addressedRuntimeAsset
      ? url.pathname.split('/')[2]
      : url.searchParams.get('v');
    var runtimeName = addressedRuntimeAsset || url.pathname.split('/').pop();
    var currentRuntimeAsset = CURRENT_RUNTIME_ASSET_BY_NAME[runtimeName];
    if (runtimeVersion && currentRuntimeAsset && url.searchParams.has('runtime-retry')) {
      // The page supervisor only adds this marker after the cached bundle did
      // not execute. Bypass that cache entry and replace it from the network;
      // redirecting back through cache-first would simply replay the failure.
      var runtimeRecoveryRequest = new Request(currentRuntimeAsset, {
        cache: 'reload',
        credentials: 'same-origin'
      });
      event.respondWith(
        fetch(runtimeRecoveryRequest).then(function (response) {
          if (response.ok) {
            caches.open(STATIC_CACHE).then(function (cache) {
              return cache.put(runtimeRecoveryRequest, response.clone());
            }).catch(function () {});
          }
          return response;
        })
      );
      return;
    }
    var versionedRuntime = !!runtimeVersion && !!currentRuntimeAsset
      && new URL(currentRuntimeAsset).pathname === url.pathname;
    if (versionedRuntime) {
      event.respondWith(
        caches.match(event.request).then(function (cached) {
          if (cached) return cached;
          return fetch(event.request).then(function (response) {
            if (response.ok) {
              var clone = response.clone();
              caches.open(STATIC_CACHE).then(function (cache) {
                cache.put(event.request, clone);
              });
            }
            return response;
          }).catch(function () {
            return caches.match(event.request);
          });
        })
      );
      return;
    }
    if (runtimeVersion && currentRuntimeAsset) {
      // An existing tab may still request its previous content-addressed URL.
      // Serve that exact generation when retained; otherwise redirect to the
      // canonical current URL. Never cache current bytes under an old hash.
      event.respondWith(
        caches.match(event.request).then(function (cached) {
          if (cached) return cached;
          return Response.redirect(currentRuntimeAsset, 307);
        })
      );
      return;
    }
    event.respondWith(
      caches.match(event.request).then(function (cached) {
        if (cached) {
          // Revalidate in background
          fetch(event.request).then(function (response) {
            if (response.ok) {
              caches.open(STATIC_CACHE).then(function (cache) {
                cache.put(event.request, response);
              });
            }
          }).catch(function () {});
          return cached;
        }
        return fetch(event.request).then(function (response) {
          if (response.ok) {
            var clone = response.clone();
            caches.open(STATIC_CACHE).then(function (cache) {
              cache.put(event.request, clone);
            });
          }
          return response;
        });
      })
    );
  }
});
