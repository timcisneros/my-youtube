// Record and invalidate the rendition quality of buffered video ranges.

function sameVideoQuality(a, b) {
  return !!(
    a
    && b
    && a.id === b.id
    && a.height === b.height
    && a.bandwidth === b.bandwidth
    && a.codecs === b.codecs
  );
}

function mergeVideoQualityRanges(ranges) {
  ranges.sort(function (a, b) { return a.start - b.start || a.end - b.end; });
  var merged = [];
  for (var i = 0; i < ranges.length; i++) {
    var current = ranges[i];
    if (!isFinite(current.start) || !isFinite(current.end) || current.end <= current.start) continue;
    var previous = merged[merged.length - 1];
    if (previous && sameVideoQuality(previous.quality, current.quality) && current.start <= previous.end + 0.01) {
      previous.end = Math.max(previous.end, current.end);
    } else {
      merged.push({ start: current.start, end: current.end, quality: current.quality });
    }
  }
  return merged;
}

function replaceBufferedVideoQualityRange(provider, range, quality) {
  if (!provider || !range || !isFinite(range.start) || !isFinite(range.end) || range.end <= range.start) return;
  var existing = provider.videoBufferQualities || [];
  var next = [];
  for (var i = 0; i < existing.length; i++) {
    var item = existing[i];
    if (item.end <= range.start + 0.001 || item.start >= range.end - 0.001) {
      next.push(item);
      continue;
    }
    if (item.start < range.start - 0.001) {
      next.push({ start: item.start, end: range.start, quality: item.quality });
    }
    if (item.end > range.end + 0.001) {
      next.push({ start: range.end, end: item.end, quality: item.quality });
    }
  }
  if (quality) next.push({ start: range.start, end: range.end, quality: quality });
  provider.videoBufferQualities = mergeVideoQualityRanges(next);
}

function forgetBufferedVideoQuality(provider, range, fullReset) {
  if (!provider) return;
  if (fullReset || !range) {
    provider.videoBufferQualities = [];
    return;
  }
  replaceBufferedVideoQualityRange(provider, range, null);
}

export {
  forgetBufferedVideoQuality,
  mergeVideoQualityRanges,
  replaceBufferedVideoQualityRange,
  sameVideoQuality,
};
