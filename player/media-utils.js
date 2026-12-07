// Shared value helpers for media manifests and playback.

function mergeUnique(a, b) {
  var out = [];
  (a || []).concat(b || []).forEach(function (value) {
    if (value && out.indexOf(value) === -1) out.push(value);
  });
  return out;
}

function isSupportedTextMime(mimeType) {
  return /text\/vtt|application\/vtt|application\/ttml\+xml/i.test(mimeType || '');
}

function isVttTextMime(mimeType) {
  return /text\/vtt|application\/vtt/i.test(mimeType || '');
}

function isTtmlTextMime(mimeType) {
  return /application\/ttml\+xml|ttml|xml/i.test(mimeType || '');
}

function isRenderableTextMime(mimeType) {
  return isVttTextMime(mimeType) || isTtmlTextMime(mimeType);
}

function parseRange(value) {
  var m = String(value || '').match(/^(\d+)-(\d+)$/);
  if (!m) throw new Error('bad-range');
  return { start: parseInt(m[1], 10), end: parseInt(m[2], 10) };
}

function clonePlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    var arr = [];
    for (var i = 0; i < value.length; i++) arr.push(clonePlain(value[i]));
    return arr;
  }
  var out = {};
  for (var key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) out[key] = clonePlain(value[key]);
  }
  return out;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function abortError() {
  var err = new Error('request-aborted');
  err.name = 'AbortError';
  return err;
}

function resolveUrl(value, base) {
  try { return new URL(value, base).toString(); } catch (e) { return value; }
}

export {
  abortError,
  clamp,
  clonePlain,
  isRenderableTextMime,
  isSupportedTextMime,
  isTtmlTextMime,
  mergeUnique,
  parseRange,
  resolveUrl,
};
