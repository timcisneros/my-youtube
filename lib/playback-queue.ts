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
  playbackAttemptId?: string;
  playlistId?: string;
  playlistEdited?: true;
  playlistLoadedThrough?: number | null;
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
  const playlistId = source === 'playlist' ? boundedText(state.playlistId, 128) : '';
  const cursor = state.playlistLoadedThrough;
  let playlistLoadedThrough: number | null | undefined;
  if (cursor === null) playlistLoadedThrough = null;
  else if (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor > 0) playlistLoadedThrough = cursor;
  const playbackAttemptId = typeof state.playbackAttemptId === 'string'
    && /^[a-f0-9]{24}$/.test(state.playbackAttemptId) ? state.playbackAttemptId : undefined;
  return {
    source,
    ...(playbackAttemptId ? { playbackAttemptId } : {}),
    ...(playlistId ? { playlistId } : {}),
    ...(source === 'playlist' && state.playlistEdited === true ? { playlistEdited: true as const } : {}),
    ...(playlistId && playlistLoadedThrough !== undefined ? { playlistLoadedThrough } : {}),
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
  if (state.playlistEdited && candidate !== null) return state;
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
  if (state.source === 'playlist') state.playlistEdited = true;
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
      if (state.source === 'playlist') state.playlistEdited = true;
    }
    return state;
  }
  if (state.items.length < MAX_PLAYBACK_QUEUE_ITEMS) {
    state.items.push(item);
    if (state.source === 'playlist') state.playlistEdited = true;
  }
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
  if (state.source === 'playlist') state.playlistEdited = true;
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
    source: state.playlistId ? 'playlist' : 'recommended',
    ...(state.playbackAttemptId ? { playbackAttemptId: state.playbackAttemptId } : {}),
    ...(state.playlistId ? {
      playlistId: state.playlistId, playlistEdited: true as const, playlistLoadedThrough: null,
    } : {}),
    items: [current],
    currentIndex: 0,
    updatedAt: Date.now(),
  } satisfies PlaybackQueueState;
}

function indexedPlaylistItems(values: unknown) {
  if (!Array.isArray(values)) return [];
  return values.slice(0, MAX_PLAYBACK_QUEUE_CANDIDATES)
    .filter((item): item is { index: number; videoId: string } => (
      item && typeof item.videoId === 'string' && Number.isSafeInteger(item.index) && item.index > 0
    ))
    .sort((left, right) => left.index - right.index);
}

function extendPlaylistPlaybackQueue(state: PlaybackQueueState, values: unknown): PlaybackQueueState {
  const through = state.playlistLoadedThrough;
  if (typeof through !== 'number') return state;
  const candidates = indexedPlaylistItems(values);
  if (!candidates.length || candidates[0].index > through + 1) return state;

  const seen = new Set(state.items.map(item => item.videoId));
  const added: PlaybackQueueItem[] = [];
  const capacity = MAX_PLAYBACK_QUEUE_ITEMS - (state.items.length - state.currentIndex);
  let loadedThrough = through;
  for (const candidate of candidates) {
    if (candidate.index <= loadedThrough) continue;
    const item = normalizePlaybackQueueItem(candidate);
    if (item && !seen.has(item.videoId)) {
      if (added.length >= capacity) break;
      added.push(item);
      seen.add(item.videoId);
    }
    loadedThrough = candidate.index;
  }
  if (loadedThrough === through) return state;
  const trim = Math.max(0, state.items.length + added.length - MAX_PLAYBACK_QUEUE_ITEMS);
  return {
    ...state,
    items: [...state.items.slice(trim), ...added],
    currentIndex: state.currentIndex - trim,
    playlistLoadedThrough: loadedThrough,
    updatedAt: Date.now(),
  };
}

function activatePlaylistPlaybackQueue(
  state: PlaybackQueueState | null,
  playlistId: string,
  currentVideoId: string,
  items: unknown,
  currentItem: unknown,
): PlaybackQueueState {
  const continuesPlaylist = state?.source === 'playlist'
    && (!state.playlistId || state.playlistId === playlistId)
    && state.items.some(item => item.videoId === currentVideoId);
  if (continuesPlaylist && (state.playlistEdited || !state.playlistId || !items)) {
    const active = activatePlaybackQueue(state, currentVideoId, currentItem);
    // Older session queues have no playlist ID or edit flag. Keep their
    // existing sequence when the selected video is already in that queue.
    return extendPlaylistPlaybackQueue({
      ...active,
      playlistId,
      playlistEdited: state.playlistEdited || (!state.playlistId ? true : undefined),
    }, items);
  }
  const seed = createPlaybackQueue('playlist', items, currentVideoId);
  const active = activatePlaybackQueue(
    seed && seed.currentIndex >= 0 ? seed : null, currentVideoId, currentItem,
  );
  const lastVideoId = seed?.currentIndex >= 0 ? seed.items.at(-1)?.videoId : '';
  const playlistLoadedThrough = indexedPlaylistItems(items).find(item => item.videoId === lastVideoId)?.index;
  return { ...active, source: 'playlist', playlistId, playlistLoadedThrough };
}

export type { PlaybackQueueState };
export {
  MAX_PLAYBACK_QUEUE_ITEMS,
  VIDEO_ID_PATTERN,
  addPlaybackQueueItem,
  activatePlaylistPlaybackQueue,
  activatePlaybackQueue,
  clearPlaybackQueue,
  createPlaybackQueue,
  extendPlaylistPlaybackQueue,
  filterPlaybackQueueItems,
  normalizePlaybackQueue,
  removePlaybackQueueItem,
  reorderPlaybackQueueItems,
  setRecommendedQueueNext,
};
