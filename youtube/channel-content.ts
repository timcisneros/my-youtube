/**
 * Typed, on-demand channel content browsing.
 *
 * Every public channel tab shares one bounded Innertube transport and one
 * continuation implementation, but each content type keeps its own parser.
 * Nothing here polls: a browse request only runs for an explicit page visit.
 */
import { createHash } from 'node:crypto';
import { getClientVersion } from '../extractors.js';
import { channelHandleFromUrl } from '../lib/channel-handle.js';
import { fetchWithBodyTimeout, readJsonBounded } from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { parseRelativeActivityTime } from '../lib/subscription-activity.js';
import {
  CHANNEL_CONTENT_TABS,
  type ChannelContentItem,
  type ChannelContentTab,
  type ChannelPlayableContent,
  type ChannelPlaylistContent,
  type ChannelPostContent,
} from '../types.js';
import { publishBrowseChannelInfo } from './channel.js';
import { getChannelAboutMetadata } from './channel-about.js';
import { parseChannelBrowseMetadata, type ChannelBrowseInfo } from './channel-metadata.js';
import { fetchChannelRSS } from './rss.js';
import { cache, CHANNEL_CONTENT_TTL, CHANNEL_TTL, withYtSlot } from './shared.js';

const CHANNEL_TAB_PARAMS: Record<ChannelContentTab, string> = {
  videos: 'EgZ2aWRlb3PyBgQKAjoA',
  shorts: 'EgZzaG9ydHPyBgUKA5oBAA%3D%3D',
  live: 'EgdzdHJlYW1z8gYECgJ6AA%3D%3D',
  posts: 'Egljb21tdW5pdHnyBgQKAkoA',
  playlists: 'EglwbGF5bGlzdHPyBgQKAkIA',
};
const CHANNEL_CONTINUATION_TTL = 60 * 1000;
const CHANNEL_UNAVAILABLE_TTL = 30 * 1000;
const channelContentInflight = new Map<string, Promise<ChannelContentPage>>();
const channelContentSingleFlight = { name: 'channel_content', maxEntries: 300 } as const;

type GenericObject = Record<string, unknown>;
type ChannelContentLoadState = 'ok' | 'rss-fallback' | 'unavailable';

interface ChannelContentPage {
  items: ChannelContentItem[];
  nextPageToken: string | null;
  availableTabs: ChannelContentTab[] | null;
  handle: string;
  channelInfo: ChannelBrowseInfo | null;
  loadState: ChannelContentLoadState;
}

function asObject(value: unknown): GenericObject | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as GenericObject
    : null;
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value;
  const object = asObject(value);
  if (!object) return '';
  if (typeof object.simpleText === 'string') return object.simpleText;
  if (typeof object.content === 'string') return object.content;
  if (typeof object.text === 'string') return object.text;
  if (Array.isArray(object.runs)) {
    return object.runs.map(run => textValue(run)).join('');
  }
  return '';
}

function walkObjects(root: unknown, visit: (value: GenericObject) => void) {
  const pending: unknown[] = [root];
  const visited = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || visited.has(value)) continue;
    visited.add(value);
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index--) pending.push(value[index]);
      continue;
    }
    const object = value as GenericObject;
    visit(object);
    const children = Object.values(object);
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
  }
}

function firstVideoId(root: unknown): string {
  let videoId = '';
  walkObjects(root, object => {
    if (videoId) return;
    for (const key of ['videoRenderer', 'watchEndpoint', 'reelWatchEndpoint']) {
      const candidate = asObject(object[key]);
      if (candidate && typeof candidate.videoId === 'string') {
        videoId = candidate.videoId;
        return;
      }
    }
  });
  return videoId;
}

function metadataTexts(root: unknown): string[] {
  const values: string[] = [];
  walkObjects(root, object => {
    const value = textValue(object);
    if (value && !values.includes(value)) values.push(value);
  });
  return values;
}

function likelyPublishedText(root: unknown): string {
  return metadataTexts(root).find(value =>
    /(?:ago|streamed|premiered|scheduled|live|today|yesterday|\d{4})/i.test(value),
  ) || '';
}

function parseVideoRenderer(
  renderer: GenericObject,
  tab: Extract<ChannelContentTab, 'videos' | 'shorts' | 'live'>,
): ChannelPlayableContent | null {
  const videoId = typeof renderer.videoId === 'string' ? renderer.videoId : '';
  if (!videoId) return null;
  return {
    kind: tab === 'shorts' ? 'short' : tab === 'live' ? 'stream' : 'video',
    videoId,
    title: textValue(renderer.title) || textValue(renderer.headline) || videoId,
    publishedAt: textValue(renderer.publishedTimeText) || likelyPublishedText(renderer.metadata),
    canonicalPath: `/watch?v=${encodeURIComponent(videoId)}`,
  };
}

function playableFromWrapper(
  wrapper: GenericObject,
  tab: Extract<ChannelContentTab, 'videos' | 'shorts' | 'live'>,
): ChannelPlayableContent | null {
  for (const key of ['videoRenderer', 'gridVideoRenderer', 'reelItemRenderer']) {
    const renderer = asObject(wrapper[key]);
    if (renderer) {
      const parsed = parseVideoRenderer(renderer, tab);
      if (parsed) return parsed;
    }
  }

  const short = asObject(wrapper.shortsLockupViewModel);
  if (short) {
    const entityId = typeof short.entityId === 'string'
      ? short.entityId.replace(/^shorts-shelf-item-/, '')
      : '';
    const videoId = entityId || firstVideoId(short);
    if (videoId) {
      const overlay = asObject(short.overlayMetadata);
      const secondaryText = textValue(overlay?.secondaryText);
      return {
        kind: tab === 'live' ? 'stream' : tab === 'videos' ? 'video' : 'short',
        videoId,
        title: textValue(overlay?.primaryText) || textValue(short.title) || videoId,
        publishedAt: /(?:ago|streamed|premiered|scheduled|today|yesterday|\d{4})/i.test(secondaryText)
          ? secondaryText
          : '',
        canonicalPath: `/watch?v=${encodeURIComponent(videoId)}`,
      };
    }
  }

  const lockup = asObject(wrapper.lockupViewModel);
  if (lockup && lockup.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
    const videoId = typeof lockup.contentId === 'string' ? lockup.contentId : firstVideoId(lockup);
    if (!videoId) return null;
    const metadata = asObject(asObject(lockup.metadata)?.lockupMetadataViewModel);
    return {
      kind: tab === 'shorts' ? 'short' : tab === 'live' ? 'stream' : 'video',
      videoId,
      title: textValue(metadata?.title) || videoId,
      publishedAt: likelyPublishedText(metadata),
      canonicalPath: `/watch?v=${encodeURIComponent(videoId)}`,
    };
  }
  return null;
}

function postFromWrapper(wrapper: GenericObject, now: number): ChannelPostContent | null {
  const post = asObject(wrapper.backstagePostRenderer);
  if (!post) return null;
  const postId = typeof post.postId === 'string' ? post.postId : '';
  if (!postId) return null;
  const description = textValue(post.contentText);
  const publishedText = textValue(post.publishedTimeText);
  const attachmentVideoId = firstVideoId(post.backstageAttachment);
  return {
    kind: 'post',
    postId,
    title: description.slice(0, 160) || 'Channel post',
    description,
    publishedAt: parseRelativeActivityTime(publishedText, now),
    publishedText,
    voteCount: textValue(post.voteCount),
    ...(attachmentVideoId ? { attachmentVideoId } : {}),
  };
}

function thumbnailVideoId(root: unknown): string {
  let result = firstVideoId(root);
  if (result) return result;
  walkObjects(root, object => {
    if (result) return;
    const url = typeof object.url === 'string' ? object.url : '';
    const match = url.match(/\/vi(?:_webp)?\/([A-Za-z0-9_-]{6,})\//);
    if (match) result = match[1];
  });
  return result;
}

function playlistEntryPoint(root: unknown, playlistId: string): { videoId: string; index: number } | null {
  let result: { videoId: string; index: number } | null = null;
  walkObjects(root, object => {
    if (result) return;
    const endpoint = asObject(object.watchEndpoint);
    if (!endpoint || endpoint.playlistId !== playlistId) return;
    const videoId = typeof endpoint.videoId === 'string' ? endpoint.videoId : '';
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return;
    const zeroBasedIndex = Number(endpoint.index);
    result = {
      videoId,
      index: Number.isInteger(zeroBasedIndex) && zeroBasedIndex >= 0 ? zeroBasedIndex + 1 : 1,
    };
  });
  return result;
}

function playlistFromWrapper(wrapper: GenericObject): ChannelPlaylistContent | null {
  const lockup = asObject(wrapper.lockupViewModel);
  if (lockup && lockup.contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST') {
    const playlistId = typeof lockup.contentId === 'string' ? lockup.contentId : '';
    if (!playlistId) return null;
    const metadata = asObject(asObject(lockup.metadata)?.lockupMetadataViewModel);
    const itemCountText = metadataTexts(lockup.contentImage).find(value => /\bvideos?\b/i.test(value))
      || metadataTexts(metadata).find(value => /\bvideos?\b/i.test(value))
      || '';
    const thumbnailId = thumbnailVideoId(lockup.contentImage);
    const entryPoint = playlistEntryPoint(lockup.rendererContext, playlistId);
    return {
      kind: 'playlist',
      playlistId,
      title: textValue(metadata?.title) || 'Playlist',
      itemCountText,
      ...(thumbnailId ? { thumbnailVideoId: thumbnailId } : {}),
      ...(entryPoint ? {
        firstVideoId: entryPoint.videoId,
        firstVideoIndex: entryPoint.index,
      } : {}),
      canonicalPath: entryPoint
        ? `/watch?v=${encodeURIComponent(entryPoint.videoId)}&list=${encodeURIComponent(playlistId)}&index=${entryPoint.index}`
        : `/playlist?list=${encodeURIComponent(playlistId)}`,
    };
  }

  const playlist = asObject(wrapper.gridPlaylistRenderer) || asObject(wrapper.playlistRenderer);
  if (!playlist) return null;
  const playlistId = typeof playlist.playlistId === 'string' ? playlist.playlistId : '';
  if (!playlistId) return null;
  const thumbnailId = thumbnailVideoId(playlist.thumbnailRenderer || playlist.thumbnail);
  const entryPoint = playlistEntryPoint(playlist, playlistId);
  return {
    kind: 'playlist',
    playlistId,
    title: textValue(playlist.title) || 'Playlist',
    itemCountText: textValue(playlist.videoCountText) || textValue(playlist.videoCountShortText),
    ...(thumbnailId ? { thumbnailVideoId: thumbnailId } : {}),
    ...(entryPoint ? {
      firstVideoId: entryPoint.videoId,
      firstVideoIndex: entryPoint.index,
    } : {}),
    canonicalPath: entryPoint
      ? `/watch?v=${encodeURIComponent(entryPoint.videoId)}&list=${encodeURIComponent(playlistId)}&index=${entryPoint.index}`
      : `/playlist?list=${encodeURIComponent(playlistId)}`,
  };
}

function parseChannelContentItems(
  contents: unknown[],
  tab: ChannelContentTab,
  now = Date.now(),
): ChannelContentItem[] {
  const result: ChannelContentItem[] = [];
  const seen = new Set<string>();
  for (const content of contents) {
    walkObjects(content, wrapper => {
      let parsed: ChannelContentItem | null = null;
      if (tab === 'posts') parsed = postFromWrapper(wrapper, now);
      else if (tab === 'playlists') parsed = playlistFromWrapper(wrapper);
      else parsed = playableFromWrapper(wrapper, tab);
      if (!parsed) return;
      const identity = parsed.kind === 'post'
        ? `post:${parsed.postId}`
        : parsed.kind === 'playlist'
          ? `playlist:${parsed.playlistId}`
          : `video:${parsed.videoId}`;
      if (seen.has(identity)) return;
      seen.add(identity);
      result.push(parsed);
    });
  }
  return result;
}

function tabFromTitle(value: unknown): ChannelContentTab | null {
  const title = textValue(value).trim().toLocaleLowerCase('en-US');
  if (title === 'videos') return 'videos';
  if (title === 'shorts') return 'shorts';
  if (title === 'live' || title === 'streams') return 'live';
  if (title === 'posts' || title === 'community') return 'posts';
  if (title === 'playlists') return 'playlists';
  return null;
}

function browseTabs(data: unknown): unknown[] {
  const payload = asObject(data);
  const contents = asObject(payload?.contents);
  const twoColumn = asObject(contents?.twoColumnBrowseResultsRenderer);
  const singleColumn = asObject(contents?.singleColumnBrowseResultsRenderer);
  if (Array.isArray(twoColumn?.tabs)) return twoColumn.tabs;
  if (Array.isArray(singleColumn?.tabs)) return singleColumn.tabs;
  return [];
}

function selectedTabContents(data: unknown, requestedTab: ChannelContentTab) {
  const availableTabs: ChannelContentTab[] = [];
  let selected = false;
  let contents: unknown[] = [];
  for (const rawTab of browseTabs(data)) {
    const renderer = asObject(asObject(rawTab)?.tabRenderer);
    if (!renderer) continue;
    const mappedTab = tabFromTitle(renderer.title);
    if (mappedTab && !availableTabs.includes(mappedTab)) availableTabs.push(mappedTab);
    if (renderer.selected !== true) continue;
    selected = mappedTab === requestedTab;
    if (!selected) continue;
    const content = asObject(renderer.content);
    const richGrid = asObject(content?.richGridRenderer);
    const grid = asObject(content?.gridRenderer);
    const sectionList = asObject(content?.sectionListRenderer);
    if (Array.isArray(richGrid?.contents)) contents = richGrid.contents;
    else if (Array.isArray(grid?.items)) contents = grid.items;
    else if (Array.isArray(sectionList?.contents)) contents = sectionList.contents;
    else if (content) contents = [content];
  }
  return { availableTabs, contents, selected };
}

function extractChannelContinuationItems(data: unknown): unknown[] {
  const items: unknown[] = [];
  const seen = new Set<object>();
  const append = (values: unknown) => {
    if (!Array.isArray(values)) return;
    for (const value of values) {
      if (value && typeof value === 'object') {
        if (seen.has(value)) continue;
        seen.add(value);
      }
      items.push(value);
    }
  };
  walkObjects(data, object => {
    const action = asObject(object.appendContinuationItemsAction);
    const richGrid = asObject(object.richGridContinuation);
    const grid = asObject(object.gridContinuation);
    const sectionList = asObject(object.sectionListContinuation);
    const itemSection = asObject(object.itemSectionContinuation);
    append(action?.continuationItems);
    append(richGrid?.contents);
    append(grid?.items);
    append(sectionList?.contents);
    append(itemSection?.contents);
  });
  return items;
}

function extractChannelContinuationToken(root: unknown): string | null {
  let token = '';
  walkObjects(root, object => {
    if (token) return;
    const command = asObject(object.continuationCommand);
    if (command && typeof command.token === 'string') token = command.token;
  });
  return token || null;
}

async function fetchChannelBrowse(channelId: string, pageToken: string | null, tab: ChannelContentTab) {
  const body = pageToken
    ? { continuation: pageToken, context: { client: { clientName: 'WEB', clientVersion: getClientVersion(), hl: 'en' } } }
    : { browseId: channelId, params: CHANNEL_TAB_PARAMS[tab], context: { client: { clientName: 'WEB', clientVersion: getClientVersion(), hl: 'en' } } };
  return withYtSlot(async () => {
    const response = await fetchWithBodyTimeout('https://www.youtube.com/youtubei/v1/browse', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
        'Accept-Language': '*',
        Referer: '',
        Cookie: '',
      },
      body: JSON.stringify(body),
    }, { headerTimeoutMs: 10_000, bodyIdleMs: 10_000 });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`YouTube channel browse returned ${response.status}`);
    }
    return readJsonBounded(response, 6 * 1024 * 1024, 'channel-content-response-too-large');
  });
}

async function loadChannelContent(
  channelId: string,
  pageToken: string | null,
  tab: ChannelContentTab,
): Promise<ChannelContentPage> {
  let channelInfo: ChannelBrowseInfo | null = null;
  const cachedTabs = pageToken ? await cache.channelTabs.getAsync(channelId) : null;
  let availableTabs: ChannelContentTab[] | null = Array.isArray(cachedTabs?.data)
    ? cachedTabs.data.filter(isChannelContentTab)
    : null;
  let handle = '';
  try {
    const data = await fetchChannelBrowse(channelId, pageToken, tab);
    let contents: unknown[];
    let selected = true;
    if (pageToken) {
      contents = extractChannelContinuationItems(data);
    } else {
      channelInfo = parseChannelBrowseMetadata(data, channelId);
      const aboutInfo = await getChannelAboutMetadata(channelId, data).catch(() => null);
      if (channelInfo && aboutInfo) channelInfo = { ...channelInfo, ...aboutInfo };
      if (channelInfo) publishBrowseChannelInfo(channelInfo);
      const firstPage = selectedTabContents(data, tab);
      contents = firstPage.contents;
      selected = firstPage.selected;
      availableTabs = firstPage.availableTabs;
      cache.channelTabs.set(channelId, {
        data: availableTabs,
        expires: Date.now() + CHANNEL_TTL,
      });
      const payload = asObject(data);
      const metadata = asObject(asObject(payload?.metadata)?.channelMetadataRenderer);
      handle = channelHandleFromUrl(metadata?.vanityChannelUrl)
        || channelInfo?.channelHandle
        || '';
    }
    if (selected) {
      return {
        items: parseChannelContentItems(contents, tab),
        nextPageToken: extractChannelContinuationToken(contents),
        availableTabs,
        handle,
        channelInfo,
        loadState: 'ok',
      };
    }
    // A successful browse response that does not advertise the requested tab
    // is an authoritative empty result, not an infrastructure failure.
    if (availableTabs && !availableTabs.includes(tab)) {
      return {
        items: [],
        nextPageToken: null,
        availableTabs,
        handle,
        channelInfo,
        loadState: 'ok',
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[channel-content] ${tab} browse failed for ${channelId}: ${message}`);
  }

  // Atom is a videos-only degraded source. It must never be allowed to
  // masquerade as Shorts, Live, Posts, or Playlists.
  if (tab === 'videos' && !pageToken) {
    try {
      const rss = await fetchChannelRSS(channelId);
      return {
        items: rss.items.map(entry => ({
          kind: 'video' as const,
          videoId: entry.videoId,
          title: entry.title,
          publishedAt: entry.publishedAt,
          canonicalPath: `/watch?v=${encodeURIComponent(entry.videoId)}`,
        })),
        nextPageToken: null,
        availableTabs,
        handle: '',
        channelInfo,
        loadState: 'rss-fallback',
      };
    } catch {}
  }

  return {
    items: [],
    nextPageToken: null,
    availableTabs,
    handle,
    channelInfo,
    loadState: 'unavailable',
  };
}

function isChannelContentTab(value: unknown): value is ChannelContentTab {
  return typeof value === 'string' && (CHANNEL_CONTENT_TABS as readonly string[]).includes(value);
}

async function getChannelContent(channelId: string, pageToken: string | null, tab: ChannelContentTab) {
  const pageKey = pageToken
    ? createHash('sha256').update(pageToken).digest('base64url').slice(0, 22)
    : 'first';
  const cacheKey = `${channelId}:${tab}:${pageKey}`;
  const cached = await cache.channelContent.getAsync(cacheKey);
  if (cached && Date.now() < cached.expires) return cached.data as ChannelContentPage;

  return runBoundedSingleFlight(channelContentInflight, cacheKey, async () => {
    const result = await loadChannelContent(channelId, pageToken, tab);
    const ttl = result.loadState === 'unavailable'
      ? CHANNEL_UNAVAILABLE_TTL
      : pageToken ? CHANNEL_CONTINUATION_TTL : CHANNEL_CONTENT_TTL;
    cache.channelContent.set(cacheKey, { data: result, expires: Date.now() + ttl });
    return result;
  }, channelContentSingleFlight);
}

export {
  extractChannelContinuationItems,
  extractChannelContinuationToken,
  getChannelContent,
  isChannelContentTab,
  parseChannelContentItems,
  selectedTabContents,
  tabFromTitle,
};
export type { ChannelContentLoadState, ChannelContentPage };
