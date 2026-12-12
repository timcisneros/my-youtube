// Parse HLS playlists and metadata without depending on a playback provider.

import { clonePlain, mergeUnique, resolveUrl } from './media-utils.js';

function hlsInitialTime(mediaSequence, skippedSegments, targetDuration) {
  var time = (mediaSequence + skippedSegments) * targetDuration;
  // Sequence numbers identify media and can be based on Unix time. Keep MSE
  // timestamps within exact microsecond precision and let playlist overlap
  // align subsequent windows on the same presentation timeline.
  return Number.isSafeInteger(Math.round(time * 1000000)) ? time : 0;
}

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
      if (!segments.length && targetDuration > 0) timeline = hlsInitialTime(mediaSequence, skippedSegmentCount, targetDuration);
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
      if (!segments.length && targetDuration > 0) timeline = hlsInitialTime(mediaSequence, skippedSegmentCount, targetDuration);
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

function unquote(value) {
  return String(value || '').replace(/^"|"$/g, '');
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

export { parseHlsChapterRegions, parseHlsPlaylist };
