import { fetchText } from './networking.js';
import { wait } from './utils.js';
import { isRenderableTextMime, isTtmlTextMime } from './variants.js';

function parseVttTime(value) {
  var parts = String(value || '').trim().replace(',', '.').split(':');
  if (parts.length < 2) return NaN;
  var seconds = parseFloat(parts.pop());
  var minutes = parseInt(parts.pop(), 10);
  var hours = parts.length ? parseInt(parts.pop(), 10) : 0;
  if (!isFinite(seconds) || !isFinite(minutes) || !isFinite(hours)) return NaN;
  return hours * 3600 + minutes * 60 + seconds;
}

function decodeCaptionEntities(value) {
  if (String(value || '').indexOf('&') === -1) return String(value || '');
  if (typeof document === 'undefined' || !document.createElement) return String(value || '');
  var textarea = document.createElement('textarea');
  textarea.innerHTML = String(value || '');
  return textarea.value;
}

function normalizeNativeCaptionText(text) {
  var value = String(text || '').replace(/\r\n?/g, '\n');
  for (var pass = 0; pass < 2; pass++) {
    var decoded = decodeCaptionEntities(value);
    if (decoded === value) break;
    value = decoded;
  }
  return value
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
}

function parseVttCues(text) {
  var lines = String(text || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  var cues = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line || /^WEBVTT($|\s)/i.test(line)) continue;
    if (/^(NOTE|STYLE|REGION)($|\s)/i.test(line)) {
      while (i + 1 < lines.length && lines[i + 1].trim()) i++;
      continue;
    }
    if (line.indexOf('-->') === -1 && i + 1 < lines.length && lines[i + 1].indexOf('-->') !== -1) {
      line = lines[++i].trim();
    }
    if (line.indexOf('-->') === -1) continue;
    var timing = line.split(/\s+-->\s+/);
    if (timing.length < 2) continue;
    var start = parseVttTime(timing[0]);
    var end = parseVttTime(timing[1].split(/\s+/)[0]);
    var cueLines = [];
    while (i + 1 < lines.length && lines[i + 1].trim()) cueLines.push(lines[++i]);
    if (!isFinite(start) || !isFinite(end) || end <= start) continue;
    var cueText = normalizeNativeCaptionText(cueLines.join('\n'));
    if (!cueText) continue;
    cues.push({ start: start, end: end, text: cueText });
  }
  return cues;
}

function parseTtmlTime(value) {
  if (!value) return NaN;
  var text = String(value).trim();
  var clock = text.match(/^(\d+):(\d{2}):(\d{2})(?:[.,](\d+))?$/);
  if (clock) {
    return parseInt(clock[1], 10) * 3600
      + parseInt(clock[2], 10) * 60
      + parseInt(clock[3], 10)
      + parseFloat('0.' + (clock[4] || '0'));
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

function parseTtmlCues(text) {
  var cues = [];
  var doc = new DOMParser().parseFromString(String(text || ''), 'application/xml');
  if (doc.querySelector('parsererror')) return cues;
  var nodes = doc.querySelectorAll('p');
  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];
    var start = parseTtmlTime(node.getAttribute('begin'));
    var end = parseTtmlTime(node.getAttribute('end'));
    var dur = parseTtmlTime(node.getAttribute('dur'));
    if (!isFinite(end) && isFinite(start) && isFinite(dur)) end = start + dur;
    var cueText = normalizeNativeCaptionText(node.textContent || '');
    if (!isFinite(start) || !isFinite(end) || end <= start || !cueText) continue;
    cues.push({ start: start, end: end, text: cueText });
  }
  return cues;
}

function parseNativeTextCues(text, mimeType) {
  return isTtmlTextMime(mimeType) ? parseTtmlCues(text) : parseVttCues(text);
}

function nativeTextOverlay() {
  if (!document || !document.querySelector) return null;
  return document.querySelector('.custom-caption-container') || document.getElementById('caption-overlay');
}

function nativeActiveTextRep(provider) {
  var id = provider.activeTextTrackId;
  if (!id) {
    var activeRendition = (provider.subtitleRenditions || []).find(function (item) { return item.active; });
    id = activeRendition ? activeRendition.id : '';
  }
  return (provider.textReps || provider.subtitleRenditions || []).find(function (item) { return item.id === id; }) || null;
}

function ensureNativeTextState(provider) {
  if (!provider.textCueCache) provider.textCueCache = {};
  if (!provider.textLoadStates) provider.textLoadStates = {};
}

function updateNativeTextOverlay(provider) {
  ensureNativeTextState(provider);
  var rep = nativeActiveTextRep(provider);
  var overlay = nativeTextOverlay();
  if (!rep || !provider.textTrackVisibility) {
    if (overlay) overlay.textContent = '';
    window._captionsVisible = false;
    return;
  }
  var cues = provider.textCueCache[rep.id] || [];
  window._captionCues = cues;
  window._captionsVisible = true;
  if (!overlay) return;
  var time = provider.video ? provider.video.currentTime || 0 : 0;
  var activeCue = cues.find(function (cue) { return time >= cue.start && time < cue.end; });
  overlay.textContent = activeCue ? activeCue.text : '';
}

function clearNativeTextOverlay(provider) {
  if (provider) provider.textTrackVisibility = false;
  var overlay = nativeTextOverlay();
  if (overlay) overlay.textContent = '';
  window._captionCues = null;
  window._captionsVisible = false;
}

function installNativeTextUpdater(provider) {
  if (!provider.video || provider._boundNativeTextCueUpdate) return;
  provider._boundNativeTextCueUpdate = function () { updateNativeTextOverlay(provider); };
  provider.video.addEventListener('timeupdate', provider._boundNativeTextCueUpdate);
  provider.video.addEventListener('seeking', provider._boundNativeTextCueUpdate);
}

function refreshedNativeTextUrl(url) {
  if (!url) return url;
  try {
    var parsed = new URL(url, window.location.href);
    if (parsed.origin === window.location.origin && /^\/api\/stream(?:\/|$)/.test(parsed.pathname)) {
      parsed.searchParams.set('refresh', '1');
      parsed.searchParams.set('captionRefresh', String(Date.now()));
      return parsed.toString();
    }
  } catch (e) {}
  return url;
}

function fetchNativeTextCues(provider, rep, attempt) {
  attempt = attempt || 0;
  var url = attempt > 0 ? refreshedNativeTextUrl(rep.url) : rep.url;
  return fetchText(provider.engine, url, null, {
    timeoutMs: 7000,
    // A single text-track error is local to captions. Escalate through the
    // shared outage hold only after the bounded retry is exhausted.
    disableNetworkHold: attempt === 0
  }).then(function (text) {
    var cues = parseNativeTextCues(text, rep.mimeType || '');
    if (!cues.length) throw new Error('text-track-empty');
    return cues;
  }).catch(function (err) {
    if (attempt < 1 && !(err && err.name === 'AbortError')) {
      provider.textTrackRetryCount = (provider.textTrackRetryCount || 0) + 1;
      return wait(200).then(function () { return fetchNativeTextCues(provider, rep, attempt + 1); });
    }
    throw err;
  });
}

function selectNativeTextTrack(provider, rep, setActive) {
  ensureNativeTextState(provider);
  provider.textTrackVisibility = true;
  if (setActive) setActive.call(provider, true);
  provider.lastTextTrackError = '';
  installNativeTextUpdater(provider);
  if (!isRenderableTextMime(rep.mimeType || '')) {
    rep.loadState = 'unsupported';
    rep.renderSupported = false;
    provider.textLoadStates[rep.id] = 'unsupported';
    provider.lastTextTrackError = 'text-track-render-unsupported';
    updateNativeTextOverlay(provider);
    provider.engine._player.emit('texttrackchanged', provider.getActiveTextTrack());
    return Promise.resolve();
  }
  rep.renderSupported = true;
  if (provider.textCueCache[rep.id]) {
    rep.loadState = 'loaded';
    provider.textLoadStates[rep.id] = 'loaded';
    updateNativeTextOverlay(provider);
    provider.engine._player.emit('texttrackchanged', provider.getActiveTextTrack());
    return Promise.resolve();
  }
  rep.loadState = 'loading';
  provider.textLoadStates[rep.id] = 'loading';
  provider.engine._player.emit('texttrackchanged', provider.getActiveTextTrack());
  return fetchNativeTextCues(provider, rep, 0).then(function (cues) {
    provider.textCueCache[rep.id] = cues;
    rep.loadState = 'loaded';
    provider.textLoadStates[rep.id] = 'loaded';
    provider.lastTextTrackError = '';
    updateNativeTextOverlay(provider);
    provider.engine._player.emit('texttrackchanged', provider.getActiveTextTrack());
    return true;
  }).catch(function (err) {
    rep.loadState = 'error';
    provider.textLoadStates[rep.id] = 'error';
    var reason = err && err.message ? err.message : 'text-track-load-failed';
    provider.lastTextTrackError = reason.replace(/^manifest-/, '');
    // A failure is not a loaded empty track. Leave the cache absent so a
    // later click, reconnect, or refreshed manifest can retry it.
    delete provider.textCueCache[rep.id];
    updateNativeTextOverlay(provider);
    provider.engine._player.emit('texttrackchanged', provider.getActiveTextTrack());
    return false;
  });
}

function dashTextRepresentationSignature(reps) {
  return (reps || []).map(function (rep) {
    return [
      rep.id || '', rep.language || '', rep.label || '', rep.mimeType || '',
      rep.url || rep.baseUrl || '', (rep.roles || []).join(','), rep.supported === false ? '0' : '1'
    ].join('|');
  }).sort().join('\n');
}

function reconcileDashTextRepresentations(provider, fresh) {
  var before = dashTextRepresentationSignature(provider.textReps);
  provider.textReps = fresh || [];
  if (provider.activeTextTrackId && !provider.textReps.some(function (rep) {
    return rep.id === provider.activeTextTrackId;
  })) {
    provider.activeTextTrackId = '';
    provider.textTrackVisibility = false;
    clearNativeTextOverlay(provider);
  }
  return before !== dashTextRepresentationSignature(provider.textReps);
}

export {
  clearNativeTextOverlay,
  parseTtmlCues,
  reconcileDashTextRepresentations,
  selectNativeTextTrack,
  updateNativeTextOverlay,
};
