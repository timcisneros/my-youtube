/**
 * Channel identity and metadata.
 */
import { mediaMetadataDatabase as db } from '../lib/database-repositories.js';
import { cache, withYtSlot, CHANNEL_TTL, CHANNEL_HANDLE_TTL } from './shared.js';
import { fetchChannelRSS } from './rss.js';
import { getClientVersion, isYouTubeCdnUrl } from '../extractors.js';
import { fetchWithBodyTimeout, readJsonBounded, readTextBounded } from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { normalizeChannelHandle } from '../lib/channel-handle.js';

const CHANNEL_NEGATIVE_TTL = 5 * 60 * 1000;
const channelInfoInflight = new Map<string, Promise<{
  channelId: string;
  channelHandle?: string;
  title: string;
  thumbnail: string;
  description?: string;
}>>();
const channelInfoSingleFlight = { name: 'channel_info', maxEntries: 300 } as const;
const channelHandleInflight = new Map<string, Promise<string | null>>();
const channelHandleSingleFlight = { name: 'channel_handle', maxEntries: 300 } as const;

function trustedChannelThumbnail(value: unknown): string {
  if (typeof value !== 'string' || !isYouTubeCdnUrl(value)) return '';
  try {
    return new URL(value).protocol === 'https:' ? value : '';
  } catch {
    return '';
  }
}

function publishBrowseChannelInfo(channelInfo) {
  if (!channelInfo?.title || !channelInfo?.thumbnail) return;
  cache.channelInfo.set(channelInfo.channelId, {
    data: channelInfo,
    expires: Date.now() + CHANNEL_TTL,
  });
  void Promise.resolve(db.upsertChannel(
    channelInfo.channelId,
    channelInfo.title,
    channelInfo.thumbnail,
    channelInfo.channelHandle || '',
    channelInfo.description || '',
  )).catch(() => {});
  if (channelInfo.channelHandle) {
    void cache.channelHandles.setAsync(channelInfo.channelHandle.toLocaleLowerCase('en-US'), {
      data: { channelId: channelInfo.channelId },
      expires: Date.now() + CHANNEL_HANDLE_TTL,
    }).catch(() => {});
  }
}

// Fetch channel avatar via Innertube browse API (lightweight JSON, ~15KB)
// Falls back to page scrape if the API fails.
async function fetchChannelThumbnail(channelId) {
  return withYtSlot(() => _fetchChannelThumbnailInner(channelId));
}
async function _fetchChannelThumbnailInner(channelId) {
  // Strategy 1: Innertube browse API — fast, reliable, returns structured JSON
  try {
    const resp = await fetchWithBodyTimeout('https://www.youtube.com/youtubei/v1/browse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0', 'Accept-Language': '*', Referer: '', Cookie: '' },
      body: JSON.stringify({
        browseId: channelId,
        context: { client: { clientName: 'WEB', clientVersion: getClientVersion(), hl: 'en' } },
      }),
    }, { headerTimeoutMs: 6000, bodyIdleMs: 6000 });
    if (resp.ok) {
      const data = await readJsonBounded(resp, 512 * 1024, 'channel-thumbnail-response-too-large');
      const url = data?.metadata?.channelMetadataRenderer?.avatar?.thumbnails?.[0]?.url
        || data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.image?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image?.sources?.[0]?.url;
      if (url) return url;
    } else await resp.body?.cancel().catch(() => {});
  } catch {}

  // Strategy 2: Page scrape fallback — matches both yt3.googleusercontent.com and yt3.ggpht.com
  try {
    const res = await fetchWithBodyTimeout(`https://www.youtube.com/channel/${channelId}`, {
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': '*', Referer: '', Cookie: '' }
    }, { headerTimeoutMs: 8000, bodyIdleMs: 8000 });
    if (!res.ok) return '';
    const html = await readTextBounded(res, 4 * 1024 * 1024, 'channel-page-response-too-large');
    const match = html.match(/https:\/\/yt[0-9]*\.(googleusercontent|ggpht)\.com\/[^"\\]+/);
    return match ? match[0] : '';
  } catch {
    return '';
  }
}

// Get channel info — memory cache -> DB channels -> DB subscriptions -> RSS -> scrape
async function _getChannelInfo(channelId) {
  // Try DB channels table
  const [storedChannel, sub] = await Promise.all([
    db.getChannel(channelId),
    db.getSubByChannel(channelId),
  ]);
  const ch = storedChannel;
  const storedThumbnail = trustedChannelThumbnail(ch?.thumbnail);
  if (ch && ch.title && storedThumbnail) {
    const data = { ...ch, thumbnail: storedThumbnail };
    cache.channelInfo.set(channelId, { data, expires: Date.now() + CHANNEL_TTL });
    return data;
  }

  // Try DB subscriptions table
  const subscriptionThumbnail = trustedChannelThumbnail(sub?.thumbnail);
  if (sub && sub.title && subscriptionThumbnail) {
    const data = { channelId, title: sub.title, thumbnail: subscriptionThumbnail, channelHandle: ch?.channelHandle || '' };
    await db.upsertChannel(channelId, data.title, data.thumbnail, data.channelHandle);
    cache.channelInfo.set(channelId, { data, expires: Date.now() + CHANNEL_TTL });
    return data;
  }

  // Fetch title and thumbnail in parallel
  const needsTitle = !(ch && ch.title) && !(sub && sub.title);
  const needsThumb = !storedThumbnail && !subscriptionThumbnail;
  const [fetchedTitle, fetchedThumb] = await Promise.all([
    needsTitle ? fetchChannelRSS(channelId).then(r => r.channelTitle).catch(() => '') : '',
    needsThumb ? fetchChannelThumbnail(channelId) : '',
  ]);
  const title = (ch && ch.title) || (sub && sub.title) || fetchedTitle || 'Unknown Channel';
  const thumbnail = storedThumbnail || subscriptionThumbnail || trustedChannelThumbnail(fetchedThumb);
  const data = { channelId, title, thumbnail, channelHandle: ch?.channelHandle || '' };
  await db.upsertChannel(channelId, title, thumbnail, data.channelHandle);
  const ttl = thumbnail && title !== 'Unknown Channel' ? CHANNEL_TTL : CHANNEL_NEGATIVE_TTL;
  cache.channelInfo.set(channelId, { data, expires: Date.now() + ttl });
  return data;
}

async function getChannelInfo(channelId) {
  const cached = await cache.channelInfo.getAsync(channelId);
  if (cached && Date.now() < cached.expires) {
    const thumbnail = trustedChannelThumbnail(cached.data?.thumbnail);
    if (thumbnail) return { ...cached.data, thumbnail };
  }
  return runBoundedSingleFlight(channelInfoInflight, channelId, () => _getChannelInfo(channelId), channelInfoSingleFlight);
}

async function resolveChannelHandle(rawHandle: string) {
  const handle = normalizeChannelHandle(rawHandle);
  if (!handle) return null;
  const cacheKey = handle.toLocaleLowerCase('en-US');
  const cached = await cache.channelHandles.getAsync(cacheKey);
  if (cached && Date.now() < cached.expires) return cached.data.channelId || null;

  return runBoundedSingleFlight(channelHandleInflight, cacheKey, async () => {
    let channelId: string | null = null;
    try {
      const resp = await withYtSlot(() => fetchWithBodyTimeout(
        'https://www.youtube.com/youtubei/v1/navigation/resolve_url',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
          body: JSON.stringify({
            url: `https://www.youtube.com/${handle}`,
            context: { client: { clientName: 'WEB', clientVersion: getClientVersion(), hl: 'en' } },
          }),
        },
        { headerTimeoutMs: 8000, bodyIdleMs: 8000 },
      ));
      if (resp.ok) {
        const data = await readJsonBounded(resp, 512 * 1024, 'channel-resolve-response-too-large');
        const resolved = data?.endpoint?.browseEndpoint?.browseId;
        if (typeof resolved === 'string' && /^UC[A-Za-z0-9_-]{20,30}$/.test(resolved)) channelId = resolved;
      } else {
        await resp.body?.cancel().catch(() => {});
      }
    } catch {
      channelId = null;
    }
    await cache.channelHandles.setAsync(cacheKey, {
      data: { channelId },
      expires: Date.now() + (channelId ? CHANNEL_HANDLE_TTL : CHANNEL_NEGATIVE_TTL),
    });
    return channelId;
  }, channelHandleSingleFlight);
}

export {
  getChannelInfo,
  publishBrowseChannelInfo,
  resolveChannelHandle,
  trustedChannelThumbnail,
};
