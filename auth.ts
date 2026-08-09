import { Router } from 'express';
import crypto from 'crypto';
import { isCloudflareTunnelProfile } from './lib/cloudflare-access.js';

const router = Router();

function ensureAuth(req, res, next) {
  if (!req.session.userId) return res.redirect('/auth/login');
  next();
}

router.get('/login', (req, res) => {
  if (req.session.userId) {
    const returnTo = typeof req.query.returnTo === 'string' ? req.query.returnTo : '';
    if (returnTo.startsWith('/') && !returnTo.startsWith('//') && !returnTo.includes('\\')) {
      return res.redirect(returnTo);
    }
    return res.redirect('/');
  }
  res.render('login');
});

router.post('/free', (req, res) => {
  if (isCloudflareTunnelProfile()) return res.status(404).end();
  req.session.userId = 'local';
  res.redirect('/');
});

router.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect(isCloudflareTunnelProfile() ? '/cdn-cgi/access/logout' : '/auth/login');
  });
});

// Stream auth tokens — stateless HMAC-signed tokens for stream routes. Derive a
// domain-separated fallback from the session secret so clustered workers agree
// even when a dedicated stream secret was not configured.
const configuredStreamSecret = String(process.env.STREAM_SECRET || '').trim();
const STREAM_SECRET = /^[a-f0-9]{64}$/i.test(configuredStreamSecret)
  ? Buffer.from(configuredStreamSecret, 'hex')
  : process.env.SESSION_SECRET
    ? crypto.createHash('sha256')
      .update('my-youtube:stream-capabilities:v1\0')
      .update(process.env.SESSION_SECRET)
      .digest()
    : crypto.randomBytes(32);
const STREAM_TOKEN_TTL = 8 * 60 * 60 * 1000; // 8 hours
const configuredShareVideoTokenTtl = Number(process.env.SHARE_VIDEO_TOKEN_TTL_MS);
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
  createShareVideoToken,
  createStreamToken,
  validateShareVideoToken,
  validateStreamToken,
};
