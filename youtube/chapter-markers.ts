export type ChapterMarker = { start_time: number; title: string };

export function watchPageMarkers(data, videoId: string): ChapterMarker[] {
  const current = data?.currentVideoEndpoint?.watchEndpoint?.videoId;
  if (current && current !== videoId) return [];
  const bar = data?.playerOverlays?.playerOverlayRenderer?.decoratedPlayerBarRenderer
    ?.decoratedPlayerBarRenderer?.playerBar?.multiMarkersPlayerBarRenderer;
  if (!Array.isArray(bar?.markersMap)) return [];

  // Heat maps and ad markers also live in markersMap. Prefer the creator's
  // chapter list over the automatic one when both are present.
  for (const key of ['DESCRIPTION_CHAPTERS', 'AUTO_CHAPTERS']) {
    const chapters = bar.markersMap.find(item => item?.key === key)?.value?.chapters;
    if (!Array.isArray(chapters)) continue;
    const markers: ChapterMarker[] = [];
    for (const entry of chapters.slice(0, 500)) {
      const chapter = entry?.chapterRenderer;
      const ms = chapter?.timeRangeStartMillis;
      const text = chapter?.title;
      const title = text?.simpleText || (Array.isArray(text?.runs) && text.runs.map(run => run?.text).join(''));
      if (typeof title !== 'string' || !title.trim() || !Number.isSafeInteger(ms) || ms < 0) continue;
      const start = ms / 1000;
      if (markers.length && start <= markers.at(-1).start_time) continue;
      markers.push({ start_time: start, title: title.trim().slice(0, 500) });
    }
    if (markers.length > 1) return markers;
  }
  return [];
}
