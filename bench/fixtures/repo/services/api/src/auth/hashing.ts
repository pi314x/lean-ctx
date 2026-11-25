import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AuthError } from './errors.js';

const scrypt = promisify(scryptCallback) as (secret: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;

const PARAMS = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LENGTH = 64;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60_000;

/** Hashes a login secret with scrypt. Format: scrypt$N$r$p$salt$hash (base64). */
export async function hashSecret(secret: string): Promise<string> {
  if (secret.length < 10) throw new AuthError('invalid_credentials', 'secret too short');
  const salt = randomBytes(16);
  const key = await scrypt(secret.normalize('NFKC'), salt, KEY_LENGTH, PARAMS);
  return ['scrypt', PARAMS.N, PARAMS.r, PARAMS.p, salt.toString('base64'), key.toString('base64')].join('$');
}

/** Compares in constant time. Unknown formats never match. */
export async function verifySecret(secret: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || salt === undefined || hash === undefined) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(secret.normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: PARAMS.maxmem
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** True when the stored hash uses weaker parameters than today's and should be re-hashed on next login. */
export function needsRehash(stored: string): boolean {
  const [, n, r, p] = stored.split('$');
  return Number(n) < PARAMS.N || Number(r) < PARAMS.r || Number(p) < PARAMS.p;
}

interface AttemptState {
  failures: number;
  lockedUntil: number;
}

/** Counts failed logins per account and locks the account for a while after too many. */
export class LoginThrottle {
  private readonly attempts = new Map<string, AttemptState>();

  constructor(private readonly now: () => number = Date.now) {}

  assertNotLocked(account: string): void {
    const state = this.attempts.get(account);
    if (state !== undefined && state.lockedUntil > this.now()) {
      throw new AuthError('locked', `account locked for ${Math.ceil((state.lockedUntil - this.now()) / 1000)}s`);
    }
  }

  recordFailure(account: string): void {
    const state = this.attempts.get(account) ?? { failures: 0, lockedUntil: 0 };
    state.failures += 1;
    if (state.failures >= MAX_FAILED_ATTEMPTS) {
      state.lockedUntil = this.now() + LOCKOUT_MS;
      state.failures = 0;
    }
    this.attempts.set(account, state);
  }

  recordSuccess(account: string): void {
    this.attempts.delete(account);
  }
}
