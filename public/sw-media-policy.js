// Pure request classification for the service worker media boundary. Keeping
// route policy separate from cache/storage effects makes it testable without a
// ServiceWorkerGlobalScope and prevents fetch branches from drifting apart.
(function (root) {
  'use strict';

  function match(pathname, expression, names) {
    var result = String(pathname || '').match(expression);
    if (!result) return null;
    var params = {};
    for (var index = 0; index < names.length; index++) params[names[index]] = result[index + 1] || '';
    return params;
  }

  function classify(request) {
    var url = new URL(typeof request === 'string' ? request : request.url);
    var pathname = url.pathname;
    var params;
    if ((params = match(pathname, /^\/api\/stream\/([^/]+)\/dash\.mpd$/, ['videoId']))) {
      return { kind: 'dash-manifest', url: url, params: params };
    }
    if ((params = match(pathname, /^\/api\/stream\/([^/]+)\/hls(?:\/[^/]+)?\.m3u8$/, ['videoId']))) {
      return { kind: 'hls-playlist', url: url, params: params };
    }
    if ((params = match(pathname, /^\/api\/stream\/([^/]+)\/(poster|thumb)$/, ['videoId', 'image']))) {
      return { kind: 'media-image', url: url, params: params };
    }
    if ((params = match(pathname, /^\/channel\/([^/]+)\/avatar$/, ['channelId']))) {
      return { kind: 'media-image', url: url, params: params };
    }
    if ((params = match(pathname, /^\/api\/stream\/([^/]+)\/hls-proxy$/, ['videoId']))) {
      return { kind: 'hls-proxy', url: url, params: params };
    }
    if ((params = match(pathname, /^\/api\/stream\/([^/]+)\/proxy\/(\d+)$/, ['videoId', 'formatId']))) {
      return { kind: 'segment-proxy', url: url, params: params };
    }
    if ((params = match(pathname, /^\/api\/stream\/([^/]+)\/fmt\/(\d+)$/, ['videoId', 'formatId']))) {
      return { kind: 'format', url: url, params: params };
    }
    if (pathname.indexOf('/api/') === 0) return { kind: 'api', url: url, params: {} };
    return { kind: 'other', url: url, params: {} };
  }

  root.ServiceWorkerMediaPolicy = Object.freeze({ classify: classify });
})(typeof self !== 'undefined' ? self : globalThis);
