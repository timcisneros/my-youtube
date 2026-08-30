'use strict';

// Parse and compact live-chat responses away from the player/control thread.
// The server already bounds these fields; the worker repeats the limits so a
// malformed response cannot create an unexpectedly large browser view model.
var MAX_MESSAGES = 250;
var MAX_REMOVALS = 500;
var VALID_TYPES = new Set(['message', 'paid', 'membership', 'sticker', 'system']);
var VALID_BADGE_TYPES = new Set(['owner', 'moderator', 'member', 'verified', 'top-fan', 'other']);
var COLOR_KEYS = [
  'headerBackground', 'headerText', 'bodyBackground', 'bodyText',
  'authorText', 'amountText', 'timestampText'
];

function clean(value, maxLength) {
  return String(value == null ? '' : value).slice(0, maxLength);
}

function normalizeBadge(badge) {
  if (typeof badge === 'string') {
    var legacyLabel = clean(badge, 100);
    return legacyLabel || null;
  }
  if (!badge || typeof badge !== 'object') return null;
  var label = clean(badge.label, 100);
  var imageUrl = clean(badge.imageUrl, 2000);
  if (!label && !imageUrl) return null;
  return {
    label: label || 'Badge',
    type: VALID_BADGE_TYPES.has(badge.type) ? badge.type : 'other',
    imageUrl: imageUrl,
  };
}

function normalizeRun(run) {
  if (!run || typeof run !== 'object') return null;
  var text = clean(run.text, 5000);
  if (run.type !== 'emoji') {
    var url = clean(run.url, 2000);
    if (url && !/^https?:\/\//i.test(url)) url = '';
    return text ? { type: 'text', text: text, url: url } : null;
  }
  var imageUrl = clean(run.imageUrl, 2000);
  if (!text && !imageUrl) return null;
  return {
    type: 'emoji',
    text: text || 'Emoji',
    imageUrl: run.isCustomEmoji === true ? imageUrl : '',
    isCustomEmoji: run.isCustomEmoji === true,
  };
}

function normalizeColors(colors) {
  var result = {};
  if (!colors || typeof colors !== 'object') return result;
  for (var index = 0; index < COLOR_KEYS.length; index++) {
    var key = COLOR_KEYS[index];
    var value = clean(colors[key], 64);
    if (/^#[0-9a-f]{6}$/i.test(value)
      || /^rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (?:0|1|0?\.\d{1,3})\)$/.test(value)) {
      result[key] = value;
    }
  }
  return result;
}

function normalizeMessage(message) {
  if (!message || typeof message !== 'object') return null;
  var id = clean(message.id, 300);
  if (!id) return null;
  var authorChannelId = clean(message.authorChannelId, 200);
  var authorImage = clean(message.authorImage, 2000);
  var offsetMs = Number(message.offsetMs);
  return {
    id: id,
    type: VALID_TYPES.has(message.type) ? message.type : 'message',
    author: clean(message.author, 300),
    authorChannelId: authorChannelId,
    authorHref: authorChannelId ? '/channel/' + encodeURIComponent(authorChannelId) : '',
    authorImage: authorImage,
    avatarSrc: authorImage ? '/api/comments/avatar/' + encodeURIComponent(authorImage) : '',
    authorBadges: (Array.isArray(message.authorBadges) ? message.authorBadges : [])
      .slice(0, 4)
      .map(normalizeBadge)
      .filter(Boolean),
    message: clean(message.message, 5000),
    messageRuns: (Array.isArray(message.messageRuns) ? message.messageRuns : [])
      .slice(0, 250)
      .map(normalizeRun)
      .filter(Boolean),
    amount: clean(message.amount, 100),
    timestamp: clean(message.timestamp, 100),
    timestampText: clean(message.timestampText, 100),
    offsetMs: Number.isFinite(offsetMs) && offsetMs >= 0 ? offsetMs : null,
    stickerImage: clean(message.stickerImage, 2000),
    stickerLabel: clean(message.stickerLabel, 500),
    colors: normalizeColors(message.colors),
  };
}

self.onmessage = function (event) {
  var requestId = event.data && event.data.id;
  try {
    var buffer = event.data && event.data.buffer;
    var inputSource = event.data && event.data.source;
    var validBuffer = buffer instanceof ArrayBuffer && buffer.byteLength <= 4 * 1024 * 1024;
    var validSource = typeof inputSource === 'string' && inputSource.length * 2 <= 4 * 1024 * 1024;
    if (!validBuffer && !validSource) {
      throw new Error('Invalid live chat response');
    }
    var source = validSource ? inputSource : new TextDecoder().decode(buffer);
    var input = JSON.parse(source);
    var messages = (Array.isArray(input.messages) ? input.messages : [])
      .slice(0, MAX_MESSAGES)
      .map(normalizeMessage)
      .filter(Boolean);
    var removedIds = (Array.isArray(input.removedIds) ? input.removedIds : [])
      .slice(0, MAX_REMOVALS)
      .map(function (id) { return clean(id, 300); })
      .filter(Boolean);
    var timeoutMs = Number(input.timeoutMs);
    self.postMessage({
      id: requestId,
      data: {
        mode: input.mode === 'replay' ? 'replay' : 'live',
        status: input.status === 'active' || input.status === 'ended' ? input.status : 'unavailable',
        continuation: clean(input.continuation, 4096) || null,
        sequence: Number.isFinite(Number(input.sequence)) ? Number(input.sequence) : 0,
        timeoutMs: Number.isFinite(timeoutMs) ? Math.max(1000, Math.min(10000, timeoutMs)) : 2000,
        messages: messages,
        removedIds: removedIds,
      },
    });
  } catch (error) {
    self.postMessage({ id: requestId, error: error instanceof Error ? error.message : 'Invalid live chat response' });
  }
};
