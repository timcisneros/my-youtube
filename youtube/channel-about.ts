import { getClientVersion } from '../extractors.js';
import { fetchWithBodyTimeout, readJsonBounded } from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { cache, withYtSlot } from './shared.js';

interface ChannelExternalLink {
  title: string;
  url: string;
}

interface ChannelAboutInfo {
  description?: string;
  country?: string;
  joinedDateText?: string;
  viewCountText?: string;
  subscriberCountText?: string;
  videoCountText?: string;
  links: ChannelExternalLink[];
}

type GenericObject = Record<string, unknown>;

const CHANNEL_ABOUT_TTL = 6 * 60 * 60 * 1000;
const CHANNEL_ABOUT_MISS_TTL = 5 * 60 * 1000;
const CHANNEL_ABOUT_MAX_TOKENS = 2;
const channelAboutInflight = new Map<string, Promise<ChannelAboutInfo | null>>();
const channelAboutSingleFlight = { name: 'channel_about', maxEntries: 300 } as const;

function asObject(value: unknown): GenericObject | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as GenericObject
    : null;
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value;
  const object = asObject(value);
  if (!object) return '';
  if (typeof object.content === 'string') return object.content;
  if (typeof object.simpleText === 'string') return object.simpleText;
  if (typeof object.text === 'string') return object.text;
  if (Array.isArray(object.runs)) return object.runs.map(textValue).join('');
  return '';
}

function walkObjects(root: unknown, visit: (value: GenericObject) => boolean | void) {
  const pending: unknown[] = [root];
  const visited = new Set<object>();
  while (pending.length && visited.size < 5_000) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || visited.has(value)) continue;
    visited.add(value);
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index--) pending.push(value[index]);
      continue;
    }
    const object = value as GenericObject;
    if (visit(object)) return;
    const children = Object.values(object);
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
  }
}

function directExternalUrl(rawUrl: string): string {
  if (!rawUrl || rawUrl.length > 8_192) return '';
  try {
    let parsed = new URL(rawUrl);
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if ((hostname === 'youtube.com' || hostname.endsWith('.youtube.com'))
      && parsed.pathname === '/redirect') {
      const destination = parsed.searchParams.get('q');
      if (!destination) return '';
      parsed = new URL(destination);
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    const destinationHost = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (destinationHost === 'youtube.com' || destinationHost.endsWith('.youtube.com')
      || destinationHost === 'youtu.be' || destinationHost.endsWith('.youtu.be')) return '';
    const result = parsed.toString();
    return result.length <= 4_096 ? result : '';
  } catch {
    return '';
  }
}

function externalLinkUrl(root: unknown): string {
  let result = '';
  walkObjects(root, object => {
    const metadata = asObject(object.webCommandMetadata);
    const endpoint = asObject(object.urlEndpoint);
    const candidate = typeof metadata?.url === 'string'
      ? metadata.url
      : typeof endpoint?.url === 'string' ? endpoint.url : '';
    if (!candidate) return false;
    result = directExternalUrl(candidate);
    return Boolean(result);
  });
  return result;
}

function parseChannelAboutMetadata(data: unknown): ChannelAboutInfo | null {
  let about: GenericObject | null = null;
  walkObjects(data, object => {
    const candidate = asObject(object.aboutChannelViewModel);
    if (!candidate) return false;
    about = candidate;
    return true;
  });
  if (!about) return null;

  const aboutView = about as GenericObject;
  const links: ChannelExternalLink[] = [];
  const rawLinks = Array.isArray(aboutView.links) ? aboutView.links : [];
  for (const rawLink of rawLinks) {
    const link = asObject(asObject(rawLink)?.channelExternalLinkViewModel);
    if (!link) continue;
    const title = textValue(link.title).trim().slice(0, 120);
    const url = externalLinkUrl(link.link);
    if (title && url && !links.some(existing => existing.url === url)) links.push({ title, url });
  }

  const country = textValue(aboutView.country).trim().slice(0, 120);
  const joinedDateText = textValue(aboutView.joinedDateText).trim().slice(0, 120);
  const viewCountText = textValue(aboutView.viewCountText).trim().slice(0, 120);
  const subscriberCountText = textValue(aboutView.subscriberCountText).trim().slice(0, 120);
  const videoCountText = textValue(aboutView.videoCountText).trim().slice(0, 120);
  const description = textValue(aboutView.description).trim();
  if (!description && !country && !joinedDateText && !viewCountText && !subscriberCountText
    && !videoCountText && links.length === 0) return null;
  return {
    ...(description ? { description } : {}),
    ...(country ? { country } : {}),
    ...(joinedDateText ? { joinedDateText } : {}),
    ...(viewCountText ? { viewCountText } : {}),
    ...(subscriberCountText ? { subscriberCountText } : {}),
    ...(videoCountText ? { videoCountText } : {}),
    links,
  };
}

function extractChannelAboutTokens(initialData: unknown): string[] {
  const payload = asObject(initialData);
  const tokens: string[] = [];
  walkObjects(payload?.header, object => {
    const command = asObject(object.continuationCommand);
    const token = typeof command?.token === 'string' ? command.token : '';
    if (token && token.length <= 16_384 && !tokens.includes(token)) tokens.push(token);
    return tokens.length >= CHANNEL_ABOUT_MAX_TOKENS;
  });
  return tokens;
}

async function fetchChannelAbout(token: string): Promise<ChannelAboutInfo | null> {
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
      body: JSON.stringify({
        continuation: token,
        context: { client: { clientName: 'WEB', clientVersion: getClientVersion(), hl: 'en' } },
      }),
    }, { headerTimeoutMs: 8_000, bodyIdleMs: 8_000 });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`YouTube channel About returned ${response.status}`);
    }
    return parseChannelAboutMetadata(
      await readJsonBounded(response, 1024 * 1024, 'channel-about-response-too-large'),
    );
  });
}

async function getChannelAboutMetadata(
  channelId: string,
  initialData: unknown,
): Promise<ChannelAboutInfo | null> {
  const cached = await cache.channelAbout.getAsync(channelId);
  if (cached && Date.now() < cached.expires) return cached.data as ChannelAboutInfo | null;

  return runBoundedSingleFlight(channelAboutInflight, channelId, async () => {
    const tokens = extractChannelAboutTokens(initialData);
    let result: ChannelAboutInfo | null = null;
    for (const token of tokens) {
      try {
        result = await fetchChannelAbout(token);
      } catch {}
      if (result) break;
    }
    cache.channelAbout.set(channelId, {
      data: result,
      expires: Date.now() + (result ? CHANNEL_ABOUT_TTL : CHANNEL_ABOUT_MISS_TTL),
    });
    return result;
  }, channelAboutSingleFlight);
}

export {
  directExternalUrl,
  extractChannelAboutTokens,
  getChannelAboutMetadata,
  parseChannelAboutMetadata,
};
export type { ChannelAboutInfo, ChannelExternalLink };
