// Media container identification and MP4 byte-level readers.

function videoCodecsOnly(codecs) {
  return String(codecs || '').split(',').map(function (item) { return item.trim(); }).filter(function (item) {
    return /^(avc|hev|hvc|vp0?9|av01)/i.test(item);
  }).join(',');
}

function audioCodecsOnly(codecs) {
  return String(codecs || '').split(',').map(function (item) { return item.trim(); }).filter(function (item) {
    return /^(mp4a|ac-3|ec-3|opus)/i.test(item);
  }).join(',');
}

function hasMpegTsSegments(segments) {
  return (segments || []).some(function (seg) { return /\.ts(\?|$)/i.test(seg.url || ''); });
}

function hlsSegmentContainerHint(seg) {
  if (!seg) return '';
  if (/\.ts(\?|$)/i.test(seg.url || '')) return 'mpegts';
  if (seg._hlsInitSegment) return 'fmp4';
  return '';
}

function hlsMpegTsBytes(data) {
  var bytes = data instanceof Uint8Array
    ? data
    : (data instanceof ArrayBuffer ? new Uint8Array(data) : (ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null));
  if (!bytes || bytes.length < 188) return false;
  var scanEnd = Math.min(188, bytes.length);
  for (var offset = 0; offset < scanEnd; offset++) {
    if (bytes[offset] !== 0x47) continue;
    if (offset + 188 >= bytes.length || bytes[offset + 188] !== 0x47) continue;
    if (offset + 376 < bytes.length && bytes[offset + 376] !== 0x47) continue;
    return true;
  }
  return false;
}

function hlsFmp4Bytes(data) {
  var view = mp4DataView(data);
  if (!view || view.byteLength < 8) return false;
  var boxes = mp4Boxes(view, 0, Math.min(view.byteLength, 1024 * 1024));
  for (var i = 0; i < boxes.length; i++) {
    if (boxes[i].type === 'ftyp' || boxes[i].type === 'styp' || boxes[i].type === 'moof' || boxes[i].type === 'sidx') return true;
  }
  return false;
}

function readSynchsafeId3Size(view, offset) {
  var value = view.getUint32(offset);
  if (value & 0x80808080) return -1;
  return ((value >>> 24) << 21) + (((value >>> 16) & 127) << 14)
    + (((value >>> 8) & 127) << 7) + (value & 127);
}

// RFC 8216 packed audio starts with an ID3 PRIV transport clock and ADTS frames.
function packedAacPayload(data) {
  var view = mp4DataView(data);
  if (!view || view.byteLength < 17 || (view.getUint32(0) >>> 8) !== 0x494433) return null;
  var version = view.getUint8(3);
  var flags = view.getUint8(5);
  if ((version !== 3 && version !== 4) || (flags & 0x80)) return null;
  var size = readSynchsafeId3Size(view, 6);
  if (size < 10) return null;
  var tagEnd = 10 + size;
  var audioStart = tagEnd + (version === 4 && (flags & 0x10) ? 10 : 0);
  if (audioStart + 7 > view.byteLength || (view.getUint16(audioStart) & 0xfff6) !== 0xfff0) return null;

  var position = 10;
  if (flags & 0x40) {
    var extendedSize = version === 4 ? readSynchsafeId3Size(view, position) : view.getUint32(position) + 4;
    if (extendedSize < 6) return null;
    position += extendedSize;
  }
  var owner = 'com.apple.streaming.transportStreamTimestamp';
  for (; position + 10 <= tagEnd;) {
    var frameSize = version === 4 ? readSynchsafeId3Size(view, position + 4) : view.getUint32(position + 4);
    var frameStart = position + 10;
    var frameEnd = frameStart + frameSize;
    if (frameSize <= 0 || frameEnd > tagEnd) return null;
    var frameFlags = view.getUint16(position + 8);
    if (readType(view, position) === 'PRIV' && !(frameFlags & (version === 4 ? 0x4f : 0xe0))
      && frameSize === owner.length + 9) {
      var ownerBytes = new Uint8Array(view.buffer, view.byteOffset + frameStart, owner.length);
      var timestampStart = frameStart + owner.length + 1;
      var high = view.getUint32(timestampStart);
      if (view.getUint8(timestampStart - 1) === 0 && high <= 1
        && ownerBytes.every(function (value, i) { return value === owner.charCodeAt(i); })) {
        return {
          data: new Uint8Array(view.buffer, view.byteOffset + audioStart, view.byteLength - audioStart),
          timestamp: (high * 4294967296 + view.getUint32(timestampStart + 4)) / 90000
        };
      }
    }
    position = frameEnd;
  }
  return null;
}

function detectHlsMediaContainer(data, seg) {
  if (packedAacPayload(data)) return 'packed-aac';
  if (hlsMpegTsBytes(data)) return 'mpegts';
  if (hlsFmp4Bytes(data)) return 'fmp4';
  return hlsSegmentContainerHint(seg);
}

function isSequenceLivePart(url, part) {
  return new RegExp('[?&]livePart=' + part + '(?:&|$)').test(String(url || ''));
}

function sequenceLiveMp4Payload(data, part) {
  if (!data) return data;
  var view;
  try {
    view = data instanceof ArrayBuffer
      ? new DataView(data)
      : new DataView(data.buffer, data.byteOffset, data.byteLength);
  } catch (e) {
    return data;
  }
  var pos = 0;
  var moofOffset = -1;
  while (pos + 8 <= view.byteLength) {
    var size = view.getUint32(pos);
    var headerSize = 8;
    var type = readType(view, pos + 4);
    if (size === 1) {
      if (pos + 16 > view.byteLength) break;
      var high = view.getUint32(pos + 8);
      var low = view.getUint32(pos + 12);
      size = high * 4294967296 + low;
      headerSize = 16;
    } else if (size === 0) {
      size = view.byteLength - pos;
    }
    if (!isFinite(size) || size < headerSize || pos + size > view.byteLength) break;
    if (type === 'moof') {
      moofOffset = pos;
      break;
    }
    pos += size;
  }
  if (moofOffset <= 0) return data;
  var start = part === 'media' ? moofOffset : 0;
  var end = part === 'init' ? moofOffset : view.byteLength;
  if (data instanceof ArrayBuffer) return data.slice(start, end);
  return data.buffer.slice(data.byteOffset + start, data.byteOffset + end);
}

function parseSidx(buffer, indexEnd) {
  var dv = new DataView(buffer);
  var pos = 0;
  var size = dv.getUint32(pos); pos += 4;
  var type = readType(dv, pos); pos += 4;
  if (type !== 'sidx') throw new Error('sidx-missing');
  if (size === 1) pos += 8;
  var version = dv.getUint8(pos); pos += 4;
  pos += 4; // reference_ID
  var timescale = dv.getUint32(pos); pos += 4;
  var firstOffset = 0;
  if (version === 0) {
    pos += 4;
    firstOffset = dv.getUint32(pos);
    pos += 4;
  } else {
    pos += 8;
    var high = dv.getUint32(pos);
    var low = dv.getUint32(pos + 4);
    firstOffset = high * 4294967296 + low;
    pos += 8;
  }
  pos += 2;
  var count = dv.getUint16(pos); pos += 2;
  var byteStart = indexEnd + 1 + firstOffset;
  var time = 0;
  var segments = [];
  for (var i = 0; i < count; i++) {
    var ref = dv.getUint32(pos); pos += 4;
    var refType = ref >>> 31;
    var refSize = ref & 0x7fffffff;
    var dur = dv.getUint32(pos); pos += 4;
    pos += 4;
    if (refType === 0 && refSize > 0) {
      var seconds = dur / timescale;
      segments.push({
        start: time,
        end: time + seconds,
        range: { start: byteStart, end: byteStart + refSize - 1 }
      });
      time += seconds;
      byteStart += refSize;
    }
  }
  return segments;
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data || 0);
}

function copyHlsMediaBytes(data) {
  var bytes = toUint8Array(data);
  var copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

function hlsMediaBytesEqual(left, right) {
  if (!left || !right) return false;
  var a = toUint8Array(left);
  var b = toUint8Array(right);
  if (a.length !== b.length) return false;
  for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function concatUint8Arrays(chunks) {
  var length = 0;
  for (var i = 0; i < chunks.length; i++) length += chunks[i].length;
  var out = new Uint8Array(length);
  var offset = 0;
  for (var j = 0; j < chunks.length; j++) {
    out.set(chunks[j], offset);
    offset += chunks[j].length;
  }
  return out;
}

function mergeUniqueInPlace(target, source) {
  for (var i = 0; i < source.length; i++) {
    if (target.indexOf(source[i]) === -1) target.push(source[i]);
  }
}

function mp4DataView(data) {
  if (data instanceof ArrayBuffer) return new DataView(data);
  if (ArrayBuffer.isView(data)) return new DataView(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function mp4Boxes(view, start, end) {
  var boxes = [];
  var position = Math.max(0, start || 0);
  end = Math.min(view ? view.byteLength : 0, end == null ? (view ? view.byteLength : 0) : end);
  while (view && position + 8 <= end) {
    var size = view.getUint32(position);
    var type = readType(view, position + 4);
    var headerSize = 8;
    if (size === 1) {
      if (position + 16 > end) break;
      size = view.getUint32(position + 8) * 4294967296 + view.getUint32(position + 12);
      headerSize = 16;
    } else if (size === 0) {
      size = end - position;
    }
    if (!isFinite(size) || size < headerSize || position + size > end) break;
    boxes.push({
      start: position,
      end: position + size,
      size: size,
      type: type,
      headerSize: headerSize,
      payloadStart: position + headerSize
    });
    position += size;
  }
  return boxes;
}

function mp4BoxOfType(boxes, type) {
  for (var i = 0; i < boxes.length; i++) if (boxes[i].type === type) return boxes[i];
  return null;
}

function mp4Uint64Number(view, position) {
  if (position + 8 > view.byteLength) return NaN;
  var high = view.getUint32(position);
  var low = view.getUint32(position + 4);
  var value = high * 4294967296 + low;
  return Number.isSafeInteger(value) ? value : NaN;
}

function parseMp4InitTrackInfo(data) {
  var view = mp4DataView(data);
  if (!view) return [];
  var moov = mp4BoxOfType(mp4Boxes(view, 0, view.byteLength), 'moov');
  if (!moov) return [];
  var tracks = [];
  var traks = mp4Boxes(view, moov.payloadStart, moov.end).filter(function (box) { return box.type === 'trak'; });
  for (var i = 0; i < traks.length; i++) {
    var trakChildren = mp4Boxes(view, traks[i].payloadStart, traks[i].end);
    var tkhd = mp4BoxOfType(trakChildren, 'tkhd');
    var mdia = mp4BoxOfType(trakChildren, 'mdia');
    if (!mdia) continue;
    var mdiaChildren = mp4Boxes(view, mdia.payloadStart, mdia.end);
    var mdhd = mp4BoxOfType(mdiaChildren, 'mdhd');
    var hdlr = mp4BoxOfType(mdiaChildren, 'hdlr');
    if (!mdhd || mdhd.payloadStart + 16 > mdhd.end) continue;
    var mdhdVersion = view.getUint8(mdhd.payloadStart);
    var timescalePosition = mdhd.payloadStart + (mdhdVersion === 1 ? 20 : 12);
    if (timescalePosition + 4 > mdhd.end) continue;
    var timescale = view.getUint32(timescalePosition);
    var trackId = 0;
    if (tkhd && tkhd.payloadStart + 16 <= tkhd.end) {
      var tkhdVersion = view.getUint8(tkhd.payloadStart);
      var trackIdPosition = tkhd.payloadStart + (tkhdVersion === 1 ? 20 : 12);
      if (trackIdPosition + 4 <= tkhd.end) trackId = view.getUint32(trackIdPosition);
    }
    var handlerType = hdlr && hdlr.payloadStart + 12 <= hdlr.end
      ? readType(view, hdlr.payloadStart + 8)
      : '';
    if (timescale > 0) tracks.push({ handlerType: handlerType, timescale: timescale, trackId: trackId });
  }
  return tracks;
}

function parseMp4FragmentTimestamp(data, expectedTrackId) {
  var view = mp4DataView(data);
  if (!view) return null;
  var moof = mp4BoxOfType(mp4Boxes(view, 0, view.byteLength), 'moof');
  if (!moof) return null;
  var trafs = mp4Boxes(view, moof.payloadStart, moof.end).filter(function (box) { return box.type === 'traf'; });
  for (var i = 0; i < trafs.length; i++) {
    var children = mp4Boxes(view, trafs[i].payloadStart, trafs[i].end);
    var tfhd = mp4BoxOfType(children, 'tfhd');
    var tfdt = mp4BoxOfType(children, 'tfdt');
    var trun = mp4BoxOfType(children, 'trun');
    if (!tfdt || tfdt.payloadStart + 8 > tfdt.end) continue;
    var trackId = tfhd && tfhd.payloadStart + 8 <= tfhd.end ? view.getUint32(tfhd.payloadStart + 4) : 0;
    if (expectedTrackId && trackId && trackId !== expectedTrackId) continue;
    var tfdtVersion = view.getUint8(tfdt.payloadStart);
    var decodeTime = tfdtVersion === 1
      ? mp4Uint64Number(view, tfdt.payloadStart + 4)
      : view.getUint32(tfdt.payloadStart + 4);
    if (!isFinite(decodeTime)) continue;
    var compositionOffset = 0;
    if (trun && trun.payloadStart + 12 <= trun.end) {
      var trunVersion = view.getUint8(trun.payloadStart);
      var flags = view.getUint32(trun.payloadStart) & 0xffffff;
      var sampleCount = view.getUint32(trun.payloadStart + 4);
      var cursor = trun.payloadStart + 8;
      if (flags & 0x000001) cursor += 4;
      if (flags & 0x000004) cursor += 4;
      if (sampleCount > 0) {
        if (flags & 0x000100) cursor += 4;
        if (flags & 0x000200) cursor += 4;
        if (flags & 0x000400) cursor += 4;
        if ((flags & 0x000800) && cursor + 4 <= trun.end) {
          compositionOffset = trunVersion === 1 ? view.getInt32(cursor) : view.getUint32(cursor);
        }
      }
    }
    return {
      trackId: trackId,
      decodeTime: decodeTime,
      compositionOffset: compositionOffset,
      presentationTime: decodeTime + compositionOffset
    };
  }
  return null;
}

function readType(dv, pos) {
  return String.fromCharCode(dv.getUint8(pos), dv.getUint8(pos + 1), dv.getUint8(pos + 2), dv.getUint8(pos + 3));
}

export {
  audioCodecsOnly,
  concatUint8Arrays,
  copyHlsMediaBytes,
  detectHlsMediaContainer,
  hasMpegTsSegments,
  hlsMediaBytesEqual,
  hlsSegmentContainerHint,
  isSequenceLivePart,
  mergeUniqueInPlace,
  packedAacPayload,
  parseMp4FragmentTimestamp,
  parseMp4InitTrackInfo,
  parseSidx,
  sequenceLiveMp4Payload,
  toUint8Array,
  videoCodecsOnly,
};
