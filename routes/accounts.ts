import { Router, urlencoded, type Request, type Response, type NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { safeReturnTo } from '../auth.js';
import {
  newRecoveryCode, passwordHash, passwordMatches, PasswordBusyError, recoveryHash, recoveryMatches,
} from '../lib/account-credentials.js';
import { isCloudflareTunnelProfile } from '../lib/cloudflare-access.js';
import { accountDatabase as db } from '../lib/database-repositories.js';
import { requestAdmission } from '../lib/request-admission.js';
import { runtimeConfig } from '../lib/runtime-config.js';

const router = Router();
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const reserved = new Set(['local', 'owner', 'admin', 'guest']);
const field = (value: unknown) => typeof value === 'string' ? value : '';
const normalize = (value: unknown) => field(value).trim().toLowerCase();
const validPassword = (value: string) => Array.from(value).length >= 15 && value.length <= 256;
const passwordHint = 'Use a password of 15 to 256 characters.';
const nameHint = 'Use 3 to 32 letters, digits, dots, underscores or hyphens. Start with a letter or digit.';
const conflict = 'This username is unavailable. Choose another or sign in.';

function page(req: Request, res: Response, view: string, error = '', status = 200, code = '') {
  return res.status(status).render('login', {
    view, error, code, returnTo: safeReturnTo(req.query.returnTo),
    username: res.locals.accountName || normalize(req.body?.username).slice(0, 32),
    guest: Boolean(req.session.userId && !req.session.accountVersion),
  });
}

function signIn(req: Request, res: Response, next: NextFunction, userId: string, version?: number, code?: string) {
  if (version && req.session.userId !== userId) {
    res.set('Clear-Site-Data', '"cache", "storage"');
  }
  req.session.regenerate(error => {
    if (error) return next(error);
    req.session.userId = userId;
    if (version) req.session.accountVersion = version;
    req.session.save(saveError => {
      if (saveError) return next(saveError);
      if (code) return page(req, res, 'code', '', 200, code);
      return res.redirect(303, safeReturnTo(req.query.returnTo));
    });
  });
}

function signOut(req: Request, res: Response, next: NextFunction) {
  req.session.destroy(error => {
    if (error) return next(error);
    const secure = runtimeConfig.environment.production;
    res.clearCookie(secure ? '__Host-my-youtube-session' : 'connect.sid', { path: '/', secure });
    res.set('Clear-Site-Data', '"cache", "storage"');
    res.redirect(303, isCloudflareTunnelProfile() ? '/cdn-cgi/access/logout' : '/auth/login');
  });
}

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
router.post('/logout', signOut);
router.get('/logout', (req, res) => page(req, res, 'logout'));
router.use((req, res, next) => {
  if (isCloudflareTunnelProfile()) return res.status(404).end();
  if (runtimeConfig.environment.production && !req.secure) return res.status(403).send('HTTPS is required for sign-in.');
  next();
});

router.get(['/login', '/register', '/recover', '/account'], (req, res) => {
  const view = req.path.slice(1).replace(/\/$/, '').toLowerCase();
  if (view === 'account' && !req.session.userId) return res.redirect('/auth/login');
  if (view !== 'account' && req.session.accountVersion) return res.redirect(safeReturnTo(req.query.returnTo));
  return page(req, res, view);
});

router.post('/free', (req, res, next) => {
  if (req.session.userId) return res.redirect(303, safeReturnTo(req.query.returnTo));
  return signIn(req, res, next, 'guest:' + randomUUID());
});

router.use(urlencoded({ extended: false, limit: '4kb', parameterLimit: 8 }));
router.use(async (req, res, next) => {
  if (req.method !== 'POST') return next();
  const username = res.locals.accountName || normalize(req.body?.username);
  if (!await requestAdmission.consume('account-ip', req.ip || 'unknown', 20, 0.1)
    || !await requestAdmission.consume('account-name', username.slice(0, 32), 10, 0.05)) {
    res.set('Retry-After', '20');
    return res.status(429).send('Too many attempts. Try again in a minute.');
  }
  next();
});

router.post(['/login', '/register', '/recover'], async (req, res, next) => {
  if (req.session.accountVersion) return res.redirect(303, '/auth/account');
  const view = req.path.slice(1).replace(/\/$/, '').toLowerCase();
  const username = normalize(req.body?.username);
  const password = field(req.body?.password);
  const fail = (message: string, status = 400) => page(req, res, view, message, status);
  if (!usernamePattern.test(username)) return fail(nameHint);
  if (view === 'login') {
    const account = await db.getAccount(username);
    if (!await passwordMatches(password.slice(0, 256), account?.password_hash) || !account || password.length > 256) {
      return fail('Incorrect username or password.', 401);
    }
    return signIn(req, res, next, account.user_id, account.version);
  }
  if (!validPassword(password)) return fail(passwordHint);
  if (view === 'recover') {
    const account = await db.getAccount(username);
    if (!account || !recoveryMatches(field(req.body?.code).trim(), account.recovery_hash)) {
      return fail('Incorrect username or recovery code.', 401);
    }
    const code = newRecoveryCode();
    if (!await db.updateAccount({ ...account, password_hash: await passwordHash(password), recovery_hash: recoveryHash(code) })) {
      return fail('Account changed. Please try again.', 409);
    }
    return signIn(req, res, next, account.user_id, account.version + 1, code);
  }
  if (reserved.has(username)) return fail(conflict, 409);
  const code = newRecoveryCode();
  // A guest can keep their own imports. No request field controls the library ID.
  const userId = req.session.userId?.startsWith('guest:') ? req.session.userId : 'user:' + randomUUID();
  if (!await db.createAccount({
    user_id: userId, username, password_hash: await passwordHash(password), recovery_hash: recoveryHash(code),
  })) return fail(conflict, 409);
  return signIn(req, res, next, userId, 1, code);
});

router.post('/account', async (req, res, next) => {
  if (!req.session.accountVersion || !res.locals.accountName) return res.status(401).end();
  const fail = (message: string, status = 400) => page(req, res, 'account', message, status);
  const account = await db.getAccount(res.locals.accountName);
  const current = field(req.body?.current);
  if (!account || account.user_id !== req.session.userId || account.version !== req.session.accountVersion
    || current.length > 256 || !await passwordMatches(current, account.password_hash)) {
    return fail('Check your current password and try again.', 403);
  }
  const action = field(req.body?.action);
  if (action === 'delete') {
    if (field(req.body?.confirm) !== account.username) return fail('Type your username to confirm deletion.');
    if (!await db.deleteAccount(account.user_id, account.version)) return fail('Account changed. Sign in again.', 409);
    return signOut(req, res, next);
  }
  let code = '';
  if (action === 'username') {
    const username = normalize(req.body?.username);
    if (!usernamePattern.test(username)) return fail(nameHint);
    if (reserved.has(username)) return fail(conflict, 409);
    account.username = username;
  } else if (action === 'password') {
    const password = field(req.body?.password);
    if (!validPassword(password)) return fail(passwordHint);
    account.password_hash = await passwordHash(password);
  } else if (action === 'recovery') {
    code = newRecoveryCode();
    account.recovery_hash = recoveryHash(code);
  } else if (action !== 'sessions') {
    return fail('Choose an account setting.');
  }
  if (!await db.updateAccount(account)) return fail('Username unavailable or account changed. Please try again.', 409);
  return signIn(req, res, next, account.user_id, account.version + 1, code);
});

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (!(error instanceof PasswordBusyError)) return next(error);
  return res.set('Retry-After', '5').status(503).send('Sign-in is busy. Try again in a few seconds.');
});
export default router;
