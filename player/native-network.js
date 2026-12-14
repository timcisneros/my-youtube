// Native media requests, manifest fetches, cancellation, and retry classification.

import { clonePlain } from './media-utils.js';
import { manifestExtractionRetryMs } from './manifest-retry.js';
import {
  AUX_REQUEST_TIMEOUT_MS,
  MANIFEST_REQUEST_TIMEOUT_MS,
  MAX_NETWORK_HOLD_CYCLES,
  SEGMENT_REQUEST_TIMEOUT_MS,
} from './playback-config.js';
import { merge, removeItem } from './runtime-utils.js';

function NativeNetworkingEngine(engine) {
  this.engine = engine;
  this.requestFilters = [];
  this.responseFilters = [];
  this._activeRequestControllers = [];
  this.stats = {
    requestCount: 0,
    manifestRequestCount: 0,
    segmentRequestCount: 0,
    licenseRequestCount: 0,
    keyRequestCount: 0,
    otherRequestCount: 0,
    lastRequestType: '',
    lastStatus: 0,
    filterErrorCount: 0,
    totalRequestMs: 0,
    networkHoldCount: 0,
    networkHeldRequestCount: 0,
    networkResumeCount: 0,
    networkHoldReason: "",
    networkHoldMs: 0,
    networkTimeoutCount: 0
  };
  this.RequestType = NativeNetworkingEngine.RequestType;
}

NativeNetworkingEngine.RequestType = {
  MANIFEST: 'MANIFEST',
  SEGMENT: 'SEGMENT',
  LICENSE: 'LICENSE',
  KEY: 'KEY',
  OTHER: 'OTHER'
};

NativeNetworkingEngine.prototype.registerRequestFilter = function (filter) {
  if (typeof filter === 'function' && this.requestFilters.indexOf(filter) === -1) this.requestFilters.push(filter);
};

NativeNetworkingEngine.prototype.unregisterRequestFilter = function (filter) {
  removeItem(this.requestFilters, filter);
};

NativeNetworkingEngine.prototype.clearAllRequestFilters = function () {
  this.requestFilters = [];
};

NativeNetworkingEngine.prototype.registerResponseFilter = function (filter) {
  if (typeof filter === 'function' && this.responseFilters.indexOf(filter) === -1) this.responseFilters.push(filter);
};

NativeNetworkingEngine.prototype.unregisterResponseFilter = function (filter) {
  removeItem(this.responseFilters, filter);
};

NativeNetworkingEngine.prototype.clearAllResponseFilters = function () {
  this.responseFilters = [];
};

NativeNetworkingEngine.prototype.abortAll = function () {
  var controllers = this._activeRequestControllers.splice(0);
  for (var i = 0; i < controllers.length; i++) {
    try { controllers[i].abort(); } catch (e) {}
  }
  return controllers.length;
};

NativeNetworkingEngine.prototype.request = function (type, request, opts) {
  var self = this;
  opts = opts || {};
  type = type || NativeNetworkingEngine.RequestType.OTHER;
  request = normalizeNetworkRequest(request);
  var started = performance.now();
  this._recordRequestStart(type);
  return applyNetworkFilters(this.requestFilters, type, request, "request", this).then(function () {
    return self._attemptRequest(type, request, opts, started);
  });
};

NativeNetworkingEngine.prototype._attemptRequest = function (type, request, opts, started) {
  var self = this;
  var uri = request.uris && request.uris.length ? request.uris[0] : "";
  var fetchUri = stampUri(this.engine, uri);
  var attemptStarted = performance.now();
  var init = {
    method: request.method || "GET",
    headers: request.headers || {}
  };
  var requestController = new AbortController();
  var abortFromCaller = function () { requestController.abort(); };
  if (opts.signal) {
    if (opts.signal.aborted) requestController.abort();
    else opts.signal.addEventListener('abort', abortFromCaller, { once: true });
  }
  this._activeRequestControllers.push(requestController);
  var timedSignal = createTimedRequestSignal(requestController.signal, networkTimeoutFor(type, opts, this.engine, uri));
  function cleanupRequest() {
    timedSignal.cleanup();
    removeItem(self._activeRequestControllers, requestController);
    if (opts.signal) opts.signal.removeEventListener('abort', abortFromCaller);
  }
  init.signal = timedSignal.signal;
  if (request.body != null) init.body = request.body;
  return fetch(fetchUri, init).then(function (resp) {
    var responseStarted = performance.now();
    return resp.arrayBuffer().then(function (data) {
      var completed = performance.now();
      cleanupRequest();
      var elapsed = Math.max(0, completed - started);
      var response = {
        uri: resp.url || fetchUri,
        originalUri: uri,
        data: data,
        status: resp.status,
        headers: headersToObject(resp.headers),
        timeMs: Math.max(0, completed - attemptStarted),
        timeToFirstByteMs: Math.max(0, responseStarted - attemptStarted),
        downloadTimeMs: Math.max(0, completed - responseStarted)
      };
      self._recordResponse(type, resp.status, elapsed);
      if (shouldHoldNetworkResponse(self.engine, type, response, opts)) {
        return self._holdAndRetry(type, request, opts, started, networkHoldReasonForStatus(resp.status), resp.status);
      }
      return applyNetworkFilters(self.responseFilters, type, response, "response", self).then(function () {
        return response;
      });
    });
  }).then(function (response) {
    cleanupRequest();
    return response;
  }, function (err) {
    var timedOut = timedSignal.timedOut();
    cleanupRequest();
    if (timedOut) {
      self.stats.networkTimeoutCount++;
      err = networkTimeoutError();
    }
    if (err && err.name === "AbortError") throw err;
    if (shouldHoldNetworkError(self.engine, type, err, opts, uri)) {
      return self._holdAndRetry(type, request, opts, started, "network-error", 0);
    }
    throw err;
  });
};

NativeNetworkingEngine.prototype._holdAndRetry = function (type, request, opts, started, reason, status) {
  var self = this;
  var holdStarted = performance.now();
  opts.__networkHoldAttempts = (opts.__networkHoldAttempts || 0) + 1;
  this._recordNetworkHold(reason, status);
  if (status === 401 && this.engine && this.engine._refreshToken) this.engine._refreshToken();
  if (this.engine && this.engine._enterServerDown) this.engine._enterServerDown(reason);
  if (this.engine && this.engine._telemetry) this.engine._telemetry.record("server-down", { networkHoldReason: reason, lastHttpStatus: status || 0 });
  if (!this.engine || !this.engine._waitForServerRecovery) throw new Error(reason || "network-hold-unavailable");
  return this.engine._waitForServerRecovery().then(function () {
    self._recordNetworkResume(holdStarted);
    if (self.engine && self.engine._telemetry) self.engine._telemetry.record("server-up", { networkHoldReason: reason, lastHttpStatus: status || 0 });
    return self._attemptRequest(type, request, opts, started);
  });
};

NativeNetworkingEngine.prototype._recordRequestStart = function (type) {
  this.stats.requestCount++;
  this.stats.lastRequestType = type;
  if (type === NativeNetworkingEngine.RequestType.MANIFEST) this.stats.manifestRequestCount++;
  else if (type === NativeNetworkingEngine.RequestType.SEGMENT) this.stats.segmentRequestCount++;
  else if (type === NativeNetworkingEngine.RequestType.LICENSE) this.stats.licenseRequestCount++;
  else if (type === NativeNetworkingEngine.RequestType.KEY) this.stats.keyRequestCount++;
  else this.stats.otherRequestCount++;
};

NativeNetworkingEngine.prototype._recordResponse = function (type, status, elapsed) {
  this.stats.lastRequestType = type;
  this.stats.lastStatus = status || 0;
  this.stats.totalRequestMs += elapsed || 0;
};

NativeNetworkingEngine.prototype._recordFilterError = function () {
  this.stats.filterErrorCount++;
};

NativeNetworkingEngine.prototype._recordNetworkHold = function (reason) {
  this.stats.networkHoldCount++;
  this.stats.networkHeldRequestCount++;
  this.stats.networkHoldReason = reason || "network-error";
};

NativeNetworkingEngine.prototype._recordNetworkResume = function (holdStarted) {
  this.stats.networkResumeCount++;
  this.stats.networkHeldRequestCount = Math.max(0, (this.stats.networkHeldRequestCount || 0) - 1);
  this.stats.networkHoldMs += Math.max(0, performance.now() - (holdStarted || performance.now()));
};

function isIncompleteManifestBodyError(err) {
  return !!(err && /Unexpected end of JSON input|unexpected end of data|unterminated/i.test(err.message || ''));
}

function fetchManifest(engine, url, bodyRecoveryAttempt) {
  bodyRecoveryAttempt = bodyRecoveryAttempt || 0;
  if (url.indexOf('data:') === 0) {
    return Promise.resolve(decodeDataUri(url)).then(function (text) {
      return { url: url, text: text };
    });
  }
  return nativeNetworkRequest(engine, NativeNetworkingEngine.RequestType.MANIFEST, {
    uris: [url],
    method: 'GET',
    headers: {}
  }).then(function (networkResp) {
    var extractionRetryMs = isApplicationStreamRequest(url) ? manifestExtractionRetryMs(networkResp) : null;
    if (networkResp.status === 401 || networkResp.status === 403 || (networkResp.status >= 500 && extractionRetryMs === null)) {
      throw new Error('manifest-http-' + networkResp.status);
    }
    var ct = headerValue(networkResp.headers, 'content-type') || '';
    var via = headerValue(networkResp.headers, 'x-stream-via') || '';
    var downloadedHeight = parseInt(headerValue(networkResp.headers, 'x-downloaded-height') || '0', 10);
    var swInfo = readServiceWorkerSource(networkResp);
    if (ct.indexOf('json') !== -1) {
      var json;
      try {
        json = JSON.parse(arrayBufferToString(networkResp.data));
      } catch (parseError) {
        if (
          bodyRecoveryAttempt < MAX_NETWORK_HOLD_CYCLES
          && isOnline()
          && isApplicationStreamRequest(url)
          && isIncompleteManifestBodyError(parseError)
          && engine
          && engine._enterServerDown
          && engine._waitForServerRecovery
        ) {
          engine._telemetry.record('server-down', { networkHoldReason: 'manifest-body-incomplete' });
          engine._enterServerDown('manifest-body-incomplete');
          return engine._waitForServerRecovery().then(function () {
            return fetchManifest(engine, url, bodyRecoveryAttempt + 1);
          });
        }
        throw parseError;
      }
      return merge({
        url: networkResp.uri || url, json: json, via: via,
        downloadedHeight: downloadedHeight, extractionRetryMs: extractionRetryMs
      }, swInfo);
    }
    return merge({ url: networkResp.uri || url, text: arrayBufferToString(networkResp.data), via: via, downloadedHeight: downloadedHeight }, swInfo);
  });
}

function fetchText(engine, url, onSource, requestOptions) {
  return nativeNetworkRequest(engine, NativeNetworkingEngine.RequestType.MANIFEST, {
    uris: [url],
    method: 'GET',
    headers: {}
  }, requestOptions).then(function (resp) {
    var swInfo = readServiceWorkerSource(resp);
    if (onSource) onSource(swInfo);
    if (resp.status === 401 || resp.status === 403 || resp.status === 404 || resp.status === 410 || resp.status >= 500) {
      throw new Error('manifest-http-' + resp.status);
    }
    if (!networkResponseOk(resp)) throw new Error('manifest-http-' + resp.status);
    return arrayBufferToString(resp.data);
  });
}

function readServiceWorkerSource(resp) {
  if (!resp || !resp.headers) return { swCached: false, swOffline: false, swSource: '' };
  var cached = headerValue(resp.headers, 'x-sw-cached') === '1' || headerValue(resp.headers, 'x-sw-cache') === '1';
  var offline = headerValue(resp.headers, 'x-sw-offline') === '1';
  var source = headerValue(resp.headers, 'x-sw-source') || '';
  return {
    swCached: cached,
    swOffline: offline,
    swSource: source,
    cached: cached,
    offline: offline,
    source: source
  };
}

function headerValue(headers, name) {
  if (!headers || !name) return '';
  if (headers.get) return headers.get(name) || '';
  var lower = String(name).toLowerCase();
  for (var key in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, key) && String(key).toLowerCase() === lower) return headers[key];
  }
  return '';
}

function headersToObject(headers) {
  var out = {};
  if (!headers) return out;
  if (headers.forEach) {
    headers.forEach(function (value, key) { out[key.toLowerCase()] = value; });
  }
  return out;
}

function networkResponseOk(resp) {
  return !!resp && resp.status >= 200 && resp.status < 300;
}

function networkHoldReasonForStatus(status) {
  if (status === 401) return "token-expired";
  if (status === 403) return "server-error";
  if (status >= 500) return "server-error";
  return "network-error";
}

function shouldHoldNetworkResponse(engine, type, response, opts) {
  if (!response || opts && opts.disableNetworkHold) return false;
  if (!(response.status === 401 || response.status === 403 || response.status >= 500)) return false;
  var uri = response.originalUri || response.uri;
  var applicationStream = isApplicationStreamRequest(uri);
  if (applicationStream && response.status >= 500 && headerValue(response.headers, 'x-stream-upstream-error') === '1') {
    // A healthy app can receive a failure from one origin. Let the provider
    // recover that media request without holding the other tracks.
    return false;
  }
  if (type === NativeNetworkingEngine.RequestType.MANIFEST
    && applicationStream && manifestExtractionRetryMs(response) !== null) return false;
  if (type === NativeNetworkingEngine.RequestType.SEGMENT
    && (response.status === 403 || response.status === 404 || response.status === 410 || response.status === 416)) {
    // Expired signed URLs are per-URL failures, not server outages. Holding
    // them in the shared outage queue stalls every track while probes keep
    // succeeding against a healthy server, then resumes into the same dead
    // URL. Let the provider see the status so its manifest refresh fetches
    // fresh URLs instead.
    return false;
  }
  var swInfo = readServiceWorkerSource(response);
  // Older service workers stamped every synthetic network-miss response as offline.
  // A lone hint while the browser is online is therefore not authoritative. Once
  // this engine has consumed a durable offline response, however, its playback
  // mode is authoritative: a later cache miss must reach the provider immediately
  // instead of entering the application-server recovery queue forever.
  if (swInfo && swInfo.offline && (engine && engine._offlinePlayback || !isOnline())) return false;
  return shouldHoldNetworkRequest(engine, type, opts, uri);
}

function shouldHoldNetworkError(engine, type, err, opts, uri) {
  if (opts && opts.disableNetworkHold) return false;
  if (!err || err.name === "AbortError") return false;
  // An online playlist reload can have a shorter deadline than other
  // requests. Let its provider schedule the next refresh independently.
  if (opts && opts.holdOnTimeout === false && err.name === 'TimeoutError' && isOnline()) return false;
  return shouldHoldNetworkRequest(engine, type, opts, uri) && /network|Failed to fetch|Load failed/i.test(err.message || "");
}

function isApplicationStreamRequest(uri) {
  if (!uri) return false;
  try {
    var base = window.location && window.location.href ? window.location.href : 'http://localhost/';
    var parsed = new URL(uri, base);
    var currentOrigin = window.location && window.location.origin ? window.location.origin : new URL(base).origin;
    return parsed.origin === currentOrigin && /^\/api\/stream(?:\/|$)/.test(parsed.pathname);
  } catch (e) {
    return /^\/api\/stream(?:\/|$)/.test(String(uri));
  }
}

function shouldHoldNetworkRequest(engine, type, opts, uri) {
  if (!engine || engine.destroyed || !engine._waitForServerRecovery) return false;
  if (type !== NativeNetworkingEngine.RequestType.MANIFEST && type !== NativeNetworkingEngine.RequestType.SEGMENT && type !== NativeNetworkingEngine.RequestType.KEY && type !== NativeNetworkingEngine.RequestType.LICENSE) return false;
  if (opts && opts.__networkHoldAttempts >= MAX_NETWORK_HOLD_CYCLES) return false;
  // A raw fetch rejection while the browser is offline is a temporary
  // transport outage, not an exhausted media segment. Keep the request in
  // the existing server-recovery queue so it retries after connectivity
  // returns. Explicit service-worker offline-miss responses are still
  // handled above and remain terminal for genuinely unavailable downloads.
  if (!isOnline()) return !engine._offlinePlayback;
  // Stopping only this application server does not change navigator.onLine.
  // Hold same-origin stream failures immediately so playlist refreshes cannot
  // escape the recovery queue as terminal Failed-to-fetch errors.
  if (isApplicationStreamRequest(uri)) return true;
  return !!(opts && opts.forceNetworkHold) || !!engine._serverDown;
}

function arrayBufferToString(data) {
  if (typeof data === 'string') return data;
  return new TextDecoder().decode(data || new ArrayBuffer(0));
}

function normalizeNetworkRequest(request) {
  request = request || {};
  return {
    uris: request.uris ? request.uris.slice() : (request.uri ? [request.uri] : []),
    method: request.method || 'GET',
    headers: clonePlain(request.headers || {}),
    body: request.body == null ? null : request.body
  };
}

function nativeNetworkRequest(engine, type, request, opts) {
  if (engine && engine._networkingEngine && engine._networkingEngine.request) {
    return engine._networkingEngine.request(type, request, opts);
  }
  request = normalizeNetworkRequest(request);
  var uri = request.uris && request.uris.length ? request.uris[0] : '';
  var init = {
    method: request.method || 'GET',
    headers: request.headers || {}
  };
  opts = opts || {};
  var timedSignal = createTimedRequestSignal(opts.signal, networkTimeoutFor(type, opts, engine, uri));
  init.signal = timedSignal.signal;
  if (request.body != null) init.body = request.body;
  var fetchUri = engine ? stampUri(engine, uri) : uri;
  var started = performance.now();
  return fetch(fetchUri, init).then(function (resp) {
    return resp.arrayBuffer().then(function (data) {
      timedSignal.cleanup();
      return {
        uri: resp.url || fetchUri,
        originalUri: uri,
        data: data,
        status: resp.status,
        headers: headersToObject(resp.headers),
        timeMs: Math.max(0, performance.now() - started)
      };
    });
  }).then(function (response) {
    timedSignal.cleanup();
    return response;
  }, function (err) {
    var timedOut = timedSignal.timedOut();
    timedSignal.cleanup();
    if (timedOut) throw networkTimeoutError();
    throw err;
  });
}

function networkTimeoutFor(type, opts, engine, uri) {
  var configured = Number(opts && opts.timeoutMs);
  if (isFinite(configured) && configured > 0) return configured;
  if (type === NativeNetworkingEngine.RequestType.MANIFEST) {
    var applicationTimeout = Number(engine?._player?.config?.manifest?.requestTimeoutMs);
    if (Number.isFinite(applicationTimeout) && applicationTimeout > MANIFEST_REQUEST_TIMEOUT_MS
      && isApplicationStreamRequest(uri)) return applicationTimeout;
    return MANIFEST_REQUEST_TIMEOUT_MS;
  }
  if (type === NativeNetworkingEngine.RequestType.SEGMENT) return SEGMENT_REQUEST_TIMEOUT_MS;
  if (type === NativeNetworkingEngine.RequestType.KEY || type === NativeNetworkingEngine.RequestType.LICENSE) return AUX_REQUEST_TIMEOUT_MS;
  return 30000;
}

function createTimedRequestSignal(externalSignal, timeoutMs) {
  var controller = new AbortController();
  var didTimeout = false;
  function abortFromExternal() { controller.abort(); }
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', abortFromExternal, { once: true });
  }
  var timer = setTimeout(function () {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: function () { return didTimeout; },
    cleanup: function () {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', abortFromExternal);
    }
  };
}

function networkTimeoutError() {
  var err = new Error('network-request-timeout');
  err.name = 'TimeoutError';
  return err;
}

function applyNetworkFilters(filters, type, target, phase, networking) {
  var chain = Promise.resolve();
  (filters || []).forEach(function (filter) {
    chain = chain.then(function () {
      return Promise.resolve(filter(type, target));
    });
  });
  return chain.catch(function (err) {
    networking._recordFilterError();
    var wrapped = new Error(phase === 'request' ? 'native-network-request-filter-failed' : 'native-network-response-filter-failed');
    wrapped.originalError = err;
    throw wrapped;
  });
}

function mergeNetworkStats(engine, stats) {
  var out = clonePlain(stats || {});
  var networkStats = engine && engine._networkingEngine ? engine._networkingEngine.stats : {};
  out.networkingRequestCount = networkStats.requestCount || 0;
  out.networkingManifestRequestCount = networkStats.manifestRequestCount || 0;
  out.networkingSegmentRequestCount = networkStats.segmentRequestCount || 0;
  out.networkingLicenseRequestCount = networkStats.licenseRequestCount || 0;
  out.networkingKeyRequestCount = networkStats.keyRequestCount || 0;
  out.networkingOtherRequestCount = networkStats.otherRequestCount || 0;
  out.lastNetworkingRequestType = networkStats.lastRequestType || '';
  out.lastNetworkingStatus = networkStats.lastStatus || 0;
  out.networkingFilterErrorCount = networkStats.filterErrorCount || 0;
  out.networkingTotalRequestMs = Math.round(networkStats.totalRequestMs || 0);
  out.networkHoldCount = networkStats.networkHoldCount || 0;
  out.networkTimeoutCount = networkStats.networkTimeoutCount || 0;
  out.networkHeldRequestCount = networkStats.networkHeldRequestCount || 0;
  out.networkResumeCount = networkStats.networkResumeCount || 0;
  out.networkHoldReason = networkStats.networkHoldReason || "";
  out.networkHoldMs = Math.round(networkStats.networkHoldMs || 0);
  out.stallWatchReportCount = engine && engine._stallWatchReportCount ? engine._stallWatchReportCount : 0;
  out.stallWatchWaiting = !!(engine && engine._stallWatchWaiting);
  out.playerState = engine && engine._state ? engine._state : 'idle';
  out.terminalErrorCount = engine && engine._terminalErrorCount ? engine._terminalErrorCount : 0;
  out.terminalErrorPhase = engine && engine._terminalErrorPhase ? engine._terminalErrorPhase : '';
  out.terminalLoadGeneration = engine && engine._terminalErrorGeneration >= 0 ? engine._terminalErrorGeneration : -1;
  out.providerTerminalQuiesced = !!(engine && engine._provider && engine._provider._terminalQuiesced);
  return out;
}

function isOnline() {
  return !('navigator' in window) || !('onLine' in navigator) || navigator.onLine;
}

function decodeDataUri(uri) {
  var comma = uri.indexOf(',');
  if (comma === -1) throw new Error('bad-data-uri');
  var meta = uri.slice(5, comma);
  var data = uri.slice(comma + 1);
  if (/;base64/i.test(meta)) {
    var binary = atob(data);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }
  return decodeURIComponent(data.replace(/\+/g, '%20'));
}

function rangeHttpError(status) {
  var err = new Error('range-http-' + status);
  err.status = status;
  return err;
}

function isTransientRequestError(err) {
  return !!(err && /network|range-http-(401|403|404|408|410|416|429|5\d\d)|Failed to fetch|Load failed/i.test(err.message || ''));
}

function isRefreshableRequestError(err) {
  return !!(err && /(range|manifest)-http-(403|404|410|416|5\d\d)|Failed to fetch|Load failed|network/i.test(err.message || ''));
}

function stampUri(engine, uri) {
  if (!engine.streamToken || uri.indexOf('/api/stream/') === -1) return uri;
  return stampToken(uri, engine.streamToken);
}

function stampToken(uri, token) {
  if (!token || uri.indexOf('/api/stream/') === -1) return uri;
  var hashIndex = uri.indexOf('#');
  var hash = hashIndex === -1 ? '' : uri.slice(hashIndex);
  var withoutHash = hashIndex === -1 ? uri : uri.slice(0, hashIndex);
  var queryIndex = withoutHash.indexOf('?');
  if (queryIndex === -1) return withoutHash + '?token=' + encodeURIComponent(token) + hash;
  var path = withoutHash.slice(0, queryIndex);
  var query = withoutHash.slice(queryIndex + 1);
  var parts = query.split('&').filter(function (part) {
    return part && part.split('=')[0] !== 'token';
  });
  parts.push('token=' + encodeURIComponent(token));
  return path + '?' + parts.join('&') + hash;
}

export {
  NativeNetworkingEngine,
  arrayBufferToString,
  fetchManifest,
  fetchText,
  headerValue,
  isOnline,
  isRefreshableRequestError,
  isTransientRequestError,
  mergeNetworkStats,
  nativeNetworkRequest,
  networkResponseOk,
  rangeHttpError,
  readServiceWorkerSource,
  stampUri,
};
