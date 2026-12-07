import { concatUint8Arrays, toUint8Array } from './media-bytes.js';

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

function mp4VideoFragment(info) {
  var mdatPayload = concatUint8Arrays(info.samples.map(function (sample) { return sample.data; }));
  var moof = mp4Moof(info, 0);
  moof = mp4Moof(info, moof.length + 8);
  return concatUint8Arrays([moof, mp4Box('mdat', mdatPayload)]);
}

function mp4AudioFragment(info) {
  var mdatPayload = concatUint8Arrays(info.samples.map(function (sample) { return sample.data; }));
  var moof = mp4Moof(info, 0);
  moof = mp4Moof(info, moof.length + 8);
  return concatUint8Arrays([moof, mp4Box('mdat', mdatPayload)]);
}

function mp4Moof(info, dataOffset) {
  return mp4Box('moof',
    mp4FullBox('mfhd', 0, 0, mp4Uint32(info.sequenceNumber)),
    mp4Box('traf',
      mp4FullBox('tfhd', 0, 0x020000, mp4Uint32(info.trackId)),
      mp4FullBox('tfdt', 1, 0, mp4Uint64(info.baseDecodeTime)),
      mp4Trun(info.samples, dataOffset)
    )
  );
}

function mp4Trun(samples, dataOffset) {
  var parts = [mp4Uint32(samples.length), mp4Uint32(dataOffset)];
  var hasCompositionOffsets = samples.some(function (sample) { return sample.compositionOffset != null; });
  for (var i = 0; i < samples.length; i++) {
    var sample = samples[i];
    parts.push(
      mp4Uint32(sample.duration || 90000),
      mp4Uint32(sample.size),
      mp4Uint32(sample.keyframe ? 0x02000000 : 0x01010000)
    );
    if (hasCompositionOffsets) parts.push(mp4Uint32(sample.compositionOffset || 0));
  }
  return mp4FullBox.apply(null, ['trun', hasCompositionOffsets ? 1 : 0, hasCompositionOffsets ? 0x000f01 : 0x000701].concat(parts));
}

function mp4Moov(track) {
  return mp4Box('moov',
    mp4Mvhd(track.timescale, track.duration),
    mp4Trak(track),
    mp4Box('mvex', mp4FullBox('trex', 0, 0, mp4Uint32(track.id), mp4Uint32(1), mp4Uint32(0), mp4Uint32(0), mp4Uint32(0)))
  );
}

function mp4Mvhd(timescale, duration) {
  return mp4FullBox('mvhd', 0, 0,
    mp4Uint32(0), mp4Uint32(0), mp4Uint32(timescale), mp4Uint32(duration),
    mp4Uint32(0x00010000), mp4Uint16(0x0100), mp4Uint16(0), mp4Uint32(0), mp4Uint32(0),
    mp4Uint32(0x00010000), mp4Uint32(0), mp4Uint32(0), mp4Uint32(0),
    mp4Uint32(0x00010000), mp4Uint32(0), mp4Uint32(0), mp4Uint32(0),
    mp4Uint32(0x40000000), mp4Uint32(0), mp4Uint32(0), mp4Uint32(0),
    mp4Uint32(0), mp4Uint32(0), mp4Uint32(0), mp4Uint32(2)
  );
}

function mp4Trak(track) {
  var isAudio = track.type === 'audio';
  return mp4Box('trak',
    mp4Tkhd(track),
    mp4Box('mdia',
      mp4FullBox('mdhd', 0, 0, mp4Uint32(0), mp4Uint32(0), mp4Uint32(track.timescale), mp4Uint32(track.duration), mp4Uint16(0x55c4), mp4Uint16(0)),
      mp4FullBox('hdlr', 0, 0, mp4Uint32(0), mp4String(isAudio ? 'soun' : 'vide'), mp4Uint32(0), mp4Uint32(0), mp4Uint32(0), mp4String(isAudio ? 'SoundHandler' : 'VideoHandler'), new Uint8Array([0])),
      mp4Box('minf',
        isAudio ? mp4FullBox('smhd', 0, 0, mp4Uint16(0), mp4Uint16(0)) : mp4FullBox('vmhd', 0, 1, mp4Uint16(0), mp4Uint16(0), mp4Uint16(0), mp4Uint16(0)),
        mp4Dinf(),
        mp4Stbl(track)
      )
    )
  );
}

function mp4Tkhd(track) {
  return mp4FullBox('tkhd', 0, 0x000007,
    mp4Uint32(0), mp4Uint32(0), mp4Uint32(track.id), mp4Uint32(0), mp4Uint32(track.duration),
    mp4Uint32(0), mp4Uint32(0), mp4Uint16(0), mp4Uint16(0), mp4Uint16(0), mp4Uint16(0),
    mp4Uint32(0x00010000), mp4Uint32(0), mp4Uint32(0), mp4Uint32(0),
    mp4Uint32(0x00010000), mp4Uint32(0), mp4Uint32(0), mp4Uint32(0),
    mp4Uint32(0x40000000), mp4Uint32((track.width || 0) << 16), mp4Uint32((track.height || 0) << 16)
  );
}

function mp4Dinf() {
  return mp4Box('dinf', mp4FullBox('dref', 0, 0, mp4Uint32(1), mp4FullBox('url ', 0, 1)));
}

function mp4Stbl(track) {
  return mp4Box('stbl',
    mp4Box('stsd', mp4Uint32(0), mp4Uint32(1), track.type === 'audio' ? mp4Mp4a(track) : mp4Avc1(track)),
    mp4FullBox('stts', 0, 0, mp4Uint32(0)),
    mp4FullBox('stsc', 0, 0, mp4Uint32(0)),
    mp4FullBox('stsz', 0, 0, mp4Uint32(0), mp4Uint32(0)),
    mp4FullBox('stco', 0, 0, mp4Uint32(0))
  );
}

function mp4Avc1(track) {
  var sampleEntryHeader = concatUint8Arrays([
    new Uint8Array(6), mp4Uint16(1), new Uint8Array(16), mp4Uint16(track.width || 0), mp4Uint16(track.height || 0),
    mp4Uint32(0x00480000), mp4Uint32(0x00480000), mp4Uint32(0), mp4Uint16(1), new Uint8Array(32),
    mp4Uint16(0x0018), mp4Uint16(0xffff)
  ]);
  return mp4Box('avc1', sampleEntryHeader, mp4AvcC(track.sps, track.pps), mp4Box('btrt', mp4Uint32(0), mp4Uint32(0), mp4Uint32(0)));
}

function mp4AvcC(sps, pps) {
  return mp4Box('avcC', new Uint8Array([
    1, sps[1] || 0x42, sps[2] || 0, sps[3] || 0x1f, 0xff, 0xe1,
    (sps.length >> 8) & 0xff, sps.length & 0xff
  ]), sps, new Uint8Array([1, (pps.length >> 8) & 0xff, pps.length & 0xff]), pps);
}

function mp4Mp4a(track) {
  var sampleEntryHeader = concatUint8Arrays([
    new Uint8Array(6), mp4Uint16(1), mp4Uint32(0), mp4Uint32(0),
    mp4Uint16(track.channelCount || 2), mp4Uint16(16), mp4Uint16(0), mp4Uint16(0),
    mp4Uint32((track.sampleRate || 44100) << 16)
  ]);
  return mp4Box('mp4a', sampleEntryHeader, mp4Esds(track));
}

function mp4Esds(track) {
  var asc = audioSpecificConfig(track);
  return mp4FullBox('esds', 0, 0, new Uint8Array([
    0x03, 25, 0x00, 0x01, 0x00,
    0x04, 17, 0x40, 0x15, 0x00, 0x00, 0x00,
    0x00, 0x01, 0xf4, 0x00,
    0x00, 0x01, 0xf4, 0x00,
    0x05, 2, asc[0], asc[1],
    0x06, 1, 2
  ]));
}

function audioSpecificConfig(track) {
  var objectType = audioObjectTypeFromCodecs(track.codecs) || 2;
  var sampleRateIndex = track.sampleRateIndex == null ? 4 : track.sampleRateIndex;
  var channelConfig = track.channelCount || 2;
  return new Uint8Array([
    ((objectType & 0x1f) << 3) | ((sampleRateIndex >> 1) & 0x07),
    ((sampleRateIndex & 0x01) << 7) | ((channelConfig & 0x0f) << 3)
  ]);
}

function audioObjectTypeFromCodecs(codecs) {
  var match = /mp4a\.40\.(\d+)/i.exec(codecs || '');
  return match ? Number(match[1]) : 0;
}

function mp4Box(type) {
  var payloads = Array.prototype.slice.call(arguments, 1).map(toUint8Array);
  var size = 8;
  for (var i = 0; i < payloads.length; i++) size += payloads[i].length;
  return concatUint8Arrays([mp4Uint32(size), mp4String(type)].concat(payloads));
}

function mp4FullBox(type, version, flags) {
  var header = new Uint8Array([version & 0xff, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return mp4Box.apply(null, [type, header].concat(Array.prototype.slice.call(arguments, 3)));
}

function mp4String(value) {
  var out = new Uint8Array(value.length);
  for (var i = 0; i < value.length; i++) out[i] = value.charCodeAt(i) & 0xff;
  return out;
}

function mp4Uint16(value) {
  var out = new Uint8Array(2);
  out[0] = (value >> 8) & 0xff;
  out[1] = value & 0xff;
  return out;
}

function mp4Uint32(value) {
  var out = new Uint8Array(4);
  value = value >>> 0;
  out[0] = (value >>> 24) & 0xff;
  out[1] = (value >>> 16) & 0xff;
  out[2] = (value >>> 8) & 0xff;
  out[3] = value & 0xff;
  return out;
}

function mp4Uint64(value) {
  var high = Math.floor(value / 4294967296);
  var low = value >>> 0;
  return concatUint8Arrays([mp4Uint32(high), mp4Uint32(low)]);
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
  isSequenceLivePart,
  mp4AudioFragment,
  mp4Box,
  mp4Boxes,
  mp4DataView,
  mp4Moov,
  mp4String,
  mp4Uint32,
  mp4VideoFragment,
  parseMp4FragmentTimestamp,
  parseMp4InitTrackInfo,
  readType,
  sequenceLiveMp4Payload,
};
