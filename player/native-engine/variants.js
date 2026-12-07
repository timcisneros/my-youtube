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

function isTextMime(mimeType) {
  return /^(text\/|application\/(ttml|vtt))/i.test(mimeType || '') && mimeType.indexOf('audio/') !== 0 && mimeType.indexOf('video/') !== 0;
}

function isImageMime(mimeType) {
  return /^image\//i.test(mimeType || '');
}

function isSupportedTextMime(mimeType) {
  return /text\/vtt|application\/vtt|application\/ttml\+xml/i.test(mimeType || '');
}

function isVttTextMime(mimeType) {
  return /text\/vtt|application\/vtt/i.test(mimeType || '');
}

function isTtmlTextMime(mimeType) {
  return /application\/ttml\+xml|ttml|xml/i.test(mimeType || '');
}

function isRenderableTextMime(mimeType) {
  return isVttTextMime(mimeType) || isTtmlTextMime(mimeType);
}

function mime(rep) {
  return rep.mimeType + '; codecs="' + rep.codecs + '"';
}

function segmentMime(seg, rep) {
  return (seg.mimeType || rep.mimeType) + '; codecs="' + (seg.codecs || rep.codecs) + '"';
}

function codecFamily(codecs) {
  return String(codecs || '').split('.')[0].toLowerCase();
}

function defaultCapability(rep) {
  return {
    probed: false,
    supported: true,
    smooth: true,
    powerEfficient: codecFamily(rep.codecs) === 'avc1' || codecFamily(rep.codecs) === 'mp4a'
  };
}

function capabilityAllowed(provider, rep) {
  if (provider && provider._isCapabilityAllowed) return provider._isCapabilityAllowed(rep);
  var cap = rep.capability || defaultCapability(rep);
  rep.capability = cap;
  return cap.supported !== false && cap.smooth !== false;
}

function capabilityPlayable(provider, rep) {
  if (!rep) return false;
  if (provider && provider.name === 'native-hls') {
    if (!window.MediaSource || !rep.mimeType || !rep.codecs || !window.MediaSource.isTypeSupported(mime(rep))) return false;
  }
  var cap = rep.capability || defaultCapability(rep);
  rep.capability = cap;
  return cap.supported !== false;
}

function variantManuallySelectable(provider, rep) {
  if (!capabilityPlayable(provider, rep)) return false;
  return !(provider && provider.blacklisted && provider.blacklisted[rep.id]);
}

function activeAbrRestrictions(provider) {
  var abr = provider && provider.engine && provider.engine._player ? provider.engine._player.config.abr || {} : {};
  var cfg = abr.restrictions || {};
  return {
    minHeight: cfg.minHeight || 0,
    maxHeight: cfg.maxHeight == null ? 0 : cfg.maxHeight,
    minBandwidth: cfg.minBandwidth || 0,
    maxBandwidth: cfg.maxBandwidth == null ? 0 : cfg.maxBandwidth,
    ignoreViewportSize: !!(abr.ignoreViewportSize || cfg.ignoreViewportSize)
  };
}

function variantRestricted(provider, rep) {
  if (!rep) return false;
  var cfg = activeAbrRestrictions(provider);
  var maxHeight = cfg.maxHeight || Infinity;
  var viewportMax = provider && provider._viewportMaxHeight ? provider._viewportMaxHeight() : Infinity;
  maxHeight = Math.min(maxHeight, viewportMax);
  if (rep.height && cfg.minHeight && rep.height < cfg.minHeight) return true;
  if (rep.height && isFinite(maxHeight) && rep.height > maxHeight) return true;
  if (rep.bandwidth && cfg.minBandwidth && rep.bandwidth < cfg.minBandwidth) return true;
  if (rep.bandwidth && cfg.maxBandwidth && rep.bandwidth > cfg.maxBandwidth) return true;
  return false;
}

function viewportHeightCap(cssHeight) {
  if (!cssHeight || cssHeight < 1) return Infinity;
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  var target = cssHeight * dpr * 1.25;
  if (target <= 360) return 360;
  if (target <= 480) return 480;
  if (target <= 720) return 720;
  if (target <= 1080) return 1080;
  return Infinity;
}

function observeProviderViewport(provider) {
  if (!provider || !provider.video || provider._viewportObserver || typeof ResizeObserver !== 'function') return;
  provider._viewportObserver = new ResizeObserver(function (entries) {
    var entry = entries && entries[0];
    var height = entry && entry.contentRect ? Number(entry.contentRect.height) : 0;
    if (height > 0) provider._viewportCssHeight = height;
  });
  provider._viewportObserver.observe(provider.video);
}

function disconnectProviderViewport(provider) {
  if (!provider || !provider._viewportObserver) return;
  try { provider._viewportObserver.disconnect(); } catch (e) {}
  provider._viewportObserver = null;
}

function providerViewportMaxHeight(provider) {
  var abr = provider.engine._player.config.abr || {};
  var restrictions = abr.restrictions || {};
  if (abr.ignoreViewportSize || restrictions.ignoreViewportSize) return Infinity;
  var cssHeight = Number(provider._viewportCssHeight) || 0;
  if (!cssHeight) {
    var rect = provider.video.getBoundingClientRect ? provider.video.getBoundingClientRect() : null;
    cssHeight = rect && rect.height ? rect.height : provider.video.clientHeight;
    if (cssHeight > 0) provider._viewportCssHeight = cssHeight;
  }
  return viewportHeightCap(cssHeight);
}

function variantSelectable(provider, rep) {
  return capabilityAllowed(provider, rep) && !variantRestricted(provider, rep);
}

function startupTargetVariant(provider, candidates) {
  var abr = provider && provider.engine && provider.engine._player
    ? provider.engine._player.config.abr || {}
    : {};
  var targetHeight = Math.max(0, Number(abr.startupTargetHeight) || 0);
  if (!abr.startupTargetIsManual || !targetHeight || !candidates || !candidates.length) return null;
  var exact = candidates.filter(function (candidate) {
    return Number(candidate.height) === targetHeight;
  });
  if (!exact.length) return null;
  return exact.reduce(function (best, candidate) {
    return isBetterCandidate(candidate, best) ? candidate : best;
  }, null);
}

function restrictedVariantCount(provider, reps) {
  var count = 0;
  (reps || []).forEach(function (rep) { if (variantRestricted(provider, rep)) count++; });
  return count;
}

function capabilityStatus(cap) {
  if (!cap) return 'unknown';
  if (cap.supported === false) return 'unsupported';
  if (cap.smooth === false) return 'not-smooth';
  if (cap.powerEfficient === true) return 'power-efficient';
  return cap.probed ? 'supported' : 'unknown';
}

function capabilityPreferenceScore(rep) {
  var cap = rep.capability || defaultCapability(rep);
  var score = 0;
  if (cap.supported === false || cap.smooth === false) return -1000;
  if (cap.smooth === true) score += 20;
  if (cap.powerEfficient === true) score += 10;
  var family = codecFamily(rep.codecs);
  if (family === 'avc1') score += 5;
  if (family === 'av01') score -= cap.probed ? 0 : 2;
  return score;
}

function effectiveRetryParameters(provider) {
  var streaming = provider && provider.engine && provider.engine._player ? provider.engine._player.config.streaming || {} : {};
  var retry = streaming.retryParameters || {};
  return {
    maxAttempts: Math.max(1, retry.maxAttempts == null ? 3 : retry.maxAttempts),
    baseDelay: Math.max(0, retry.baseDelay == null ? 250 : retry.baseDelay),
    backoffFactor: Math.max(1, retry.backoffFactor == null ? 2 : retry.backoffFactor)
  };
}

function retryDelay(retry, attempt) {
  return retry.baseDelay * Math.pow(retry.backoffFactor, Math.max(0, attempt - 1));
}

function isBetterCandidate(next, current) {
  if (!current) return true;
  var nextHeight = next.height || 0;
  var currentHeight = current.height || 0;
  if (nextHeight !== currentHeight) return nextHeight > currentHeight;
  var scoreDiff = capabilityPreferenceScore(next) - capabilityPreferenceScore(current);
  if (scoreDiff !== 0) return scoreDiff > 0;
  return (next.bandwidth || 0) > (current.bandwidth || 0);
}

function compareVideoReps(a, b) {
  var heightDiff = (a.height || 0) - (b.height || 0);
  if (heightDiff) return heightDiff;
  var scoreDiff = capabilityPreferenceScore(a) - capabilityPreferenceScore(b);
  if (scoreDiff) return scoreDiff;
  return (a.bandwidth || 0) - (b.bandwidth || 0);
}

function mediaCapabilityConfig(rep) {
  var cfg = { type: 'media-source' };
  if (rep.kind === 'audio') {
    cfg.audio = {
      contentType: mime(rep),
      channels: '2',
      bitrate: rep.bandwidth || 128000,
      samplerate: rep.asr || 44100
    };
  } else {
    cfg.video = {
      contentType: mime(rep),
      width: rep.width || 640,
      height: rep.height || 360,
      bitrate: rep.bandwidth || 1000000,
      framerate: 30
    };
  }
  return cfg;
}

function compareAudioReps(a, b) {
  var aMain = hasRole(a, 'main') && !hasAnyRole(a, ['commentary', 'description', 'alternate']);
  var bMain = hasRole(b, 'main') && !hasAnyRole(b, ['commentary', 'description', 'alternate']);
  if (aMain !== bMain) return aMain ? -1 : 1;
  var aSecondary = hasAnyRole(a, ['commentary', 'description', 'alternate']);
  var bSecondary = hasAnyRole(b, ['commentary', 'description', 'alternate']);
  if (aSecondary !== bSecondary) return aSecondary ? 1 : -1;
  var aDefault = /^(en|eng)$/i.test(a.language || '') || /english/i.test(a.label || '');
  var bDefault = /^(en|eng)$/i.test(b.language || '') || /english/i.test(b.label || '');
  if (aDefault !== bDefault) return aDefault ? -1 : 1;
  return (b.bandwidth || 0) - (a.bandwidth || 0);
}

function audioTrackForRep(rep, active) {
  return {
    id: rep.id,
    active: !!active,
    language: rep.language || '',
    label: rep.label || rep.language || rep.id,
    bandwidth: rep.bandwidth || 0,
    codecs: rep.codecs || '',
    audioSamplingRate: rep.asr || 0,
    roles: rep.roles || [],
    accessibility: rep.accessibility || [],
    channels: rep.channels || ''
  };
}

function textTrackForRep(rep, active) {
  return {
    id: rep.id,
    active: !!active,
    source: rep.source || 'native-dash',
    language: rep.language || '',
    label: rep.label || rep.language || rep.id,
    mimeType: rep.mimeType || '',
    roles: rep.roles || [],
    accessibility: rep.accessibility || [],
    kind: rep.roles && rep.roles.length ? rep.roles[0] : 'subtitles',
    url: rep.url || '',
    embedded: !!rep.embedded,
    instreamId: rep.instreamId || '',
    supported: rep.supported !== false,
    renderSupported: rep.renderSupported !== false && isRenderableTextMime(rep.mimeType || ''),
    error: rep.error || '',
    loadState: rep.loadState || 'idle'
  };
}

function hasRole(rep, role) {
  role = String(role || '').toLowerCase();
  return (rep.roles || []).some(function (value) { return String(value).toLowerCase() === role; });
}

function hasAnyRole(rep, roles) {
  for (var i = 0; i < roles.length; i++) {
    if (hasRole(rep, roles[i])) return true;
  }
  return false;
}

function isSupported(mimeType, codecs) {
  return !!(mimeType && codecs && window.MediaSource && MediaSource.isTypeSupported(mimeType + '; codecs="' + codecs + '"'));
}

function isSupportedRepresentation(rep) {
  if (!isSupported(rep.mimeType, rep.codecs)) return false;
  var generations = rep.periodGenerations || [];
  for (var i = 0; i < generations.length; i++) {
    if (!isSupported(generations[i].mimeType || rep.mimeType, generations[i].codecs || rep.codecs)) return false;
  }
  return true;
}

export {
  activeAbrRestrictions,
  audioCodecsOnly,
  audioTrackForRep,
  capabilityAllowed,
  capabilityPlayable,
  capabilityPreferenceScore,
  capabilityStatus,
  codecFamily,
  compareAudioReps,
  compareVideoReps,
  defaultCapability,
  disconnectProviderViewport,
  effectiveRetryParameters,
  isBetterCandidate,
  isImageMime,
  isRenderableTextMime,
  isSupportedRepresentation,
  isSupportedTextMime,
  isTextMime,
  isTtmlTextMime,
  mediaCapabilityConfig,
  mime,
  observeProviderViewport,
  providerViewportMaxHeight,
  restrictedVariantCount,
  retryDelay,
  segmentMime,
  startupTargetVariant,
  textTrackForRep,
  variantManuallySelectable,
  variantRestricted,
  variantSelectable,
  videoCodecsOnly,
};
