import { Router, type RequestHandler } from 'express';
import { createShareVideoToken, createStreamToken, ensureAuth, loginRedirectPath } from '../auth.js';
import { mediaMetadataDatabase as db } from '../lib/database-repositories.js';
import { runtimeAssetUrl } from '../lib/runtime-assets.js';
import {
  VIDEO_ID_RE,
  buildVideoShareMetadata,
  videoIdFromSharedUrl,
} from '../lib/video-sharing.js';
import { getCachedVideoDetails, getVideoDetails } from '../youtube/index.js';
import { publisherBroadcast } from '../lib/publisher-live.js';
import { isCloudflareTunnelProfile } from '../lib/cloudflare-access.js';

const router = Router();
const LINK_PREVIEW_USER_AGENT = /(?:Discordbot|Twitterbot|facebookexternalhit|Facebot|Slackbot(?:-LinkExpanding)?|LinkedInBot|TelegramBot|WhatsApp|Googlebot|bingbot|Applebot|Pinterestbot|redditbot|Embedly|Iframely)/i;

function isLinkPreviewRequest(req) {
  return LINK_PREVIEW_USER_AGENT.test(String(req.get('user-agent') || ''));
}

async function resolveShareMetadata(req, videoId: string) {
  const broadcast = publisherBroadcast(videoId);
  if (broadcast) return buildVideoShareMetadata(req, videoId, broadcast, createShareVideoToken(videoId));
  const [cachedDetails, storedDetails] = await Promise.all([
    getCachedVideoDetails(videoId).catch(() => null),
    Promise.resolve(db.getVideoDisplayMetadata(videoId)).catch(() => null),
  ]);
  let details = { ...(cachedDetails || {}), ...(storedDetails || {}) };
  const storedTitle = String(details.title || '').trim();
  if (!storedTitle || storedTitle === videoId) {
    const fetchedDetails = await getVideoDetails(videoId).catch(() => null);
    details = { ...(fetchedDetails || {}), ...details };
  }
  return buildVideoShareMetadata(req, videoId, details, createShareVideoToken(videoId));
}

const publicWatchRoute: RequestHandler = async (req, res, next) => {
  const privateViewer = req.session.userId
    && (!isCloudflareTunnelProfile() || req.cloudflareAccess);
  if (privateViewer) return next();
  const videoId = typeof req.query.v === 'string' ? req.query.v : '';
  if (!videoId) return res.redirect('/auth/login');
  if (!VIDEO_ID_RE.test(videoId)) return res.status(400).end('Invalid video ID');
  res.vary('User-Agent');
  if (!isLinkPreviewRequest(req) || publisherBroadcast(videoId)) {
    res.set('Cache-Control', 'no-store');
    return res.redirect(loginRedirectPath(req.originalUrl));
  }

  try {
    const share = await resolveShareMetadata(req, videoId);
    res.set({
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self'; media-src 'self'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    });
    return res.render('share-watch', {
      share,
      shareStylesUrl: runtimeAssetUrl('embed-player.css'),
    });
  } catch (error) {
    console.error('[share] watch metadata failed:', error instanceof Error ? error.message : error);
    return res.status(500).end('Unable to render shared video');
  }
};

const oembedRoute: RequestHandler = async (req, res) => {
  const videoId = videoIdFromSharedUrl(req.query.url);
  if (!videoId) return res.status(400).json({ error: 'Invalid shared video URL' });
  if (publisherBroadcast(videoId)) return res.status(404).end();

  try {
    const share = await resolveShareMetadata(req, videoId);
    const authorUrl = share.channelPath ? share.origin + share.channelPath : undefined;
    res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    return res.json({
      type: 'video',
      version: '1.0',
      provider_name: 'my-youtube',
      provider_url: share.origin,
      title: share.title,
      author_name: share.channelTitle || undefined,
      author_url: authorUrl,
      width: 1280,
      height: 720,
      thumbnail_url: share.imageUrl,
      thumbnail_width: 1280,
      thumbnail_height: 720,
      html: `<iframe width="1280" height="720" src="${share.embedUrl}" title="${share.title.replace(/[&<>"']/g, '')}" frameborder="0" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`,
    });
  } catch (error) {
    console.error('[share] oEmbed metadata failed:', error instanceof Error ? error.message : error);
    return res.status(502).json({ error: 'Video metadata unavailable' });
  }
};

router.get('/:videoId/token', ensureAuth, (req, res) => {
  const { videoId } = req.params;
  if (!VIDEO_ID_RE.test(videoId)) return res.status(400).json({ error: 'Invalid video ID' });
  res.set('Cache-Control', 'no-store');
  return res.json({ token: createStreamToken(videoId) });
});

router.get('/:videoId', ensureAuth, async (req, res) => {
  const { videoId } = req.params;
  if (!VIDEO_ID_RE.test(videoId)) return res.status(400).end('Invalid video ID');

  try {
    const share = await resolveShareMetadata(req, videoId);
    const streamToken = createStreamToken(videoId);
    res.removeHeader('X-Frame-Options');
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; script-src 'self' 'nonce-${res.locals.cspNonce}'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'self' https://discord.com https://*.discord.com https://discordapp.com https://*.discordapp.com; base-uri 'none'; form-action 'none'; object-src 'none'`,
    });
    return res.render('embed-player', {
      share,
      streamToken,
      playerRuntimeRegistryUrl: runtimeAssetUrl('player-runtime-registry.js'),
      playbackSessionUrl: runtimeAssetUrl('playback-session.js'),
      playerRecoveryCoordinatorUrl: runtimeAssetUrl('player-recovery-coordinator.js'),
      playerAbrControllerUrl: runtimeAssetUrl('player-abr-controller.js'),
      nativePlayerUrl: runtimeAssetUrl('native-player-engine.min.js'),
      playerRuntimeUrl: runtimeAssetUrl('player-runtime.js'),
      embedPlayerUrl: runtimeAssetUrl('embed-player.js'),
      embedStylesUrl: runtimeAssetUrl('embed-player.css'),
    });
  } catch (error) {
    console.error('[share] embed failed:', error instanceof Error ? error.message : error);
    return res.status(500).end('Unable to load embedded video');
  }
});

export default router;
export { oembedRoute, publicWatchRoute };
