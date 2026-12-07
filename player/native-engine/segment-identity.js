function isSegmentBusyOrDone(seg) {
  return seg.appended || seg.state === 'fetching' || seg.state === 'fetched' || seg.state === 'appending' || seg.state === 'appended';
}

function segmentKey(seg) {
  var range = seg.range ? ':' + seg.range.start + '-' + seg.range.end : '';
  var hlsSeq = seg.mediaSequence != null ? ':ms' + seg.mediaSequence + ':ds' + (seg.discontinuitySequence || 0) : '';
  var hlsPart = seg.partIndex != null ? ':part' + seg.partIndex : (seg._hlsPreloadHint ? ':preload' : '');
  var hlsMap = seg._hlsInitSegment ? ':map=' + hlsInitSegmentKey(seg._hlsInitSegment) : '';
  return (seg.url || String(seg.start)) + range + hlsSeq + hlsPart + hlsMap;
}

function hlsInitSegmentKey(initSegment) {
  if (!initSegment) return '';
  var range = initSegment.range
    ? ':' + initSegment.range.start + '-' + initSegment.range.end
    : '';
  var encryption = '';
  if (initSegment.key) {
    var iv = initSegment.key.iv;
    var ivHex = '';
    if (iv && typeof iv.length === 'number') {
      for (var i = 0; i < iv.length; i++) ivHex += ('0' + Number(iv[i]).toString(16)).slice(-2);
    }
    encryption = ':key=' + String(initSegment.key.uri || '') + ':iv=' + ivHex;
  }
  return String(initSegment.url || '') + range + encryption;
}

export {
  hlsInitSegmentKey,
  isSegmentBusyOrDone,
  segmentKey,
};
