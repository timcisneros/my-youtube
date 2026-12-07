import { operationalEnvironment } from '../lib/runtime-config.js';
/**
 * YouTube playlist metadata and item listing.
 */
import { cache, withYtSlot, PLAYLIST_TTL } from './shared.js';
import { getClientVersion } from '../extractors.js';
import { fetchWithBodyTimeout, readBodyBounded, readJsonBounded } from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { parseEmbeddedJsonBuffer } from '../lib/upstream-parser.js';
import { createHash } from 'node:crypto';
import { channelHandleFromEndpoint } from '../lib/channel-handle.js';

interface PlaylistVideo {
  videoId: string;
  title: string;
  channelTitle: string;
  channelId: string;
  lengthText: string;
  index: number;
  available: boolean;
  unavailableReason: string;
}

interface PlaylistDetails {
  playlistId: string;
  title: string;
  channelTitle: string;
  channelId: string;
  channelHandle: string;
  itemCountText: string;
  thumbnailVideoId: string;
  items: PlaylistVideo[];
  nextPageToken: string | null;
}

interface PlaylistRequestOptions {
  priority?: 'interactive' | 'background';
}

interface PlaylistContextOptions extends PlaylistRequestOptions {
  afterIndex?: number;
}

const inFlightPlaylists = new Map<string, Promise<PlaylistDetails>>();
const playlistSingleFlight = { name: 'playlist', maxEntries: 300 } as const;
const inFlightPlaylistContinuations = new Map<string, Promise<PlaylistDetails>>();
const playlistContinuationSingleFlight = { name: 'playlist_continuation', maxEntries: 1000 } as const;
const inFlightPlaylistWindows = new Map<string, Promise<PlaylistDetails>>();
const playlistWindowSingleFlight = { name: 'playlist_window', maxEntries: 500 } as const;
const PLAYLIST_CONTINUATION_TTL_MS = Math.min(PLAYLIST_TTL,
  Math.max(60_000, Number(operationalEnvironment.PLAYLIST_CONTINUATION_TTL_MS) || 5 * 60_000));
const PLAYLIST_CONTINUATION_MAX_TOKEN_LENGTH = 4096;
const PLAYLIST_CONTEXT_MAX_CONTINUATIONS = Math.min(50,
  Math.max(1, Number(operationalEnvironment.PLAYLIST_CONTEXT_MAX_CONTINUATIONS) || 20));
const PLAYLIST_CONTEXT_EXPANSION_MS = Math.min(30_000,
  Math.max(2_000, Number(operationalEnvironment.PLAYLIST_CONTEXT_EXPANSION_MS) || 15_000));

function playlistContinuationCacheKey(playlistId: string, continuation: string, startIndex: number) {
  const tokenHash = createHash('sha256').update(continuation).digest('base64url').slice(0, 32);
  return `${playlistId}:${startIndex}:${tokenHash}`;
}

function sanitizePlaylistId(value: unknown): string {
  const playlistId = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9_-]{2,128}$/.test(playlistId)) return '';
  return playlistId;
}

function extractPlaylistId(value: unknown): string {
  const input = typeof value === 'string' ? value.trim() : '';
  if (!input) return '';
  const raw = sanitizePlaylistId(input);
  if (raw) return raw;
  try {
    const parsed = new URL(input);
    return sanitizePlaylistId(parsed.searchParams.get('list'));
  } catch {
    return '';
  }
}

function textFromRuns(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const obj = value as Record<string, unknown>;
  if (typeof obj.simpleText === 'string') return obj.simpleText;
  if (typeof obj.content === 'string') return obj.content;
  if (typeof obj.text === 'string') return obj.text;
  if (Array.isArray(obj.runs)) {
    return obj.runs
      .map((run) => (run && typeof run === 'object' && typeof (run as Record<string, unknown>).text === 'string') ? String((run as Record<string, unknown>).text) : '')
      .join('');
  }
  return '';
}

function walkTree(root: unknown, visit: (node: Record<string, unknown>) => void) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
      continue;
    }
    const obj = node as Record<string, unknown>;
    visit(obj);
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') stack.push(value);
    }
  }
}

function readEndpointBrowseId(run: unknown): string {
  if (!run || typeof run !== 'object') return '';
  const obj = run as Record<string, unknown>;
  const nav = obj.navigationEndpoint;
  if (!nav || typeof nav !== 'object') return '';
  const browse = (nav as Record<string, unknown>).browseEndpoint;
  if (!browse || typeof browse !== 'object') return '';
  const browseId = (browse as Record<string, unknown>).browseId;
  return typeof browseId === 'string' ? browseId : '';
}

function readEndpointChannelHandle(run: unknown): string {
  if (!run || typeof run !== 'object') return '';
  return channelHandleFromEndpoint((run as Record<string, unknown>).navigationEndpoint);
}

function parsePositiveIndex(value: unknown): number {
  const parsed = Number.parseInt(textFromRuns(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function readPlaylistItemIndex(video: Record<string, unknown>, fallbackIndex: number): number {
  const displayedIndex = parsePositiveIndex(video.index);
  if (displayedIndex) return displayedIndex;
  let endpointIndex = -1;
  walkTree(video, candidate => {
    if (endpointIndex >= 0) return;
    const endpoint = candidate.watchEndpoint;
    if (!endpoint || typeof endpoint !== 'object') return;
    const rawIndex = (endpoint as Record<string, unknown>).index;
    if (typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0) {
      endpointIndex = rawIndex;
    }
  });
  return endpointIndex >= 0 ? endpointIndex + 1 : fallbackIndex;
}

function parsePlaylistItems(data: unknown, startIndex = 1): { items: PlaylistVideo[]; nextPageToken: string | null } {
  const items: PlaylistVideo[] = [];
  const seenVideoIds = new Set<string>();
  let nextPageToken: string | null = null;

  walkTree(data, (node) => {
    const directContinuation = node.continuationCommand;
    if (directContinuation && typeof directContinuation === 'object' && !nextPageToken) {
      const value = (directContinuation as Record<string, unknown>).token;
      if (typeof value === 'string' && value) nextPageToken = value;
    }
    const continuation = node.continuationItemRenderer;
    if (continuation && typeof continuation === 'object' && !nextPageToken) {
      const token = (continuation as Record<string, unknown>).continuationEndpoint;
      const command = token && typeof token === 'object' ? (token as Record<string, unknown>).continuationCommand : null;
      const value = command && typeof command === 'object' ? (command as Record<string, unknown>).token : '';
      if (typeof value === 'string' && value) nextPageToken = value;
    }

    const legacyRenderer = node.playlistVideoRenderer;
    const modernRenderer = node.lockupViewModel;
    const isModernVideo = modernRenderer && typeof modernRenderer === 'object'
      && (modernRenderer as Record<string, unknown>).contentType === 'LOCKUP_CONTENT_TYPE_VIDEO';
    if ((!legacyRenderer || typeof legacyRenderer !== 'object') && !isModernVideo) return;
    const video = (isModernVideo ? modernRenderer : legacyRenderer) as Record<string, unknown>;
    const modernMetadata = isModernVideo
      ? (video.metadata as Record<string, unknown> | undefined)?.lockupMetadataViewModel as Record<string, unknown> | undefined
      : undefined;
    const rawVideoId = typeof video.videoId === 'string' ? video.videoId : '';
    const rawContentId = typeof video.contentId === 'string' ? video.contentId : '';
    const videoId = /^[A-Za-z0-9_-]{11}$/.test(rawVideoId)
      ? rawVideoId
      : /^[A-Za-z0-9_-]{11}$/.test(rawContentId) ? rawContentId : '';
    if (videoId && seenVideoIds.has(videoId)) return;
    const shortByline = video.shortBylineText && typeof video.shortBylineText === 'object'
      ? video.shortBylineText as Record<string, unknown>
      : null;
    const bylineRuns = shortByline && Array.isArray(shortByline.runs) ? shortByline.runs as unknown[] : [];
    let itemChannelId = '';
    for (const run of bylineRuns) {
      const browseId = readEndpointBrowseId(run);
      if (browseId.startsWith('UC')) {
        itemChannelId = browseId;
        break;
      }
    }
    let modernChannelTitle = '';
    let modernLengthText = '';
    if (modernMetadata) {
      walkTree(modernMetadata, candidate => {
        const browse = candidate.browseEndpoint;
        if (!itemChannelId && browse && typeof browse === 'object') {
          const browseId = (browse as Record<string, unknown>).browseId;
          if (typeof browseId === 'string' && browseId.startsWith('UC')) itemChannelId = browseId;
        }
        const contentMetadata = candidate.contentMetadataViewModel;
        if (!modernChannelTitle && contentMetadata && typeof contentMetadata === 'object') {
          const rows = (contentMetadata as Record<string, unknown>).metadataRows;
          if (Array.isArray(rows)) {
            const firstRow = rows[0] as Record<string, unknown> | undefined;
            const parts = firstRow?.metadataParts;
            if (Array.isArray(parts)) {
              const firstPart = parts[0] as Record<string, unknown> | undefined;
              modernChannelTitle = textFromRuns(firstPart?.text);
            }
          }
        }
      });
    }
    if (isModernVideo) {
      walkTree(video.contentImage, candidate => {
        if (modernLengthText) return;
        const badge = candidate.thumbnailBadgeViewModel;
        if (!badge || typeof badge !== 'object') return;
        const text = textFromRuns((badge as Record<string, unknown>).text);
        if (/^(?:\d+:)?\d{1,2}:\d{2}$/.test(text)) modernLengthText = text;
      });
    }
    const unavailableReason = textFromRuns(video.unplayableText) || textFromRuns(video.upcomingEventData) || '';
    const title = textFromRuns(video.title) || textFromRuns(modernMetadata?.title)
      || (videoId ? 'Untitled video' : 'Unavailable video');
    const available = Boolean(videoId && video.isPlayable !== false && !unavailableReason);
    if (videoId) seenVideoIds.add(videoId);
    const fallbackIndex = startIndex + items.length;
    items.push({
      videoId,
      title,
      channelTitle: textFromRuns(video.shortBylineText) || textFromRuns(video.ownerText) || modernChannelTitle,
      channelId: itemChannelId,
      lengthText: textFromRuns(video.lengthText) || modernLengthText,
      index: readPlaylistItemIndex(video, fallbackIndex),
      available,
      unavailableReason,
    });
  });

  return { items, nextPageToken };
}

function parsePlaylistInitialData(data: unknown, playlistId: string): PlaylistDetails {
  let title = '';
  let channelTitle = '';
  let channelId = '';
  let channelHandle = '';
  let itemCountText = '';

  walkTree(data, (node) => {
    const metadata = node.playlistMetadataRenderer;
    if (metadata && typeof metadata === 'object') {
      const metadataTitle = typeof (metadata as Record<string, unknown>).title === 'string'
        ? String((metadata as Record<string, unknown>).title)
        : textFromRuns((metadata as Record<string, unknown>).title);
      if (metadataTitle) title = metadataTitle;
    }

    const header = node.playlistHeaderRenderer || node.playlistSidebarPrimaryInfoRenderer;
    if (header && typeof header === 'object') {
      const h = header as Record<string, unknown>;
      if (!title) title = textFromRuns(h.title);
      if (!itemCountText) itemCountText = textFromRuns(h.numVideosText) || textFromRuns(h.stats);
      if (!channelTitle) channelTitle = textFromRuns(h.ownerText);
      const ownerRuns = (h.ownerText && typeof h.ownerText === 'object' && Array.isArray((h.ownerText as Record<string, unknown>).runs))
        ? (h.ownerText as Record<string, unknown>).runs as unknown[]
        : [];
      if (!channelId) {
        for (const run of ownerRuns) {
          const browseId = readEndpointBrowseId(run);
          if (browseId.startsWith('UC')) {
            channelId = browseId;
            channelHandle = readEndpointChannelHandle(run);
            break;
          }
        }
      }
    }

    const pageHeader = node.pageHeaderViewModel;
    if (pageHeader && typeof pageHeader === 'object') {
      const h = pageHeader as Record<string, unknown>;
      if (!title) title = textFromRuns(h.title) || textFromRuns(h.pageTitle);
    }
  });

  const { items, nextPageToken } = parsePlaylistItems(data, 1);
  const firstPlayable = items.find((item) => item.available && item.videoId);
  return {
    playlistId,
    title: title || 'Playlist',
    channelTitle,
    channelId,
    channelHandle,
    itemCountText: itemCountText || (items.length ? `${items.length} videos` : ''),
    thumbnailVideoId: firstPlayable?.videoId || '',
    items,
    nextPageToken,
  };
}

function parsePlaylistPanelData(
  data: unknown,
  playlistId: string,
  startIndex = 1,
): PlaylistDetails {
  const items: PlaylistVideo[] = [];
  const seenVideoIds = new Set<string>();
  let title = '';
  let itemCountText = '';
  walkTree(data, node => {
    const panel = node.playlistPanelRenderer;
    if (panel && typeof panel === 'object') {
      const value = panel as Record<string, unknown>;
      if (!title) title = textFromRuns(value.title);
      if (!itemCountText) {
        const count = Number(value.totalVideos) || Number(value.numItemsToShow) || 0;
        if (count > 0) itemCountText = `${count} videos`;
      }
    }
    const renderer = node.playlistPanelVideoRenderer;
    if (!renderer || typeof renderer !== 'object') return;
    const video = renderer as Record<string, unknown>;
    const videoId = typeof video.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(video.videoId)
      ? video.videoId
      : '';
    if (videoId && seenVideoIds.has(videoId)) return;
    const unavailableReason = textFromRuns(video.unplayableText);
    const available = Boolean(videoId && video.isPlayable !== false && !unavailableReason);
    if (videoId) seenVideoIds.add(videoId);
    const byline = video.longBylineText || video.shortBylineText;
    const bylineRuns = byline && typeof byline === 'object' && Array.isArray((byline as Record<string, unknown>).runs)
      ? (byline as Record<string, unknown>).runs as unknown[]
      : [];
    let channelId = '';
    for (const run of bylineRuns) {
      const browseId = readEndpointBrowseId(run);
      if (browseId.startsWith('UC')) {
        channelId = browseId;
        break;
      }
    }
    const fallbackIndex = startIndex + items.length;
    items.push({
      videoId,
      title: textFromRuns(video.title) || (videoId ? 'Untitled video' : 'Unavailable video'),
      channelTitle: textFromRuns(byline),
      channelId,
      lengthText: textFromRuns(video.lengthText),
      index: parsePositiveIndex(video.indexText) || readPlaylistItemIndex(video, fallbackIndex),
      available,
      unavailableReason,
    });
  });
  const firstPlayable = items.find(item => item.available && item.videoId);
  return {
    playlistId,
    title: title || 'Playlist',
    channelTitle: '',
    channelId: '',
    channelHandle: '',
    itemCountText: itemCountText || (items.length ? `${items.length} videos` : ''),
    thumbnailVideoId: firstPlayable?.videoId || '',
    items,
    nextPageToken: null,
  };
}

function parsePlaylistContinuationData(data: unknown, playlistId: string, startIndex = 1): PlaylistDetails {
  const { items, nextPageToken } = parsePlaylistItems(data, startIndex);
  const firstPlayable = items.find((item) => item.available && item.videoId);
  return {
    playlistId,
    title: 'Playlist',
    channelTitle: '',
    channelId: '',
    channelHandle: '',
    itemCountText: items.length ? `${items.length} videos` : '',
    thumbnailVideoId: firstPlayable?.videoId || '',
    items,
    nextPageToken,
  };
}

async function getPlaylistContinuation(
  rawPlaylistId: unknown,
  pageToken: unknown,
  startIndex = 1,
  options: PlaylistRequestOptions = {},
): Promise<PlaylistDetails> {
  const playlistId = extractPlaylistId(rawPlaylistId);
  const continuation = typeof pageToken === 'string' ? pageToken : '';
  const boundedStartIndex = Math.min(100_000, Math.max(1, Math.floor(Number(startIndex) || 1)));
  if (!playlistId || !continuation || continuation.length > PLAYLIST_CONTINUATION_MAX_TOKEN_LENGTH) {
    throw new Error('Invalid playlist continuation');
  }
  const cacheKey = playlistContinuationCacheKey(playlistId, continuation, boundedStartIndex);
  const cached = await cache.playlistContinuations.getAsync(cacheKey);
  if (cached) return cached.data as PlaylistDetails;
  return runBoundedSingleFlight(inFlightPlaylistContinuations, cacheKey, async () => {
    const shared = await cache.playlistContinuations.getAsync(cacheKey);
    if (shared) return shared.data as PlaylistDetails;
    const page = await withYtSlot(async () => {
      const res = await fetchWithBodyTimeout('https://www.youtube.com/youtubei/v1/browse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0', 'Accept-Language': '*', Referer: '', Cookie: '' },
        body: JSON.stringify({
          continuation,
          context: { client: { clientName: 'WEB', clientVersion: getClientVersion(), hl: 'en' } },
        }),
      }, { headerTimeoutMs: 10_000, bodyIdleMs: 10_000 });
      if (!res.ok) throw new Error(`YouTube playlist continuation returned ${res.status}`);
      return parsePlaylistContinuationData(
        await readJsonBounded(res, 4 * 1024 * 1024, 'playlist-continuation-response-too-large'),
        playlistId,
        boundedStartIndex,
      );
    }, options.priority || 'interactive');
    await cache.playlistContinuations.setAsync(cacheKey, {
      data: page,
      expires: Date.now() + PLAYLIST_CONTINUATION_TTL_MS,
    });
    return page;
  }, playlistContinuationSingleFlight);
}

function playlistWindowCacheKey(playlistId: string, videoId: string, requestedIndex: number) {
  return `window:${playlistId}:${videoId}:${requestedIndex}`;
}

async function getPlaylistWatchWindow(
  playlistId: string,
  videoId: string,
  requestedIndex: number,
  options: PlaylistRequestOptions,
) {
  const cacheKey = playlistWindowCacheKey(playlistId, videoId, requestedIndex);
  const cached = await cache.playlistContinuations.getAsync(cacheKey);
  if (cached && Date.now() < cached.expires) return cached.data as PlaylistDetails;
  return runBoundedSingleFlight(inFlightPlaylistWindows, cacheKey, async () => {
    const shared = await cache.playlistContinuations.getAsync(cacheKey);
    if (shared && Date.now() < shared.expires) return shared.data as PlaylistDetails;
    const window = await withYtSlot(async () => {
      const params = new URLSearchParams({
        v: videoId,
        list: playlistId,
        index: String(requestedIndex),
        hl: 'en',
        gl: 'US',
      });
      const res = await fetchWithBodyTimeout(`https://www.youtube.com/watch?${params.toString()}`, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': '*', Referer: '', Cookie: '' },
      }, { headerTimeoutMs: 10_000, bodyIdleMs: 10_000 });
      if (!res.ok) throw new Error(`YouTube playlist window returned ${res.status}`);
      const html = await readBodyBounded(res, 8 * 1024 * 1024, 'playlist-window-response-too-large');
      return parsePlaylistPanelData(await parseEmbeddedJsonBuffer(html, 'ytInitialData'), playlistId, requestedIndex);
    }, options.priority || 'background');
    if (!window.items.some(item => item.videoId === videoId)) {
      throw new Error('YouTube playlist window omitted the requested video');
    }
    await cache.playlistContinuations.setAsync(cacheKey, {
      data: window,
      expires: Date.now() + PLAYLIST_CONTINUATION_TTL_MS,
    });
    return window;
  }, playlistWindowSingleFlight);
}

async function getPlaylistDetailsAtItem(
  rawPlaylistId: unknown,
  videoId: string,
  requestedIndex = 1,
  options: PlaylistContextOptions = {},
): Promise<PlaylistDetails> {
  const playlistId = extractPlaylistId(rawPlaylistId);
  if (!playlistId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error('Invalid playlist item');
  const boundedIndex = Math.min(100_000, Math.max(1, Math.floor(Number(requestedIndex) || 1)));
  const base = await getPlaylistDetails(playlistId, options);
  const hasSuccessor = (items: PlaylistVideo[]) => {
    const current = items.find(item => item.videoId === videoId);
    return current && items.some(item => (
      item.available && item.videoId && item.index > (options.afterIndex ?? current.index)
    ));
  };
  if (hasSuccessor(base.items)) return base;

  // A watch response is position-addressed and normally returns a bounded
  // playlist panel. A reordered queue may need items past that panel, so in
  // that case follow the browse continuation chain from the base playlist.
  let window: PlaylistDetails | null = null;
  if (!base.items.some(item => item.videoId === videoId)) {
    window = await getPlaylistWatchWindow(playlistId, videoId, boundedIndex, options).catch(() => null);
    if (window && (hasSuccessor(window.items) || !base.nextPageToken)) {
      return { ...base, items: window.items, nextPageToken: window.nextPageToken };
    }
  }

  const items = base.items.slice();
  const seenVideos = new Set(items.map(item => item.videoId).filter(Boolean));
  const seenTokens = new Set<string>();
  let nextPageToken = base.nextPageToken;
  let nextStart = items.reduce((max, item) => Math.max(max, item.index), 0) + 1;
  const deadline = Date.now() + PLAYLIST_CONTEXT_EXPANSION_MS;
  for (let pageNumber = 0;
    nextPageToken && pageNumber < PLAYLIST_CONTEXT_MAX_CONTINUATIONS && Date.now() < deadline;
    pageNumber++) {
    if (seenTokens.has(nextPageToken)) break;
    seenTokens.add(nextPageToken);
    let page: PlaylistDetails;
    try {
      page = await getPlaylistContinuation(
        playlistId, nextPageToken, nextStart, { priority: options.priority || 'background' },
      );
    } catch {
      break;
    }
    for (const item of page.items) {
      nextStart = Math.max(nextStart, item.index + 1);
      if (item.videoId && seenVideos.has(item.videoId)) continue;
      if (item.videoId) seenVideos.add(item.videoId);
      items.push(item);
    }
    nextPageToken = page.nextPageToken;
    if (hasSuccessor(items)) break;
  }
  if (window && !items.some(item => item.videoId === videoId)) {
    return { ...base, items: window.items, nextPageToken: window.nextPageToken };
  }
  return { ...base, items, nextPageToken };
}

async function getPlaylistDetails(
  rawPlaylistId: unknown,
  options: PlaylistRequestOptions = {},
): Promise<PlaylistDetails> {
  const playlistId = extractPlaylistId(rawPlaylistId);
  if (!playlistId) throw new Error('Invalid playlist ID');
  const cached = await cache.playlists.getAsync(playlistId);
  if (cached && Date.now() < cached.expires) return cached.data as PlaylistDetails;
  return runBoundedSingleFlight(inFlightPlaylists, playlistId, async () => {
    const request = withYtSlot(async () => {
      const res = await fetchWithBodyTimeout(`https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}&hl=en&gl=US`, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': '*', Referer: '', Cookie: '' },
      }, { headerTimeoutMs: 10_000, bodyIdleMs: 10_000 });
      if (!res.ok) throw new Error(`YouTube playlist returned ${res.status}`);
      const html = await readBodyBounded(res, 8 * 1024 * 1024, 'playlist-page-response-too-large');
      const initialData = await parseEmbeddedJsonBuffer(html, 'ytInitialData');
      return parsePlaylistInitialData(initialData, playlistId);
    }, options.priority || 'interactive');
    const playlist = await request;
    await cache.playlists.setAsync(playlistId, { data: playlist, expires: Date.now() + PLAYLIST_TTL });
    return playlist;
  }, playlistSingleFlight);
}

export {
  extractPlaylistId,
  getPlaylistContinuation,
  getPlaylistDetails,
  getPlaylistDetailsAtItem,
  parsePlaylistContinuationData,
  parsePlaylistInitialData,
  parsePlaylistPanelData,
  playlistContinuationCacheKey,
  sanitizePlaylistId,
};
