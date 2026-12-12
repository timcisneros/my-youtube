import { readFileSync } from 'node:fs';
import path from 'node:path';
import { projectPath } from './project-paths.js';

export const publisherRoot = projectPath('data', 'publisher-live');

type Broadcast = { title: string; channelTitle: string };

// Operators provision the catalog and media separately. Losing a rolling
// playlist must never silently switch an opted-in broadcast back to YouTube.
function loadCatalog() {
  const catalog = new Map<string, Broadcast>();
  let text: string;
  try {
    text = readFileSync(path.join(publisherRoot, 'feeds.json'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return catalog;
    throw error;
  }
  const feeds = JSON.parse(text);
  if (!feeds || typeof feeds !== 'object' || Array.isArray(feeds)) {
    throw new Error('Expected a publisher feed catalog keyed by video ID');
  }
  for (const [id, entry] of Object.entries(feeds) as [string, Broadcast][]) {
    if (!/^[\w-]{11}$/.test(id) || typeof entry?.title !== 'string' || !entry.title.trim() || entry.title.trim() === id
        || typeof entry.channelTitle !== 'string' || !entry.channelTitle.trim()) {
      throw new Error('Invalid publisher feed identity');
    }
    catalog.set(id, { title: entry.title.trim(), channelTitle: entry.channelTitle.trim() });
  }
  return catalog;
}

const catalog = loadCatalog();
export const hasPublisherFeeds = catalog.size > 0;

export function publisherBroadcast(videoId: string) {
  const identity = catalog.get(videoId);
  if (!identity) return null;
  return {
    ...identity, videoId, liveStatus: 'is_live', publisherLive: true,
    channelId: '', description: '', publishedAt: '', detailsComplete: true,
  };
}
