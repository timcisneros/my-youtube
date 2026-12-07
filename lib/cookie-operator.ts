import type { Request, RequestHandler } from 'express';
import { operationalEnvironment, runtimeConfig } from './runtime-config.js';

const operatorEmails = new Set((operationalEnvironment.YOUTUBE_COOKIE_OPERATOR_EMAILS || '')
  .split(',').map(email => email.trim().toLowerCase()).filter(Boolean));

function canManageYouTubeCookies(req: Request) {
  // Only the verified Access assertion populates this identity. A local
  // session, including one created by public guest access, confers no role.
  const email = req.cloudflareAccess?.email.toLowerCase();
  return Boolean(email && operatorEmails.has(email));
}

const requireYouTubeCookieOperator: RequestHandler = (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!canManageYouTubeCookies(req)) {
    res.status(403).json({ error: 'YouTube cookie operator access required' });
    return;
  }
  const origin = req.get('Origin');
  if (req.method !== 'GET' && req.method !== 'HEAD'
    && origin && origin !== runtimeConfig.http.publicBaseUrl.replace(/\/$/, '')) {
    res.status(403).json({ error: 'Cookie management requires the application origin' });
    return;
  }
  next();
};

export { canManageYouTubeCookies, requireYouTubeCookieOperator };
