import { createHash } from 'node:crypto';
import type {
  SubscriptionActivityInput,
  SubscriptionActivityKind,
  SubscriptionActivityStatus,
} from '../types.js';

const ACTIVITY_KINDS = new Set<SubscriptionActivityKind>([
  'video', 'short', 'stream', 'premiere', 'post', 'playlist', 'channel',
]);
const ACTIVITY_STATUSES = new Set<SubscriptionActivityStatus>([
  'published', 'upcoming', 'live', 'ended', 'available', 'updated',
]);

function boundedText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function normalizedIsoDate(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : '';
}

function normalizeSubscriptionActivity(input: SubscriptionActivityInput): SubscriptionActivityInput {
  const kind = ACTIVITY_KINDS.has(input.kind) ? input.kind : 'video';
  const status = ACTIVITY_STATUSES.has(input.status) ? input.status : 'published';
  const channelId = boundedText(input.channelId, 128);
  const rawPath = boundedText(input.canonicalPath, 2048);
  const canonicalPath = rawPath.startsWith('/')
    && !rawPath.startsWith('//')
    && !rawPath.includes('\\')
    ? rawPath
    : '';
  return {
    activityId: boundedText(input.activityId, 256),
    channelId,
    kind,
    status,
    videoId: boundedText(input.videoId, 128),
    playlistId: boundedText(input.playlistId, 128),
    postId: boundedText(input.postId, 256),
    title: boundedText(input.title, 1000),
    description: boundedText(input.description, 20_000),
    thumbnail: boundedText(input.thumbnail, 4096),
    canonicalPath,
    occurredAt: normalizedIsoDate(input.occurredAt),
    source: input.source === 'public_browse' ? 'public_browse' : 'rss',
    sourceUpdatedAt: normalizedIsoDate(input.sourceUpdatedAt),
    metadata: input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
      ? input.metadata
      : {},
  };
}

function subscriptionActivityContentHash(input: SubscriptionActivityInput): string {
  const normalized = normalizeSubscriptionActivity(input);
  return createHash('sha256').update(JSON.stringify([
    normalized.kind,
    normalized.status,
    normalized.videoId,
    normalized.playlistId,
    normalized.postId,
    normalized.title,
    normalized.description,
    normalized.thumbnail,
    normalized.canonicalPath,
    normalized.occurredAt,
    normalized.source,
    normalized.sourceUpdatedAt,
    normalized.metadata,
  ])).digest('base64url');
}

function parseRelativeActivityTime(value: unknown, now = Date.now()): string {
  const text = boundedText(value, 200).toLowerCase();
  if (!text) return '';
  if (text === 'now' || text.includes('just now')) return new Date(now).toISOString();
  const match = text.match(/(?:streamed\s+|premiered\s+)?(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/);
  if (!match) return normalizedIsoDate(text);
  const amount = Math.max(0, Number(match[1]) || 0);
  const unitMs: Record<string, number> = {
    second: 1_000,
    minute: 60_000,
    hour: 60 * 60_000,
    day: 24 * 60 * 60_000,
    week: 7 * 24 * 60 * 60_000,
    month: 30 * 24 * 60 * 60_000,
    year: 365 * 24 * 60 * 60_000,
  };
  return new Date(now - amount * unitMs[match[2]]).toISOString();
}

function isPlayableSubscriptionActivity(kind: SubscriptionActivityKind): boolean {
  return kind === 'video' || kind === 'short' || kind === 'stream' || kind === 'premiere';
}

export {
  isPlayableSubscriptionActivity,
  normalizeSubscriptionActivity,
  parseRelativeActivityTime,
  subscriptionActivityContentHash,
};
