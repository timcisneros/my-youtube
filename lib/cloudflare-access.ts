import crypto from 'node:crypto';
import type { RequestHandler } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import LRUMap from './lru-map.js';

const CLOUDFLARE_TUNNEL_PROFILE = 'cloudflare-tunnel';
const ACCESS_ASSERTION_HEADER = 'cf-access-jwt-assertion';
const ACCESS_COOKIE = 'CF_Authorization';
const VIDEO_ID_PATH = '[A-Za-z0-9_-]{11}';

type CloudflareAccessIdentity = {
  subject: string;
  email: string;
  issuer: string;
  audience: string;
};

type AccessVerifier = (token: string) => Promise<CloudflareAccessIdentity>;

type AccessVerifierOptions = {
  teamDomain: string;
  audience: string;
  keyResolver?: Parameters<typeof jwtVerify>[1];
};

type AccessBoundaryOptions = {
  enabled?: boolean;
  verifier?: AccessVerifier;
};

type AccessSessionOptions = {
  enabled?: boolean;
};

let configuredVerifier: AccessVerifier | null = null;

function isCloudflareTunnelProfile() {
  return String(process.env.DEPLOYMENT_PROFILE || '').trim() === CLOUDFLARE_TUNNEL_PROFILE;
}

function normalizeTeamOrigin(teamDomain: string) {
  const raw = String(teamDomain || '').trim();
  const candidate = raw.includes('://') ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error('CLOUDFLARE_ACCESS_TEAM_DOMAIN must be a valid Cloudflare Access team domain');
  }
  if (url.protocol !== 'https:'
    || url.username
    || url.password
    || url.port
    || url.pathname !== '/'
    || url.search
    || url.hash
    || !/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(url.hostname)) {
    throw new Error('CLOUDFLARE_ACCESS_TEAM_DOMAIN must look like team-name.cloudflareaccess.com');
  }
  return url.origin;
}

function configuredAccessVerifierOptions(): AccessVerifierOptions {
  const teamDomain = String(process.env.CLOUDFLARE_ACCESS_TEAM_DOMAIN || '').trim();
  const audience = String(process.env.CLOUDFLARE_ACCESS_AUD || '').trim();
  if (!teamDomain) throw new Error('CLOUDFLARE_ACCESS_TEAM_DOMAIN is required by the cloudflare-tunnel profile');
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(audience)) {
    throw new Error('CLOUDFLARE_ACCESS_AUD must be the Access application audience tag');
  }
  return { teamDomain, audience };
}

function validateCloudflareTunnelEnvironment() {
  if (!isCloudflareTunnelProfile()) return;
  if (process.env.NODE_ENV !== 'production') {
    throw new Error('DEPLOYMENT_PROFILE=cloudflare-tunnel requires NODE_ENV=production');
  }
  const sessionSecret = String(process.env.SESSION_SECRET || '');
  if (sessionSecret.length < 32 || /replace|changeme|generate-a-random/i.test(sessionSecret)) {
    throw new Error('The cloudflare-tunnel profile requires SESSION_SECRET with at least 32 characters');
  }
  const publicBaseUrl = String(process.env.PUBLIC_BASE_URL || '').trim();
  let publicOrigin: URL;
  try {
    publicOrigin = new URL(publicBaseUrl);
  } catch {
    throw new Error('The cloudflare-tunnel profile requires an HTTPS PUBLIC_BASE_URL');
  }
  if (publicOrigin.protocol !== 'https:' || publicOrigin.origin !== publicBaseUrl.replace(/\/$/, '')) {
    throw new Error('PUBLIC_BASE_URL must be an HTTPS origin without a path, query, or credentials');
  }
  if (Math.max(0, Math.floor(Number(process.env.TRUST_PROXY_HOPS) || 0)) < 1) {
    throw new Error('The cloudflare-tunnel profile requires TRUST_PROXY_HOPS=1');
  }
  configuredAccessVerifierOptions();
}

function createCloudflareAccessVerifier(options: AccessVerifierOptions): AccessVerifier {
  const issuer = normalizeTeamOrigin(options.teamDomain);
  const audience = String(options.audience || '').trim();
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(audience)) {
    throw new Error('Cloudflare Access audience must be a valid application audience tag');
  }
  const keyResolver = options.keyResolver || createRemoteJWKSet(
    new URL(`${issuer}/cdn-cgi/access/certs`),
    {
      cacheMaxAge: 60 * 60 * 1000,
      cooldownDuration: 30_000,
      timeoutDuration: 3_000,
    },
  );
  // One Access assertion is reused across the page, APIs, SSE, media ranges,
  // and WebSocket upgrade. Cache successful validation by a non-reversible
  // digest so segment traffic does not repeat an RSA verification.
  const verifiedTokens = new LRUMap<string, {
    identity: CloudflareAccessIdentity;
    expiresAt: number;
  }>(1_024);

  return async (token: string) => {
    const cacheKey = crypto.createHash('sha256').update(token).digest('base64url');
    const cached = verifiedTokens.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() + 5_000) return cached.identity;
    if (cached) verifiedTokens.delete(cacheKey);
    const { payload } = await jwtVerify(token, keyResolver, {
      algorithms: ['RS256'],
      issuer,
      audience,
      clockTolerance: 5,
    });
    const subject = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    if (!subject) throw new Error('Cloudflare Access token has no subject');
    const tokenAudience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!tokenAudience.includes(audience)) throw new Error('Cloudflare Access audience mismatch');
    const expiresAt = Number(payload.exp) * 1_000;
    if (!Number.isFinite(expiresAt)) throw new Error('Cloudflare Access token has no expiry');
    const identity = {
      subject,
      email: typeof payload.email === 'string' ? payload.email.trim() : '',
      issuer,
      audience,
    };
    verifiedTokens.set(cacheKey, { identity, expiresAt });
    return identity;
  };
}

function getConfiguredCloudflareAccessVerifier() {
  if (!configuredVerifier) {
    configuredVerifier = createCloudflareAccessVerifier(configuredAccessVerifierOptions());
  }
  return configuredVerifier;
}

function isPublicSharePath(method: string, requestPath: string) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (requestPath === '/watch' || requestPath === '/oembed') return true;
  if (new RegExp(`^/live/${VIDEO_ID_PATH}/?$`).test(requestPath)) return true;
  if (new RegExp(`^/share/${VIDEO_ID_PATH}/(?:video\\.mp4|poster\\.jpg|player)/?$`).test(requestPath)) return true;
  return requestPath === '/embed-player.css' || requestPath === '/favicon.ico';
}

function isLoopbackHealthRequest(requestPath: string, remoteAddress: string | undefined) {
  if (requestPath !== '/health/live' && requestPath !== '/health/ready') return false;
  const address = String(remoteAddress || '').replace(/^::ffff:/, '');
  return address === '127.0.0.1' || address === '::1';
}

function accessAssertionFromHeaders(headers: Record<string, string | string[] | undefined>) {
  const rawHeader = headers[ACCESS_ASSERTION_HEADER];
  const assertion = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (assertion) return assertion;
  const rawCookie = headers.cookie;
  const cookieHeader = Array.isArray(rawCookie) ? rawCookie.join(';') : String(rawCookie || '');
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== ACCESS_COOKIE) continue;
    const value = part.slice(separator + 1).trim();
    if (!value) return '';
    try {
      return decodeURIComponent(value);
    } catch {
      return '';
    }
  }
  return '';
}

function createCloudflareAccessBoundary(options: AccessBoundaryOptions = {}): RequestHandler {
  const enabled = options.enabled ?? isCloudflareTunnelProfile();
  if (!enabled) return (_req, _res, next) => next();
  const verifier = options.verifier
    || getConfiguredCloudflareAccessVerifier();

  return async (req, res, next) => {
    if (isLoopbackHealthRequest(req.path, req.socket.remoteAddress)) return next();
    const assertion = accessAssertionFromHeaders(req.headers);
    if (!assertion) {
      if (isPublicSharePath(req.method, req.path)) return next();
      res.set('Cache-Control', 'no-store');
      return res.status(403).end('Cloudflare Access authorization required');
    }

    try {
      req.cloudflareAccess = await verifier(assertion);
      return next();
    } catch {
      res.set('Cache-Control', 'no-store');
      return res.status(403).end('Invalid Cloudflare Access authorization');
    }
  };
}

function accessUserId(identity: CloudflareAccessIdentity) {
  return `access:${crypto.createHash('sha256')
    .update(identity.issuer)
    .update('\0')
    .update(identity.subject)
    .digest('hex')}`;
}

function bindCloudflareAccessSession(options: AccessSessionOptions = {}): RequestHandler {
  const enabled = options.enabled ?? isCloudflareTunnelProfile();
  if (!enabled) return (_req, _res, next) => next();
  return (req, _res, next) => {
    const identity = req.cloudflareAccess;
    if (!identity) return next();
    const userId = accessUserId(identity);
    if (req.session.userId === userId && req.session.cloudflareAccessSubject === identity.subject) {
      return next();
    }
    return req.session.regenerate((error) => {
      if (error) return next(error);
      req.session.userId = userId;
      req.session.cloudflareAccessSubject = identity.subject;
      return next();
    });
  };
}

export {
  accessUserId,
  accessAssertionFromHeaders,
  bindCloudflareAccessSession,
  createCloudflareAccessBoundary,
  createCloudflareAccessVerifier,
  getConfiguredCloudflareAccessVerifier,
  isCloudflareTunnelProfile,
  isPublicSharePath,
  normalizeTeamOrigin,
  validateCloudflareTunnelEnvironment,
};
export type { AccessVerifier, CloudflareAccessIdentity };
