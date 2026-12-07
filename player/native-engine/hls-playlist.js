import { BUFFER_AHEAD, LIVE_TARGET_LATENCY } from './config.js';
import { getBufferAhead } from './media-source.js';
import { mp4Boxes, mp4DataView } from './mp4.js';
import { hlsInitSegmentKey, isSegmentBusyOrDone, segmentKey } from './segment-identity.js';
import { clonePlain } from './timeline.js';
import { clamp, mergeUnique, resolveUrl } from './utils.js';

function parseHlsPlaylist(text, playlistUrl) {
  var lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  var variants = [];
  var iframeVariants = [];
  var imageVariants = [];
  var audioRenditions = [];
  var subtitleRenditions = [];
  var closedCaptionRenditions = [];
  var sessionData = [];
  var segments = [];
  var pendingParts = [];
  var lastPartRangeEnd = -1;
  var lastPartRangeUri = '';
  var preloadHints = [];
  var renditionReports = [];
  var serverControl = null;
  var partTargetDuration = 0;
  var skippedSegmentCount = 0;
  var contentSteeringUri = '';
  var contentSteeringPathwayId = '';
  var warnings = [];
  var map = null;
  var maps = [];
  var encrypted = false;
  var unsupportedEncryption = false;
  var unsupportedEncryptionReason = '';
  var encryptionMethod = '';
  var keyFormat = '';
  var currentKey = null;
  var discontinuity = false;
  var discontinuityCount = 0;
  var discontinuitySequence = 0;
  var currentDiscontinuitySequence = 0;
  var pendingDiscontinuity = false;
  var pendingGap = false;
  var endList = false;
  var targetDuration = 0;
  var mediaSequence = 0;
  var pendingDuration = 0;
  var imageTiles = null;
  var duration = 0;
  var timeline = 0;
  var nextRange = null;
  var lastRangeEnd = -1;
  var playlistCodecs = '';
  var startInfo = null;
  var dateRanges = [];
  var pendingProgramDateTimeMs = NaN;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    if (line.indexOf('#EXT-X-MEDIA-SEQUENCE') === 0) {
      mediaSequence = parseInt(line.split(':')[1] || '0', 10) || 0;
      if (!segments.length && targetDuration > 0) timeline = (mediaSequence + skippedSegmentCount) * targetDuration;
    } else if (line.indexOf('#EXT-X-STREAM-INF') === 0) {
      var attrs = hlsAttrs(line);
      var uri = nextHlsUri(lines, i + 1);
      if (uri) {
        var res = String(attrs.RESOLUTION || '').match(/(\d+)x(\d+)/);
        var codecs = unquote(attrs.CODECS || '');
        variants.push({
          id: String(variants.length),
          url: resolveUrl(uri, playlistUrl),
          bandwidth: parseInt(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0,
          width: res ? parseInt(res[1], 10) : 0,
          height: res ? parseInt(res[2], 10) : 0,
          codecs: codecs,
        audioGroup: unquote(attrs.AUDIO || ''),
        subtitleGroup: unquote(attrs.SUBTITLES || ''),
        closedCaptions: unquote(attrs['CLOSED-CAPTIONS'] || ''),
        pathwayId: unquote(attrs['PATHWAY-ID'] || ''),
        active: false
        });
        if (codecs) playlistCodecs = codecs;
      }
    } else if (line.indexOf('#EXT-X-I-FRAME-STREAM-INF') === 0) {
      var iframeAttrs = hlsAttrs(line);
      var iframeUri = unquote(iframeAttrs.URI || '');
      if (iframeUri) {
        var iframeRes = String(iframeAttrs.RESOLUTION || '').match(/(\d+)x(\d+)/);
        var iframeCodecs = unquote(iframeAttrs.CODECS || '');
        iframeVariants.push({
          id: 'iframe-' + iframeVariants.length,
          url: resolveUrl(iframeUri, playlistUrl),
          bandwidth: parseInt(iframeAttrs.BANDWIDTH || iframeAttrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0,
          width: iframeRes ? parseInt(iframeRes[1], 10) : 0,
          height: iframeRes ? parseInt(iframeRes[2], 10) : 0,
          codecs: iframeCodecs,
          pathwayId: unquote(iframeAttrs['PATHWAY-ID'] || ''),
          iframeOnly: true
        });
        if (iframeCodecs && !playlistCodecs) playlistCodecs = iframeCodecs;
      }
    } else if (line.indexOf('#EXT-X-IMAGE-STREAM-INF') === 0) {
      var imageAttrs = hlsAttrs(line);
      var imageUri = unquote(imageAttrs.URI || '');
      if (imageUri) {
        var imageRes = String(imageAttrs.RESOLUTION || '').match(/(\d+)x(\d+)/);
        var imageCodecs = unquote(imageAttrs.CODECS || '');
        imageVariants.push({
          id: 'image-' + imageVariants.length,
          url: resolveUrl(imageUri, playlistUrl),
          bandwidth: parseInt(imageAttrs.BANDWIDTH || imageAttrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0,
          width: imageRes ? parseInt(imageRes[1], 10) : 0,
          height: imageRes ? parseInt(imageRes[2], 10) : 0,
          codecs: imageCodecs,
          pathwayId: unquote(imageAttrs['PATHWAY-ID'] || ''),
          imageOnly: true
        });
      }
    } else if (line.indexOf('#EXT-X-MEDIA') === 0) {
      var mediaAttrs = hlsAttrs(line);
      var type = String(mediaAttrs.TYPE || '').toUpperCase();
      var mediaUri = unquote(mediaAttrs.URI || '');
      var mediaItem = {
        id: unquote(mediaAttrs['GROUP-ID'] || '') + ':' + unquote(mediaAttrs.NAME || String(audioRenditions.length + subtitleRenditions.length)),
        groupId: unquote(mediaAttrs['GROUP-ID'] || ''),
        name: unquote(mediaAttrs.NAME || ''),
        label: unquote(mediaAttrs.NAME || ''),
        language: unquote(mediaAttrs.LANGUAGE || ''),
        url: mediaUri ? resolveUrl(mediaUri, playlistUrl) : '',
        codecs: unquote(mediaAttrs.CODECS || ''),
        defaultTrack: String(mediaAttrs.DEFAULT || '').toUpperCase() === 'YES',
        autoselect: String(mediaAttrs.AUTOSELECT || '').toUpperCase() === 'YES',
        active: false
      };
      mediaItem.pathwayId = unquote(mediaAttrs['PATHWAY-ID'] || '');
      if (type === 'AUDIO' && mediaItem.url) audioRenditions.push(mediaItem);
      if (type === 'SUBTITLES' && mediaItem.url) {
        mediaItem.mimeType = /ttml|xml/i.test(mediaItem.url) ? 'application/ttml+xml' : 'text/vtt';
        subtitleRenditions.push(mediaItem);
      }
      if (type === 'CLOSED-CAPTIONS') {
        mediaItem.id = mediaItem.groupId + ':' + unquote(mediaAttrs['INSTREAM-ID'] || mediaAttrs.NAME || String(closedCaptionRenditions.length));
        mediaItem.url = '';
        mediaItem.mimeType = 'application/cea-608';
        mediaItem.source = 'native-hls-cea';
        mediaItem.embedded = true;
        mediaItem.instreamId = unquote(mediaAttrs['INSTREAM-ID'] || '');
        mediaItem.supported = false;
        mediaItem.renderSupported = false;
        closedCaptionRenditions.push(mediaItem);
      }
    } else if (line.indexOf('#EXT-X-SESSION-DATA') === 0) {
      var sessionAttrs = hlsAttrs(line);
      var sessionUri = unquote(sessionAttrs.URI || '');
      sessionData.push({
        dataId: unquote(sessionAttrs['DATA-ID'] || ''),
        value: unquote(sessionAttrs.VALUE || ''),
        uri: sessionUri ? resolveUrl(sessionUri, playlistUrl) : '',
        language: unquote(sessionAttrs.LANGUAGE || ''),
        raw: clonePlain(sessionAttrs)
      });
    } else if (line.indexOf('#EXT-X-MAP') === 0) {
      var mapAttrs = hlsAttrs(line);
      map = {
        url: resolveUrl(unquote(mapAttrs.URI || ''), playlistUrl),
        range: hlsByteRange(unquote(mapAttrs.BYTERANGE || ''), -1)
      };
      if (currentKey) {
        map.key = currentKey;
        if (currentKey.method === 'AES-128' && !currentKey.iv) {
          unsupportedEncryption = true;
          unsupportedEncryptionReason = 'hls-map-iv-required';
        }
      }
      maps.push(map);
    } else if (line.indexOf('#EXT-X-KEY') === 0) {
      var keyAttrs = hlsAttrs(line);
      var method = String(keyAttrs.METHOD || '').toUpperCase();
      encryptionMethod = method;
      if (method === 'NONE') {
        currentKey = null;
      } else if (method === 'AES-128') {
        var keyFormat = unquote(keyAttrs.KEYFORMAT || 'identity');
        keyFormat = keyFormat || 'identity';
        var keyUri = unquote(keyAttrs.URI || '');
        var iv = unquote(keyAttrs.IV || '');
        encrypted = true;
        if (keyFormat && keyFormat !== 'identity') {
          unsupportedEncryption = true;
          unsupportedEncryptionReason = 'hls-keyformat-unsupported';
        } else if (!keyUri) {
          unsupportedEncryption = true;
          unsupportedEncryptionReason = 'hls-key-uri-missing';
        } else {
          currentKey = {
            method: 'AES-128',
            uri: resolveUrl(keyUri, playlistUrl),
            iv: iv ? hlsIvBytes(iv) : null
          };
          if (iv && !currentKey.iv) {
            unsupportedEncryption = true;
            unsupportedEncryptionReason = 'hls-iv-invalid';
          }
        }
      } else {
        keyFormat = unquote(keyAttrs.KEYFORMAT || 'identity') || 'identity';
        encrypted = true;
        unsupportedEncryption = true;
        unsupportedEncryptionReason = method === 'SAMPLE-AES' ? 'hls-sample-aes-unsupported' : 'hls-encrypted-unsupported';
      }
    } else if (line.indexOf('#EXT-X-START') === 0) {
      var startAttrs = hlsAttrs(line);
      var offset = parseFloat(unquote(startAttrs['TIME-OFFSET'] || ''));
      if (isFinite(offset)) {
        startInfo = {
          timeOffset: offset,
          precise: String(unquote(startAttrs.PRECISE || '')).toUpperCase() === 'YES'
        };
      }
    } else if (line.indexOf('#EXT-X-SERVER-CONTROL') === 0) {
      var serverAttrs = hlsAttrs(line);
      serverControl = {
        canSkipUntil: parseFloat(unquote(serverAttrs['CAN-SKIP-UNTIL'] || '')),
        canSkipDateRanges: String(unquote(serverAttrs['CAN-SKIP-DATERANGES'] || '')).toUpperCase() === 'YES',
        holdBack: parseFloat(unquote(serverAttrs['HOLD-BACK'] || '')),
        partHoldBack: parseFloat(unquote(serverAttrs['PART-HOLD-BACK'] || '')),
        canBlockReload: String(unquote(serverAttrs['CAN-BLOCK-RELOAD'] || '')).toUpperCase() === 'YES'
      };
    } else if (line.indexOf('#EXT-X-PART-INF') === 0) {
      var partInfAttrs = hlsAttrs(line);
      partTargetDuration = parseFloat(unquote(partInfAttrs['PART-TARGET'] || '')) || 0;
    } else if (line.indexOf('#EXT-X-PART') === 0) {
      var partAttrs = hlsAttrs(line);
      var partUri = unquote(partAttrs.URI || '');
      if (partUri) {
        var resolvedPartUri = resolveUrl(partUri, playlistUrl);
        var partRangeBase = resolvedPartUri === lastPartRangeUri ? lastPartRangeEnd : -1;
        var partRange = hlsByteRange(unquote(partAttrs.BYTERANGE || ''), partRangeBase);
        pendingParts.push({
          url: resolvedPartUri,
          duration: parseFloat(unquote(partAttrs.DURATION || '')) || 0,
          independent: String(unquote(partAttrs.INDEPENDENT || '')).toUpperCase() === 'YES',
          gap: String(unquote(partAttrs.GAP || '')).toUpperCase() === 'YES',
          range: partRange,
          _hlsInitSegment: map
        });
        lastPartRangeEnd = partRange ? partRange.end : -1;
        lastPartRangeUri = partRange ? resolvedPartUri : '';
      }
    } else if (line.indexOf('#EXT-X-PRELOAD-HINT') === 0) {
      var hintAttrs = hlsAttrs(line);
      var hintUri = unquote(hintAttrs.URI || '');
      preloadHints.push({
        type: unquote(hintAttrs.TYPE || ''),
        url: hintUri ? resolveUrl(hintUri, playlistUrl) : '',
        byteRangeStart: parseInt(unquote(hintAttrs['BYTERANGE-START'] || ''), 10),
        byteRangeLength: parseInt(unquote(hintAttrs['BYTERANGE-LENGTH'] || ''), 10),
        _hlsInitSegment: map
      });
    } else if (line.indexOf('#EXT-X-RENDITION-REPORT') === 0) {
      var reportAttrs = hlsAttrs(line);
      var reportUri = unquote(reportAttrs.URI || '');
      renditionReports.push({
        url: reportUri ? resolveUrl(reportUri, playlistUrl) : '',
        lastMsn: parseInt(unquote(reportAttrs['LAST-MSN'] || ''), 10),
        lastPart: parseInt(unquote(reportAttrs['LAST-PART'] || ''), 10)
      });
    } else if (line.indexOf('#EXT-X-SKIP') === 0) {
      var skipAttrs = hlsAttrs(line);
      var skipped = parseInt(unquote(skipAttrs['SKIPPED-SEGMENTS'] || '0'), 10) || 0;
      skippedSegmentCount += skipped;
      if (!segments.length && skipped > 0 && targetDuration > 0) timeline += skipped * targetDuration;
      if (skipped > 0) warnings = mergeUnique(warnings, ['hls-delta-update-skipped-segments']);
    } else if (line.indexOf('#EXT-X-CONTENT-STEERING') === 0) {
      var steeringAttrs = hlsAttrs(line);
      var steeringUri = unquote(steeringAttrs['SERVER-URI'] || '');
      contentSteeringUri = steeringUri ? resolveUrl(steeringUri, playlistUrl) : '';
      contentSteeringPathwayId = unquote(steeringAttrs['PATHWAY-ID'] || '');
    } else if (line.indexOf('#EXT-X-DATERANGE') === 0) {
      var dateRange = hlsDateRange(line);
      if (dateRange) dateRanges.push(dateRange);
    } else if (line.indexOf('#EXT-X-IMAGES-ONLY') === 0) {
      imageTiles = imageTiles || {};
    } else if (line.indexOf('#EXT-X-TILES') === 0) {
      imageTiles = hlsTiles(line);
    } else if (line.indexOf('#EXT-X-PROGRAM-DATE-TIME') === 0) {
      pendingProgramDateTimeMs = Date.parse(line.slice(line.indexOf(':') + 1).trim());
    } else if (line.indexOf('#EXT-X-DISCONTINUITY-SEQUENCE') === 0) {
      discontinuitySequence = parseInt(line.split(':')[1] || '0', 10) || 0;
      currentDiscontinuitySequence = discontinuitySequence;
    } else if (line.indexOf('#EXT-X-DISCONTINUITY') === 0) {
      discontinuity = true;
      discontinuityCount++;
      currentDiscontinuitySequence++;
      pendingDiscontinuity = true;
    } else if (line === '#EXT-X-GAP') {
      pendingGap = true;
    } else if (line.indexOf('#EXT-X-TARGETDURATION') === 0) {
      targetDuration = parseFloat(line.split(':')[1] || '0') || 0;
      if (!segments.length && targetDuration > 0) timeline = (mediaSequence + skippedSegmentCount) * targetDuration;
    } else if (line.indexOf('#EXT-X-MEDIA-SEQUENCE') === 0) {
      mediaSequence = parseInt(line.split(':')[1] || '0', 10) || 0;
      if (!segments.length && targetDuration > 0) timeline = (mediaSequence + skippedSegmentCount) * targetDuration;
    } else if (line.indexOf('#EXT-X-ENDLIST') === 0) {
      endList = true;
    } else if (line.indexOf('#EXTINF') === 0) {
      pendingDuration = parseFloat((line.split(':')[1] || '').split(',')[0]) || 0;
    } else if (line.indexOf('#EXT-X-BYTERANGE') === 0) {
      nextRange = hlsByteRange(line.split(':')[1] || '', lastRangeEnd);
    } else if (line.charAt(0) !== '#') {
      var range = nextRange;
      if (range) lastRangeEnd = range.end;
      var segment = {
        start: timeline,
        end: timeline + pendingDuration,
        duration: pendingDuration,
        mediaSequence: mediaSequence + skippedSegmentCount + segments.length,
        discontinuity: pendingDiscontinuity,
        discontinuitySequence: currentDiscontinuitySequence,
        gap: pendingGap,
        url: resolveUrl(line, playlistUrl),
        range: range,
        _hlsPartialOnly: false,
        _hlsPlaylistUrl: playlistUrl,
        _hlsInitSegment: map
      };
      if (imageTiles) segment.tiles = imageTiles;
      if (pendingParts.length) {
        segment.parts = normalizeHlsParts(pendingParts, segment);
        pendingParts = [];
        lastPartRangeEnd = -1;
        lastPartRangeUri = '';
      }
      if (currentKey) segment.key = currentKey;
      if (isFinite(pendingProgramDateTimeMs)) segment.programDateTimeMs = pendingProgramDateTimeMs;
      segments.push(segment);
      if (isFinite(pendingProgramDateTimeMs)) pendingProgramDateTimeMs += pendingDuration * 1000;
      timeline += pendingDuration;
      duration = timeline;
      pendingDuration = 0;
      nextRange = null;
      pendingDiscontinuity = false;
      pendingGap = false;
    }
  }
  // The live edge of an LL-HLS Playlist normally contains Partial Segments
  // whose Parent Segment does not have an EXTINF/URI yet. Represent that
  // in-progress parent explicitly so its parts participate in scheduling.
  if (pendingParts.length) {
    var partialDuration = pendingParts.reduce(function (sum, part) {
      return sum + (part.duration || 0);
    }, 0);
    var partialParent = {
      start: timeline,
      end: timeline + partialDuration,
      duration: partialDuration,
      mediaSequence: mediaSequence + skippedSegmentCount + segments.length,
      discontinuity: pendingDiscontinuity,
      discontinuitySequence: currentDiscontinuitySequence,
      gap: false,
      url: '',
      range: null,
      _hlsPartialOnly: true,
      _hlsPlaylistUrl: playlistUrl,
      _hlsInitSegment: map
    };
    if (currentKey) partialParent.key = currentKey;
    if (isFinite(pendingProgramDateTimeMs)) partialParent.programDateTimeMs = pendingProgramDateTimeMs;
    partialParent.parts = normalizeHlsParts(pendingParts, partialParent);
    segments.push(partialParent);
    timeline += partialDuration;
    duration = timeline;
    pendingParts = [];
  }
  return {
    variants: variants,
    iframeVariants: iframeVariants,
    imageVariants: imageVariants,
    audioRenditions: audioRenditions,
    subtitleRenditions: subtitleRenditions,
    closedCaptionRenditions: closedCaptionRenditions,
    sessionData: sessionData,
    segments: segments,
    preloadHints: preloadHints,
    renditionReports: renditionReports,
    serverControl: serverControl,
    partTargetDuration: partTargetDuration,
    partialSegmentCount: segments.reduce(function (count, segment) { return count + ((segment.parts && segment.parts.length) || 0); }, 0),
    partialSegmentGapCount: segments.reduce(function (count, segment) {
      return count + ((segment.parts || []).filter(function (part) { return part.gap; }).length);
    }, 0),
    skippedSegmentCount: skippedSegmentCount,
    lowLatencyPlaylist: !!(partTargetDuration || preloadHints.length || segments.some(function (segment) { return !!(segment.parts && segment.parts.length); })),
    imagesOnly: !!imageTiles,
    contentSteeringUri: contentSteeringUri,
    contentSteeringPathwayId: contentSteeringPathwayId,
    warnings: warnings,
    map: segments.length && segments[0]._hlsInitSegment ? segments[0]._hlsInitSegment : map,
    maps: maps,
    encrypted: encrypted,
    unsupportedEncryption: unsupportedEncryption,
    unsupportedEncryptionReason: unsupportedEncryptionReason,
    encryptionMethod: encryptionMethod,
    keyFormat: keyFormat,
    discontinuity: discontinuity,
    discontinuitySequence: discontinuitySequence,
    discontinuityCount: discontinuityCount,
    endList: endList,
    targetDuration: targetDuration,
    mediaSequence: mediaSequence,
    duration: duration,
    start: startInfo,
    dateRanges: dateRanges,
    codecs: playlistCodecs
  };
}

function nextHlsUri(lines, start) {
  for (var i = start; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    return line.charAt(0) === '#' ? '' : line;
  }
  return '';
}

function hlsAttrs(line) {
  var text = line.slice(line.indexOf(':') + 1);
  var attrs = {};
  var re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  var m;
  while ((m = re.exec(text)) !== null) attrs[m[1]] = m[2];
  return attrs;
}

function hlsDateRange(line) {
  var attrs = hlsAttrs(line);
  var id = unquote(attrs.ID || '');
  var startDate = unquote(attrs['START-DATE'] || '');
  var startMs = Date.parse(startDate);
  if (!id || !isFinite(startMs)) return null;
  var endDate = unquote(attrs['END-DATE'] || '');
  var endMs = Date.parse(endDate);
  var duration = parseFloat(unquote(attrs.DURATION || ''));
  var plannedDuration = parseFloat(unquote(attrs['PLANNED-DURATION'] || ''));
  var custom = {};
  for (var key in attrs) {
    if (!attrs.hasOwnProperty(key)) continue;
    if (/^(ID|CLASS|START-DATE|END-DATE|DURATION|PLANNED-DURATION|END-ON-NEXT)$/i.test(key)) continue;
    custom[key] = unquote(attrs[key]);
  }
  return {
    id: id,
    class: unquote(attrs.CLASS || ''),
    startDate: startDate,
    endDate: endDate,
    startDateMs: startMs,
    endDateMs: isFinite(endMs) ? endMs : NaN,
    duration: isFinite(duration) ? duration : 0,
    plannedDuration: isFinite(plannedDuration) ? plannedDuration : 0,
    endOnNext: String(unquote(attrs['END-ON-NEXT'] || '')).toUpperCase() === 'YES',
    customAttributes: custom,
    startTime: 0,
    endTime: 0
  };
}

function hlsTiles(line) {
  var attrs = hlsAttrs(line);
  var resolution = String(unquote(attrs.RESOLUTION || '')).match(/(\d+)x(\d+)/);
  var layout = String(unquote(attrs.LAYOUT || '')).match(/(\d+)x(\d+)/);
  var duration = parseFloat(unquote(attrs.DURATION || ''));
  return {
    width: resolution ? parseInt(resolution[1], 10) : 0,
    height: resolution ? parseInt(resolution[2], 10) : 0,
    columns: layout ? parseInt(layout[1], 10) : 0,
    rows: layout ? parseInt(layout[2], 10) : 0,
    duration: isFinite(duration) ? duration : 0
  };
}

function hlsByteRange(value, lastEnd) {
  var m = String(value || '').match(/^(\d+)(?:@(\d+))?$/);
  if (!m) return null;
  var length = parseInt(m[1], 10);
  var start = m[2] ? parseInt(m[2], 10) : lastEnd + 1;
  return { start: start, end: start + length - 1 };
}

function hlsIvBytes(value) {
  var hex = String(value || '').replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  var out = new Uint8Array(16);
  for (var i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function hlsDefaultIv(mediaSequence) {
  var out = new Uint8Array(16);
  var seq = Math.max(0, mediaSequence || 0);
  out[12] = (seq >>> 24) & 255;
  out[13] = (seq >>> 16) & 255;
  out[14] = (seq >>> 8) & 255;
  out[15] = seq & 255;
  return out;
}

function unquote(value) {
  return String(value || '').replace(/^"|"$/g, '');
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

function detectHlsMediaContainer(data, seg) {
  if (hlsMpegTsBytes(data)) return 'mpegts';
  if (hlsFmp4Bytes(data)) return 'fmp4';
  return hlsSegmentContainerHint(seg);
}

function bindHlsGenerationContainer(provider, seg, container) {
  if (!seg || !container) return container;
  seg._hlsContainer = container;
  var parent = seg._parentSegment || seg;
  if (parent) parent._hlsContainer = parent._hlsContainer || container;
  var generationKey = seg._hlsTimestampGenerationKey || parent && parent._hlsTimestampGenerationKey || '';
  var generation = provider && provider.hlsTimestampGenerationByKey && generationKey
    ? provider.hlsTimestampGenerationByKey[generationKey]
    : null;
  if (generation && generation.container && generation.container !== container) {
    provider.hlsContainerMismatchCount = (provider.hlsContainerMismatchCount || 0) + 1;
    var mismatch = new Error('hls-container-generation-mismatch');
    mismatch.code = 'HLS_CONTAINER_GENERATION_MISMATCH';
    throw mismatch;
  }
  if (generation && !generation.container) generation.container = container;
  if (provider) provider.hlsContainerDetectionCount = (provider.hlsContainerDetectionCount || 0) + 1;
  return container;
}

function hlsRegionsForDateRanges(dateRanges, segments) {
  var regions = [];
  var origin = hlsProgramDateOrigin(segments || []);
  for (var i = 0; i < (dateRanges || []).length; i++) {
    var item = dateRanges[i];
    var start = origin ? origin.time + ((item.startDateMs - origin.ms) / 1000) : ((segments && segments[0] && segments[0].start) || 0);
    var end = isFinite(item.endDateMs) && origin
      ? origin.time + ((item.endDateMs - origin.ms) / 1000)
      : start + (item.duration || item.plannedDuration || 0);
    regions.push({
      id: item.id,
      schemeIdUri: 'urn:ietf:rfc:8216:ext-x-daterange',
      value: item.class || '',
      startTime: start,
      endTime: end,
      eventElement: item.startDate || '',
      customAttributes: item.customAttributes || {},
      source: 'hls-daterange'
    });
  }
  return regions;
}

function hlsChapterSessionData(sessionData) {
  var refs = [];
  for (var i = 0; i < (sessionData || []).length; i++) {
    var item = sessionData[i] || {};
    if (String(item.dataId || '').toLowerCase() !== 'com.apple.hls.chapters') continue;
    refs.push(item);
  }
  return refs;
}

function parseHlsChapterRegions(text, ref) {
  var parsed = JSON.parse(String(text || '[]'));
  var chapters = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.chapters) ? parsed.chapters : []);
  var regions = [];
  for (var i = 0; i < chapters.length; i++) {
    var chapter = chapters[i] || {};
    var start = Number(chapter.startTime != null ? chapter.startTime : (chapter.start != null ? chapter.start : chapter.time));
    var end = Number(chapter.endTime != null ? chapter.endTime : chapter.end);
    var chapterDuration = Number(chapter.duration);
    if (!isFinite(start)) continue;
    if (!isFinite(end)) end = isFinite(chapterDuration) ? start + chapterDuration : start;
    regions.push({
      id: String(chapter.id || chapter.title || ('chapter-' + i)),
      schemeIdUri: 'com.apple.hls.chapters',
      value: chapter.title || chapter.name || '',
      startTime: start,
      endTime: end,
      eventElement: chapter.title || chapter.name || '',
      customAttributes: {
        language: (ref && ref.language) || chapter.language || '',
        uri: (ref && ref.uri) || '',
        image: chapter.image || chapter.uri || ''
      },
      source: 'hls-session-data'
    });
  }
  return regions;
}

function hlsProgramDateOrigin(segments) {
  for (var i = 0; i < segments.length; i++) {
    if (isFinite(segments[i].programDateTimeMs)) return { ms: segments[i].programDateTimeMs, time: segments[i].start || 0 };
  }
  return null;
}

function manifestStartTimeFor(startInfo, range, duration) {
  if (!startInfo || !range) return null;
  var offset = Number(startInfo.timeOffset);
  if (!isFinite(offset)) return null;
  var start = offset >= 0 ? range.start + offset : range.end + offset;
  if (!isFinite(start) && isFinite(duration)) start = offset >= 0 ? offset : duration + offset;
  if (!isFinite(start)) return null;
  return clamp(start, range.start || 0, range.end || Math.max(0, duration || 0));
}

function hlsInitialPlaybackTime(provider) {
  if (!provider) return null;
  var target = null;
  if (provider.live && provider.liveWindow) {
    target = provider._defaultLiveStartTime();
    provider.startupLiveTarget = target;
  }
  if (provider.engine && provider.engine._pendingLoadStartTime != null) return target;
  if (provider.manifestStartTime == null || !isFinite(provider.manifestStartTime)) return target;
  // EXT-X-START is useful for VOD and may request an even fresher live
  // position, but it must never rewind a live startup behind the provider's
  // latency-aware safe edge.
  target = isFinite(target)
    ? Math.max(target, provider.manifestStartTime)
    : provider.manifestStartTime;
  if (provider.live) provider.startupLiveTarget = target;
  return target;
}

function shiftHlsPlaylistTimeline(parsed, offset) {
  if (!parsed || !parsed.segments || !isFinite(offset) || Math.abs(offset) < 0.000001) return 0;
  for (var i = 0; i < parsed.segments.length; i++) {
    var segment = parsed.segments[i];
    segment.start += offset;
    segment.end += offset;
    var parts = segment.parts || [];
    for (var p = 0; p < parts.length; p++) {
      parts[p].start += offset;
      parts[p].end += offset;
    }
  }
  if (isFinite(parsed.duration)) parsed.duration += offset;
  parsed._hlsTimelineOffset = (Number(parsed._hlsTimelineOffset) || 0) + offset;
  return offset;
}

/**
 * Keep a reloaded Media Playlist on the existing presentation timeline.
 * EXT-X-MEDIA-SEQUENCE identifies segments; it is not a media timestamp,
 * and EXT-X-TARGETDURATION is only a ceiling. Deriving time as MSN * TD
 * moves overlapping segments whenever actual EXTINF values differ from TD.
 */
function alignHlsPlaylistTimeline(parsed, previousSegments, referenceSegments) {
  if (!parsed || parsed.endList || !parsed.segments || !parsed.segments.length) return 0;
  previousSegments = previousSegments || [];
  referenceSegments = referenceSegments || [];
  var oldBySequence = {};
  for (var i = 0; i < previousSegments.length; i++) {
    var oldSegment = previousSegments[i];
    if (!oldSegment || oldSegment.mediaSequence == null) continue;
    oldBySequence[String(oldSegment.mediaSequence) + ':' + (oldSegment.discontinuitySequence || 0)] = oldSegment;
  }
  for (var j = 0; j < parsed.segments.length; j++) {
    var freshSegment = parsed.segments[j];
    var overlap = oldBySequence[String(freshSegment.mediaSequence) + ':' + (freshSegment.discontinuitySequence || 0)];
    if (overlap && isFinite(overlap.start) && isFinite(freshSegment.start)) {
      return shiftHlsPlaylistTimeline(parsed, overlap.start - freshSegment.start);
    }
  }

  // If a stalled client missed the whole prior window, wall-clock metadata
  // provides the strongest continuity signal available.
  var previousOrigin = hlsProgramDateOrigin(previousSegments);
  var freshOrigin = hlsProgramDateOrigin(parsed.segments);
  if (previousOrigin && freshOrigin) {
    var wallClockTime = previousOrigin.time + (freshOrigin.ms - previousOrigin.ms) / 1000;
    return shiftHlsPlaylistTimeline(parsed, wallClockTime - freshOrigin.time);
  }

  // Audio and video Renditions may have unrelated Media Sequence Numbers.
  // Without PROGRAM-DATE-TIME, align their concurrently loaded live edges by
  // relative playlist position instead of comparing their sequence values.
  if (!previousSegments.length && referenceSegments.length) {
    var referenceTail = referenceSegments[referenceSegments.length - 1];
    var freshTail = parsed.segments[parsed.segments.length - 1];
    if (isFinite(referenceTail.end) && isFinite(freshTail.end)) {
      return shiftHlsPlaylistTimeline(parsed, referenceTail.end - freshTail.end);
    }
  }

  // Normal reloads overlap. This fallback covers a window that advanced
  // completely between requests and has no wall-clock tags.
  if (previousSegments.length) {
    var previousTail = previousSegments[previousSegments.length - 1];
    var firstFresh = parsed.segments[0];
    if (isFinite(previousTail.end) && isFinite(firstFresh.start)) {
      var missingSegments = Math.max(0, Number(firstFresh.mediaSequence) - Number(previousTail.mediaSequence) - 1);
      var missingDuration = missingSegments * (Number(parsed.targetDuration) || 0);
      return shiftHlsPlaylistTimeline(parsed, previousTail.end + missingDuration - firstFresh.start);
    }
  }
  return 0;
}

function normalizeHlsParts(parts, segment) {
  var out = [];
  var t = segment.start || 0;
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    var duration = part.duration || 0;
    part.start = t;
    part.end = t + duration;
    part.mediaSequence = segment.mediaSequence;
    part.partIndex = i;
    part.discontinuity = !!(segment.discontinuity && i === 0);
    part.discontinuitySequence = segment.discontinuitySequence || 0;
    part.key = segment.key || null;
    part._hlsInitSegment = part._hlsInitSegment || segment._hlsInitSegment || null;
    part._hlsPart = true;
    part._parentSegment = segment;
    if (!part.range && segment.range) part.range = null;
    out.push(part);
    t += duration;
  }
  return out;
}

function hlsHintRange(hint) {
  if (!hint) return null;
  var length = isFinite(hint.byteRangeLength) ? hint.byteRangeLength : NaN;
  var start = isFinite(hint.byteRangeStart) ? hint.byteRangeStart : NaN;
  return isFinite(start) && isFinite(length) && length > 0
    ? { start: start, end: start + length - 1 }
    : null;
}

function hlsHintKey(url, range) {
  return String(url || '') + (range ? ':' + range.start + '-' + range.end : '');
}

function reconcileHlsPreloadHints(provider, track, parsed) {
  if (!track || !track._preloadHintSegments) return;
  var hintsByKey = track._preloadHintSegments;
  var retained = {};
  var segments = parsed && parsed.segments ? parsed.segments : [];
  for (var i = 0; i < segments.length; i++) {
    var parts = segments[i].parts || [];
    for (var p = 0; p < parts.length; p++) {
      var official = parts[p];
      var officialKey = hlsHintKey(official.url, official.range);
      retained[officialKey] = true;
      var hinted = hintsByKey[officialKey];
      if (!hinted) continue;
      hinted.start = official.start;
      hinted.end = official.end;
      hinted.duration = official.duration;
      hinted.mediaSequence = official.mediaSequence;
      hinted.partIndex = official.partIndex;
      hinted.discontinuity = official.discontinuity;
      hinted.discontinuitySequence = official.discontinuitySequence;
      hinted.independent = official.independent;
      hinted.gap = official.gap;
      hinted.key = official.key;
      hinted.range = official.range;
      hinted._hlsInitSegment = official._hlsInitSegment || segments[i]._hlsInitSegment || hinted._hlsInitSegment;
      hinted._hlsTimestampGenerationKey = official._hlsTimestampGenerationKey || hinted._hlsTimestampGenerationKey;
      hinted._parentSegment = segments[i];
      hinted._hlsPart = true;
      hinted._hlsPreloadHint = false;
      hinted._hlsPreloadHintStale = false;
      if (hinted.state === 'failed' || hinted.state === 'expired') {
        hinted.state = 'pending';
        hinted.appended = false;
      }
      parts[p] = hinted;
      delete hintsByKey[officialKey];
      if (provider) provider.preloadHintReuseCount++;
    }
  }
  var nextHints = parsed && parsed.preloadHints ? parsed.preloadHints : [];
  for (var h = 0; h < nextHints.length; h++) {
    retained[hlsHintKey(nextHints[h].url, hlsHintRange(nextHints[h]))] = true;
  }
  for (var key in hintsByKey) {
    if (!hintsByKey.hasOwnProperty(key) || retained[key]) continue;
    hintsByKey[key]._hlsPreloadHintStale = true;
    if (hintsByKey[key].state !== 'fetching' && hintsByKey[key].state !== 'appending') {
      hintsByKey[key].state = 'expired';
      delete hintsByKey[key]._data;
    }
    delete hintsByKey[key];
    if (provider) provider.preloadHintDiscardCount++;
  }
}

function hlsDeliveryCursor(track) {
  if (!track || !track.segments || !track.segments.length) return null;
  var tail = track.segments[track.segments.length - 1];
  if (tail.mediaSequence == null) return null;
  var cursor = {
    msn: tail.mediaSequence,
    part: -1,
    partial: false,
    discontinuitySequence: tail.discontinuitySequence || 0,
    programDateTimeMs: isFinite(tail.programDateTimeMs)
      ? tail.programDateTimeMs + Math.max(0, tail.duration || 0) * 1000
      : null
  };
  if (tail._hlsPartialOnly) {
    cursor.part = Math.max(-1, ((tail.parts && tail.parts.length) || 0) - 1);
    cursor.partial = true;
  }
  return cursor;
}

function hlsTrackSignature(track) {
  if (!track) return '';
  var initSegment = track.initSegment || track.map || null;
  var initKey = hlsInitSegmentKey(initSegment);
  var segments = track.segments || [];
  var values = [initKey, String(track.endList === true), String(track.isTsPlaylist === true)];
  for (var i = 0; i < segments.length; i++) {
    values.push(segmentKey(segments[i]) + ':gap=' + (segments[i].gap ? '1' : '0'));
  }
  return values.join('|');
}

function hlsTrackRefreshOutcome(kind, applied, stale, advanced, changed) {
  return {
    kind: kind,
    applied: !!applied,
    stale: !!stale,
    advanced: !!advanced,
    changed: !!changed,
    failed: false,
    error: null
  };
}

function failedHlsTrackRefreshOutcome(kind, err) {
  return {
    kind: kind,
    applied: false,
    stale: false,
    advanced: false,
    changed: false,
    failed: true,
    error: err
  };
}

function hlsPlaylistFetchOutcome(kind, text) {
  return {
    kind: kind,
    text: text,
    failed: false,
    error: null
  };
}

function settleHlsPlaylistFetch(fetchPromise, kind, timeoutMs) {
  return new Promise(function (resolve) {
    var settled = false;
    var timer = setTimeout(function () {
      finish(failedHlsTrackRefreshOutcome(kind, new Error('hls-' + kind + '-playlist-refresh-timeout')));
    }, timeoutMs);
    function finish(outcome) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    }
    fetchPromise.then(function (text) {
      finish(hlsPlaylistFetchOutcome(kind, text));
    }, function (err) {
      finish(failedHlsTrackRefreshOutcome(kind, err));
    });
  });
}

function settleHlsPlaylistApplication(kind, apply) {
  try {
    return Promise.resolve(apply()).then(function (outcome) {
      return outcome || hlsTrackRefreshOutcome(kind, false, false, false, false);
    }, function (err) {
      return failedHlsTrackRefreshOutcome(kind, err);
    });
  } catch (err) {
    return Promise.resolve(failedHlsTrackRefreshOutcome(kind, err));
  }
}

function cloneHlsRefreshValue(value, sources, copies) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  var existingIndex = sources.indexOf(value);
  if (existingIndex !== -1) return copies[existingIndex];
  var copy = Array.isArray(value) ? [] : {};
  sources.push(value);
  copies.push(copy);
  for (var key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      copy[key] = cloneHlsRefreshValue(value[key], sources, copies);
    }
  }
  return copy;
}

function createHlsPlaylistRefreshDraft(provider, selectedVariant, selectedAudio) {
  var draft = Object.create(Object.getPrototypeOf(provider) || Object.prototype);
  for (var key in provider) {
    if (Object.prototype.hasOwnProperty.call(provider, key)) draft[key] = provider[key];
  }
  var videoSources = [];
  var videoCopies = [];
  draft.segments = cloneHlsRefreshValue(provider.segments || [], videoSources, videoCopies);
  draft._preloadHintSegments = cloneHlsRefreshValue(provider._preloadHintSegments || {}, videoSources, videoCopies);
  draft.playlistCursorByUrl = clonePlain(provider.playlistCursorByUrl || {});
  draft.playlistResetCandidateByUrl = clonePlain(provider.playlistResetCandidateByUrl || {});
  draft.playlistEpochByUrl = clonePlain(provider.playlistEpochByUrl || {});
  draft.hlsTimestampGenerationByKey = clonePlain(provider.hlsTimestampGenerationByKey || {});
  draft.manifestCompatibilityWarnings = (provider.manifestCompatibilityWarnings || []).slice();
  draft.activeVariant = selectedVariant;
  var audioDraft = null;
  if (selectedAudio) {
    audioDraft = {};
    for (var audioKey in selectedAudio) {
      if (Object.prototype.hasOwnProperty.call(selectedAudio, audioKey)) audioDraft[audioKey] = selectedAudio[audioKey];
    }
    var audioSources = [];
    var audioCopies = [];
    audioDraft.segments = cloneHlsRefreshValue(selectedAudio.segments || [], audioSources, audioCopies);
    audioDraft._preloadHintSegments = cloneHlsRefreshValue(selectedAudio._preloadHintSegments || {}, audioSources, audioCopies);
    draft.activeAudio = audioDraft;
    draft.audioSegments = audioDraft.segments;
    draft.audioInitSegment = audioDraft.initSegment || null;
  }
  draft._stagedTimelineRegions = [];
  draft._addTimelineRegions = function (regions) {
    if (regions && regions.length) this._stagedTimelineRegions = this._stagedTimelineRegions.concat(regions);
  };
  // Presentation changes affect the engine, MediaSource duration, and live
  // refresh timers. A draft computes the values without publishing any of
  // those side effects before both required tracks have been validated.
  draft._syncPresentationState = function () {
    var separateAudioPendingEnd = !!(this.activeAudio && this.audioEndList === false);
    this.live = !this.videoEndList || separateAudioPendingEnd;
    var duration = Math.max(
      this.videoDuration || 0,
      this.activeAudio && this.activeAudio.duration ? this.activeAudio.duration : 0
    );
    if (isFinite(duration) && duration > 0) this.duration = duration;
  };
  // Transmuxer setup can load code and mutate provider-owned adapters. The
  // live commit replays the already-validated manifests and performs that
  // work only after the transaction has been accepted.
  draft._ensureTsTransmuxer = function () { return Promise.resolve(); };
  return {
    provider: draft,
    variant: selectedVariant,
    audio: audioDraft
  };
}

function hlsCursorAdvanced(previous, current) {
  return compareHlsCursors(current, previous) > 0;
}

function hlsEpochTrackWindowsCompatible(videoTrack, audioTrack) {
  var videoSegments = videoTrack && videoTrack.segments ? videoTrack.segments : [];
  var audioSegments = audioTrack && audioTrack.segments ? audioTrack.segments : [];
  if (!videoSegments.length || !audioSegments.length) return false;
  var videoTail = videoSegments[videoSegments.length - 1];
  var audioTail = audioSegments[audioSegments.length - 1];
  if (!isFinite(videoTail.end) || !isFinite(audioTail.end)) return false;
  var tolerance = Math.max(
    0.5,
    (videoTrack && videoTrack.targetDuration) || 0,
    (audioTrack && audioTrack.targetDuration) || 0
  ) * 2;
  return Math.abs(videoTail.end - audioTail.end) <= tolerance;
}

function compareHlsCursors(current, previous) {
  if (!previous) return current ? 1 : 0;
  if (!current) return -1;
  if (current.msn !== previous.msn) return current.msn > previous.msn ? 1 : -1;
  if (previous.partial && !current.partial) return 1;
  if (!previous.partial && current.partial) return -1;
  if (current.part === previous.part) return 0;
  return current.part > previous.part ? 1 : -1;
}

function copyHlsPlaylistCursor(cursor) {
  if (!cursor) return null;
  return {
    msn: cursor.msn,
    part: cursor.part,
    partial: cursor.partial,
    discontinuitySequence: cursor.discontinuitySequence || 0,
    programDateTimeMs: isFinite(cursor.programDateTimeMs) ? cursor.programDateTimeMs : null
  };
}

function acceptHlsPlaylistCursor(provider, url, parsed, kind) {
  if (!provider) return true;
  provider.playlistCursorByUrl = provider.playlistCursorByUrl || {};
  provider.playlistResetCandidateByUrl = provider.playlistResetCandidateByUrl || {};
  provider.playlistEpochByUrl = provider.playlistEpochByUrl || {};
  var key = String(url || '');
  var incoming = hlsDeliveryCursor(parsed);
  var previous = provider.playlistCursorByUrl[key];
  if (previous && incoming && compareHlsCursors(incoming, previous) < 0) {
    var previousPdt = previous.programDateTimeMs;
    var incomingPdt = incoming.programDateTimeMs;
    var newerProgramDate = previousPdt != null && incomingPdt != null
      && isFinite(previousPdt) && isFinite(incomingPdt) && incomingPdt > previousPdt + 250;
    var newerDiscontinuity = (incoming.discontinuitySequence || 0) > (previous.discontinuitySequence || 0);
    var dramaticDrop = previous.msn - incoming.msn >= Math.max(3, (parsed.segments && parsed.segments.length) || 0);
    var confirmedAdvancingReset = false;
    var candidate = provider.playlistResetCandidateByUrl[key];
    if (!newerProgramDate && !newerDiscontinuity && provider.live && !parsed.endList && dramaticDrop) {
      if (candidate && compareHlsCursors(incoming, candidate.cursor) > 0) {
        confirmedAdvancingReset = true;
      } else if (!candidate || compareHlsCursors(incoming, candidate.cursor) < 0) {
        provider.playlistResetCandidateByUrl[key] = { cursor: copyHlsPlaylistCursor(incoming) };
      }
    }
    if (!newerProgramDate && !newerDiscontinuity && !confirmedAdvancingReset) return false;
    delete provider.playlistResetCandidateByUrl[key];
    var previousEpoch = provider.playlistEpochByUrl[key];
    parsed._hlsEpochReset = true;
    parsed._hlsPlaylistEpoch = previousEpoch && previousEpoch.id ? previousEpoch.id + 1 : 1;
    provider.playlistEpochResetCount = (provider.playlistEpochResetCount || 0) + 1;
    provider.lastPlaylistEpochResetTrack = kind || '';
  } else {
    delete provider.playlistResetCandidateByUrl[key];
  }
  if (incoming && (!previous || compareHlsCursors(incoming, previous) >= 0)) {
    provider.playlistCursorByUrl[key] = copyHlsPlaylistCursor(incoming);
  } else if (parsed._hlsEpochReset && incoming) {
    provider.playlistCursorByUrl[key] = copyHlsPlaylistCursor(incoming);
  }
  return true;
}

function clearHlsPreloadHintEpochState(provider) {
  if (!provider) return;
  var hints = provider._preloadHintSegments || {};
  for (var key in hints) {
    if (!Object.prototype.hasOwnProperty.call(hints, key)) continue;
    hints[key]._hlsPreloadHintStale = true;
    hints[key].state = 'expired';
    delete hints[key]._data;
    provider.preloadHintDiscardCount = (provider.preloadHintDiscardCount || 0) + 1;
  }
  provider._preloadHintSegments = {};
}

function hlsSegmentInitSegment(provider, track, seg) {
  var parent = seg && (seg._parentSegment || seg);
  if (seg && seg._hlsInitSegment) return seg._hlsInitSegment;
  if (parent && parent._hlsInitSegment) return parent._hlsInitSegment;
  var isAudio = track && track !== provider && track.kind === 'audio';
  return isAudio
    ? (track.initSegment || provider.audioInitSegment || null)
    : (provider.initSegment || null);
}

function hlsTimestampGenerationKey(kind, url, segment) {
  return (kind || 'video')
    + ':' + String(url || segment && segment._hlsPlaylistUrl || '')
    + ':epoch=' + (segment && segment._hlsPlaylistEpoch || 0)
    + ':disc=' + (segment && segment.discontinuitySequence || 0)
    + ':map=' + hlsInitSegmentKey(segment && segment._hlsInitSegment);
}

function assignHlsTimestampGenerations(provider, url, parsed, kind) {
  if (!provider || !parsed || !parsed.segments) return;
  provider.hlsTimestampGenerationByKey = provider.hlsTimestampGenerationByKey || {};
  var previousKey = '';
  var previousSequence = null;
  for (var i = 0; i < parsed.segments.length; i++) {
    var segment = parsed.segments[i];
    if (!segment._hlsInitSegment) segment._hlsInitSegment = parsed.map || null;
    var key = hlsTimestampGenerationKey(kind, url, segment);
    var generation = provider.hlsTimestampGenerationByKey[key];
    var isDiscontinuity = !!segment.discontinuity
      || previousSequence != null && previousSequence !== (segment.discontinuitySequence || 0);
    if (!generation) {
      generation = {
        key: key,
        kind: kind || 'video',
        playlistUrl: String(url || ''),
        playlistEpoch: segment._hlsPlaylistEpoch || 0,
        discontinuitySequence: segment.discontinuitySequence || 0,
        initKey: hlsInitSegmentKey(segment._hlsInitSegment),
        boundaryStart: segment.start,
        previousKey: previousKey,
        discontinuity: isDiscontinuity,
        containerHint: hlsSegmentContainerHint(segment),
        container: '',
        mediaTimestampOffset: null,
        mediaTimestampResolved: false
      };
      provider.hlsTimestampGenerationByKey[key] = generation;
    } else if (isDiscontinuity) {
      generation.discontinuity = true;
    }
    segment._hlsTimestampGenerationKey = key;
    var parts = segment.parts || [];
    for (var p = 0; p < parts.length; p++) {
      parts[p]._hlsInitSegment = parts[p]._hlsInitSegment || segment._hlsInitSegment || null;
      parts[p]._hlsTimestampGenerationKey = key;
    }
    previousKey = key;
    previousSequence = segment.discontinuitySequence || 0;
  }
  var hints = parsed.preloadHints || [];
  var tail = parsed.segments.length ? parsed.segments[parsed.segments.length - 1] : null;
  for (var h = 0; h < hints.length; h++) {
    hints[h]._hlsInitSegment = hints[h]._hlsInitSegment || tail && tail._hlsInitSegment || parsed.map || null;
    hints[h]._hlsTimestampGenerationKey = tail ? tail._hlsTimestampGenerationKey : '';
  }
}

function pruneHlsTimestampGenerations(provider) {
  if (!provider || !provider.hlsTimestampGenerationByKey) return 0;
  var retained = {};
  function collectTrack(track) {
    var segments = track && track.segments ? track.segments : [];
    for (var i = 0; i < segments.length; i++) {
      var segmentKey = segments[i]._hlsTimestampGenerationKey || '';
      if (segmentKey) retained[segmentKey] = true;
      var parts = segments[i].parts || [];
      for (var p = 0; p < parts.length; p++) {
        if (parts[p]._hlsTimestampGenerationKey) retained[parts[p]._hlsTimestampGenerationKey] = true;
      }
    }
    var hints = track && track._preloadHintSegments ? track._preloadHintSegments : {};
    for (var hintKey in hints) {
      if (Object.prototype.hasOwnProperty.call(hints, hintKey) && hints[hintKey]._hlsTimestampGenerationKey) {
        retained[hints[hintKey]._hlsTimestampGenerationKey] = true;
      }
    }
  }
  collectTrack(provider);
  collectTrack(provider.activeAudio);
  for (var a = 0; provider.audioRenditions && a < provider.audioRenditions.length; a++) collectTrack(provider.audioRenditions[a]);
  var removedKeys = [];
  for (var key in provider.hlsTimestampGenerationByKey) {
    if (!Object.prototype.hasOwnProperty.call(provider.hlsTimestampGenerationByKey, key) || retained[key]) continue;
    removedKeys.push(key);
    delete provider.hlsTimestampGenerationByKey[key];
  }
  function pruneGenerationCache(cache) {
    if (!cache || !removedKeys.length) return;
    for (var cacheKey in cache) {
      if (!Object.prototype.hasOwnProperty.call(cache, cacheKey)) continue;
      for (var r = 0; r < removedKeys.length; r++) {
        if (cacheKey.indexOf(':generation=' + removedKeys[r]) !== -1) {
          delete cache[cacheKey];
          break;
        }
      }
    }
  }
  pruneGenerationCache(provider.hlsInitTimescaleByKey);
  pruneGenerationCache(provider.hlsInitTrackInfoByKey);
  if (provider.hlsTsTimelineByGeneration) {
    for (var timelineIndex = 0; timelineIndex < removedKeys.length; timelineIndex++) {
      delete provider.hlsTsTimelineByGeneration[removedKeys[timelineIndex]];
      if (provider.hlsTsProgramByGeneration) {
        delete provider.hlsTsProgramByGeneration[removedKeys[timelineIndex]];
      }
    }
  }
  provider.hlsTimestampGenerationPruneCount = (provider.hlsTimestampGenerationPruneCount || 0) + removedKeys.length;
  return removedKeys.length;
}

function applyHlsPlaylistEpoch(provider, url, parsed, previousSegments, kind) {
  if (!provider || !parsed || !parsed.segments || !parsed.segments.length) return;
  provider.playlistEpochByUrl = provider.playlistEpochByUrl || {};
  var key = String(url || '');
  var epoch = provider.playlistEpochByUrl[key];
  var oldSegments = previousSegments || [];
  var oldTail = oldSegments.length ? oldSegments[oldSegments.length - 1] : null;
  if (parsed._hlsEpochReset) {
    var oldOrigin = hlsProgramDateOrigin(oldSegments);
    var newOrigin = hlsProgramDateOrigin(parsed.segments);
    var first = parsed.segments[0];
    var timelineStart = oldTail && isFinite(oldTail.end) ? oldTail.end : first.start;
    if (oldOrigin && newOrigin) {
      timelineStart = oldOrigin.time + (newOrigin.ms - oldOrigin.ms) / 1000;
    }
    var timelineOffset = timelineStart - first.start;
    if (!isFinite(timelineOffset)) timelineOffset = 0;
    var incomingDiscontinuity = first.discontinuitySequence || parsed.discontinuitySequence || 0;
    var priorDiscontinuity = oldTail ? oldTail.discontinuitySequence || 0 : incomingDiscontinuity - 1;
    var discontinuityOffset = Math.max(0, priorDiscontinuity + 1 - incomingDiscontinuity);
    epoch = {
      id: parsed._hlsPlaylistEpoch || 1,
      timelineOffset: timelineOffset,
      discontinuityOffset: discontinuityOffset,
      mediaTimestampOffset: null,
      mediaTimestampResolved: false,
      kind: kind || ''
    };
    provider.playlistEpochByUrl[key] = epoch;
    provider.lastPlaylistEpochResetOffset = timelineOffset;
  } else if (!epoch && oldTail && oldTail._hlsPlaylistEpoch && isFinite(oldTail._hlsEpochManifestOffset)) {
    var firstSegment = parsed.segments[0];
    epoch = {
      id: oldTail._hlsPlaylistEpoch,
      timelineOffset: oldTail._hlsEpochManifestOffset,
      discontinuityOffset: Math.max(0, (oldTail.discontinuitySequence || 0) - (firstSegment.discontinuitySequence || 0)),
      mediaTimestampOffset: null,
      mediaTimestampResolved: false,
      kind: kind || ''
    };
    provider.playlistEpochByUrl[key] = epoch;
  }
  if (!epoch) return;
  parsed._hlsPlaylistEpoch = epoch.id || 0;
  var offset = Number(epoch.timelineOffset) || 0;
  var discontinuityOffset = Number(epoch.discontinuityOffset) || 0;
  for (var i = 0; i < parsed.segments.length; i++) {
    var segment = parsed.segments[i];
    segment.start += offset;
    segment.end += offset;
    segment.discontinuitySequence = (segment.discontinuitySequence || 0) + discontinuityOffset;
    segment._hlsPlaylistEpoch = epoch.id || 0;
    segment._hlsEpochManifestOffset = offset;
    segment._hlsEpochTimestampOffset = epoch.mediaTimestampResolved ? epoch.mediaTimestampOffset : NaN;
    if (parsed._hlsEpochReset && i === 0) segment.discontinuity = true;
    var parts = segment.parts || [];
    for (var p = 0; p < parts.length; p++) {
      parts[p].start += offset;
      parts[p].end += offset;
      parts[p].discontinuitySequence = (parts[p].discontinuitySequence || 0) + discontinuityOffset;
      parts[p]._hlsPlaylistEpoch = epoch.id || 0;
      parts[p]._hlsPlaylistUrl = segment._hlsPlaylistUrl || parts[p]._hlsPlaylistUrl || '';
      parts[p]._hlsEpochManifestOffset = offset;
      parts[p]._hlsEpochTimestampOffset = epoch.mediaTimestampResolved ? epoch.mediaTimestampOffset : NaN;
    }
  }
  parsed.duration += offset;
  parsed.discontinuitySequence = (parsed.discontinuitySequence || 0) + discontinuityOffset;
  if (parsed._hlsEpochReset) parsed.discontinuityCount = (parsed.discontinuityCount || 0) + 1;
}

function hlsBlockingReloadUrl(url, track) {
  if (!url || !track || !track.serverControl || !track.serverControl.canBlockReload) return url;
  var cursor = hlsDeliveryCursor(track);
  if (!cursor) return url;
  var msn = cursor.partial ? cursor.msn : cursor.msn + 1;
  var part = cursor.partial
    ? cursor.part + 1
    : (track.lowLatencyPlaylist && track.partTargetDuration > 0 ? 0 : null);
  try {
    var requestUrl = new URL(url, window.location.href);
    requestUrl.searchParams.set('_HLS_msn', String(msn));
    if (part != null) requestUrl.searchParams.set('_HLS_part', String(part));
    else requestUrl.searchParams.delete('_HLS_part');
    return requestUrl.href;
  } catch (e) {
    return url;
  }
}

function hlsPlayableSegments(provider, track, segments) {
  if (!segments || !segments.length) return segments || [];
  var withoutDeclaredGaps = segments.filter(function (segment) { return !segment.gap; });
  if (!provider || !provider.live || !track || track.isTsPlaylist || provider.isTsPlaylist && (track === provider || track.kind === 'video')) {
    return withoutDeclaredGaps;
  }
  var lowLatency = track.lowLatencyPlaylist || provider.lowLatencyPlaylist;
  if (!lowLatency) return withoutDeclaredGaps;
  var out = [];
  var isVideo = track === provider || track.kind === 'video';
  // Before MSE has metadata, assigning the live startup time may not update
  // HTMLMediaElement.currentTime yet. Use the scheduler's pending startup or
  // seek target so LL parts are selected instead of prematurely fetching the
  // full parent segment.
  var schedulerTime = provider._schedulerTime ? provider._schedulerTime() : NaN;
  var ct = isFinite(schedulerTime)
    ? schedulerTime
    : (provider.video && isFinite(provider.video.currentTime) ? provider.video.currentTime : 0);
  var liveEnd = provider.liveWindow ? provider.liveWindow.end : 0;
  var targetLatency = provider._targetLiveLatency ? provider._targetLiveLatency() : LIVE_TARGET_LATENCY;
  var nearLiveEdge = liveEnd && liveEnd - ct <= Math.max(targetLatency + 2, provider._bufferAheadGoal ? provider._bufferAheadGoal() : BUFFER_AHEAD);
  for (var i = 0; i < withoutDeclaredGaps.length; i++) {
    var seg = withoutDeclaredGaps[i];
    var parts = seg.parts || [];
    var usableParts = lowLatency && parts.length && nearLiveEdge
      ? playableHlsParts(parts, isVideo)
      : [];
    if (usableParts.length && !seg.appended && seg.state !== 'appended') {
      var unavailablePart = parts.some(function (part) { return part.gap || part.state === 'failed'; });
      if (!unavailablePart || seg._hlsPartialOnly) {
        for (var p = 0; p < usableParts.length; p++) out.push(usableParts[p]);
        continue;
      }
    }
    // An in-progress Parent Segment has no resource of its own to fetch.
    // Wait for another playlist update when none of its published parts can
    // be decoded; never issue a request for its intentionally empty URL.
    if (seg._hlsPartialOnly) continue;
    out.push(seg);
  }
  appendHlsPreloadHint(provider, track, out);
  return out;
}

function hlsIndependentPartStart(segments, time) {
  if (!segments || !segments.length || !isFinite(time)) return time;
  var selected = -1;
  for (var i = 0; i < segments.length; i++) {
    var part = segments[i];
    if (!part || !part._hlsPart) continue;
    if (part.start <= time + 0.05 && (!part._parentSegment || time <= part._parentSegment.end + 0.1)) {
      selected = i;
      continue;
    }
    if (part.start > time + 0.05) break;
  }
  if (selected < 0) return time;
  var parent = segments[selected]._parentSegment;
  for (var j = selected; j >= 0; j--) {
    var candidate = segments[j];
    if (!candidate || !candidate._hlsPart) continue;
    if (parent && candidate._parentSegment !== parent) break;
    if (candidate.independent) return Math.min(time, candidate.start);
  }
  return time;
}

function hlsNextPlayableStart(segments, time) {
  if (!segments || !segments.length || !isFinite(time)) return time;
  for (var i = 0; i < segments.length; i++) {
    var segment = segments[i];
    if (!segment || segment.gap || segment.state === 'expired' || segment.end <= time - 0.05) continue;
    return segment.start > time + 0.05 ? segment.start : time;
  }
  return time;
}

function playableHlsParts(parts, requireIndependent) {
  var out = [];
  var decodable = !requireIndependent;
  for (var i = 0; i < (parts || []).length; i++) {
    var part = parts[i];
    if (part.gap || part.state === 'failed') {
      decodable = !requireIndependent;
      continue;
    }
    if (part.independent) decodable = true;
    if (decodable) out.push(part);
  }
  return out;
}

function appendHlsPreloadHint(provider, track, out) {
  if (!provider || !track || !provider.live) return;
  var isVideo = track === provider || track.kind === 'video';
  var source = isVideo ? provider : track;
  if (!source.lowLatencyPlaylist || source.isTsPlaylist || (isVideo && provider.isTsPlaylist)) return;
  if (getBufferAhead(provider.video) >= Math.min(1, provider._startupBufferGoal ? provider._startupBufferGoal() : 1)) return;
  var hints = source.preloadHints || [];
  for (var i = 0; i < hints.length; i++) {
    var hint = hints[i];
    if (String(hint.type || '').toUpperCase() !== 'PART' || !hint.url) continue;
    var range = hlsHintRange(hint);
    source._preloadHintSegments = source._preloadHintSegments || {};
    var key = hlsHintKey(hint.url, range);
    var seg = source._preloadHintSegments[key];
    if (!seg) {
      var sourceSegments = source.segments || [];
      var tail = sourceSegments.length ? sourceSegments[sourceSegments.length - 1] : null;
      var liveEnd = tail ? tail.end : (provider.liveWindow ? provider.liveWindow.end : 0);
      var duration = source.partTargetDuration || provider.partTargetDuration || 0.25;
      var cursor = hlsDeliveryCursor(source);
      var mediaSequence = cursor
        ? (cursor.partial ? cursor.msn : cursor.msn + 1)
        : (source.mediaSequence || 0) + sourceSegments.length;
      var partIndex = cursor && cursor.partial ? cursor.part + 1 : 0;
      seg = source._preloadHintSegments[key] = {
        start: liveEnd,
        end: liveEnd + duration,
        duration: duration,
        mediaSequence: mediaSequence,
        partIndex: partIndex,
        discontinuitySequence: source.discontinuitySequence || provider.discontinuitySequence || 0,
        url: hint.url,
        range: range,
        _hlsPlaylistUrl: source.playlistUrl || provider.mediaPlaylistUrl || '',
        _hlsInitSegment: hint._hlsInitSegment || tail && tail._hlsInitSegment || source.initSegment || provider.initSegment || null,
        _hlsTimestampGenerationKey: hint._hlsTimestampGenerationKey || tail && tail._hlsTimestampGenerationKey || '',
        _hlsPreloadHint: true,
        _hlsPart: true
      };
    }
    if (!seg._hlsPreloadHintStale && !isSegmentBusyOrDone(seg) && seg.state !== 'failed' && seg.state !== 'expired') out.push(seg);
    break;
  }
}

function chooseIFrameTrack(provider, trackId) {
  var tracks = [];
  if (provider && provider.iframeVariants) tracks = tracks.concat(provider.iframeVariants);
  if (provider && provider.imageVariants) tracks = tracks.concat(provider.imageVariants);
  if (!tracks.length) return null;
  if (trackId) {
    var explicit = tracks.find(function (track) { return track.id === trackId; });
    if (explicit) return explicit;
  }
  var pathwayId = provider.contentSteeringPathwayId || (provider.activeVariant && provider.activeVariant.pathwayId) || '';
  var candidates = pathwayId ? tracks.filter(function (track) { return !track.pathwayId || track.pathwayId === pathwayId; }) : tracks.slice();
  if (!candidates.length) candidates = tracks.slice();
  candidates.sort(function (a, b) {
    var ah = a.height || 0;
    var bh = b.height || 0;
    if (ah !== bh) return bh - ah;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });
  return candidates[0] || null;
}

function nearestIFrameSegment(segments, time) {
  if (!segments || !segments.length) return null;
  var best = null;
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    if (seg.start <= time && (seg.end > time || !best)) best = seg;
    if (seg.start > time) return best || seg;
  }
  return best || segments[segments.length - 1];
}

function filterVariantsForContentSteering(provider, variants) {
  if (!variants || !variants.length || !provider || !provider.contentSteeringPathwayId) return variants || [];
  var steered = variants.filter(function (variant) { return variant.pathwayId === provider.contentSteeringPathwayId; });
  return steered.length ? steered : variants;
}

export {
  acceptHlsPlaylistCursor,
  alignHlsPlaylistTimeline,
  applyHlsPlaylistEpoch,
  assignHlsTimestampGenerations,
  bindHlsGenerationContainer,
  chooseIFrameTrack,
  clearHlsPreloadHintEpochState,
  cloneHlsRefreshValue,
  createHlsPlaylistRefreshDraft,
  detectHlsMediaContainer,
  filterVariantsForContentSteering,
  hasMpegTsSegments,
  hlsBlockingReloadUrl,
  hlsChapterSessionData,
  hlsCursorAdvanced,
  hlsDefaultIv,
  hlsDeliveryCursor,
  hlsEpochTrackWindowsCompatible,
  hlsIndependentPartStart,
  hlsInitialPlaybackTime,
  hlsNextPlayableStart,
  hlsPlayableSegments,
  hlsRegionsForDateRanges,
  hlsSegmentContainerHint,
  hlsSegmentInitSegment,
  hlsTrackRefreshOutcome,
  hlsTrackSignature,
  manifestStartTimeFor,
  nearestIFrameSegment,
  parseHlsChapterRegions,
  parseHlsPlaylist,
  pruneHlsTimestampGenerations,
  reconcileHlsPreloadHints,
  settleHlsPlaylistApplication,
  settleHlsPlaylistFetch,
};
