function clonePlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    var arr = [];
    for (var i = 0; i < value.length; i++) arr.push(clonePlain(value[i]));
    return arr;
  }
  var out = {};
  for (var key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) out[key] = clonePlain(value[key]);
  }
  return out;
}

function addTimelineRegions(provider, regions) {
  if (!provider.timelineRegions) provider.timelineRegions = [];
  if (!provider.timelineRegionKeys) provider.timelineRegionKeys = {};
  regions = regions || [];
  for (var i = 0; i < regions.length; i++) {
    var region = normalizeTimelineRegion(regions[i]);
    if (!region) continue;
    var key = timelineRegionKey(region);
    if (provider.timelineRegionKeys[key]) continue;
    provider.timelineRegionKeys[key] = true;
    provider.timelineRegions.push(region);
    provider.lastTimelineRegion = region;
    if (provider.engine && provider.engine._player) provider.engine._player.emit('timelineregionadded', region);
  }
}

function normalizeTimelineRegion(region) {
  if (!region) return null;
  var start = Number(region.startTime);
  if (!isFinite(start)) start = 0;
  var end = Number(region.endTime);
  if (!isFinite(end) || end < start) end = start;
  return {
    id: region.id || '',
    schemeIdUri: region.schemeIdUri || '',
    value: region.value || '',
    startTime: start,
    endTime: end,
    eventElement: region.eventElement || '',
    customAttributes: region.customAttributes || {},
    source: region.source || ''
  };
}

function timelineRegionKey(region) {
  return [region.source, region.schemeIdUri, region.value, region.id, region.startTime, region.endTime].join('|');
}

export {
  addTimelineRegions,
  clonePlain,
};
