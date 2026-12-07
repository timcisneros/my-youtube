// MPEG transport clock normalization and fMP4 remuxing for TS and packed AAC.

import { concatUint8Arrays, mergeUniqueInPlace, packedAacPayload, toUint8Array } from './media-bytes.js';
import { countKeys } from './runtime-utils.js';

var TS_TIMESTAMP_ROLLOVER_SECONDS = 8589934592 / 90000;
var TS_TIMESTAMP_ROLLOVER_HALF_SECONDS = TS_TIMESTAMP_ROLLOVER_SECONDS / 2;
// Keep decode timestamps positive while mapping the transport clock onto the
// manifest timeline. Unlike a first-fetched-segment origin, this fixed guard
// remains valid when an unbuffered seek requests an earlier segment.
var TS_DECODE_TIME_GUARD_SECONDS = 60;

function hlsTsTimelineGenerationKey(track, seg) {
  var parent = seg && (seg._parentSegment || seg);
  var generationKey = seg && seg._hlsTimestampGenerationKey
    || parent && parent._hlsTimestampGenerationKey
    || '';
  if (generationKey) return generationKey;
  return 'ts:'
    + String(seg && seg._hlsPlaylistUrl || parent && parent._hlsPlaylistUrl || '')
    + ':disc=' + (seg && seg.discontinuitySequence || parent && parent.discontinuitySequence || 0)
    + ':track=' + (track && track.kind || 'video');
}

function prepareHlsTsTransmuxContext(provider, track, seg, data, preparedDemux) {
  var generationKey = hlsTsTimelineGenerationKey(track, seg);
  provider.hlsTsProgramByGeneration = provider.hlsTsProgramByGeneration || {};
  var previousProgram = provider.hlsTsProgramByGeneration[generationKey] || null;
  var packedAudio = !preparedDemux && track && track.kind === 'audio' ? packedAacPayload(data) : null;
  var demux = preparedDemux || (packedAudio ? demuxPackedAac(packedAudio) : demuxMpegTs(data, previousProgram));
  if (!preparedDemux && demux && countKeys(demux.streams)) {
    provider.hlsTsProgramByGeneration[generationKey] = {
      pmtPid: demux.pmtPid,
      streams: demux.streams
    };
    if (demux.programMapReused) {
      provider.hlsTsProgramMapReuseCount = (provider.hlsTsProgramMapReuseCount || 0) + 1;
    }
  }
  provider.hlsTsTimelineByGeneration = provider.hlsTsTimelineByGeneration || {};
  var timeline = provider.hlsTsTimelineByGeneration[generationKey];
  if (!timeline) {
    timeline = provider.hlsTsTimelineByGeneration[generationKey] = {
      key: generationKey,
      clockByPid: {},
      decodeOrigin: null,
      presentationAnchor: null,
      presentationClockAtManifestZero: null,
      timestampOffset: null,
      firstPresentationByType: {},
      maxManifestStart: null,
      seenManifestStarts: {},
      outOfOrderSegmentCount: 0,
      rolloverCount: 0
    };
  }
  timeline.seenManifestStarts = timeline.seenManifestStarts || {};
  var manifestStart = hlsFiniteTimestamp(seg && seg.start) ? Number(seg.start) : 0;
  var rawBounds = hlsTsDemuxTimestampBounds(demux, true);
  var rawPresentationAnchor = hlsFiniteTimestamp(rawBounds.minPresentationTime)
    ? rawBounds.minPresentationTime
    : rawBounds.minDecodeTime;
  if (!hlsFiniteTimestamp(timeline.presentationClockAtManifestZero) && hlsFiniteTimestamp(rawPresentationAnchor)) {
    // Start in the second local 33-bit epoch. That leaves a complete epoch
    // available below the initial segment, so seeking backward across a PTS
    // rollover can still be represented without negative media timestamps.
    timeline.presentationClockAtManifestZero = rawPresentationAnchor
      + TS_TIMESTAMP_ROLLOVER_SECONDS
      - manifestStart;
    timeline.decodeOrigin = timeline.presentationClockAtManifestZero - TS_DECODE_TIME_GUARD_SECONDS;
    timeline.presentationAnchor = TS_DECODE_TIME_GUARD_SECONDS;
    timeline.timestampOffset = -TS_DECODE_TIME_GUARD_SECONDS;
  }
  var manifestStartKey = String(manifestStart);
  if (
    hlsFiniteTimestamp(timeline.maxManifestStart)
    && manifestStart < timeline.maxManifestStart - 0.05
    && !timeline.seenManifestStarts[manifestStartKey]
  ) {
    timeline.outOfOrderSegmentCount = (timeline.outOfOrderSegmentCount || 0) + 1;
    provider.hlsTsOutOfOrderSegmentCount = (provider.hlsTsOutOfOrderSegmentCount || 0) + 1;
  }
  timeline.seenManifestStarts[manifestStartKey] = true;
  timeline.maxManifestStart = hlsFiniteTimestamp(timeline.maxManifestStart)
    ? Math.max(timeline.maxManifestStart, manifestStart)
    : manifestStart;
  var rollovers = normalizeHlsTsDemuxTimestamps(timeline, demux, manifestStart);
  if (rollovers) {
    provider.hlsTsTimestampRolloverCount = (provider.hlsTsTimestampRolloverCount || 0) + rollovers;
  }
  var bounds = hlsTsDemuxTimestampBounds(demux);
  if (!hlsFiniteTimestamp(timeline.decodeOrigin) && hlsFiniteTimestamp(bounds.minDecodeTime)) {
    timeline.decodeOrigin = bounds.minDecodeTime;
    timeline.presentationAnchor = hlsFiniteTimestamp(bounds.minPresentationTime)
      ? bounds.minPresentationTime - timeline.decodeOrigin
      : 0;
    timeline.timestampOffset = (hlsFiniteTimestamp(seg && seg.start) ? seg.start : 0) - timeline.presentationAnchor;
  }
  if (!timeline.firstPresentationByType || !countKeys(timeline.firstPresentationByType)) {
    timeline.firstPresentationByType = bounds.firstPresentationByType;
    if (hlsFiniteTimestamp(bounds.firstPresentationByType.audio) && hlsFiniteTimestamp(bounds.firstPresentationByType.video)) {
      provider.hlsTsMuxedAvStartOffsetMs = (bounds.firstPresentationByType.audio - bounds.firstPresentationByType.video) * 1000;
    }
  }
  return { demux: demux, timeline: timeline };
}

function demuxPackedAac(audio) {
  return { tracks: [{
    pid: 0,
    type: 'audio',
    pes: [{ data: audio.data, pts: audio.timestamp, dts: audio.timestamp }]
  }] };
}

function normalizeHlsTsDemuxTimestamps(timeline, demux, manifestStart) {
  if (!timeline || !demux) return 0;
  timeline.clockByPid = timeline.clockByPid || {};
  var hasManifestClock = hlsFiniteTimestamp(timeline.presentationClockAtManifestZero)
    && hlsFiniteTimestamp(manifestStart);
  var manifestClockReference = hasManifestClock
    ? timeline.presentationClockAtManifestZero + Number(manifestStart)
    : NaN;
  var rollovers = 0;
  var tracks = demux.tracks || [];
  for (var t = 0; t < tracks.length; t++) {
    var track = tracks[t];
    var pidKey = String(track.pid == null ? t : track.pid);
    var clock = timeline.clockByPid[pidKey] || (timeline.clockByPid[pidKey] = {
      lastRaw: null,
      wrapOffset: 0
    });
    var pesList = track.pes || [];
    for (var p = 0; p < pesList.length; p++) {
      var pes = pesList[p];
      var rawDts = hlsFiniteTimestamp(pes.dts) ? pes.dts : (hlsFiniteTimestamp(pes.pts) ? pes.pts : null);
      var rawPts = hlsFiniteTimestamp(pes.pts) ? pes.pts : rawDts;
      var anchor = rawDts;
      if (!hlsFiniteTimestamp(anchor)) continue;
      if (hasManifestClock) {
        var normalizedPtsFromManifest = hlsTsTimestampNear(rawPts, manifestClockReference);
        var normalizedDtsFromManifest = hlsTsTimestampNear(rawDts, normalizedPtsFromManifest);
        pes.normalizedDts = normalizedDtsFromManifest;
        pes.normalizedPts = normalizedPtsFromManifest;
        var normalizedCycle = Math.floor(normalizedDtsFromManifest / TS_TIMESTAMP_ROLLOVER_SECONDS);
        var advancesClock = !hlsFiniteTimestamp(clock.lastManifestStart)
          || Number(manifestStart) >= clock.lastManifestStart - 0.001;
        if (advancesClock) {
          if (clock.lastCycle != null && normalizedCycle > clock.lastCycle) {
            rollovers += normalizedCycle - clock.lastCycle;
          }
          clock.lastRaw = anchor;
          clock.lastNormalized = normalizedDtsFromManifest;
          clock.lastCycle = normalizedCycle;
          clock.lastManifestStart = Number(manifestStart);
        }
        continue;
      }
      if (hlsFiniteTimestamp(clock.lastRaw)) {
        var delta = anchor - clock.lastRaw;
        if (delta < -TS_TIMESTAMP_ROLLOVER_HALF_SECONDS) {
          clock.wrapOffset += TS_TIMESTAMP_ROLLOVER_SECONDS;
          rollovers++;
        } else if (delta > TS_TIMESTAMP_ROLLOVER_HALF_SECONDS) {
          clock.wrapOffset -= TS_TIMESTAMP_ROLLOVER_SECONDS;
          rollovers++;
        }
      }
      var normalizedDts = rawDts + clock.wrapOffset;
      var normalizedPts = rawPts + clock.wrapOffset;
      while (normalizedPts - normalizedDts > TS_TIMESTAMP_ROLLOVER_HALF_SECONDS) normalizedPts -= TS_TIMESTAMP_ROLLOVER_SECONDS;
      while (normalizedDts - normalizedPts > TS_TIMESTAMP_ROLLOVER_HALF_SECONDS) normalizedPts += TS_TIMESTAMP_ROLLOVER_SECONDS;
      pes.normalizedDts = normalizedDts;
      pes.normalizedPts = normalizedPts;
      clock.lastRaw = anchor;
      clock.lastNormalized = normalizedDts;
    }
  }
  timeline.rolloverCount = (timeline.rolloverCount || 0) + rollovers;
  return rollovers;
}

function hlsTsTimestampNear(rawTimestamp, referenceTimestamp) {
  if (!hlsFiniteTimestamp(rawTimestamp) || !hlsFiniteTimestamp(referenceTimestamp)) return rawTimestamp;
  return rawTimestamp + Math.round(
    (referenceTimestamp - rawTimestamp) / TS_TIMESTAMP_ROLLOVER_SECONDS
  ) * TS_TIMESTAMP_ROLLOVER_SECONDS;
}

function hlsTsDemuxTimestampBounds(demux, rawOnly) {
  var minDecodeTime = Infinity;
  var minPresentationTime = Infinity;
  var firstPresentationByType = {};
  var tracks = demux && demux.tracks ? demux.tracks : [];
  for (var t = 0; t < tracks.length; t++) {
    var track = tracks[t];
    var trackMinPresentation = Infinity;
    var pesList = track.pes || [];
    for (var p = 0; p < pesList.length; p++) {
      var dts = !rawOnly && hlsFiniteTimestamp(pesList[p].normalizedDts) ? pesList[p].normalizedDts : pesList[p].dts;
      var pts = !rawOnly && hlsFiniteTimestamp(pesList[p].normalizedPts) ? pesList[p].normalizedPts : pesList[p].pts;
      if (hlsFiniteTimestamp(dts)) minDecodeTime = Math.min(minDecodeTime, dts);
      if (hlsFiniteTimestamp(pts)) {
        minPresentationTime = Math.min(minPresentationTime, pts);
        trackMinPresentation = Math.min(trackMinPresentation, pts);
      }
    }
    if (isFinite(trackMinPresentation) && track.type) firstPresentationByType[track.type] = trackMinPresentation;
  }
  return {
    minDecodeTime: isFinite(minDecodeTime) ? minDecodeTime : NaN,
    minPresentationTime: isFinite(minPresentationTime) ? minPresentationTime : NaN,
    firstPresentationByType: firstPresentationByType
  };
}

function hlsFiniteTimestamp(value) {
  return value != null && isFinite(Number(value));
}

function createTsTransmuxerAdapter(contentType, codecs) {
  var factory = window.__nativeTsTransmuxerFactory;
  if (typeof factory === 'function') {
    return Promise.resolve(factory({
      codecs: codecs,
      contentType: contentType,
      mimeType: 'video/mp2t; codecs="' + codecs + '"'
    })).then(function (adapter) {
      return normalizeTsTransmuxerAdapter(adapter);
    });
  }
  if (window.__enableFirstPartyTsTransmuxer) return Promise.resolve(new FirstPartyTsTransmuxerAdapter(contentType, codecs));
  if (firstPartyTsTransmuxerSupported(contentType, codecs)) return Promise.resolve(new FirstPartyTsTransmuxerAdapter(contentType, codecs));
  return Promise.reject(new Error('hls-first-party-ts-transmuxer-unavailable'));
}

function firstPartyTsTransmuxerSupported(contentType, codecs) {
  var normalized = String(codecs || '').toLowerCase();
  if (contentType === 'audio') return /^mp4a(\.|$)/.test(normalized);
  return /^(avc1|avc3)(\.|$)/.test(normalized);
}

function normalizeTsTransmuxerAdapter(adapter) {
  if (!adapter || typeof adapter.transmux !== 'function') throw new Error('hls-first-party-ts-transmuxer-invalid');
  if (!adapter.provider) adapter.provider = 'first-party-ts';
  return adapter;
}

function FirstPartyTsTransmuxerAdapter(contentType, codecs) {
  this.provider = 'first-party-ts';
  this.contentType = contentType;
  this.codecs = codecs;
  this.lastDemux = null;
  this.sequenceNumber = 1;
}

FirstPartyTsTransmuxerAdapter.prototype.transmux = function (data, context) {
  this.lastDemux = context && context.demux ? context.demux : demuxMpegTs(data);
  if (this.contentType === 'video') {
    var videoOutput = remuxH264ToFragmentedMp4(this.lastDemux, {
      codecs: this.codecs,
      height: context && context.activeVariant ? context.activeVariant.height : 0,
      pps: this.pps || null,
      sequenceNumber: this.sequenceNumber++,
      sps: this.sps || null,
      timeline: context && context.timeline,
      width: context && context.activeVariant ? context.activeVariant.width : 0
    });
    this.sps = videoOutput.sps;
    this.pps = videoOutput.pps;
    return Promise.resolve(videoOutput);
  }
  if (this.contentType === 'audio') {
    return Promise.resolve(remuxAacToFragmentedMp4(this.lastDemux, {
      codecs: this.codecs,
      sequenceNumber: this.sequenceNumber++,
      timeline: context && context.timeline
    }));
  }
  return Promise.reject(new Error('hls-first-party-ts-remuxer-unavailable'));
};

function normalizeTransmuxOutput(output) {
  if (output && output.data) return output;
  return { data: output, init: null };
}

function remuxH264ToFragmentedMp4(demux, options) {
  var track = firstTrackOfType(demux, 'video');
  if (!track || !track.pes.length) throw new Error('hls-first-party-ts-no-video');
  var samples = h264SamplesFromPes(track.pes);
  if (!samples.length) throw new Error('hls-first-party-ts-no-video-samples');
  var sps = null;
  var pps = null;
  for (var i = 0; i < samples.length; i++) {
    for (var j = 0; j < samples[i].nalUnits.length; j++) {
      var nal = samples[i].nalUnits[j];
      if (nal.type === 7 && !sps) sps = nal.data;
      if (nal.type === 8 && !pps) pps = nal.data;
    }
  }
  sps = sps || options.sps;
  pps = pps || options.pps;
  if (!sps || !pps) throw new Error('hls-first-party-ts-missing-avc-config');
  var width = options.width || 0;
  var height = options.height || 0;
  var timescale = 90000;
  var timeline = options.timeline || null;
  var baseDecodeTime = hlsTsBaseDecodeTime(samples, timescale, timeline);
  var compositionOffsetSampleCount = 0;
  var maxCompositionOffsetTicks = 0;
  for (var sampleIndex = 0; sampleIndex < samples.length; sampleIndex++) {
    var sample = samples[sampleIndex];
    var compositionOffset = hlsFiniteTimestamp(sample.pts) && hlsFiniteTimestamp(sample.dts)
      ? Math.round((sample.pts - sample.dts) * timescale)
      : 0;
    sample.compositionOffset = compositionOffset;
    if (compositionOffset) compositionOffsetSampleCount++;
    maxCompositionOffsetTicks = Math.max(maxCompositionOffsetTicks, Math.abs(compositionOffset));
  }
  var init = concatUint8Arrays([
    mp4Box('ftyp', mp4String('iso6'), mp4Uint32(1), mp4String('iso6'), mp4String('mp41')),
    mp4Moov({
      duration: 0,
      height: height,
      id: 1,
      pps: pps,
      sps: sps,
      timescale: timescale,
      width: width
    })
  ]);
  return {
    init: init.buffer,
    data: mp4VideoFragment({
      baseDecodeTime: baseDecodeTime,
      samples: samples,
      sequenceNumber: options.sequenceNumber || 1,
      timescale: timescale,
      trackId: 1
    }).buffer,
    compositionOffsetSampleCount: compositionOffsetSampleCount,
    maxCompositionOffsetMs: maxCompositionOffsetTicks / timescale * 1000,
    pps: pps,
    sps: sps,
    timelineGenerationKey: timeline && timeline.key || '',
    timestampOffset: timeline && hlsFiniteTimestamp(timeline.timestampOffset) ? timeline.timestampOffset : NaN
  };
}

function firstTrackOfType(demux, type) {
  var tracks = demux && demux.tracks ? demux.tracks : [];
  for (var i = 0; i < tracks.length; i++) {
    if (tracks[i].type === type) return tracks[i];
  }
  return null;
}

function h264SamplesFromPes(pesList) {
  var samples = [];
  for (var i = 0; i < pesList.length; i++) {
    var pes = pesList[i];
    var units = h264NalUnits(pes.data).filter(function (nal) { return nal.type !== 9; });
    if (!units.length) continue;
    var dataParts = [];
    var size = 0;
    var keyframe = false;
    for (var j = 0; j < units.length; j++) {
      var unit = units[j].data;
      dataParts.push(mp4Uint32(unit.length), unit);
      size += 4 + unit.length;
      if (units[j].type === 5) keyframe = true;
    }
    samples.push({
      data: concatUint8Arrays(dataParts),
      dts: hlsFiniteTimestamp(pes.normalizedDts) ? pes.normalizedDts : (pes.dts === null ? pes.pts : pes.dts),
      duration: 0,
      keyframe: keyframe,
      nalUnits: units,
      pts: hlsFiniteTimestamp(pes.normalizedPts) ? pes.normalizedPts : pes.pts,
      size: size
    });
  }
  for (var k = 0; k < samples.length; k++) {
    if (k + 1 < samples.length && samples[k].dts !== null && samples[k + 1].dts !== null) samples[k].duration = Math.max(1, Math.round((samples[k + 1].dts - samples[k].dts) * 90000));
    else samples[k].duration = k > 0 ? samples[k - 1].duration : 90000;
  }
  return samples;
}

function remuxAacToFragmentedMp4(demux, options) {
  var track = firstTrackOfType(demux, 'audio');
  if (!track || !track.pes.length) throw new Error('hls-first-party-ts-no-audio');
  var samples = aacSamplesFromPes(track.pes);
  if (!samples.length) throw new Error('hls-first-party-ts-no-audio-samples');
  var config = samples[0].config;
  var init = concatUint8Arrays([
    mp4Box('ftyp', mp4String('iso6'), mp4Uint32(1), mp4String('iso6'), mp4String('mp41')),
    mp4Moov({
      channelCount: config.channelConfig || 2,
      codecs: options.codecs || 'mp4a.40.2',
      duration: 0,
      id: 1,
      sampleRate: config.sampleRate || 44100,
      sampleRateIndex: config.sampleRateIndex,
      timescale: config.sampleRate || 44100,
      type: 'audio'
    })
  ]);
  return {
    init: init.buffer,
    data: mp4AudioFragment({
      baseDecodeTime: hlsTsBaseDecodeTime(samples, config.sampleRate || 44100, options.timeline || null),
      samples: samples,
      sequenceNumber: options.sequenceNumber || 1,
      timescale: config.sampleRate || 44100,
      trackId: 1
    }).buffer,
    compositionOffsetSampleCount: 0,
    maxCompositionOffsetMs: 0,
    timelineGenerationKey: options.timeline && options.timeline.key || '',
    timestampOffset: options.timeline && hlsFiniteTimestamp(options.timeline.timestampOffset)
      ? options.timeline.timestampOffset
      : NaN
  };
}

function hlsTsBaseDecodeTime(samples, timescale, timeline) {
  if (!samples || !samples.length || !timeline || !hlsFiniteTimestamp(timeline.decodeOrigin)) return 0;
  var firstDts = hlsFiniteTimestamp(samples[0].dts) ? samples[0].dts : samples[0].pts;
  if (!hlsFiniteTimestamp(firstDts)) return 0;
  return Math.max(0, Math.round((firstDts - timeline.decodeOrigin) * timescale));
}

function aacSamplesFromPes(pesList) {
  var samples = [];
  for (var i = 0; i < pesList.length; i++) {
    var pes = pesList[i];
    var frames = pes.adtsFrames || parseAdtsFrames(pes.data);
    if (!frames.length) continue;
    for (var j = 0; j < frames.length; j++) {
      var frame = frames[j];
      var payload = pes.data.subarray(frame.payloadOffset, frame.offset + frame.length);
      samples.push({
        config: frame,
        data: payload,
        dts: hlsFiniteTimestamp(pes.normalizedDts) ? pes.normalizedDts : (pes.dts === null ? pes.pts : pes.dts),
        duration: 1024,
        keyframe: true,
        pts: hlsFiniteTimestamp(pes.normalizedPts) ? pes.normalizedPts : pes.pts,
        size: payload.length
      });
    }
  }
  return samples;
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

function demuxMpegTs(data, previousProgram) {
  var bytes = toUint8Array(data);
  var previousStreams = previousProgram && previousProgram.streams || {};
  var seededStreams = {};
  for (var previousPid in previousStreams) {
    if (!Object.prototype.hasOwnProperty.call(previousStreams, previousPid)) continue;
    var previousStream = previousStreams[previousPid];
    if (!previousStream || (previousStream.type !== 'video' && previousStream.type !== 'audio')) continue;
    seededStreams[previousPid] = {
      pid: Number(previousStream.pid),
      streamType: Number(previousStream.streamType),
      type: previousStream.type
    };
  }
  var state = {
    pmtPid: previousProgram && Number.isInteger(previousProgram.pmtPid) ? previousProgram.pmtPid : -1,
    streams: seededStreams,
    pesByPid: {},
    tracks: {},
    packetCount: 0,
    invalidSyncCount: 0,
    patCount: 0,
    pmtCount: 0,
    programMapSeeded: countKeys(seededStreams) > 0
  };
  for (var offset = 0; offset + 188 <= bytes.length; offset += 188) {
    if (bytes[offset] !== 0x47) {
      state.invalidSyncCount++;
      continue;
    }
    state.packetCount++;
    parseTsPacket(bytes, offset, state);
  }
  for (var pid in state.pesByPid) flushPes(pid, state);
  var tracks = [];
  for (var trackPid in state.tracks) tracks.push(state.tracks[trackPid]);
  tracks.sort(function (a, b) { return a.pid - b.pid; });
  return {
    packetCount: state.packetCount,
    invalidSyncCount: state.invalidSyncCount,
    pmtPid: state.pmtPid,
    streams: state.streams,
    patCount: state.patCount,
    pmtCount: state.pmtCount,
    programMapReused: state.programMapSeeded && state.pmtCount === 0,
    tracks: tracks
  };
}

function parseTsPacket(bytes, offset, state) {
  var payloadUnitStart = !!(bytes[offset + 1] & 0x40);
  var pid = ((bytes[offset + 1] & 0x1f) << 8) | bytes[offset + 2];
  var adaptationFieldControl = (bytes[offset + 3] >> 4) & 0x03;
  var payloadOffset = offset + 4;
  if (adaptationFieldControl === 0 || adaptationFieldControl === 2) return;
  if (adaptationFieldControl === 3) payloadOffset += 1 + (bytes[payloadOffset] || 0);
  if (payloadOffset >= offset + 188) return;
  if (pid === 0) {
    parsePat(bytes, payloadOffset, offset + 188, payloadUnitStart, state);
    return;
  }
  if (pid === state.pmtPid) {
    parsePmt(bytes, payloadOffset, offset + 188, payloadUnitStart, state);
    return;
  }
  if (!state.streams[pid]) return;
  if (payloadUnitStart) flushPes(pid, state);
  var payload = bytes.subarray(payloadOffset, offset + 188);
  if (!state.pesByPid[pid]) state.pesByPid[pid] = [];
  state.pesByPid[pid].push(payload);
}

function parsePat(bytes, start, end, payloadUnitStart, state) {
  if (payloadUnitStart) start += (bytes[start] || 0) + 1;
  if (start + 12 > end || bytes[start] !== 0x00) return;
  state.patCount++;
  var sectionLength = ((bytes[start + 1] & 0x0f) << 8) | bytes[start + 2];
  var sectionEnd = Math.min(end, start + 3 + sectionLength - 4);
  for (var pos = start + 8; pos + 4 <= sectionEnd; pos += 4) {
    var programNumber = (bytes[pos] << 8) | bytes[pos + 1];
    if (programNumber) state.pmtPid = ((bytes[pos + 2] & 0x1f) << 8) | bytes[pos + 3];
  }
}

function parsePmt(bytes, start, end, payloadUnitStart, state) {
  if (payloadUnitStart) start += (bytes[start] || 0) + 1;
  if (start + 12 > end || bytes[start] !== 0x02) return;
  state.pmtCount++;
  var sectionLength = ((bytes[start + 1] & 0x0f) << 8) | bytes[start + 2];
  var sectionEnd = Math.min(end, start + 3 + sectionLength - 4);
  var programInfoLength = ((bytes[start + 10] & 0x0f) << 8) | bytes[start + 11];
  for (var pos = start + 12 + programInfoLength; pos + 5 <= sectionEnd;) {
    var streamType = bytes[pos];
    var pid = ((bytes[pos + 1] & 0x1f) << 8) | bytes[pos + 2];
    var esInfoLength = ((bytes[pos + 3] & 0x0f) << 8) | bytes[pos + 4];
    if (streamType === 0x1b) state.streams[pid] = { pid: pid, streamType: streamType, type: 'video' };
    else if (streamType === 0x0f) state.streams[pid] = { pid: pid, streamType: streamType, type: 'audio' };
    pos += 5 + esInfoLength;
  }
}

function flushPes(pid, state) {
  var chunks = state.pesByPid[pid];
  if (!chunks || !chunks.length) return;
  delete state.pesByPid[pid];
  var stream = state.streams[pid];
  if (!stream) return;
  var data = concatUint8Arrays(chunks);
  var pes = parsePes(data);
  if (!pes) return;
  var track = state.tracks[pid];
  if (!track) {
    track = state.tracks[pid] = {
      pid: Number(pid),
      streamType: stream.streamType,
      type: stream.type,
      pes: [],
      nalTypes: [],
      adtsFrames: 0
    };
  }
  if (stream.type === 'video') {
    pes.nalTypes = h264NalTypes(pes.data);
    mergeUniqueInPlace(track.nalTypes, pes.nalTypes);
  } else if (stream.type === 'audio') {
    pes.adtsFrames = parseAdtsFrames(pes.data);
    track.adtsFrames += pes.adtsFrames.length;
  }
  track.pes.push(pes);
}

function parsePes(data) {
  if (data.length < 9 || data[0] !== 0 || data[1] !== 0 || data[2] !== 1) return null;
  var flags = data[7] || 0;
  var headerLength = data[8] || 0;
  var payloadOffset = 9 + headerLength;
  var pts = null;
  var dts = null;
  if ((flags & 0x80) && data.length >= 14) pts = parsePts(data, 9);
  if ((flags & 0x40) && data.length >= 19) dts = parsePts(data, 14);
  return {
    streamId: data[3],
    pts: pts,
    dts: dts === null ? pts : dts,
    data: data.subarray(payloadOffset),
    dataLength: Math.max(0, data.length - payloadOffset)
  };
}

function parsePts(data, offset) {
  return (((data[offset] & 0x0e) * 536870912)
    + (data[offset + 1] * 4194304)
    + ((data[offset + 2] & 0xfe) * 16384)
    + (data[offset + 3] * 128)
    + ((data[offset + 4] & 0xfe) / 2)) / 90000;
}

function h264NalTypes(data) {
  var types = [];
  var units = h264NalUnits(data);
  for (var i = 0; i < units.length; i++) types.push(units[i].type);
  return types;
}

function h264NalUnits(data) {
  var units = [];
  var starts = h264StartCodes(data);
  for (var i = 0; i < starts.length; i++) {
    var start = starts[i].offset + starts[i].length;
    var end = i + 1 < starts.length ? starts[i + 1].offset : data.length;
    while (end > start && data[end - 1] === 0) end--;
    if (start < end) {
      units.push({
        data: data.subarray(start, end),
        type: data[start] & 0x1f
      });
    }
  }
  return units;
}

function h264StartCodes(data) {
  var starts = [];
  for (var i = 0; i + 3 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push({ offset: i, length: 3 });
      i += 2;
    } else if (i + 4 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      starts.push({ offset: i, length: 4 });
      i += 3;
    }
  }
  return starts;
}

function parseAdtsFrames(data) {
  var frames = [];
  var sampleRates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  for (var i = 0; i + 7 <= data.length;) {
    if (data[i] !== 0xff || (data[i + 1] & 0xf0) !== 0xf0) {
      i++;
      continue;
    }
    var protectionAbsent = data[i + 1] & 1;
    var profile = ((data[i + 2] >> 6) & 0x03) + 1;
    var sampleRateIndex = (data[i + 2] >> 2) & 0x0f;
    var channelConfig = ((data[i + 2] & 1) << 2) | ((data[i + 3] >> 6) & 0x03);
    var frameLength = ((data[i + 3] & 0x03) << 11) | (data[i + 4] << 3) | ((data[i + 5] >> 5) & 0x07);
    if (frameLength < (protectionAbsent ? 7 : 9) || i + frameLength > data.length) break;
    var headerLength = protectionAbsent ? 7 : 9;
    frames.push({
      offset: i,
      length: frameLength,
      headerLength: headerLength,
      payloadOffset: i + headerLength,
      profile: profile,
      sampleRate: sampleRates[sampleRateIndex] || 44100,
      sampleRateIndex: sampleRateIndex,
      channelConfig: channelConfig
    });
    i += frameLength;
  }
  return frames;
}

export {
  FirstPartyTsTransmuxerAdapter,
  createTsTransmuxerAdapter,
  demuxMpegTs,
  hlsFiniteTimestamp,
  normalizeHlsTsDemuxTimestamps,
  normalizeTransmuxOutput,
  prepareHlsTsTransmuxContext,
};
