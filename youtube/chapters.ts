import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import LRUMap from '../lib/lru-map.js';
import { fetchWatchPageData } from '../yt-meta.js';
import { watchPageMarkers, type ChapterMarker } from './chapter-markers.js';
import { cachedWatchNextChapters } from './watch-next.js';

const cache = new LRUMap<string, { markers: ChapterMarker[]; expires: number }>(200);
const inflight = new Map<string, Promise<ChapterMarker[]>>();

async function getWatchChapters(videoId: string, duration?: number) {
  const cached = cache.get(videoId);
  const markers = cached?.markers.length && cached.expires > Date.now() ? cached.markers
    : await runBoundedSingleFlight(inflight, videoId, async () => {
      // A later details response can fill a previously empty watch page.
      const known = await cachedWatchNextChapters(videoId);
      if (known.length) return known;
      if (cached && cached.expires > Date.now()) return cached.markers;
      const data = await fetchWatchPageData(videoId, 'ytInitialData', 6000, AbortSignal.timeout(8000));
      let result = watchPageMarkers(data, videoId);
      if (!result.length) result = await cachedWatchNextChapters(videoId);
      cache.set(videoId, { markers: result, expires: Date.now() + (result.length ? 3_600_000 : 60_000) });
      return result;
    }, { name: 'watch_chapters', maxEntries: 32 });
  return markers.filter(marker => !duration || marker.start_time < duration).map((marker, index, list) => ({
    ...marker, end_time: list[index + 1]?.start_time ?? duration ?? marker.start_time,
  }));
}

export { getWatchChapters };
