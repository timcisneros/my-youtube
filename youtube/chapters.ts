import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import LRUMap from '../lib/lru-map.js';
import { fetchWatchPageData } from '../yt-meta.js';

type Marker = { start_time: number; title: string };
const cache = new LRUMap<string, { markers: Marker[]; expires: number }>(200);
const inflight = new Map<string, Promise<Marker[]>>();

function watchPageMarkers(data, videoId: string): Marker[] {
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
    const markers: Marker[] = [];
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

async function getWatchChapters(videoId: string, duration?: number) {
  const cached = cache.get(videoId);
  const markers = cached && cached.expires > Date.now() ? cached.markers
    : await runBoundedSingleFlight(inflight, videoId, async () => {
      const data = await fetchWatchPageData(videoId, 'ytInitialData', 6000, AbortSignal.timeout(8000));
      const result = watchPageMarkers(data, videoId);
      cache.set(videoId, { markers: result, expires: Date.now() + (result.length ? 3_600_000 : 60_000) });
      return result;
    }, { name: 'watch_chapters', maxEntries: 32 });
  return markers.filter(marker => !duration || marker.start_time < duration).map((marker, index, list) => ({
    ...marker, end_time: list[index + 1]?.start_time ?? duration ?? marker.start_time,
  }));
}

export { getWatchChapters };
