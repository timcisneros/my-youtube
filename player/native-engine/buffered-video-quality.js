function videoQualityDescriptor(rep) {
  if (!rep) return null;
  return {
    id: String(rep.id || rep.url || rep.baseUrl || ''),
    height: Math.max(0, Number(rep.height) || 0),
    bandwidth: Math.max(0, Number(rep.bandwidth) || 0),
    codecs: String(rep.codecs || rep.rawCodecs || '')
  };
}

function presentedVariantTrack(provider) {
  if (!provider || provider.audioOnly || provider.suppressedVideoGapTrack || !provider.video) return null;
  pruneBufferedVideoQuality(provider);
  var target = Number(provider.video.currentTime);
  if (!isFinite(target)) return null;
  var quality = null;
  var ranges = provider.videoBufferQualities || [];
  for (var i = ranges.length - 1; i >= 0; i--) {
    if (target >= ranges[i].start - 0.01 && target < ranges[i].end - 0.001) {
      quality = ranges[i].quality;
      break;
    }
  }
  if (!quality || !provider.getVariantTracks) return null;
  var tracks = provider.getVariantTracks();
  var track = tracks.find(function (item) { return String(item.id) === quality.id; });
  if (!track) {
    track = tracks.find(function (item) {
      return (Number(item.height) || 0) === quality.height
        && (Number(item.bandwidth) || 0) === quality.bandwidth;
    });
  }
  if (!track) return null;
  return Object.assign({}, track, { active: true, presented: true, selected: !!track.active });
}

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

function inferiorVideoQuality(actual, desired) {
  if (!actual || !desired || sameVideoQuality(actual, desired)) return false;
  if (actual.height > 0 && desired.height > 0) return actual.height < desired.height;
  if (actual.bandwidth > 0 && desired.bandwidth > 0) {
    return actual.bandwidth < desired.bandwidth * 0.95;
  }
  return false;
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

function bufferedRangeContaining(source, time) {
  var buffered = source && source.buffered;
  if (!buffered) return null;
  for (var i = 0; i < buffered.length; i++) {
    if (time >= buffered.start(i) - 0.01 && time < buffered.end(i) - 0.001) {
      return { start: buffered.start(i), end: buffered.end(i) };
    }
  }
  return null;
}

function pruneBufferedVideoQuality(provider) {
  if (!provider) return;
  var sourceBuffer = provider.name === 'native-dash' ? provider.videoSb : provider.sb;
  var buffered = sourceBuffer && sourceBuffer.buffered;
  if (!buffered) return;
  var ranges = provider.videoBufferQualities || [];
  var retained = [];
  for (var rangeIndex = 0; rangeIndex < ranges.length; rangeIndex++) {
    var range = ranges[rangeIndex];
    for (var bufferedIndex = 0; bufferedIndex < buffered.length; bufferedIndex++) {
      var start = Math.max(range.start, buffered.start(bufferedIndex));
      var end = Math.min(range.end, buffered.end(bufferedIndex));
      if (end > start + 0.001) retained.push({ start: start, end: end, quality: range.quality });
    }
  }
  provider.videoBufferQualities = mergeVideoQualityRanges(retained);
}

export {
  bufferedRangeContaining,
  forgetBufferedVideoQuality,
  inferiorVideoQuality,
  presentedVariantTrack,
  pruneBufferedVideoQuality,
  replaceBufferedVideoQualityRange,
  sameVideoQuality,
  videoQualityDescriptor,
};
