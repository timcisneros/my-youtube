import { operationalEnvironment } from '../lib/runtime-config.js';
import { Router } from 'express';
import { createHash } from 'crypto';
import { getClientVersion, isYouTubeCdnUrl } from '../extractors.js';
import {
  fetchWithBodyTimeout,
  isTransientUpstreamError,
  readBodyBounded,
  readJsonBounded,
  retryTransientUpstream,
} from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { acquireLock, getCacheRedisClient, releaseLock } from '../lib/cache.js';
import { incrementMetric } from '../lib/performance-metrics.js';
import { cache, withYtSlot } from '../youtube/shared.js';
import { getWatchNextSnapshot } from '../youtube/watch-next.js';
import {
  channelHandleFromEndpoint,
  channelHandleFromUrl,
  normalizeChannelHandle,
} from '../lib/channel-handle.js';

const router = Router();

interface Comment {
  author: string;
  authorUrl: string;
  authorImage: string;
  text: string;
  likeCount: string;
  publishedAt: string;
  replyCount?: number;
  replyContinuation?: string;
}

interface Reply {
  author: string;
  authorUrl: string;
  authorImage: string;
  text: string;
  likeCount: string;
  publishedAt: string;
  isReply: true;
}

function channelUrl(channelId: unknown, endpoint?: unknown, author?: {
  canonicalChannelUrl?: unknown;
  channelPageUrl?: unknown;
  displayName?: unknown;
}) {
  const handle = channelHandleFromEndpoint(endpoint)
    || channelHandleFromUrl(author?.canonicalChannelUrl)
    || channelHandleFromUrl(author?.channelPageUrl)
    || normalizeChannelHandle(author?.displayName);
  const target = handle || (typeof channelId === 'string' ? channelId : '');
  return handle ? `/${handle}` : target ? `/channel/${target}` : '';
}

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const INNERTUBE_URL = 'https://www.youtube.com/youtubei/v1/next';
const COMMENT_CACHE_TTL_MS = 60_000;
const COMMENT_STALE_TTL_MS = Math.max(COMMENT_CACHE_TTL_MS,
  Number(operationalEnvironment.COMMENT_STALE_TTL_MS) || 10 * 60_000);
const COMMENT_UPSTREAM_TIMEOUT_MS = Math.max(6_000,
  Number(operationalEnvironment.COMMENT_UPSTREAM_TIMEOUT_MS) || 10_000);
const commentInflight = new Map<string, Promise<unknown>>();
const commentSingleFlight = { name: 'comments', maxEntries: 300 } as const;
const CHAT_IMAGE_CACHE_TTL_MS = 24 * 60 * 60_000;
const CHAT_IMAGE_CACHE_MAX_BYTES = Math.max(8 * 1024 * 1024,
  Number(operationalEnvironment.CHAT_IMAGE_CACHE_MAX_BYTES) || 48 * 1024 * 1024);
const CHAT_IMAGE_MAX_BYTES = Math.max(128 * 1024,
  Number(operationalEnvironment.CHAT_IMAGE_MAX_BYTES) || 1536 * 1024);
const chatImageCache = new Map<string, {
  body: Buffer;
  contentType: string;
  etag: string;
  expires: number;
}>();
const chatImageInflight = new Map<string, Promise<{
  status: number;
  body?: Buffer;
  contentType?: string;
  etag?: string;
  expires?: number;
}>>();
const chatImageSingleFlight = { name: 'chat_images', maxEntries: 200 } as const;
let chatImageCacheBytes = 0;
const CHAT_IMAGE_REDIS_PREFIX = 'chat-image:v1:';

function compactCommentCacheKey(key: string) {
  return createHash('sha256').update(key).digest('base64url');
}

function getCachedChatImage(key: string) {
  const cached = chatImageCache.get(key);
  if (!cached) return null;
  if (cached.expires <= Date.now()) {
    chatImageCache.delete(key);
    chatImageCacheBytes = Math.max(0, chatImageCacheBytes - cached.body.byteLength);
    return null;
  }
  // Refresh insertion order so eviction follows actual use rather than the
  // order a high-volume chat happened to introduce authors.
  chatImageCache.delete(key);
  chatImageCache.set(key, cached);
  return cached;
}

function cacheChatImage(key: string, value: NonNullable<ReturnType<typeof getCachedChatImage>>) {
  if (value.body.byteLength > CHAT_IMAGE_CACHE_MAX_BYTES) return;
  const previous = chatImageCache.get(key);
  if (previous) chatImageCacheBytes = Math.max(0, chatImageCacheBytes - previous.body.byteLength);
  chatImageCache.delete(key);
  chatImageCache.set(key, value);
  chatImageCacheBytes += value.body.byteLength;
  while (chatImageCacheBytes > CHAT_IMAGE_CACHE_MAX_BYTES && chatImageCache.size) {
    const oldestKey = chatImageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = chatImageCache.get(oldestKey);
    chatImageCache.delete(oldestKey);
    if (oldest) chatImageCacheBytes = Math.max(0, chatImageCacheBytes - oldest.body.byteLength);
    incrementMetric('chat_image_cache_evictions_total', { reason: 'byte_limit' });
  }
}

async function fetchChatImage(url: string) {
  const upstream = await fetchWithBodyTimeout(url, {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': '*', Referer: '', Cookie: '' },
  }, { headerTimeoutMs: 8000, bodyIdleMs: 8000 });
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    return { status: upstream.status };
  }
  const contentType = String(upstream.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    await upstream.body?.cancel().catch(() => {});
    return { status: 502 };
  }
  const body = await readBodyBounded(upstream, CHAT_IMAGE_MAX_BYTES, 'chat-image-too-large');
  return {
    status: 200,
    body,
    contentType,
    etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 24)}"`,
  };
}

function packSharedChatImage(image: NonNullable<ReturnType<typeof getCachedChatImage>>) {
  const header = Buffer.from(JSON.stringify({
    contentType: image.contentType,
    etag: image.etag,
    expires: image.expires,
  }) + '\n');
  return Buffer.concat([header, image.body], header.byteLength + image.body.byteLength);
}

function unpackSharedChatImage(value: Buffer) {
  if (!value.length || value.byteLength > CHAT_IMAGE_MAX_BYTES + 1024) return null;
  const separator = value.indexOf(10);
  if (separator < 2 || separator > 1024) return null;
  try {
    const header = JSON.parse(value.subarray(0, separator).toString('utf8')) as {
      contentType?: unknown;
      etag?: unknown;
      expires?: unknown;
    };
    const contentType = typeof header.contentType === 'string' ? header.contentType : '';
    const etag = typeof header.etag === 'string' ? header.etag : '';
    const expires = Number(header.expires);
    const body = value.subarray(separator + 1);
    if (!contentType.startsWith('image/') || !/^"[A-Za-z0-9_-]{20,40}"$/.test(etag)
      || !Number.isFinite(expires) || expires <= Date.now() || !body.length
      || body.byteLength > CHAT_IMAGE_MAX_BYTES) return null;
    return { body, contentType, etag, expires };
  } catch {
    return null;
  }
}

async function getSharedChatImage(key: string) {
  const redis = getCacheRedisClient();
  if (!redis) return null;
  try {
    const packed = await redis.getBuffer(CHAT_IMAGE_REDIS_PREFIX + key);
    const image = packed ? unpackSharedChatImage(packed) : null;
    incrementMetric('chat_image_cache_requests_total', { result: image ? 'l2_hit' : 'l2_miss' });
    return image;
  } catch {
    incrementMetric('chat_image_cache_requests_total', { result: 'l2_error' });
    return null;
  }
}

async function setSharedChatImage(key: string, image: NonNullable<ReturnType<typeof getCachedChatImage>>) {
  const redis = getCacheRedisClient();
  if (!redis) return;
  const remaining = image.expires - Date.now();
  if (remaining <= 0) return;
  await redis.set(CHAT_IMAGE_REDIS_PREFIX + key, packSharedChatImage(image), 'PX', remaining).catch(() => {
    incrementMetric('chat_image_cache_requests_total', { result: 'l2_error' });
  });
}

function chatImageDelay(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function loadChatImage(key: string, url: string) {
  let shared = await getSharedChatImage(key);
  if (shared) return { status: 200, ...shared };

  const token = await acquireLock(`chat-image:${key}`, 12_000, 'best-effort');
  if (!token) {
    // Another worker owns the cold fetch. Give its L2 publication a bounded
    // head start before falling back locally so an unhealthy owner cannot
    // hold the image request indefinitely.
    for (let attempt = 0; attempt < 8; attempt++) {
      await chatImageDelay(125);
      shared = await getSharedChatImage(key);
      if (shared) return { status: 200, ...shared };
    }
  }
  try {
    const fetched = await fetchChatImage(url);
    if (fetched.status !== 200 || !fetched.body || !fetched.contentType || !fetched.etag) return fetched;
    const image = {
      body: fetched.body,
      contentType: fetched.contentType,
      etag: fetched.etag,
      expires: Date.now() + CHAT_IMAGE_CACHE_TTL_MS,
    };
    await setSharedChatImage(key, image);
    return { status: 200, ...image };
  } finally {
    if (token) await releaseLock(`chat-image:${key}`, token);
  }
}

async function cachedCommentRequest<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const compactKey = compactCommentCacheKey(key);
  const cached = await cache.comments.getAsync(compactKey);
  const freshUntil = Number(cached?.freshUntil ?? cached?.expires);
  if (cached && Date.now() < freshUntil) return cached.data;
  return runBoundedSingleFlight(commentInflight as Map<string, Promise<T>>, compactKey, async () => {
    try {
      const data = await fn();
      const now = Date.now();
      await cache.comments.setAsync(compactKey, {
        data,
        freshUntil: now + COMMENT_CACHE_TTL_MS,
        expires: now + COMMENT_STALE_TTL_MS,
      });
      return data;
    } catch (error) {
      if (cached) {
        incrementMetric('comment_stale_fallbacks_total', { reason: 'upstream_error' });
        return cached.data;
      }
      throw error;
    }
  }, commentSingleFlight);
}
function getInnertubeContext() {
  return {
    client: {
      clientName: 'WEB',
      clientVersion: getClientVersion(),
      hl: 'en',
      gl: 'US'
    }
  };
}

async function getInitialCommentsState(videoId) {
  let snapshot = await getWatchNextSnapshot(videoId);
  if (!snapshot.commentContinuation && snapshot.commentsState === 'unknown') {
    snapshot = await getWatchNextSnapshot(videoId, { forceRefresh: true });
  }
  return snapshot;
}

async function fetchInnertubeContinuation(token: string, label: 'comments' | 'replies') {
  return retryTransientUpstream(() => withYtSlot(async () => {
    const response = await fetchWithBodyTimeout(INNERTUBE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0', 'Accept-Language': '*', 'Referer': '', 'Cookie': '' },
      body: JSON.stringify({ context: getInnertubeContext(), continuation: token }),
    }, {
      headerTimeoutMs: COMMENT_UPSTREAM_TIMEOUT_MS,
      bodyIdleMs: COMMENT_UPSTREAM_TIMEOUT_MS,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`YouTube ${label} returned ${response.status}`);
    }
    return readJsonBounded(response, 4 * 1024 * 1024, `${label}-response-too-large`);
  }), { attempts: 2, baseDelayMs: 200 });
}

function parseCommentItems(continuationItems, mutations) {
  const comments: Comment[] = [];
  let nextPageToken = null;
  let totalCount = null;
  const mutationMap = {};
  for (const m of mutations) {
    if (m.entityKey) mutationMap[m.entityKey] = m.payload;
  }
  for (const item of continuationItems) {
    if (item.continuationItemRenderer) {
      const cmd = item.continuationItemRenderer.continuationEndpoint?.continuationCommand
        || item.continuationItemRenderer.button?.buttonRenderer?.command?.continuationCommand;
      if (cmd) nextPageToken = cmd.token;
      continue;
    }
    const header = item.commentsHeaderRenderer;
    if (header) {
      const countText = header.countText?.runs?.map(r => r.text).join('')
        || header.commentsCount?.simpleText || '';
      if (countText) totalCount = countText;
      continue;
    }
    const thread = item.commentThreadRenderer;
    if (!thread) continue;

    let replyContinuation = null;
    let replyCount = 0;
    const replies = thread.replies?.commentRepliesRenderer;
    if (replies) {
      for (const c of replies.contents || []) {
        const token = c.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token
          || c.continuationItemRenderer?.button?.buttonRenderer?.command?.continuationCommand?.token;
        if (token) { replyContinuation = token; break; }
      }
      // Reply count from the "View N replies" button text
      const viewReplies = replies.viewReplies?.buttonRenderer?.text;
      const countText = viewReplies?.runs?.map(r => r.text).join('') || viewReplies?.simpleText || '';
      const countMatch = countText.match(/(\d+)/);
      if (countMatch) replyCount = parseInt(countMatch[1], 10);
    }

    const renderer = thread.comment?.commentRenderer;
    if (renderer) {
      if (!replyCount && renderer.replyCount) replyCount = renderer.replyCount;
      const browseId = renderer.authorEndpoint?.browseEndpoint?.browseId || '';
      comments.push({
        author: renderer.authorText?.simpleText || '',
        authorUrl: channelUrl(
          browseId,
          renderer.authorEndpoint,
          { displayName: renderer.authorText?.simpleText || '' },
        ),
        authorImage: renderer.authorThumbnail?.thumbnails?.slice(-1)[0]?.url || '',
        text: escapeHtml((renderer.contentText?.runs || []).map(r => r.text).join('')),
        likeCount: renderer.voteCount?.simpleText || '0',
        publishedAt: renderer.publishedTimeText?.runs?.[0]?.text || '',
        replyCount: replyCount || undefined,
        replyContinuation: replyContinuation || undefined
      });
      continue;
    }
    const vm = thread.commentViewModel?.commentViewModel;
    if (!vm) continue;
    const entity = mutationMap[vm.commentKey]?.commentEntityPayload;
    if (!entity) continue;
    const props = entity.properties;
    const toolbar = entity.toolbar;
    const author = entity.author;
    const channelId = author?.channelId || '';
    if (!replyContinuation) {
      const replyVm = thread.commentViewModel?.commentViewModel?.repliesViewModel;
      if (replyVm) {
        replyContinuation = replyVm.continuationToken || null;
        if (!replyCount && replyVm.replyCount) replyCount = replyVm.replyCount;
      }
    }
    if (!replyCount && toolbar?.replyCount) replyCount = parseInt(toolbar.replyCount, 10);
    comments.push({
      author: author?.displayName || '',
      authorUrl: channelUrl(channelId, undefined, author),
      authorImage: author?.avatarThumbnailUrl || '',
      text: escapeHtml(props?.content?.content || ''),
      likeCount: toolbar?.likeCountNotliked || toolbar?.likeCountLiked || '0',
      publishedAt: props?.publishedTime || '',
      replyCount: replyCount || undefined,
      replyContinuation: replyContinuation || undefined
    });
  }
  const result: { comments: Comment[]; nextPageToken: string | null; totalCount?: string | null } = { comments, nextPageToken };
  if (totalCount) result.totalCount = totalCount;
  return result;
}

function parseReplyItems(items, mutations) {
  const replies: Reply[] = [];
  let nextReplyToken = null;
  const mutationMap = {};
  for (const m of mutations) {
    if (m.entityKey) mutationMap[m.entityKey] = m.payload;
  }
  for (const item of items) {
    if (item.continuationItemRenderer) {
      const cmd = item.continuationItemRenderer.continuationEndpoint?.continuationCommand
        || item.continuationItemRenderer.button?.buttonRenderer?.command?.continuationCommand;
      if (cmd) nextReplyToken = cmd.token;
      continue;
    }
    const renderer = item.commentRenderer;
    if (renderer) {
      const browseId = renderer.authorEndpoint?.browseEndpoint?.browseId || '';
      replies.push({
        author: renderer.authorText?.simpleText || '',
        authorUrl: channelUrl(
          browseId,
          renderer.authorEndpoint,
          { displayName: renderer.authorText?.simpleText || '' },
        ),
        authorImage: renderer.authorThumbnail?.thumbnails?.slice(-1)[0]?.url || '',
        text: escapeHtml((renderer.contentText?.runs || []).map(r => r.text).join('')),
        likeCount: renderer.voteCount?.simpleText || '0',
        publishedAt: renderer.publishedTimeText?.runs?.[0]?.text || '',
        isReply: true
      });
      continue;
    }
    const vm = item.commentViewModel?.commentViewModel || item.commentViewModel;
    if (!vm || !vm.commentKey) continue;
    const entity = mutationMap[vm.commentKey]?.commentEntityPayload;
    if (!entity) continue;
    const props = entity.properties;
    const toolbar = entity.toolbar;
    const author = entity.author;
    const channelId = author?.channelId || '';
    replies.push({
      author: author?.displayName || '',
      authorUrl: channelUrl(channelId, undefined, author),
      authorImage: author?.avatarThumbnailUrl || '',
      text: escapeHtml(props?.content?.content || ''),
      likeCount: toolbar?.likeCountNotliked || toolbar?.likeCountLiked || '0',
      publishedAt: props?.publishedTime || '',
      isReply: true
    });
  }
  return { replies, nextReplyToken };
}

async function fetchReplies(token) {
  const data = await fetchInnertubeContinuation(token, 'replies');
  const endpoints = data?.onResponseReceivedEndpoints || [];
  let allItems = [];
  for (const ep of endpoints) {
    const items = ep.reloadContinuationItemsCommand?.continuationItems
      || ep.appendContinuationItemsCommand?.continuationItems
      || ep.appendContinuationItemsAction?.continuationItems;
    if (items) allItems.push(...items);
  }
  const mutations = data?.frameworkUpdates?.entityBatchUpdate?.mutations || [];
  return parseReplyItems(allItems, mutations);
}

async function fetchCommentsContinuation(token, hop = 0, seen = new Set<string>()) {
  if (hop >= 3 || seen.has(token)) return { comments: [], nextPageToken: null };
  seen.add(token);
  const data = await fetchInnertubeContinuation(token, 'comments');
  const endpoints = data?.onResponseReceivedEndpoints || [];
  let allItems = [];
  for (const ep of endpoints) {
    const items = ep.reloadContinuationItemsCommand?.continuationItems
      || ep.appendContinuationItemsCommand?.continuationItems
      || ep.appendContinuationItemsAction?.continuationItems;
    if (items) allItems.push(...items);
  }
  if (allItems.length && allItems.every(i => i.commentsHeaderRenderer || i.continuationItemRenderer)) {
    for (const item of allItems) {
      if (item.continuationItemRenderer) {
        const nextToken = item.continuationItemRenderer.continuationEndpoint?.continuationCommand?.token
          || item.continuationItemRenderer.button?.buttonRenderer?.command?.continuationCommand?.token;
        if (nextToken) return fetchCommentsContinuation(nextToken, hop + 1, seen);
      }
    }
  }
  const mutations = data?.frameworkUpdates?.entityBatchUpdate?.mutations || [];
  if (allItems.length) {
    return parseCommentItems(allItems, mutations);
  }
  return { comments: [], nextPageToken: null };
}

async function getComments(videoId, pageToken) {
  const key = pageToken ? `page:${pageToken}` : `video:${videoId}`;
  return cachedCommentRequest(key, async () => {
    if (pageToken) return fetchCommentsContinuation(pageToken);
    const snapshot = await getInitialCommentsState(videoId);
    if (snapshot.commentsState === 'disabled') {
      return { comments: [], nextPageToken: null, disabled: true };
    }
    if (!snapshot.commentContinuation) {
      const error = new Error('comments-continuation-temporarily-unavailable');
      (error as Error & { code?: string }).code = 'COMMENTS_CONTINUATION_UNAVAILABLE';
      throw error;
    }
    try {
      return await fetchCommentsContinuation(snapshot.commentContinuation);
    } catch (error) {
      // A cached Watch Next page can outlive its opaque continuation. Refresh
      // the producer once and retry only when YouTube issued a different token.
      const refreshed = await getWatchNextSnapshot(videoId, { forceRefresh: true }).catch(() => null);
      if (refreshed?.commentContinuation
        && refreshed.commentContinuation !== snapshot.commentContinuation) {
        return fetchCommentsContinuation(refreshed.commentContinuation);
      }
      throw error;
    }
  });
}

router.get('/replies', async (req, res) => {
  try {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (!token || token.length > 4096) return res.status(400).json({ error: 'Missing or invalid token' });
    const result = await cachedCommentRequest(`replies:${token}`, () => fetchReplies(token));
    res.json(result);
  } catch (err) {
    console.error('Replies error:', err.message);
    res.json({
      replies: [],
      nextReplyToken: null,
      error: isTransientUpstreamError(err) || err.code === 'COMMENTS_CONTINUATION_UNAVAILABLE'
        ? 'temporarily_unavailable'
        : 'unavailable',
    });
  }
});

router.get('/:videoId', async (req, res) => {
  try {
    if (!/^[A-Za-z0-9_-]{11}$/.test(req.params.videoId)) return res.status(400).json({ error: 'Invalid video ID' });
    const pageToken = typeof req.query.pageToken === 'string' && req.query.pageToken.length <= 4096
      ? req.query.pageToken
      : '';
    const data = await getComments(req.params.videoId, pageToken);
    res.json(data);
  } catch (err) {
    console.error('Comments error:', err.code || '', err.errors?.[0]?.reason || '', err.message);
    res.json({
      comments: [],
      nextPageToken: null,
      error: isTransientUpstreamError(err) || err.code === 'COMMENTS_CONTINUATION_UNAVAILABLE'
        ? 'temporarily_unavailable'
        : 'unavailable',
    });
  }
});

// Proxy avatar images to avoid broken cross-origin requests
router.get('/avatar/:encoded', async (req, res) => {
  try {
    const url = decodeURIComponent(req.params.encoded);
    if (!isYouTubeCdnUrl(url)) {
      return res.status(400).end();
    }
    const key = compactCommentCacheKey(url);
    let image = getCachedChatImage(key);
    if (image) {
      incrementMetric('chat_image_cache_requests_total', { result: 'hit' });
    } else {
      incrementMetric('chat_image_cache_requests_total', { result: 'miss' });
      const fetched = await runBoundedSingleFlight(
        chatImageInflight,
        key,
        () => loadChatImage(key, url),
        chatImageSingleFlight,
      );
      if (fetched.status !== 200 || !fetched.body || !fetched.contentType || !fetched.etag) {
        return res.status(fetched.status).end();
      }
      image = { body: fetched.body, contentType: fetched.contentType, etag: fetched.etag,
        expires: fetched.expires || Date.now() + CHAT_IMAGE_CACHE_TTL_MS };
      cacheChatImage(key, image);
    }
    res.set({
      'Content-Type': image.contentType,
      'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
      ETag: image.etag,
    });
    if (req.headers['if-none-match'] === image.etag) return res.status(304).end();
    return res.send(image.body);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
    if (!res.headersSent) res.status(502).end();
  }
});

export default router;
export {
  getSharedChatImage as getSharedChatImageForTest,
  setSharedChatImage as setSharedChatImageForTest,
};
