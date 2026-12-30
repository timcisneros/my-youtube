import { operationalEnvironment } from './lib/runtime-config.js';
import { Router } from 'express';
import crypto from 'crypto';
import { isCloudflareTunnelProfile } from './lib/cloudflare-access.js';
import { runtimeConfig } from './lib/runtime-config.js';

const router = Router();
const MAX_RETURN_TO_LENGTH = 2_048;

function safeReturnTo(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RETURN_TO_LENGTH) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\0\r\n]/.test(value)) return '/';
  try {
    const parsed = new URL(value, 'http://my-youtube.local');
    if (parsed.origin !== 'http://my-youtube.local') return '/';
    return parsed.pathname + parsed.search;
  } catch {
    return '/';
  }
}

function loginRedirectPath(returnTo) {
  const target = safeReturnTo(returnTo);
  return '/auth/login?returnTo=' + encodeURIComponent(target);
}

function ensureAuth(req, res, next) {
  if (!req.session.userId) {
    res.set('Cache-Control', 'no-store');
    const returnTo = req.method === 'GET' || req.method === 'HEAD' ? req.originalUrl : '/';
    return res.redirect(loginRedirectPath(returnTo));
  }
  next();
}

router.get('/login', (req, res) => {
  const returnTo = safeReturnTo(req.query.returnTo);
  if (req.session.userId) {
    return res.redirect(returnTo);
  }
  res.set('Cache-Control', 'no-store');
  res.render('login', { returnTo });
});

router.post('/free', (req, res, next) => {
  if (isCloudflareTunnelProfile()) return res.status(404).end();
  const returnTo = safeReturnTo(req.query.returnTo);
  req.session.regenerate((regenerateError) => {
    if (regenerateError) return next(regenerateError);
    req.session.userId = 'guest:' + crypto.randomUUID();
    return req.session.save((saveError) => {
      if (saveError) return next(saveError);
      return res.redirect(303, returnTo);
    });
  });
});

router.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect(isCloudflareTunnelProfile() ? '/cdn-cgi/access/logout' : '/auth/login');
  });
});

// Stream auth tokens — stateless HMAC-signed tokens for stream routes. Derive a
// domain-separated fallback from the session secret so clustered workers agree
// even when a dedicated stream secret was not configured.
const configuredStreamSecret = String(operationalEnvironment.STREAM_SECRET || '').trim();
const STREAM_SECRET = /^[a-f0-9]{64}$/i.test(configuredStreamSecret)
  ? Buffer.from(configuredStreamSecret, 'hex')
  : runtimeConfig.session.secret
    ? crypto.createHash('sha256')
      .update('my-youtube:stream-capabilities:v1\0')
      .update(runtimeConfig.session.secret)
      .digest()
    : crypto.randomBytes(32);
const STREAM_TOKEN_TTL = 8 * 60 * 60 * 1000; // 8 hours
const configuredShareVideoTokenTtl = Number(operationalEnvironment.SHARE_VIDEO_TOKEN_TTL_MS);
const SHARE_VIDEO_TOKEN_TTL = Number.isFinite(configuredShareVideoTokenTtl)
  ? Math.max(60_000, configuredShareVideoTokenTtl)
  : 7 * 24 * 60 * 60 * 1000;

function tokenSignature(payload) {
  return crypto.createHmac('sha256', STREAM_SECRET)
    .update(payload)
    .digest('hex')
    .slice(0, 16);
}

function signaturesMatch(actual, expected) {
  if (!/^[a-f0-9]{16}$/.test(actual) || actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function createStreamToken(videoId) {
  const expiry = Date.now() + STREAM_TOKEN_TTL;
  const sig = tokenSignature(videoId + ':' + expiry);
  return expiry + '.' + sig;
}

function validateStreamToken(videoId, token) {
  const dot = token.indexOf('.');
  if (dot === -1) return false;
  const expiry = parseInt(token.slice(0, dot), 10);
  if (isNaN(expiry) || Date.now() > expiry) return false;
  const sig = token.slice(dot + 1);
  const expected = tokenSignature(videoId + ':' + expiry);
  return signaturesMatch(sig, expected);
}

// Public share media gets its own capability scope. A token copied from an
// Open Graph URL cannot authorize the broader authenticated stream router.
function createShareVideoToken(videoId) {
  const expiry = Date.now() + SHARE_VIDEO_TOKEN_TTL;
  const sig = tokenSignature('share-video:' + videoId + ':' + expiry);
  return expiry + '.' + sig;
}

function validateShareVideoToken(videoId, token) {
  if (typeof token !== 'string') return false;
  const dot = token.indexOf('.');
  if (dot === -1) return false;
  const expiry = parseInt(token.slice(0, dot), 10);
  if (!Number.isFinite(expiry) || Date.now() > expiry) return false;
  const sig = token.slice(dot + 1);
  const expected = tokenSignature('share-video:' + videoId + ':' + expiry);
  return signaturesMatch(sig, expected);
}

export default router;
export {
  ensureAuth,
  loginRedirectPath,
  createShareVideoToken,
  createStreamToken,
  validateShareVideoToken,
  validateStreamToken,
};
