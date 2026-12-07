import { DYNAMIC_TEMPLATE_SEGMENT_LIMIT } from './config.js';
import { readType } from './mp4.js';
import { segmentKey } from './segment-identity.js';
import { mergeSegmentState } from './segment-state.js';
import { clonePlain } from './timeline.js';
import { clamp, mergeUnique, resolveUrl } from './utils.js';
import {
  isImageMime,
  isRenderableTextMime,
  isSupportedTextMime,
  isTextMime,
} from './variants.js';

function base64ToBytes(value) {
  var clean = String(value || '').replace(/\s+/g, '');
  if (!clean) return null;
  var binary = atob(clean);
  var bytes = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function hexToBase64Url(value) {
  var hex = String(value || '').replace(/-/g, '').replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2) return '';
  var binary = '';
  for (var i = 0; i < hex.length; i += 2) binary += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function normalizeKid(value) {
  return String(value || '').replace(/^0x/i, '').replace(/-/g, '').toLowerCase();
}

function drmKeySystemForScheme(schemeIdUri) {
  var scheme = String(schemeIdUri || '').toLowerCase();
  if (scheme.indexOf('edef8ba9-79d6-4ace-a3c8-27dcd51d21ed') !== -1) return 'com.widevine.alpha';
  if (scheme.indexOf('9a04f079-9840-4286-ab92-e65be0885f95') !== -1) return 'com.microsoft.playready';
  if (scheme.indexOf('e2719d58-a985-b3c9-781a-b030af78d30e') !== -1) return 'org.w3.clearkey';
  if (scheme.indexOf('mp4protection') !== -1) return '';
  return '';
}

function parseContentProtectionList(nodes) {
  var infos = [];
  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];
    var schemeIdUri = node.getAttribute('schemeIdUri') || '';
    var keySystem = drmKeySystemForScheme(schemeIdUri);
    var psshNode = directChild(node, 'pssh');
    var laurlNode = directChild(node, 'Laurl') || directChild(node, 'LA_URL');
    var info = {
      keySystem: keySystem,
      schemeIdUri: schemeIdUri,
      defaultKid: normalizeKid(node.getAttribute('cenc:default_KID') || node.getAttribute('default_KID') || node.getAttribute('defaultKid') || ''),
      pssh: psshNode ? base64ToBytes(psshNode.textContent || '') : null,
      licenseServerUrl: laurlNode ? (laurlNode.getAttribute('licenseUrl') || laurlNode.getAttribute('Lic_URL') || laurlNode.textContent.trim()) : ''
    };
    if (info.keySystem || info.defaultKid || info.pssh) infos.push(info);
  }
  return infos;
}

function mergeDrmInfos(a, b) {
  var out = [];
  (a || []).concat(b || []).forEach(function (info) {
    var key = (info.keySystem || '') + '|' + (info.schemeIdUri || '') + '|' + (info.defaultKid || '');
    for (var i = 0; i < out.length; i++) {
      if (((out[i].keySystem || '') + '|' + (out[i].schemeIdUri || '') + '|' + (out[i].defaultKid || '')) === key) return;
    }
    out.push(info);
  });
  return out;
}

function normalizedClearKeys(clearKeys) {
  var out = {};
  for (var kid in (clearKeys || {})) {
    if (!clearKeys.hasOwnProperty(kid)) continue;
    var normalizedKid = normalizeKid(kid);
    var normalizedKey = normalizeKid(clearKeys[kid]);
    if (normalizedKid && normalizedKey) out[normalizedKid] = normalizedKey;
  }
  return out;
}

function clearKeyJwkSet(clearKeys) {
  var normalized = normalizedClearKeys(clearKeys);
  var keys = [];
  for (var kid in normalized) {
    if (!normalized.hasOwnProperty(kid)) continue;
    keys.push({ kty: 'oct', kid: hexToBase64Url(kid), k: hexToBase64Url(normalized[kid]) });
  }
  return { keys: keys };
}

function chooseDrmInfo(reps, drmConfig) {
  var infos = [];
  (reps || []).forEach(function (rep) { infos = infos.concat(rep && rep.drmInfos ? rep.drmInfos : []); });
  if (!infos.length) return null;
  var servers = (drmConfig && drmConfig.servers) || {};
  var priority = ['org.w3.clearkey', 'com.widevine.alpha', 'com.microsoft.playready'];
  for (var p = 0; p < priority.length; p++) {
    for (var i = 0; i < infos.length; i++) {
      if (infos[i].keySystem !== priority[p]) continue;
      return {
        keySystem: infos[i].keySystem,
        schemeIdUri: infos[i].schemeIdUri || '',
        defaultKid: infos[i].defaultKid || '',
        pssh: infos[i].pssh || null,
        licenseServerUrl: servers[infos[i].keySystem] || infos[i].licenseServerUrl || ''
      };
    }
  }
  return infos[0].keySystem ? infos[0] : { keySystem: '', schemeIdUri: infos[0].schemeIdUri || '', defaultKid: infos[0].defaultKid || '', pssh: infos[0].pssh || null, licenseServerUrl: '' };
}

function parseMPD(text, manifestUrl) {
  var doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('mpd-parse-failed');
  var mpd = doc.documentElement;
  var type = mpd.getAttribute('type') || 'static';
  if (type !== 'static' && type !== 'dynamic') throw new Error('dash-mpd-type-unsupported');
  var warnings = [];
  var profile = mpd.getAttribute('profiles') || '';
  var duration = parseDuration(mpd.getAttribute('mediaPresentationDuration'));
  var minimumUpdatePeriod = parseDuration(mpd.getAttribute('minimumUpdatePeriod'));
  var suggestedPresentationDelay = parseDuration(mpd.getAttribute('suggestedPresentationDelay'));
  var timeShiftBufferDepth = parseDuration(mpd.getAttribute('timeShiftBufferDepth'));
  var availabilityStartTime = Date.parse(mpd.getAttribute('availabilityStartTime') || '');
  var publishTime = Date.parse(mpd.getAttribute('publishTime') || '');
  var periodNodes = directChildren(mpd, 'Period');
  if (type === 'dynamic') {
    if (!mpd.getAttribute('availabilityStartTime')) throw new Error('dash-live-ast-missing');
  }
  var reps = [];
  var textReps = [];
  var imageReps = [];
  var timelineRegions = [];
  var mpdBase = directChildText(mpd, 'BaseURL');
  var mpdTemplate = directChild(mpd, 'SegmentTemplate');
  var mpdList = segmentListChain([], directChild(mpd, 'SegmentList'));
  var mpdSegmentBase = segmentListChain([], directChild(mpd, 'SegmentBase'));
  var periods = periodNodes.length ? periodNodes : [mpd];
  for (var p = 0; p < periods.length; p++) {
    var period = periods[p];
    var periodStart = period.localName === 'Period' ? parseDuration(period.getAttribute('start')) : 0;
    if (!isFinite(periodStart)) periodStart = inferPeriodStart(periods, p);
    var periodDuration = period.localName === 'Period' ? parseDuration(period.getAttribute('duration')) : duration;
    var periodEnd = isFinite(periodDuration) ? periodStart + periodDuration : inferPeriodEnd(periods, p, duration);
    if (!isFinite(periodDuration) && isFinite(periodEnd)) periodDuration = periodEnd - periodStart;
    timelineRegions = timelineRegions.concat(parseDashEventStreams(period, periodStart));
    var periodBase = resolveBaseUrl(mpdBase, directChildText(period, 'BaseURL'), manifestUrl);
    var periodDirectTemplate = directChild(period, 'SegmentTemplate');
    var periodDirectList = directChild(period, 'SegmentList');
    var periodDirectSegmentBase = directChild(period, 'SegmentBase');
    var periodTemplate = periodDirectTemplate || (periodDirectList ? null : mpdTemplate);
    var periodList = segmentListChain(periodDirectTemplate ? [] : mpdList, periodDirectList);
    var periodSegmentBase = segmentListChain(periodDirectTemplate || periodDirectList ? [] : mpdSegmentBase, periodDirectSegmentBase);
    var sets = period.querySelectorAll('AdaptationSet');
    for (var i = 0; i < sets.length; i++) {
    var set = sets[i];
    var setDrmInfos = parseContentProtectionList(directChildren(set, 'ContentProtection'));
    var setMime = set.getAttribute('mimeType') || '';
    var setBase = resolveBaseUrl(periodBase, directChildText(set, 'BaseURL'), manifestUrl);
    var setDirectTemplate = directChild(set, 'SegmentTemplate');
    var setDirectList = directChild(set, 'SegmentList');
    var setDirectSegmentBase = directChild(set, 'SegmentBase');
    var setTemplate = setDirectTemplate || (setDirectList ? null : periodTemplate);
    var setList = segmentListChain(setDirectTemplate ? [] : periodList, setDirectList);
    var setSegmentBase = segmentListChain(setDirectTemplate || setDirectList ? [] : periodSegmentBase, setDirectSegmentBase);
    var setRoles = descriptorValues(set, 'Role');
    var setAccessibility = descriptorValues(set, 'Accessibility');
    var setLabel = directChildText(set, 'Label') || set.getAttribute('label') || '';
    var setChannels = descriptorValues(set, 'AudioChannelConfiguration');
    var repNodes = set.querySelectorAll('Representation');
    for (var j = 0; j < repNodes.length; j++) {
      var r = repNodes[j];
      var repDrmInfos = mergeDrmInfos(setDrmInfos, parseContentProtectionList(directChildren(r, 'ContentProtection')));
      var baseText = resolveBaseUrl(setBase, directChildText(r, 'BaseURL'), manifestUrl);
      var repDirectSegmentBase = directChild(r, 'SegmentBase');
      var repDirectTemplate = directChild(r, 'SegmentTemplate');
      var repDirectList = directChild(r, 'SegmentList');
      var segTemplate = repDirectTemplate || (repDirectList ? null : setTemplate);
      var segList = segmentListChain(repDirectTemplate ? [] : setList, repDirectList);
      var segmentBaseChain = segmentListChain(repDirectTemplate || repDirectList ? [] : setSegmentBase, repDirectSegmentBase);
      var segBase = segmentBaseChain.length ? segmentBaseChain[segmentBaseChain.length - 1] : null;
      var init = segmentBaseChain.length ? inheritedDirectChild(segmentBaseChain, 'Initialization') : null;
      var mimeType = r.getAttribute('mimeType') || setMime;
      var codecs = r.getAttribute('codecs') || '';
      var kind = mimeType.indexOf('audio/') === 0 ? 'audio' : (isTextMime(mimeType) ? 'text' : (isImageMime(mimeType) ? 'image' : 'video'));
      var language = r.getAttribute('lang') || set.getAttribute('lang') || '';
      var label = directChildText(r, 'Label') || r.getAttribute('label') || setLabel || language || '';
      var roles = mergeUnique(setRoles, descriptorValues(r, 'Role'));
      var accessibility = mergeUnique(setAccessibility, descriptorValues(r, 'Accessibility'));
      var channels = (descriptorValues(r, 'AudioChannelConfiguration')[0] || setChannels[0] || '');
      var rep = {
        id: r.getAttribute('id') || String(j),
        kind: kind,
        mimeType: mimeType,
        codecs: codecs,
        bandwidth: parseInt(r.getAttribute('bandwidth') || '0', 10),
        width: parseInt(r.getAttribute('width') || '0', 10),
        height: parseInt(r.getAttribute('height') || '0', 10),
        tilesHorizontal: r.getAttribute('tilesHorizontal') || r.getAttribute('tileColumns') || '',
        tilesVertical: r.getAttribute('tilesVertical') || r.getAttribute('tileRows') || '',
        asr: parseInt(r.getAttribute('audioSamplingRate') || '0', 10),
        language: language,
        label: label,
      roles: roles,
      accessibility: accessibility,
      channels: channels,
        periodIndex: p,
        source: kind === 'text' ? 'native-dash' : '',
        drmInfos: repDrmInfos
      };
      textReps = textReps.concat(parseDashCeaTextTracks(set, r, rep));
      if (kind === 'text') {
        rep.supported = isSupportedTextMime(mimeType);
        rep.renderSupported = isRenderableTextMime(mimeType);
        rep.url = directChildText(r, 'BaseURL')
          ? resolveBaseUrl(setBase, directChildText(r, 'BaseURL'), manifestUrl)
          : (directChildText(set, 'BaseURL') ? setBase : '');
        textReps.push(rep);
        continue;
      }
      if (kind === 'image') {
        rep.source = 'native-dash';
        if (segTemplate) {
          var imageTemplateData = parseSegmentTemplate(segTemplate, rep, baseText, manifestUrl, isFinite(periodDuration) ? periodDuration : duration, type, periodStart, periodEnd, warnings, {
            availabilityStartTime: availabilityStartTime,
            publishTime: publishTime,
            timeShiftBufferDepth: timeShiftBufferDepth,
            minimumUpdatePeriod: minimumUpdatePeriod
          });
          if (imageTemplateData) {
            rep.initUrl = imageTemplateData.initUrl;
            rep.templateSegments = imageTemplateData.segments.map(function (segment) { return annotateImageSegment(segment, rep); });
            imageReps.push(rep);
          }
          continue;
        }
        if (segList) {
          var imageListData = parseSegmentList(segList, rep, baseText, manifestUrl, isFinite(periodDuration) ? periodDuration : duration, periodStart, periodEnd, warnings);
          if (imageListData) {
            rep.initUrl = imageListData.initUrl;
            rep.initRange = imageListData.initRange;
            rep.segments = imageListData.segments.map(function (segment) { return annotateImageSegment(segment, rep); });
            imageReps.push(rep);
          }
          continue;
        }
        if (segBase && init && baseText) {
          rep.baseUrl = resolveUrl(baseText, manifestUrl);
          rep.initRange = parseRange(init.getAttribute('range'));
          rep.indexRange = parseRange(inheritedAttr(segmentBaseChain, 'indexRange'));
          imageReps.push(rep);
        }
        continue;
      }
      if (segBase && init) {
        if (!baseText) continue;
        rep.baseUrl = resolveUrl(baseText, manifestUrl);
        rep.initRange = parseRange(init.getAttribute('range'));
        rep.indexRange = parseRange(inheritedAttr(segmentBaseChain, 'indexRange'));
        rep.generationKey = generationKeyForRep(rep);
        rep.periodGenerations = [periodGenerationForRep(rep)];
        reps.push(rep);
        continue;
      }
      if (segTemplate) {
        var templateData = parseSegmentTemplate(segTemplate, rep, baseText, manifestUrl, isFinite(periodDuration) ? periodDuration : duration, type, periodStart, periodEnd, warnings, {
          availabilityStartTime: availabilityStartTime,
          publishTime: publishTime,
          timeShiftBufferDepth: timeShiftBufferDepth,
          minimumUpdatePeriod: minimumUpdatePeriod
        });
        if (templateData) {
          rep.initUrl = templateData.initUrl;
          rep.templateSegments = templateData.segments;
          rep._dynamicTemplateInfo = templateData.dynamicTemplateInfo;
          annotateSegmentGeneration(rep, rep.templateSegments, rep.initUrl, rep.initRange || null);
          reps.push(rep);
        }
        continue;
      }
      if (segList) {
        var listData = parseSegmentList(segList, rep, baseText, manifestUrl, isFinite(periodDuration) ? periodDuration : duration, periodStart, periodEnd, warnings);
        if (listData) {
          rep.initUrl = listData.initUrl;
          rep.initRange = listData.initRange;
          rep.segments = listData.segments;
          annotateSegmentGeneration(rep, rep.segments, rep.initUrl, rep.initRange || null);
          reps.push(rep);
        }
      }
    }
  }
  }
  if (!reps.length && doc.querySelector('SegmentTemplate')) throw new Error(type === 'dynamic' ? 'dash-live-template-unsupported' : 'dash-template-unsupported');
  if (!reps.length && doc.querySelector('SegmentList')) throw new Error('dash-segmentlist-unsupported');
  reps = mergePeriodRepresentations(reps, warnings);
  var liveWindow = type === 'dynamic' ? liveWindowForReps(reps, timeShiftBufferDepth) : null;
  return {
    type: type,
    duration: duration,
    periodCount: periods.length,
    profile: profile,
    warnings: warnings,
    publishTime: publishTime,
    availabilityStartTime: availabilityStartTime,
    minimumUpdatePeriod: isFinite(minimumUpdatePeriod) ? minimumUpdatePeriod : 5,
    suggestedPresentationDelay: isFinite(suggestedPresentationDelay) ? suggestedPresentationDelay : 0,
    timeShiftBufferDepth: isFinite(timeShiftBufferDepth) ? timeShiftBufferDepth : 0,
    liveWindow: liveWindow,
    timelineRegions: timelineRegions,
    video: reps.filter(function (r) { return r.kind === 'video'; }),
    audio: reps.filter(function (r) { return r.kind === 'audio'; }),
    text: mergeTextRepresentations(textReps),
    images: mergeImageRepresentations(imageReps)
  };
}

function parseSegmentTemplate(node, rep, baseText, manifestUrl, duration, mpdType, periodStart, periodEnd, warnings, liveContext) {
  var initPattern = node.getAttribute('initialization') || '';
  var mediaPattern = node.getAttribute('media') || '';
  if (!mediaPattern || (!initPattern && rep.kind !== 'image')) return null;
  var timescale = parseInt(node.getAttribute('timescale') || '1', 10) || 1;
  var parsedStartNumber = parseInt(node.getAttribute('startNumber') || '1', 10);
  var startNumber = isFinite(parsedStartNumber) && parsedStartNumber >= 0 ? parsedStartNumber : 1;
  var pto = parseInt(node.getAttribute('presentationTimeOffset') || '0', 10) || 0;
  var base = resolveUrl(baseText || '', manifestUrl);
  var timeline = directChild(node, 'SegmentTimeline');
  var segments = timeline
    ? templateTimelineSegments(timeline, mediaPattern, rep, base, timescale, startNumber, pto, periodStart || 0, periodEnd, duration, warnings)
    : (mpdType === 'dynamic'
      ? dynamicTemplateNumberSegments(node, mediaPattern, rep, base, timescale, startNumber, pto, periodStart || 0, periodEnd, liveContext || {}, warnings)
      : templateNumberSegments(node, mediaPattern, rep, base, timescale, startNumber, duration, periodStart || 0, periodEnd));
  if (!segments.length) return null;
  return {
    initUrl: initPattern ? resolveUrl(expandTemplateUrl(initPattern, rep, startNumber, 0), base) : '',
    segments: segments,
    dynamicTemplateInfo: !timeline && mpdType === 'dynamic' ? {
      mediaPattern: mediaPattern,
      base: base,
      timescale: timescale,
      startNumber: startNumber,
      presentationTimeOffset: pto,
      periodStart: periodStart || 0,
      periodEnd: periodEnd,
      segmentDuration: node.getAttribute('duration') || '',
      liveContext: clonePlain(liveContext || {})
    } : null
  };
}

function annotateImageSegment(segment, rep) {
  segment = clonePlain(segment);
  segment.imageOnly = true;
  segment.thumbnailType = 'dash-image';
  segment.tiles = dashImageTiles(rep);
  return segment;
}

function dashImageTiles(rep) {
  return {
    width: rep.width || 0,
    height: rep.height || 0,
    columns: parseInt(rep.tilesHorizontal || rep.tileColumns || '0', 10) || 0,
    rows: parseInt(rep.tilesVertical || rep.tileRows || '0', 10) || 0,
    duration: 0
  };
}

function parseSegmentList(nodes, rep, baseText, manifestUrl, duration, periodStart, periodEnd, warnings) {
  var chain = Array.isArray(nodes) ? nodes.filter(Boolean) : [nodes].filter(Boolean);
  if (!chain.length) return null;
  var base = resolveUrl(baseText || '', manifestUrl);
  for (var b = 0; b < chain.length; b++) {
    var listBase = directChildText(chain[b], 'BaseURL');
    if (listBase) base = resolveBaseUrl(base, listBase, manifestUrl);
  }
  var init = inheritedDirectChild(chain, 'Initialization');
  if (!init) return null;
  var initSource = init.getAttribute('sourceURL') || '';
  var initUrl = initSource ? resolveUrl(initSource, base) : base;
  var initRange = parseOptionalRange(init.getAttribute('range'));
  var urls = inheritedDirectChildren(chain, 'SegmentURL');
  if (!urls.length) return null;
  var timescale = parseInt(inheritedAttr(chain, 'timescale') || '1', 10) || 1;
  var listDuration = parseInt(inheritedAttr(chain, 'duration') || '0', 10);
  var seconds = listDuration ? listDuration / timescale : 0;
  if (!seconds && isFinite(duration) && duration > 0) {
    seconds = duration / urls.length;
    if (warnings) warnings.push('segmentlist-duration-derived');
  }
  if (!seconds || !isFinite(seconds)) return null;
  var segments = [];
  for (var i = 0; i < urls.length; i++) {
    var nodeUrl = urls[i];
    var media = nodeUrl.getAttribute('media') || '';
    var mediaRange = parseOptionalRange(nodeUrl.getAttribute('mediaRange'));
    var start = (periodStart || 0) + i * seconds;
    var end = Math.min((periodStart || 0) + duration, start + seconds);
    if (!isFinite(end)) end = start + seconds;
    segments.push({
      start: start,
      end: end,
      url: media ? resolveUrl(media, base) : base,
      range: mediaRange || null,
      periodIndex: rep.periodIndex || 0,
      appendWindow: appendWindow(periodStart, periodEnd)
    });
  }
  return {
    initUrl: initUrl,
    initRange: initRange,
    segments: segments
  };
}

function segmentListChain(parent, node) {
  var chain = parent ? parent.slice() : [];
  if (node) chain.push(node);
  return chain;
}

function inheritedAttr(chain, name) {
  for (var i = chain.length - 1; i >= 0; i--) {
    if (chain[i] && chain[i].hasAttribute(name)) return chain[i].getAttribute(name);
  }
  return '';
}

function inheritedDirectChild(chain, name) {
  for (var i = chain.length - 1; i >= 0; i--) {
    var child = directChild(chain[i], name);
    if (child) return child;
  }
  return null;
}

function inheritedDirectChildren(chain, name) {
  for (var i = chain.length - 1; i >= 0; i--) {
    var children = directChildren(chain[i], name);
    if (children.length) return children;
  }
  return [];
}

function templateNumberSegments(node, pattern, rep, base, timescale, startNumber, duration, periodStart, periodEnd) {
  var segmentDuration = parseInt(node.getAttribute('duration') || '0', 10);
  if (!segmentDuration || !duration || !isFinite(duration)) return [];
  var seconds = segmentDuration / timescale;
  var count = Math.ceil(duration / seconds);
  var segments = [];
  for (var i = 0; i < count; i++) {
    var number = startNumber + i;
    var start = (periodStart || 0) + i * seconds;
    segments.push({
      start: start,
      end: Math.min((periodStart || 0) + duration, start + seconds),
      url: resolveUrl(expandTemplateUrl(pattern, rep, number, i * segmentDuration), base),
      periodIndex: rep.periodIndex || 0,
      appendWindow: appendWindow(periodStart, periodEnd)
    });
  }
  return segments;
}

function dynamicTemplateNumberSegments(node, pattern, rep, base, timescale, startNumber, presentationTimeOffset, periodStart, periodEnd, liveContext, warnings) {
  var segmentDuration = parseInt(node.getAttribute('duration') || '0', 10);
  if (!segmentDuration) return [];
  var seconds = segmentDuration / timescale;
  if (!seconds || !isFinite(seconds)) return [];
  var nowMs = isFinite(liveContext.publishTime) ? liveContext.publishTime : Date.now();
  if (!isFinite(liveContext.availabilityStartTime)) return [];
  var presentationNow = Math.max(periodStart, (nowMs - liveContext.availabilityStartTime) / 1000);
  var periodBoundary = isFinite(periodEnd) ? periodEnd : presentationNow;
  // An omitted timeShiftBufferDepth means the Period start is still
  // available. Keep that availability boundary distinct from the bounded
  // set of Segment objects materialized below.
  var windowDepth = isFinite(liveContext.timeShiftBufferDepth) && liveContext.timeShiftBufferDepth > 0
    ? liveContext.timeShiftBufferDepth
    : 0;
  var windowEnd = Math.min(periodBoundary, presentationNow);
  var windowStart = windowDepth > 0
    ? Math.max(periodStart, windowEnd - windowDepth)
    : periodStart;
  var firstIndex = Math.max(0, Math.floor((windowStart - periodStart) / seconds));
  var lastIndex = Math.max(firstIndex, Math.ceil((windowEnd - periodStart) / seconds) - 1);
  if (lastIndex - firstIndex >= DYNAMIC_TEMPLATE_SEGMENT_LIMIT) {
    firstIndex = lastIndex - DYNAMIC_TEMPLATE_SEGMENT_LIMIT + 1;
  }
  var segments = [];
  for (var i = firstIndex; i <= lastIndex; i++) {
    var start = periodStart + i * seconds;
    var end = Math.min(periodBoundary, start + seconds);
    if (end <= start) continue;
    var time = (i * segmentDuration) + (presentationTimeOffset || 0);
    segments.push({
      start: start,
      end: end,
      url: resolveUrl(expandTemplateUrl(pattern, rep, startNumber + i, time), base),
      _templateIndex: i,
      _templateNumber: startNumber + i,
      _templateTime: time,
      periodIndex: rep.periodIndex || 0,
      appendWindow: appendWindow(periodStart, periodEnd)
    });
  }
  if (segments.length && warnings && warnings.indexOf('dynamic-number-template-window-derived') === -1) {
    warnings.push('dynamic-number-template-window-derived');
  }
  return segments;
}

function advanceDynamicTemplateNumberSegments(rep, info, nowMs, focusTime) {
  var segmentDuration = parseInt(info.segmentDuration || '0', 10);
  if (!segmentDuration) return rep.segments || rep.templateSegments || [];
  var seconds = segmentDuration / info.timescale;
  if (!seconds || !isFinite(seconds)) return rep.segments || rep.templateSegments || [];
  var context = info.liveContext || {};
  if (!isFinite(context.availabilityStartTime)) return rep.segments || rep.templateSegments || [];
  var periodStart = info.periodStart || 0;
  var presentationNow = Math.max(periodStart, (nowMs - context.availabilityStartTime) / 1000);
  var periodBoundary = isFinite(info.periodEnd) ? info.periodEnd : presentationNow;
  // No finite depth is the full Period, not a short implicit live window.
  // DYNAMIC_TEMPLATE_SEGMENT_LIMIT bounds memory independently.
  var windowDepth = isFinite(context.timeShiftBufferDepth) && context.timeShiftBufferDepth > 0
    ? context.timeShiftBufferDepth
    : 0;
  var windowEnd = Math.min(periodBoundary, presentationNow);
  var windowStart = windowDepth > 0
    ? Math.max(periodStart, windowEnd - windowDepth)
    : periodStart;
  var firstIndex = Math.max(0, Math.floor((windowStart - periodStart) / seconds));
  var lastIndex = Math.max(firstIndex, Math.ceil((windowEnd - periodStart) / seconds) - 1);
  if (lastIndex - firstIndex >= DYNAMIC_TEMPLATE_SEGMENT_LIMIT) {
    if (isFinite(focusTime) && focusTime >= windowStart && focusTime <= windowEnd) {
      var availableFirstIndex = firstIndex;
      var focusIndex = clamp(Math.floor((focusTime - periodStart) / seconds), firstIndex, lastIndex);
      firstIndex = Math.max(firstIndex, focusIndex - 2);
      lastIndex = Math.min(lastIndex, firstIndex + DYNAMIC_TEMPLATE_SEGMENT_LIMIT - 1);
      firstIndex = Math.max(availableFirstIndex, lastIndex - DYNAMIC_TEMPLATE_SEGMENT_LIMIT + 1);
    } else {
      firstIndex = lastIndex - DYNAMIC_TEMPLATE_SEGMENT_LIMIT + 1;
    }
  }
  var existing = rep.segments || rep.templateSegments || [];
  var byIndex = {};
  for (var e = 0; e < existing.length; e++) {
    var existingIndex = isFinite(Number(existing[e]._templateIndex))
      ? Number(existing[e]._templateIndex)
      : Math.round(((existing[e].start || 0) - periodStart) / seconds);
    byIndex[existingIndex] = existing[e];
  }
  var segments = [];
  var window = appendWindow(periodStart, info.periodEnd);
  for (var i = firstIndex; i <= lastIndex; i++) {
    var start = periodStart + i * seconds;
    var end = Math.min(periodBoundary, start + seconds);
    if (end <= start) continue;
    var segment = byIndex[i];
    if (!segment) {
      var time = (i * segmentDuration) + (info.presentationTimeOffset || 0);
      segment = {
        start: start,
        end: end,
        url: resolveUrl(expandTemplateUrl(info.mediaPattern, rep, info.startNumber + i, time), info.base),
        _templateIndex: i,
        _templateNumber: info.startNumber + i,
        _templateTime: time,
        periodIndex: rep.periodIndex || 0,
        appendWindow: window
      };
    } else {
      segment.start = start;
      segment.end = end;
      segment.appendWindow = window;
    }
    segments.push(segment);
  }
  return segments;
}

function templateTimelineSegments(timeline, pattern, rep, base, timescale, startNumber, presentationTimeOffset, periodStart, periodEnd, duration, warnings) {
  var nodes = timeline.querySelectorAll('S');
  var segments = [];
  var time = 0;
  var number = startNumber;
  var boundary = isFinite(periodEnd) ? periodEnd : (isFinite(duration) ? periodStart + duration : NaN);
  for (var i = 0; i < nodes.length; i++) {
    var s = nodes[i];
    if (s.getAttribute('t') != null) time = parseInt(s.getAttribute('t'), 10);
    var d = parseInt(s.getAttribute('d') || '0', 10);
    var repeat = parseInt(s.getAttribute('r') || '0', 10);
    if (!d) continue;
    if (repeat < 0) {
      if (!isFinite(boundary)) throw new Error('dash-template-unbounded-repeat');
      var startAt = periodStart + ((time - (presentationTimeOffset || 0)) / timescale);
      repeat = Math.max(0, Math.ceil((boundary - startAt) / (d / timescale)) - 1);
      if (warnings) warnings.push('segmenttimeline-negative-repeat-expanded');
    }
    for (var j = 0; j <= repeat; j++) {
      var start = periodStart + ((time - (presentationTimeOffset || 0)) / timescale);
      var end = periodStart + ((time + d - (presentationTimeOffset || 0)) / timescale);
      if (isFinite(boundary) && start >= boundary) break;
      segments.push({
        start: start,
        end: isFinite(boundary) ? Math.min(boundary, end) : end,
        url: resolveUrl(expandTemplateUrl(pattern, rep, number, time), base),
        periodIndex: rep.periodIndex || 0,
        appendWindow: appendWindow(periodStart, periodEnd)
      });
      time += d;
      number++;
    }
  }
  return segments;
}

function expandTemplateUrl(pattern, rep, number, time) {
  return String(pattern)
    .replace(/\$RepresentationID\$/g, rep.id)
    .replace(/\$Bandwidth\$/g, String(rep.bandwidth || 0))
    .replace(/\$Number(?:%0(\d+)d)?\$/g, function (_, width) { return padNumber(number, parseInt(width || '0', 10)); })
    .replace(/\$Time\$/g, String(time || 0));
}

function padNumber(value, width) {
  var text = String(value);
  while (text.length < width) text = '0' + text;
  return text;
}

function directChild(node, tag) {
  for (var i = 0; i < node.children.length; i++) {
    if (node.children[i].localName === tag) return node.children[i];
  }
  return null;
}

function directChildren(node, tag) {
  var out = [];
  for (var i = 0; i < node.children.length; i++) {
    if (node.children[i].localName === tag) out.push(node.children[i]);
  }
  return out;
}

function directChildText(node, tag) {
  var child = directChild(node, tag);
  return child ? child.textContent.trim() : '';
}

function parseDashEventStreams(period, periodStart) {
  var regions = [];
  var streams = directChildren(period, 'EventStream');
  for (var i = 0; i < streams.length; i++) {
    var stream = streams[i];
    var timescale = parseInt(stream.getAttribute('timescale') || '1', 10) || 1;
    var scheme = stream.getAttribute('schemeIdUri') || '';
    var value = stream.getAttribute('value') || '';
    var events = directChildren(stream, 'Event');
    for (var j = 0; j < events.length; j++) {
      var event = events[j];
      var presentationTime = parseFloat(event.getAttribute('presentationTime') || '0') || 0;
      var duration = parseFloat(event.getAttribute('duration') || '0') || 0;
      var startTime = (periodStart || 0) + (presentationTime / timescale);
      var eventDuration = duration / timescale;
      var messageData = event.getAttribute('messageData') || event.textContent || '';
      regions.push({
        id: event.getAttribute('id') || scheme + ':' + value + ':' + startTime + ':' + j,
        schemeIdUri: scheme,
        value: value,
        startTime: startTime,
        endTime: startTime + eventDuration,
        eventElement: messageData,
        source: 'dash-eventstream'
      });
    }
  }
  return regions;
}

function descriptorValues(node, tag) {
  var values = [];
  var children = directChildren(node, tag);
  for (var i = 0; i < children.length; i++) {
    var value = children[i].getAttribute('value') || children[i].getAttribute('schemeIdUri') || children[i].textContent.trim();
    if (value) values.push(value);
  }
  return values;
}

function inferPeriodStart(periods, index) {
  var start = 0;
  for (var i = 0; i < index; i++) {
    var explicit = parseDuration(periods[i].getAttribute('start'));
    if (isFinite(explicit)) start = explicit;
    var duration = parseDuration(periods[i].getAttribute('duration'));
    if (isFinite(duration)) start += duration;
  }
  return start;
}

function inferPeriodEnd(periods, index, duration) {
  for (var i = index + 1; i < periods.length; i++) {
    var explicit = parseDuration(periods[i].getAttribute('start'));
    if (isFinite(explicit)) return explicit;
    var inferred = inferPeriodStart(periods, i);
    if (isFinite(inferred) && inferred > 0) return inferred;
  }
  return isFinite(duration) ? duration : NaN;
}

function resolveBaseUrl(parentBase, childBase, manifestUrl) {
  var parent = parentBase ? resolveUrl(parentBase, manifestUrl) : manifestUrl;
  return childBase ? resolveUrl(childBase, parent) : parentBase || '';
}

function appendWindow(start, end) {
  if (!isFinite(start) && !isFinite(end)) return null;
  return {
    start: isFinite(start) ? Math.max(0, start) : 0,
    end: isFinite(end) ? end : Infinity
  };
}

function annotateSegmentGeneration(rep, segments, initUrl, initRange) {
  rep.generationKey = generationKeyForRep(rep);
  rep.periodGenerations = [periodGenerationForRep(rep)];
  for (var i = 0; i < (segments || []).length; i++) {
    segments[i].generationKey = rep.generationKey;
    segments[i].mimeType = rep.mimeType;
    segments[i].codecs = rep.codecs;
    segments[i].initUrl = initUrl || rep.initUrl || '';
    segments[i].initRange = initRange || rep.initRange || null;
  }
}

function generationKeyForRep(rep) {
  var range = rep && rep.initRange ? ':' + rep.initRange.start + '-' + rep.initRange.end : '';
  return [
    rep && rep.kind || '',
    rep && rep.id || '',
    'p' + (rep && rep.periodIndex != null ? rep.periodIndex : 0),
    rep && rep.mimeType || '',
    rep && rep.codecs || '',
    rep && (rep.initUrl || rep.baseUrl) || '',
    range
  ].join('|');
}

function periodGenerationForRep(rep) {
  return {
    key: rep.generationKey || generationKeyForRep(rep),
    periodIndex: rep.periodIndex || 0,
    mimeType: rep.mimeType || '',
    codecs: rep.codecs || '',
    initUrl: rep.initUrl || rep.baseUrl || '',
    initRange: rep.initRange || null
  };
}

function mergePeriodGenerations(current, next) {
  var out = (current || []).slice();
  for (var i = 0; i < (next || []).length; i++) {
    var exists = false;
    for (var j = 0; j < out.length; j++) {
      if (out[j].key === next[i].key) {
        exists = true;
        break;
      }
    }
    if (!exists) out.push(next[i]);
  }
  out.sort(function (a, b) { return (a.periodIndex || 0) - (b.periodIndex || 0); });
  return out;
}

function cacheInitData(rep, key, data) {
  rep._initDataByKey = rep._initDataByKey || {};
  rep._initDataByKey[key] = data;
}

function mergePeriodRepresentations(reps, warnings) {
  var byKey = {};
  var merged = [];
  for (var i = 0; i < reps.length; i++) {
    var rep = reps[i];
    rep.generationKey = rep.generationKey || generationKeyForRep(rep);
    rep.periodGenerations = rep.periodGenerations || [periodGenerationForRep(rep)];
    var key = rep.kind + ':' + rep.id;
    var existing = byKey[key];
    if (!existing) {
      byKey[key] = rep;
      merged.push(rep);
      continue;
    }
    if (existing.mimeType !== rep.mimeType || existing.codecs !== rep.codecs) {
      if (warnings && warnings.indexOf('dash-multiperiod-codec-transition') === -1) warnings.push('dash-multiperiod-codec-transition');
    }
    existing.periodGenerations = mergePeriodGenerations(existing.periodGenerations, rep.periodGenerations);
    if (existing.templateSegments && rep.templateSegments) {
      // One local number-template descriptor cannot represent multiple
      // Period timelines; keep those manifests on the authoritative XML
      // refresh path.
      existing._dynamicTemplateInfo = null;
      existing.templateSegments = existing.templateSegments.concat(rep.templateSegments);
      existing.templateSegments.sort(function (a, b) { return a.start - b.start; });
    }
    if (existing.segments && rep.segments) {
      existing.segments = existing.segments.concat(rep.segments);
      existing.segments.sort(function (a, b) { return a.start - b.start; });
    }
  }
  return merged;
}

function mergeTextRepresentations(reps) {
  var byKey = {};
  var merged = [];
  for (var i = 0; i < reps.length; i++) {
    var rep = reps[i];
    var key = rep.id || [rep.language, rep.label, rep.mimeType].join(':');
    if (!byKey[key]) {
      byKey[key] = rep;
      merged.push(rep);
    }
  }
  return merged;
}

function mergeImageRepresentations(reps) {
  var byKey = {};
  var merged = [];
  for (var i = 0; i < reps.length; i++) {
    var rep = reps[i];
    var key = rep.id || [rep.mimeType, rep.baseUrl || rep.url || rep.initUrl].join(':');
    if (!byKey[key]) {
      byKey[key] = rep;
      merged.push(rep);
    }
  }
  return merged;
}

function liveWindowForReps(reps, timeShiftBufferDepth) {
  var start = Infinity;
  var end = 0;
  for (var i = 0; i < reps.length; i++) {
    var dynamicWindow = dynamicTemplateLiveWindow(reps[i] && reps[i]._dynamicTemplateInfo, Date.now());
    if (dynamicWindow) {
      start = Math.min(start, dynamicWindow.start);
      end = Math.max(end, dynamicWindow.end);
      continue;
    }
    var segs = reps[i].templateSegments || [];
    if (!segs.length) continue;
    start = Math.min(start, segs[0].start || 0);
    end = Math.max(end, segs[segs.length - 1].end || 0);
  }
  if (start === Infinity || end <= start) return null;
  if (isFinite(timeShiftBufferDepth) && timeShiftBufferDepth > 0) {
    start = Math.max(start, end - timeShiftBufferDepth);
  }
  return { start: start, end: end };
}

function dynamicTemplateLiveWindow(info, nowMs) {
  if (!info || !info.liveContext || !isFinite(info.liveContext.availabilityStartTime)) return null;
  var context = info.liveContext;
  var periodStart = info.periodStart || 0;
  var clock = isFinite(context.publishTime) ? context.publishTime : nowMs;
  var presentationNow = Math.max(periodStart, (clock - context.availabilityStartTime) / 1000);
  var end = isFinite(info.periodEnd) ? Math.min(info.periodEnd, presentationNow) : presentationNow;
  var depth = isFinite(context.timeShiftBufferDepth) && context.timeShiftBufferDepth > 0
    ? context.timeShiftBufferDepth
    : 0;
  var start = depth ? Math.max(periodStart, end - depth) : periodStart;
  return end > start ? { start: start, end: end } : null;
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

function parseRange(value) {
  var m = String(value || '').match(/^(\d+)-(\d+)$/);
  if (!m) throw new Error('bad-range');
  return { start: parseInt(m[1], 10), end: parseInt(m[2], 10) };
}

function parseOptionalRange(value) {
  return value ? parseRange(value) : null;
}

function parseDuration(value) {
  var m = String(value || '').match(/^PT(?:(\d+)H)?(?:(\d+)M)?([\d.]+)S$/);
  if (!m) return NaN;
  return (parseInt(m[1] || '0', 10) * 3600) + (parseInt(m[2] || '0', 10) * 60) + parseFloat(m[3] || '0');
}

function parseDashCeaTextTracks(set, repNode, rep) {
  var nodes = directChildren(set, 'Accessibility').concat(directChildren(repNode, 'Accessibility'));
  var tracks = [];
  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];
    var scheme = String(node.getAttribute('schemeIdUri') || '').toLowerCase();
    var value = node.getAttribute('value') || node.textContent.trim() || '';
    var isCea608 = scheme.indexOf('cea-608') !== -1 || /^cc\d/i.test(value);
    var isCea708 = scheme.indexOf('cea-708') !== -1 || /^service\d/i.test(value);
    if (!isCea608 && !isCea708) continue;
    var parts = value ? value.split(/[;,]/) : [isCea608 ? 'CC1' : 'SERVICE1'];
    for (var p = 0; p < parts.length; p++) {
      var part = parts[p].trim();
      if (!part) continue;
      var split = part.split('=');
      var instreamId = split[0].trim();
      var language = (split[1] || rep.language || '').trim();
      tracks.push({
        id: 'cea:' + (rep.id || 'rep') + ':' + instreamId,
        kind: 'text',
        mimeType: isCea708 ? 'application/cea-708' : 'application/cea-608',
        language: language,
        label: language || instreamId,
        roles: ['caption'],
        accessibility: [node.getAttribute('schemeIdUri') || value],
        source: 'native-dash-cea',
        embedded: true,
        instreamId: instreamId,
        supported: false,
        renderSupported: false,
        loadState: 'embedded'
      });
    }
  }
  return tracks;
}

function mergeLiveReps(existing, fresh) {
  var byId = {};
  for (var i = 0; i < fresh.length; i++) byId[fresh[i].id] = fresh[i];
  for (var j = 0; j < existing.length; j++) {
    var next = byId[existing[j].id];
    if (!next || !next.templateSegments) continue;
    mergeRepMetadata(existing[j], next);
    var oldByKey = {};
    var oldByTimeline = {};
    var oldSegments = existing[j].segments || existing[j].templateSegments || [];
    for (var k = 0; k < oldSegments.length; k++) {
      oldByKey[segmentKey(oldSegments[k])] = oldSegments[k];
      oldByTimeline[dashLiveSegmentTimelineKey(oldSegments[k])] = oldSegments[k];
    }
    var merged = next.templateSegments.map(function (seg) {
      var old = oldByKey[segmentKey(seg)] || oldByTimeline[dashLiveSegmentTimelineKey(seg)];
      if (old) {
        // Refreshes can arrive while a segment request or SourceBuffer append
        // is active. Keep the owned object alive so the async completion
        // updates the representation's actual ledger; copying only its
        // `state` creates a permanent ghost `fetching`/`appending` entry
        // after the old object falls out of the refreshed segment array.
        if (
          old.state === 'fetching'
          || old.state === 'fetched'
          || old.state === 'appending'
          || old.state === 'recovering'
        ) {
          old.start = seg.start;
          old.end = seg.end;
          old.duration = seg.duration;
          old.url = seg.url;
          old.range = seg.range;
          old.appendWindow = seg.appendWindow;
          old.mimeType = seg.mimeType;
          old.codecs = seg.codecs;
          old.generationKey = seg.generationKey;
          old.initUrl = seg.initUrl;
          old.initRange = seg.initRange;
          return old;
        }
        seg.appended = old.appended;
        seg.state = old.state;
      }
      return seg;
    });
    existing[j].templateSegments = merged;
    existing[j].segments = merged;
  }
}

function dashLiveSegmentTimelineKey(seg) {
  if (!seg) return '';
  var start = isFinite(Number(seg.start)) ? Math.round(Number(seg.start) * 1000) : 0;
  var end = isFinite(Number(seg.end)) ? Math.round(Number(seg.end) * 1000) : 0;
  return String(seg.generationKey || '') + ':' + start + ':' + end;
}

function mergeStaticReps(existing, fresh) {
  var byId = {};
  for (var i = 0; i < fresh.length; i++) byId[fresh[i].id] = fresh[i];
  for (var j = 0; j < existing.length; j++) {
    var current = existing[j];
    var next = byId[current.id];
    if (!next || current.mimeType !== next.mimeType || current.codecs !== next.codecs) continue;
    mergeRepMetadata(current, next);
    current.baseUrl = next.baseUrl || current.baseUrl;
    current.initUrl = next.initUrl || current.initUrl;
    current.initRange = next.initRange || current.initRange;
    current.indexRange = next.indexRange || current.indexRange;
    current.templateSegments = mergeSegmentState(current.templateSegments || current.segments, next.templateSegments || next.segments);
    if (next.templateSegments) current.segments = current.templateSegments;
    else if (next.segments) current.segments = mergeSegmentState(current.segments, next.segments);
  }
}

function mergeRepMetadata(current, next) {
  current.periodGenerations = mergePeriodGenerations(current.periodGenerations, next.periodGenerations);
  current._initDataByKey = current._initDataByKey || {};
  var nextInit = next._initDataByKey || {};
  for (var key in nextInit) {
    if (nextInit.hasOwnProperty(key) && !current._initDataByKey[key]) current._initDataByKey[key] = nextInit[key];
  }
  if (!current.generationKey) current.generationKey = next.generationKey || generationKeyForRep(current);
  if (next._dynamicTemplateInfo) current._dynamicTemplateInfo = next._dynamicTemplateInfo;
}

function evictExpiredSegments(reps, windowStart) {
  for (var i = 0; i < reps.length; i++) {
    if (!reps[i].segments) continue;
    for (var j = 0; j < reps[i].segments.length; j++) {
      if (reps[i].segments[j].end < windowStart - 0.1) {
        reps[i].segments[j].appended = false;
        reps[i].segments[j].state = 'expired';
      }
    }
  }
}

export {
  advanceDynamicTemplateNumberSegments,
  annotateSegmentGeneration,
  cacheInitData,
  chooseDrmInfo,
  clearKeyJwkSet,
  dynamicTemplateLiveWindow,
  evictExpiredSegments,
  generationKeyForRep,
  mergeLiveReps,
  mergeStaticReps,
  normalizedClearKeys,
  parseMPD,
  parseSidx,
};
