import { operationalEnvironment } from '../lib/runtime-config.js';
import { createHash } from 'node:crypto';
import { getInnertubeWebConfig, USER_AGENT } from '../extractors.js';
import {
  fetchWithBodyTimeout,
  readBodyBounded,
  readJsonBounded,
  retryTransientUpstream,
} from '../lib/bounded-fetch.js';
import { runBoundedSingleFlight } from '../lib/bounded-singleflight.js';
import { parseEmbeddedJsonBuffer } from '../lib/upstream-parser.js';
import { withYtSlot } from './shared.js';
import { getWatchNextSnapshot } from './watch-next.js';

type LiveChatMode = 'live' | 'replay';

class LiveChatContinuationRejectedError extends Error {
  constructor(status: number) {
    super(`YouTube live chat returned ${status}`);
    this.name = 'LiveChatContinuationRejectedError';
  }
}

type LiveChatBadgeType = 'owner' | 'moderator' | 'member' | 'verified' | 'top-fan' | 'other';

interface LiveChatAuthorBadge {
  label: string;
  type: LiveChatBadgeType;
  imageUrl: string;
}

interface LiveChatMessageRun {
  type: 'text' | 'emoji';
  text: string;
  url?: string;
  imageUrl?: string;
  isCustomEmoji?: boolean;
}

interface LiveChatColors {
  headerBackground?: string;
  headerText?: string;
  bodyBackground?: string;
  bodyText?: string;
  authorText?: string;
  amountText?: string;
  timestampText?: string;
}

interface LiveChatMessage {
  id: string;
  type: 'message' | 'paid' | 'membership' | 'sticker' | 'system';
  author: string;
  authorChannelId: string;
  authorImage: string;
  authorBadges: LiveChatAuthorBadge[];
  message: string;
  messageRuns: LiveChatMessageRun[];
  amount: string;
  timestamp: string;
  timestampText: string;
  offsetMs: number | null;
  stickerImage: string;
  stickerLabel: string;
  colors: LiveChatColors;
}

interface LiveChatPage {
  messages: LiveChatMessage[];
  removedIds: string[];
  continuation: string | null;
  timeoutMs: number;
  status: 'active' | 'ended' | 'unavailable';
  mode: LiveChatMode;
}

const LIVE_CHAT_URL = 'https://www.youtube.com/youtubei/v1/live_chat/get_live_chat';
const LIVE_CHAT_REPLAY_URL = 'https://www.youtube.com/youtubei/v1/live_chat/get_live_chat_replay';
const LIVE_CHAT_TIMEOUT_MS = Math.max(6_000, Number(operationalEnvironment.LIVE_CHAT_TIMEOUT_MS) || 12_000);
const liveChatInflight = new Map<string, Promise<LiveChatPage>>();
const liveChatSingleFlight = { name: 'live_chat', maxEntries: 500 } as const;

function cleanText(value: unknown, maxLength = 5_000) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/[\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '')
    .slice(0, maxLength);
}

function imageFromThumbnails(value): string {
  const thumbnails = Array.isArray(value?.thumbnails) ? value.thumbnails : [];
  return cleanText(thumbnails.slice(-1)?.[0]?.url, 2_000);
}

function linkFromRun(run): string {
  const raw = cleanText(
    run?.navigationEndpoint?.urlEndpoint?.url
      || run?.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url,
    2_000,
  );
  if (!raw) return '';
  try {
    const parsed = new URL(raw, 'https://www.youtube.com');
    const redirected = /(?:^|\.)youtube\.com$/i.test(parsed.hostname)
      && parsed.pathname === '/redirect' ? parsed.searchParams.get('q') : '';
    const destination = redirected ? new URL(redirected) : parsed;
    if (!['http:', 'https:'].includes(destination.protocol)) return '';
    return cleanText(destination.href, 2_000);
  } catch {
    return '';
  }
}

function messageRunsFromValue(value): LiveChatMessageRun[] {
  if (!value) return [];
  if (typeof value === 'string') {
    const text = cleanText(value);
    return text ? [{ type: 'text', text }] : [];
  }
  if (typeof value.simpleText === 'string') {
    const text = cleanText(value.simpleText);
    return text ? [{ type: 'text', text }] : [];
  }
  const runs = Array.isArray(value.runs) ? value.runs : [];
  const normalized: LiveChatMessageRun[] = [];
  let remaining = 5_000;
  for (const run of runs.slice(0, 250)) {
    if (remaining <= 0) break;
    if (typeof run?.text === 'string') {
      const url = linkFromRun(run);
      let text = cleanText(run.text, remaining);
      if (url && /(?:…|\.\.\.)\s*$/.test(text)) text = cleanText(url, remaining);
      if (text) normalized.push({ type: 'text', text, ...(url ? { url } : {}) });
      remaining -= text.length;
      continue;
    }
    const emoji = run?.emoji;
    if (!emoji) continue;
    const label = cleanText(emoji?.shortcuts?.[0]
      || emoji?.accessibility?.accessibilityData?.label
      || emoji?.image?.accessibility?.accessibilityData?.label
      || emoji?.emojiId
      || 'Emoji', Math.min(200, remaining));
    const isCustomEmoji = emoji?.isCustomEmoji === true;
    // Browsers render ordinary Unicode emoji directly. Shipping their Google
    // Fonts thumbnails bloats every chat page and creates proxy requests that
    // are guaranteed to fall back to the same text.
    const imageUrl = isCustomEmoji ? imageFromThumbnails(emoji?.image) : '';
    normalized.push({
      type: 'emoji',
      text: label,
      ...(imageUrl ? { imageUrl } : {}),
      ...(isCustomEmoji ? { isCustomEmoji: true } : {}),
    });
    remaining -= label.length;
  }
  return normalized;
}

function textFromRuns(value): string {
  return cleanText(messageRunsFromValue(value).map(run => run.text).join(''));
}

function badgeType(iconType: unknown, label: string): LiveChatBadgeType {
  const value = `${String(iconType || '')} ${label}`.toLowerCase();
  if (/owner/.test(value)) return 'owner';
  if (/moderator/.test(value)) return 'moderator';
  if (/member|sponsor/.test(value)) return 'member';
  if (/verified/.test(value)) return 'verified';
  if (/top.?fan|leaderboard|rank/.test(value)) return 'top-fan';
  return 'other';
}

function parseAuthorBadges(value): LiveChatAuthorBadge[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).flatMap(item => {
    const renderer = item?.liveChatAuthorBadgeRenderer;
    if (!renderer) return [];
    const label = cleanText(
      renderer.tooltip || renderer.accessibility?.accessibilityData?.label,
      100,
    );
    const iconType = renderer.icon?.iconType || '';
    const imageUrl = imageFromThumbnails(renderer.customThumbnail);
    if (!label && !iconType && !imageUrl) return [];
    return [{
      label: label || cleanText(iconType, 100) || 'Badge',
      type: badgeType(iconType, label),
      imageUrl,
    }];
  });
}

function colorFromArgb(value: unknown): string {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) return '';
  const color = numeric >>> 0;
  const red = (color >>> 16) & 255;
  const green = (color >>> 8) & 255;
  const blue = color & 255;
  const alpha = color > 0xffffff ? ((color >>> 24) & 255) / 255 : 1;
  if (alpha >= 0.999) {
    return `#${red.toString(16).padStart(2, '0')}${green.toString(16).padStart(2, '0')}${blue.toString(16).padStart(2, '0')}`;
  }
  return `rgba(${red}, ${green}, ${blue}, ${Math.round(alpha * 1_000) / 1_000})`;
}

function rendererColors(renderer): LiveChatColors {
  const values: Array<[keyof LiveChatColors, unknown]> = [
    ['headerBackground', renderer.headerBackgroundColor ?? renderer.moneyChipBackgroundColor],
    ['headerText', renderer.headerTextColor],
    ['bodyBackground', renderer.bodyBackgroundColor ?? renderer.backgroundColor],
    ['bodyText', renderer.bodyTextColor],
    ['authorText', renderer.authorNameTextColor],
    ['amountText', renderer.purchaseAmountTextColor ?? renderer.moneyChipTextColor],
    ['timestampText', renderer.timestampColor],
  ];
  const result: LiveChatColors = {};
  for (const [key, raw] of values) {
    const color = colorFromArgb(raw);
    if (color) result[key] = color;
  }
  return result;
}

function continuationFromResponse(data): { continuation: string | null; timeoutMs: number } {
  const continuations = data?.continuationContents?.liveChatContinuation?.continuations || [];
  for (const item of continuations) {
    const continuationData = item?.invalidationContinuationData
      || item?.timedContinuationData
      || item?.reloadContinuationData
      || item?.liveChatReplayContinuationData;
    if (!continuationData?.continuation) continue;
    const requestedTimeout = Number(
      continuationData.timeoutMs ?? continuationData.timeUntilLastMessageMsec,
    );
    return {
      continuation: continuationData.continuation,
      timeoutMs: Number.isFinite(requestedTimeout)
        ? Math.max(1_000, Math.min(10_000, requestedTimeout))
        : 2_000,
    };
  }
  return { continuation: null, timeoutMs: 2_000 };
}

function unfilteredChatContinuation(data): string | null {
  const items = data?.continuationContents?.liveChatContinuation?.header
    ?.liveChatHeaderRenderer?.viewSelector?.sortFilterSubMenuRenderer?.subMenuItems;
  if (!Array.isArray(items) || items.length < 2) return null;
  const selected = items.find(item => /live chat/i.test(textFromRuns(item?.title))) || items[1];
  return selected?.continuation?.reloadContinuationData?.continuation
    || selected?.continuationEndpoint?.continuationCommand?.token
    || null;
}

function rendererFromItem(item) {
  const entries: Array<[string, LiveChatMessage['type']]> = [
    ['liveChatTextMessageRenderer', 'message'],
    ['liveChatPaidMessageRenderer', 'paid'],
    ['liveChatMembershipItemRenderer', 'membership'],
    ['liveChatPaidStickerRenderer', 'sticker'],
    ['liveChatSponsorshipsGiftPurchaseAnnouncementRenderer', 'membership'],
    ['liveChatSponsorshipsGiftRedemptionAnnouncementRenderer', 'membership'],
    ['liveChatDonationAnnouncementRenderer', 'paid'],
    // Viewer engagement renderers are YouTube UI boilerplate (for example,
    // "Live chat replay is on"). They are repeated across replay bootstrap
    // windows and are not part of the actual chat timeline.
    ['liveChatModeChangeMessageRenderer', 'system'],
  ];
  for (const [key, type] of entries) {
    if (item?.[key]) return { renderer: item[key], type };
  }
  return null;
}

function parseMessage(item, offsetMs: number | null, fallbackIndex: number): LiveChatMessage | null {
  const found = rendererFromItem(item);
  if (!found) return null;
  const { renderer, type } = found;
  const sponsorshipHeader = renderer.header?.liveChatSponsorshipsHeaderRenderer || {};
  const timestampUsec = Number(renderer.timestampUsec || sponsorshipHeader.timestampUsec);
  const timestampDate = new Date(timestampUsec / 1_000);
  const timestamp = Number.isFinite(timestampUsec) && timestampUsec > 0
    && Number.isFinite(timestampDate.getTime())
    ? timestampDate.toISOString() : '';
  const author = cleanText(textFromRuns(renderer.authorName || sponsorshipHeader.authorName), 300);
  const messageValues = [
    renderer.message,
    renderer.headerPrimaryText,
    renderer.headerSubtext,
    renderer.primaryText,
    sponsorshipHeader.primaryText,
    sponsorshipHeader.secondaryText,
    renderer.text,
  ];
  let messageRuns: LiveChatMessageRun[] = [];
  for (const value of messageValues) {
    messageRuns = messageRunsFromValue(value);
    if (messageRuns.length) break;
  }
  const stickerLabel = cleanText(renderer.sticker?.accessibility?.accessibilityData?.label, 500);
  const stickerImage = imageFromThumbnails(renderer.sticker);
  const message = cleanText(messageRuns.map(run => run.text).join(''))
    || stickerLabel || (stickerImage ? 'Super Sticker' : '');
  if (!author && !message && !stickerImage) return null;
  const authorBadges = parseAuthorBadges(renderer.authorBadges || sponsorshipHeader.authorBadges);
  const authorImage = imageFromThumbnails(renderer.authorPhoto || sponsorshipHeader.authorPhoto);
  const id = cleanText(renderer.id, 300)
    || createHash('sha256')
      .update(`${timestamp}|${offsetMs ?? ''}|${author}|${message}|${fallbackIndex}`)
      .digest('base64url')
      .slice(0, 24);
  return {
    id,
    type,
    author,
    authorChannelId: cleanText(renderer.authorExternalChannelId, 200),
    authorImage: cleanText(authorImage, 2_000),
    authorBadges,
    message,
    messageRuns,
    amount: cleanText(textFromRuns(renderer.purchaseAmountText), 100),
    timestamp,
    timestampText: cleanText(textFromRuns(renderer.timestampText || sponsorshipHeader.timestampText), 100),
    offsetMs,
    stickerImage,
    stickerLabel,
    colors: rendererColors(renderer),
  };
}

function parseLiveChatResponse(data, mode: LiveChatMode): LiveChatPage {
  const messages: LiveChatMessage[] = [];
  const removedIds = new Set<string>();
  const sourceActions = data?.continuationContents?.liveChatContinuation?.actions || [];
  let fallbackIndex = 0;

  function parseAction(action, replayOffset: number | null) {
    const removedId = action?.removeChatItemAction?.targetItemId
      || action?.markChatItemAsDeletedAction?.targetItemId;
    if (removedId && removedIds.size < 500) removedIds.add(cleanText(removedId, 300));
    for (const id of action?.markChatItemsByAuthorAsDeletedAction?.deletedMessageIds || []) {
      if (removedIds.size >= 500) break;
      removedIds.add(cleanText(id, 300));
    }
    const item = action?.addChatItemAction?.item
      || action?.replaceChatItemAction?.replacementItem
      || action?.addBannerToLiveChatCommand?.bannerRenderer?.liveChatBannerRenderer?.contents;
    if (!item) return;
    const parsed = parseMessage(item, replayOffset, fallbackIndex++);
    if (parsed) messages.push(parsed);
  }

  for (const action of sourceActions) {
    const replay = action?.replayChatItemAction;
    if (replay) {
      const offset = Number(replay.videoOffsetTimeMsec);
      const replayOffset = Number.isFinite(offset) && offset >= 0 ? offset : null;
      for (const nested of replay.actions || []) {
        parseAction(nested, replayOffset);
        if (messages.length >= 250) break;
      }
    } else {
      parseAction(action, null);
    }
    if (messages.length >= 250) break;
  }

  const next = continuationFromResponse(data);
  const unfilteredContinuation = unfilteredChatContinuation(data);
  if (unfilteredContinuation) {
    next.continuation = unfilteredContinuation;
  }
  return {
    messages,
    removedIds: [...removedIds],
    continuation: next.continuation,
    timeoutMs: next.timeoutMs,
    status: next.continuation ? 'active' : 'ended',
    mode,
  };
}

function innertubeContext(clientVersion: string, visitorData: string) {
  return {
    client: {
      clientName: 'WEB',
      clientVersion,
      hl: 'en',
      gl: 'US',
      ...(visitorData ? { visitorData } : {}),
    },
  };
}

async function requestLiveChatPage(
  continuation: string,
  mode: LiveChatMode,
  offsetMs: number,
): Promise<LiveChatPage> {
  const config = await getInnertubeWebConfig();
  const body: Record<string, unknown> = {
    context: innertubeContext(config.clientVersion, config.visitorData),
    continuation,
  };
  if (mode === 'replay') {
    // Keep a small overlap around the current playback position. YouTube's
    // replay continuation can otherwise skip the first messages after a seek;
    // stable message IDs make the overlap safe to deduplicate in the client.
    body.currentPlayerState = { playerOffsetMs: String(Math.max(0, Math.floor(offsetMs) - 5_000)) };
  }
  const endpointBase = mode === 'replay' ? LIVE_CHAT_REPLAY_URL : LIVE_CHAT_URL;
  const endpoint = `${endpointBase}?key=${encodeURIComponent(config.apiKey)}`;
  return retryTransientUpstream(() => withYtSlot(async () => {
    const response = await fetchWithBodyTimeout(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        'Accept-Language': '*',
        ...(config.visitorData ? { 'X-Goog-Visitor-Id': config.visitorData } : {}),
        Referer: '',
        Cookie: '',
      },
      body: JSON.stringify(body),
    }, {
      headerTimeoutMs: LIVE_CHAT_TIMEOUT_MS,
      bodyIdleMs: LIVE_CHAT_TIMEOUT_MS,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 400 || response.status === 410) {
        throw new LiveChatContinuationRejectedError(response.status);
      }
      throw new Error(`YouTube live chat returned ${response.status}`);
    }
    const data = await readJsonBounded(response, 4 * 1024 * 1024, 'live-chat-response-too-large');
    return parseLiveChatResponse(data, mode);
  }), { attempts: 2, baseDelayMs: 200 });
}

async function requestInitialLiveChatPage(
  continuation: string,
  mode: LiveChatMode,
): Promise<LiveChatPage> {
  const pageName = mode === 'replay' ? 'live_chat_replay' : 'live_chat';
  const url = `https://www.youtube.com/${pageName}?continuation=${encodeURIComponent(continuation)}`;
  return retryTransientUpstream(() => withYtSlot(async () => {
    const response = await fetchWithBodyTimeout(url, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: '',
        Cookie: '',
      },
    }, {
      headerTimeoutMs: LIVE_CHAT_TIMEOUT_MS,
      bodyIdleMs: LIVE_CHAT_TIMEOUT_MS,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`YouTube live chat bootstrap returned ${response.status}`);
    }
    const body = await readBodyBounded(response, 4 * 1024 * 1024, 'live-chat-bootstrap-too-large');
    const data = await parseEmbeddedJsonBuffer(body, 'ytInitialData');
    return parseLiveChatResponse(data, mode);
  }), { attempts: 2, baseDelayMs: 200 });
}

async function getLiveChatPage(options: {
  videoId: string;
  continuation?: string;
  mode: LiveChatMode;
  offsetMs?: number;
}): Promise<LiveChatPage> {
  const offsetMs = Math.max(0, Number(options.offsetMs) || 0);
  let continuation = options.continuation || '';
  let initialContinuation = '';
  if (!continuation) {
    let snapshot = await getWatchNextSnapshot(options.videoId);
    if (!snapshot.liveChatContinuation && snapshot.liveChatState !== 'unavailable') {
      snapshot = await getWatchNextSnapshot(options.videoId, { forceRefresh: true });
    }
    if (!snapshot.liveChatContinuation) {
      return {
        messages: [],
        removedIds: [],
        continuation: null,
        timeoutMs: 5_000,
        status: 'unavailable',
        mode: options.mode,
      };
    }
    continuation = snapshot.liveChatContinuation;
    initialContinuation = continuation;
  }

  const key = createHash('sha256')
    .update(`${options.videoId}|${options.mode}|${initialContinuation ? 'bootstrap' : 'poll'}|${continuation}|${options.mode === 'replay' ? Math.floor(offsetMs / 1_000) : ''}`)
    .digest('base64url');
  return runBoundedSingleFlight(liveChatInflight, key, async () => {
    try {
      return initialContinuation
        ? await requestInitialLiveChatPage(continuation, options.mode)
        : await requestLiveChatPage(continuation, options.mode, offsetMs);
    } catch (error) {
      // Cached bootstrap tokens and active live continuations can both expire.
      if (initialContinuation || (options.mode === 'live' && error instanceof LiveChatContinuationRejectedError)) {
        const refreshed = await getWatchNextSnapshot(options.videoId, { forceRefresh: true }).catch(() => null);
        if (refreshed?.liveChatContinuation && refreshed.liveChatContinuation !== continuation) {
          return requestInitialLiveChatPage(refreshed.liveChatContinuation, options.mode);
        }
      }
      throw error;
    }
  }, liveChatSingleFlight);
}

export {
  getLiveChatPage,
  LiveChatContinuationRejectedError,
  parseLiveChatResponse,
};
export type { LiveChatPage };
