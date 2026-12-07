function mergeUnique(a, b) {
  var out = [];
  (a || []).concat(b || []).forEach(function (value) {
    if (value && out.indexOf(value) === -1) out.push(value);
  });
  return out;
}

function countKeys(obj) {
  var count = 0;
  for (var key in (obj || {})) {
    if (obj.hasOwnProperty(key)) count++;
  }
  return count;
}

function mergeUniqueInPlace(target, source) {
  for (var i = 0; i < source.length; i++) {
    if (target.indexOf(source[i]) === -1) target.push(source[i]);
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function removeItem(list, item) {
  var idx = list.indexOf(item);
  if (idx !== -1) list.splice(idx, 1);
}

function wait(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function resolveUrl(value, base) {
  try { return new URL(value, base).toString(); } catch (e) { return value; }
}

function setPath(obj, path, value) {
  var parts = path.split('.');
  var cur = obj;
  for (var i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]]) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function merge(target, src) {
  for (var key in src) {
    if (!src.hasOwnProperty(key)) continue;
    if (src[key] && typeof src[key] === 'object' && !Array.isArray(src[key])) {
      if (!target[key]) target[key] = {};
      merge(target[key], src[key]);
    } else {
      target[key] = src[key];
    }
  }
  return target;
}

export {
  clamp,
  countKeys,
  merge,
  mergeUnique,
  mergeUniqueInPlace,
  removeItem,
  resolveUrl,
  setPath,
  wait,
};
