import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// Limit simultaneous memory-hard operations on the small production host.
let active = 0;
export class PasswordBusyError extends Error {}

async function derive(password: string, salt: string) {
  if (active >= 2) throw new PasswordBusyError();
  active++;
  try {
    return await new Promise<Buffer>((resolve, reject) =>
      scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 },
        (error, key) => error ? reject(error) : resolve(key)));
  } finally {
    active--;
  }
}

export async function passwordHash(password: string) {
  const salt = randomBytes(16).toString('base64url');
  return ['scrypt-v1', salt, (await derive(password, salt)).toString('base64url')].join('$');
}

export async function passwordMatches(password: string, stored?: string) {
  const [scheme, salt, encoded] = (stored || '').split('$');
  // Unknown names and non-activated accounts take the same expensive path.
  const key = await derive(password, salt || 'unavailable-account');
  const expected = Buffer.from(encoded || '', 'base64url');
  return scheme === 'scrypt-v1' && key.length === expected.length && timingSafeEqual(key, expected);
}

export function newRecoveryCode() {
  return randomBytes(32).toString('base64url');
}

export function recoveryHash(code: string) {
  return createHash('sha256').update(code).digest('hex');
}

export function recoveryMatches(code: string, stored: string) {
  return /^[a-zA-Z0-9_-]{43}$/.test(code) && /^[a-f0-9]{64}$/.test(stored)
    && timingSafeEqual(Buffer.from(recoveryHash(code)), Buffer.from(stored));
}
