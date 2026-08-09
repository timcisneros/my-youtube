import type { Request } from 'express';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

type ShareVideoDetails = {
  title?: string;
  description?: string;
  channelTitle?: string;
  channelId?: string;
  channelHandle?: string;
};

type VideoShareMetadata = {
  videoId: string;
  title: string;
  description: string;
  channelTitle: string;
  channelPath: string;
  canonicalUrl: string;
  embedUrl: string;
  videoUrl: string;
  imageUrl: string;
  oembedUrl: string;
  origin: string;
  secure: boolean;
};

function normalizePublicOrigin(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    return url.origin;
  } catch {
    return '';
  }
}

function requestPublicOrigin(req: Request) {
  const configured = normalizePublicOrigin(String(process.env.PUBLIC_BASE_URL || '').trim());
  if (configured) return configured;
  return normalizePublicOrigin(`${req.protocol}://${req.get('host') || ''}`);
}

function compactDescription(value: unknown, maxLength = 300) {
  const compact = String(value || '').replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLength) return compact;
  return compact.slice(0, maxLength - 1).trimEnd() + '\u2026';
}

function channelPath(details: ShareVideoDetails) {
  const handle = String(details.channelHandle || '').trim();
  if (/^@[A-Za-z0-9._-]+$/.test(handle)) return `/${handle}`;
  const channelId = String(details.channelId || '').trim();
  if (/^UC[A-Za-z0-9_-]{22}$/.test(channelId)) return `/channel/${channelId}`;
  return '';
}

function buildVideoShareMetadata(
  req: Request,
  videoId: string,
  details: ShareVideoDetails = {},
  shareVideoToken = '',
): VideoShareMetadata {
  if (!VIDEO_ID_RE.test(videoId)) throw new Error('Invalid video ID');
  const origin = requestPublicOrigin(req);
  if (!origin) throw new Error('Unable to determine public origin');

  const rawTitle = String(details.title || '').trim();
  const title = rawTitle && rawTitle !== videoId ? rawTitle : 'Video';
  const channelTitle = String(details.channelTitle || '').trim();
  const suppliedDescription = compactDescription(details.description);
  const description = suppliedDescription
    || (channelTitle ? `Watch ${title} by ${channelTitle}.` : `Watch ${title}.`);
  const canonicalUrl = `${origin}/watch?v=${encodeURIComponent(videoId)}`;

  return {
    videoId,
    title,
    description,
    channelTitle,
    channelPath: channelPath(details),
    canonicalUrl,
    embedUrl: `${origin}/share/${encodeURIComponent(videoId)}/player?token=${encodeURIComponent(shareVideoToken)}`,
    videoUrl: `${origin}/share/${encodeURIComponent(videoId)}/video.mp4?token=${encodeURIComponent(shareVideoToken)}`,
    imageUrl: `${origin}/share/${encodeURIComponent(videoId)}/poster.jpg?token=${encodeURIComponent(shareVideoToken)}`,
    oembedUrl: `${origin}/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`,
    origin,
    secure: origin.startsWith('https://'),
  };
}

function videoIdFromSharedUrl(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value);
    const watchId = url.pathname === '/watch' ? url.searchParams.get('v') || '' : '';
    if (VIDEO_ID_RE.test(watchId)) return watchId;
    const playerMatch = url.pathname.match(/^\/share\/([A-Za-z0-9_-]{11})\/player\/?$/);
    if (playerMatch) return playerMatch[1];
    const embedMatch = url.pathname.match(/^\/embed\/([A-Za-z0-9_-]{11})\/?$/);
    return embedMatch ? embedMatch[1] : '';
  } catch {
    return '';
  }
}

export {
  VIDEO_ID_RE,
  buildVideoShareMetadata,
  requestPublicOrigin,
  videoIdFromSharedUrl,
};
export type { ShareVideoDetails, VideoShareMetadata };
