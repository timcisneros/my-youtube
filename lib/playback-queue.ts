const MAX_PLAYBACK_QUEUE_ITEMS = 100;
const MAX_PLAYBACK_QUEUE_CANDIDATES = 5_000;
const PLAYBACK_QUEUE_MAX_AGE_MS = 48 * 60 * 60_000;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

type PlaybackQueueSource = 'today' | 'playlist' | 'recommended';

type PlaybackQueueItem = {
  videoId: string;
  title: string;
  channelTitle: string;
  channelId: string;
  liveStatus?: string;
  publishedAt?: string;
  automatic?: true;
};

type PlaybackQueueState = {
  source: PlaybackQueueSource;
  items: PlaybackQueueItem[];
  currentIndex: number;
  updatedAt: number;
};

function boundedText(value: unknown, maxLength: number) {
  return String(value || '').trim().slice(0, maxLength);
}

function isReleasedPlaybackQueueItem(item: Record<string, unknown>) {
  if (item.available === false) return false;
  const liveStatus = boundedText(item.liveStatus, 40).toLowerCase();
  if (liveStatus === 'is_upcoming' || liveStatus === 'upcoming' || liveStatus === 'scheduled') return false;
  const scheduledStart = Date.parse(boundedText(item.scheduledStart, 80));
  if (Number.isFinite(scheduledStart) && scheduledStart > Date.now()) return false;
  const publishedAt = Date.parse(boundedText(item.publishedAt, 80));
  if (Number.isFinite(publishedAt) && publishedAt > Date.now() + 5 * 60_000) return false;
  return true;
}

function normalizePlaybackQueueItem(value: unknown): PlaybackQueueItem | null {
  if (!value || typeof value !== 'object') return null;
  const item = value as Record<string, unknown>;
  if (!isReleasedPlaybackQueueItem(item)) return null;
  const videoId = boundedText(item.videoId, 11);
  if (!VIDEO_ID_PATTERN.test(videoId)) return null;
  const normalized: PlaybackQueueItem = {
    videoId,
    title: boundedText(item.title, 300),
    channelTitle: boundedText(item.channelTitle, 200),
    channelId: boundedText(item.channelId, 100),
  };
  const liveStatus = boundedText(item.liveStatus, 40);
  const publishedAt = boundedText(item.publishedAt, 80);
  if (liveStatus) normalized.liveStatus = liveStatus;
  if (publishedAt) normalized.publishedAt = publishedAt;
  if (item.automatic === true) normalized.automatic = true;
  return normalized;
}

function normalizePlaybackQueueItems(values: unknown, maxItems = MAX_PLAYBACK_QUEUE_ITEMS): PlaybackQueueItem[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const items: PlaybackQueueItem[] = [];
  for (const value of values) {
    const item = normalizePlaybackQueueItem(value);
    if (!item || seen.has(item.videoId)) continue;
    seen.add(item.videoId);
    items.push(item);
    if (items.length >= maxItems) break;
  }
  return items;
}

function normalizePlaybackQueue(value: unknown): PlaybackQueueState | null {
  if (!value || typeof value !== 'object') return null;
  const state = value as Record<string, unknown>;
  const source = state.source === 'today' || state.source === 'playlist'
    ? state.source
    : 'recommended';
  const items = normalizePlaybackQueueItems(state.items);
  const updatedAt = Number(state.updatedAt);
  if (!items.length || !Number.isFinite(updatedAt)
    || updatedAt < Date.now() - PLAYBACK_QUEUE_MAX_AGE_MS) return null;
  const rawIndex = Math.floor(Number(state.currentIndex));
  return {
    source,
    items,
    currentIndex: Number.isFinite(rawIndex)
      ? Math.max(-1, Math.min(items.length - 1, rawIndex))
      : -1,
    updatedAt,
  };
}

function createPlaybackQueue(
  source: PlaybackQueueSource,
  values: unknown,
  currentVideoId = '',
): PlaybackQueueState | null {
  const candidates = normalizePlaybackQueueItems(values, MAX_PLAYBACK_QUEUE_CANDIDATES);
  if (!candidates.length) return null;
  const candidateCurrentIndex = VIDEO_ID_PATTERN.test(currentVideoId)
    ? candidates.findIndex(item => item.videoId === currentVideoId)
    : -1;
  const start = candidateCurrentIndex >= 0 && candidates.length > MAX_PLAYBACK_QUEUE_ITEMS
    ? Math.max(0, Math.min(
      candidateCurrentIndex - Math.floor(MAX_PLAYBACK_QUEUE_ITEMS / 2),
      candidates.length - MAX_PLAYBACK_QUEUE_ITEMS,
    ))
    : 0;
  const items = candidates.slice(start, start + MAX_PLAYBACK_QUEUE_ITEMS);
  return {
    source,
    items,
    currentIndex: candidateCurrentIndex >= 0
      ? items.findIndex(item => item.videoId === currentVideoId)
      : -1,
    updatedAt: Date.now(),
  };
}

function activatePlaybackQueue(
  value: unknown,
  currentVideoId: string,
  currentItem?: unknown,
): PlaybackQueueState {
  const state = normalizePlaybackQueue(value);
  const current = normalizePlaybackQueueItem(currentItem) || {
    videoId: currentVideoId,
    title: '',
    channelTitle: '',
    channelId: '',
  };
  if (state) {
    const index = state.items.findIndex(item => item.videoId === currentVideoId);
    if (index >= 0) {
      state.currentIndex = index;
      state.updatedAt = Date.now();
      if (current.title || current.channelTitle || current.channelId) {
        state.items[index] = { ...state.items[index], ...current };
      }
      return state;
    }
  }
  return {
    source: 'recommended',
    items: [current],
    currentIndex: 0,
    updatedAt: Date.now(),
  };
}

function setRecommendedQueueNext(value: unknown, currentVideoId: string, candidate: unknown) {
  const state = activatePlaybackQueue(value, currentVideoId);
  const item = normalizePlaybackQueueItem(candidate);
  if (candidate !== null && (!item || item.videoId === currentVideoId)) return state;
  const upcoming = state.items.slice(state.currentIndex + 1);
  const automaticIndex = upcoming.findIndex(entry => entry.automatic);
  const explicit = upcoming.filter(entry => !entry.automatic);
  if (item && (automaticIndex >= 0 || explicit.length === 0) && !explicit.some(entry => entry.videoId === item.videoId)) {
    explicit.splice(Math.max(0, automaticIndex), 0, { ...item, automatic: true });
  }
  state.items = state.items.slice(0, state.currentIndex + 1).concat(explicit);
  state.updatedAt = Date.now();
  return state;
}

function removePlaybackQueueItem(value: unknown, currentVideoId: string, videoId: string) {
  const state = activatePlaybackQueue(value, currentVideoId);
  const index = state.items.findIndex(item => item.videoId === videoId);
  if (index <= state.currentIndex) return state;
  state.items.splice(index, 1);
  state.updatedAt = Date.now();
  return state;
}

function addPlaybackQueueItem(value: unknown, currentVideoId: string, candidate: unknown) {
  const state = activatePlaybackQueue(value, currentVideoId);
  const item = normalizePlaybackQueueItem(candidate);
  if (!item || item.videoId === currentVideoId) return state;
  delete item.automatic;
  const existingIndex = state.items.findIndex(entry => entry.videoId === item.videoId);
  if (existingIndex >= 0) {
    if (existingIndex > state.currentIndex) {
      const explicit = { ...state.items[existingIndex], ...item };
      delete explicit.automatic;
      state.items[existingIndex] = explicit;
      state.updatedAt = Date.now();
    }
    return state;
  }
  if (state.items.length < MAX_PLAYBACK_QUEUE_ITEMS) state.items.push(item);
  state.updatedAt = Date.now();
  return state;
}

function reorderPlaybackQueueItems(value: unknown, currentVideoId: string, orderedVideoIds: unknown) {
  const state = activatePlaybackQueue(value, currentVideoId);
  if (!Array.isArray(orderedVideoIds)) return state;
  const futureItems = state.items.slice(state.currentIndex + 1);
  const futureById = new Map(futureItems.map(item => [item.videoId, item]));
  const ordered: PlaybackQueueItem[] = [];
  const seen = new Set<string>();
  for (const rawVideoId of orderedVideoIds) {
    const videoId = boundedText(rawVideoId, 11);
    const item = futureById.get(videoId);
    if (!item || seen.has(videoId)) continue;
    seen.add(videoId);
    ordered.push(item);
  }
  // A stale client must not be able to delete items by omitting them from a
  // reorder payload. Preserve any unmatched future entries at the end.
  for (const item of futureItems) {
    if (!seen.has(item.videoId)) ordered.push(item);
  }
  state.items = state.items.slice(0, state.currentIndex + 1).concat(ordered);
  state.updatedAt = Date.now();
  return state;
}

function filterPlaybackQueueItems(value: unknown, currentVideoId: string, blockedVideoIds: Iterable<string>) {
  const state = activatePlaybackQueue(value, currentVideoId);
  const blocked = new Set(blockedVideoIds);
  state.items = state.items.filter((item, index) => index <= state.currentIndex || !blocked.has(item.videoId));
  state.updatedAt = Date.now();
  return state;
}

function clearPlaybackQueue(value: unknown, currentVideoId: string) {
  const state = activatePlaybackQueue(value, currentVideoId);
  const current = state.items[state.currentIndex] || {
    videoId: currentVideoId, title: '', channelTitle: '', channelId: '',
  };
  return {
    source: 'recommended' as const,
    items: [current],
    currentIndex: 0,
    updatedAt: Date.now(),
  };
}

export {
  MAX_PLAYBACK_QUEUE_ITEMS,
  VIDEO_ID_PATTERN,
  addPlaybackQueueItem,
  activatePlaybackQueue,
  clearPlaybackQueue,
  createPlaybackQueue,
  filterPlaybackQueueItems,
  normalizePlaybackQueue,
  removePlaybackQueueItem,
  reorderPlaybackQueueItems,
  setRecommendedQueueNext,
};
