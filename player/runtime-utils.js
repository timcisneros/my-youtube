// Small utilities shared by native playback components.

function countKeys(obj) {
  var count = 0;
  for (var key in (obj || {})) {
    if (obj.hasOwnProperty(key)) count++;
  }
  return count;
}

function isQuotaExceeded(err) {
  return !!(err && (err.name === 'QuotaExceededError' || /quota/i.test(err.message || '')));
}

function removeItem(list, item) {
  var idx = list.indexOf(item);
  if (idx !== -1) list.splice(idx, 1);
}

function wait(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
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

export { countKeys, isQuotaExceeded, merge, removeItem, wait };
