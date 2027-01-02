function formatDuration(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = (sec % 60).toFixed(3);
  return 'PT' + (h ? h + 'H' : '') + (m ? m + 'M' : '') + s + 'S';
}

function escapeXML(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function generateMPD(videoId, duration, formats, rangeMap, pending = '') {
  const dur = formatDuration(duration);
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="${dur}" minBufferTime="PT2S">\n<Period duration="${dur}">\n`;

  if (pending) xml += `<SupplementalProperty schemeIdUri="urn:my-youtube:pending-qualities" value="${pending}"/>\n`;

  // Video AdaptationSet
  const videos = formats.filter(f => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none'));
  if (videos.length) {
    xml += `<AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">\n`;
    for (const f of videos) {
      const r = rangeMap[f.format_id];
      if (!r) continue;
      xml += `<Representation id="${escapeXML(f.format_id)}" bandwidth="${f.tbr ? Math.round(f.tbr * 1000) : 0}" width="${f.width || 0}" height="${f.height || 0}" codecs="${escapeXML(f.vcodec)}">\n`;
      if (r.startupEnd) xml += `<SupplementalProperty schemeIdUri="urn:my-youtube:startup-end" value="${r.startupEnd}"/>\n`;
      xml += `<BaseURL>/api/stream/${videoId}/fmt/${f.format_id}</BaseURL>\n`;
      xml += `<SegmentBase indexRange="${r.indexRange}"><Initialization range="${r.initRange}"/></SegmentBase>\n`;
      xml += `</Representation>\n`;
    }
    xml += `</AdaptationSet>\n`;
  }

  // Audio AdaptationSet
  const audios = formats.filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
  if (audios.length) {
    xml += `<AdaptationSet mimeType="audio/mp4" segmentAlignment="true" startWithSAP="1">\n`;
    for (const f of audios) {
      const r = rangeMap[f.format_id];
      if (!r) continue;
      xml += `<Representation id="${escapeXML(f.format_id)}" bandwidth="${f.tbr ? Math.round(f.tbr * 1000) : 0}" codecs="${escapeXML(f.acodec)}" audioSamplingRate="${f.asr || 44100}">\n`;
      if (r.startupEnd) xml += `<SupplementalProperty schemeIdUri="urn:my-youtube:startup-end" value="${r.startupEnd}"/>\n`;
      xml += `<BaseURL>/api/stream/${videoId}/fmt/${f.format_id}</BaseURL>\n`;
      xml += `<SegmentBase indexRange="${r.indexRange}"><Initialization range="${r.initRange}"/></SegmentBase>\n`;
      xml += `</Representation>\n`;
    }
    xml += `</AdaptationSet>\n`;
  }

  xml += `</Period>\n</MPD>`;
  return xml;
}

export { generateMPD, escapeXML };
