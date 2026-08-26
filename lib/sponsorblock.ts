import crypto from 'node:crypto';
import LRUMap from './lru-map.js';
import { fetchWithBodyTimeout, readJsonBounded } from './bounded-fetch.js';

const SPONSORBLOCK_API_ORIGIN = 'https://sponsor.ajay.app';
const SPONSORBLOCK_CATEGORIES = [
  'sponsor',
  'selfpromo',
  'interaction',
  'intro',
  'outro',
  'preview',
  'music_offtopic',
  'filler',
  'exclusive_access',
  'poi_highlight',
  'chapter',
] as const;
const SPONSORBLOCK_ACTION_TYPES = ['skip', 'mute', 'chapter', 'full', 'poi'] as const;
const SPONSORBLOCK_CACHE_TTL_MS = 15 * 60 * 1000;
const SPONSORBLOCK_EMPTY_CACHE_TTL_MS = 5 * 60 * 1000;
const SPONSORBLOCK_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

type SponsorBlockSegment = {
  segment: [number, number];
  UUID: string;
  category: typeof SPONSORBLOCK_CATEGORIES[number];
  actionType: typeof SPONSORBLOCK_ACTION_TYPES[number];
  description?: string;
};

type CacheEntry = {
  expiresAt: number;
  segments: SponsorBlockSegment[];
};

const segmentCache = new LRUMap<string, CacheEntry>(5_000);
const pendingRequests = new Map<string, Promise<SponsorBlockSegment[]>>();
const SPONSORBLOCK_MAX_PENDING_REQUESTS = 1_000;

function sponsorBlockVideoHash(videoId: string) {
  return crypto.createHash('sha256').update(videoId).digest('hex');
}

function sponsorBlockRequestUrl(videoId: string) {
  const hashPrefix = sponsorBlockVideoHash(videoId).slice(0, 4);
  const url = new URL(`/api/skipSegments/${hashPrefix}`, SPONSORBLOCK_API_ORIGIN);
  url.searchParams.set('categories', JSON.stringify(SPONSORBLOCK_CATEGORIES));
  url.searchParams.set('actionTypes', JSON.stringify(SPONSORBLOCK_ACTION_TYPES));
  url.searchParams.set('service', 'YouTube');
  return url;
}

function normalizeSponsorBlockResponse(value: unknown, videoId: string): SponsorBlockSegment[] {
  if (!Array.isArray(value)) return [];
  const expectedHash = sponsorBlockVideoHash(videoId);
  const candidate = value.find(item => (
    item && typeof item === 'object'
    && (item as { videoID?: unknown }).videoID === videoId
    && ((item as { hash?: unknown }).hash == null
      || (item as { hash?: unknown }).hash === expectedHash)
  )) as { segments?: unknown } | undefined;
  if (!candidate || !Array.isArray(candidate.segments)) return [];

  const allowedCategories = new Set<string>(SPONSORBLOCK_CATEGORIES);
  const allowedActionTypes = new Set<string>(SPONSORBLOCK_ACTION_TYPES);
  const seen = new Set<string>();
  const segments: SponsorBlockSegment[] = [];
  for (const raw of candidate.segments) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as {
      segment?: unknown;
      UUID?: unknown;
      category?: unknown;
      actionType?: unknown;
      description?: unknown;
    };
    if (!Array.isArray(item.segment) || item.segment.length !== 2) continue;
    const start = Number(item.segment[0]);
    const end = Number(item.segment[1]);
    const category = String(item.category || '');
    const actionType = String(item.actionType || 'skip');
    const uuid = String(item.UUID || '').slice(0, 128);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || end > 86_400) continue;
    if (!allowedCategories.has(category) || !allowedActionTypes.has(actionType)) continue;
    // Only point-of-interest and full-video records legitimately have no span.
    if (end === start && actionType !== 'poi' && actionType !== 'full') continue;
    const key = `${start}:${end}:${category}:${actionType}`;
    if (seen.has(key)) continue;
    seen.add(key);
    segments.push({
      segment: [start, end],
      UUID: uuid,
      category: category as SponsorBlockSegment['category'],
      actionType: actionType as SponsorBlockSegment['actionType'],
      ...(typeof item.description === 'string' && item.description
        ? { description: item.description.slice(0, 256) }
        : {}),
    });
  }
  return segments.sort((a, b) => a.segment[0] - b.segment[0] || a.segment[1] - b.segment[1]);
}

async function fetchSponsorBlockSegments(videoId: string): Promise<SponsorBlockSegment[]> {
  const cached = segmentCache.get(videoId);
  if (cached && cached.expiresAt > Date.now()) return cached.segments;
  const pending = pendingRequests.get(videoId);
  if (pending !== undefined) return pending;
  if (pendingRequests.size >= SPONSORBLOCK_MAX_PENDING_REQUESTS) {
    throw new Error('SponsorBlock request capacity reached');
  }

  const request = (async () => {
    const response = await fetchWithBodyTimeout(sponsorBlockRequestUrl(videoId), {
      headers: { Accept: 'application/json' },
    }, {
      headerTimeoutMs: 5_000,
      bodyIdleMs: 5_000,
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return [];
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`SponsorBlock returned ${response.status}`);
    }
    return normalizeSponsorBlockResponse(
      await readJsonBounded(response, SPONSORBLOCK_MAX_RESPONSE_BYTES, 'sponsorblock-response-too-large'),
      videoId,
    );
  })();
  pendingRequests.set(videoId, request);
  try {
    const segments = await request;
    segmentCache.set(videoId, {
      expiresAt: Date.now() + (segments.length ? SPONSORBLOCK_CACHE_TTL_MS : SPONSORBLOCK_EMPTY_CACHE_TTL_MS),
      segments,
    });
    return segments;
  } finally {
    pendingRequests.delete(videoId);
  }
}

export {
  fetchSponsorBlockSegments,
  normalizeSponsorBlockResponse,
  sponsorBlockRequestUrl,
  sponsorBlockVideoHash,
};
