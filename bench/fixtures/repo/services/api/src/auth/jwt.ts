import { createHmac, timingSafeEqual } from 'node:crypto';
import { AuthError } from './errors.js';
import { logger } from '../util/logger.js';
import type { Clock } from '../util/clock.js';
import { systemClock } from '../util/clock.js';

/** Claims carried by an access token. `sub` is the user id, `scope` a space-separated list. */
export interface Claims {
  sub: string;
  scope: string;
  iat: number;
  exp: number;
  iss?: string;
  aud?: string | string[];
  jti?: string;
  [extra: string]: unknown;
}

export interface SignOptions {
  /** Lifetime in seconds. */
  expiresIn?: number;
  issuer?: string;
  audience?: string | string[];
  jwtId?: string;
}

export interface VerifyOptions {
  issuer?: string;
  audience?: string;
  /** Seconds of tolerated clock skew between services. */
  clockToleranceSec?: number;
  clock?: Clock;
}

const HEADER = { alg: 'HS256', typ: 'JWT' } as const;
const DEFAULT_LIFETIME_SEC = 15 * 60;
const MAX_TOKEN_LENGTH = 8 * 1024;

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function fromBase64url(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  return Buffer.from(padded + pad, 'base64');
}

function hmac(secret: string, data: string): Buffer {
  return createHmac('sha256', secret).update(data).digest();
}

/**
 * Signs claims into a compact HS256 JWT.
 * The secret must be at least 32 bytes; shorter secrets are rejected rather than silently accepted.
 */
export function signToken(claims: Omit<Claims, 'iat' | 'exp'>, secret: string, options: SignOptions = {}, clock: Clock = systemClock): string {
  if (Buffer.byteLength(secret) < 32) {
    throw new AuthError('weak_secret', 'JWT secret must be at least 32 bytes');
  }
  const now = Math.floor(clock.now() / 1000);
  const payload: Claims = {
    ...claims,
    iat: now,
    exp: now + (options.expiresIn ?? DEFAULT_LIFETIME_SEC),
    ...(options.issuer !== undefined && { iss: options.issuer }),
    ...(options.audience !== undefined && { aud: options.audience }),
    ...(options.jwtId !== undefined && { jti: options.jwtId })
  } as Claims;
  const head = base64url(JSON.stringify(HEADER));
  const body = base64url(JSON.stringify(payload));
  const signature = base64url(hmac(secret, `${head}.${body}`));
  return `${head}.${body}.${signature}`;
}

/**
 * Verifies an HS256 token and returns its claims.
 * Checks, in order: shape, algorithm, signature (constant time), expiry, not-before, issuer, audience.
 */
export function verifyToken(token: string, secret: string, options: VerifyOptions = {}): Claims {
  if (token.length > MAX_TOKEN_LENGTH) throw new AuthError('malformed', 'token too long');
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('malformed', 'expected three segments');
  const [head, body, signature] = parts as [string, string, string];

  let header: { alg?: string; typ?: string };
  try {
    header = JSON.parse(fromBase64url(head).toString('utf8'));
  } catch {
    throw new AuthError('malformed', 'header is not JSON');
  }
  if (header.alg !== 'HS256') {
    // Never accept "none" or an asymmetric algorithm with a shared secret.
    throw new AuthError('bad_algorithm', `unsupported alg ${String(header.alg)}`);
  }

  const expected = hmac(secret, `${head}.${body}`);
  const actual = fromBase64url(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    logger.warn('jwt signature mismatch', { kid: header.typ });
    throw new AuthError('bad_signature', 'signature does not match');
  }

  let claims: Claims;
  try {
    claims = JSON.parse(fromBase64url(body).toString('utf8')) as Claims;
  } catch {
    throw new AuthError('malformed', 'payload is not JSON');
  }

  const clock = options.clock ?? systemClock;
  const now = Math.floor(clock.now() / 1000);
  const tolerance = options.clockToleranceSec ?? 30;
  if (typeof claims.exp !== 'number' || now - tolerance >= claims.exp) {
    throw new AuthError('expired', 'token expired');
  }
  if (typeof claims.nbf === 'number' && now + tolerance < claims.nbf) {
    throw new AuthError('not_yet_valid', 'token not valid yet');
  }
  if (options.issuer !== undefined && claims.iss !== options.issuer) {
    throw new AuthError('bad_issuer', `issuer ${String(claims.iss)} not accepted`);
  }
  if (options.audience !== undefined) {
    const audiences = Array.isArray(claims.aud) ? claims.aud : claims.aud !== undefined ? [claims.aud] : [];
    if (!audiences.includes(options.audience)) throw new AuthError('bad_audience', 'audience mismatch');
  }
  return claims;
}

/** Reads claims without verifying anything. For logging and debugging only. */
export function decodeUnsafe(token: string): Partial<Claims> | undefined {
  const body = token.split('.')[1];
  if (body === undefined) return undefined;
  try {
    return JSON.parse(fromBase64url(body).toString('utf8')) as Partial<Claims>;
  } catch {
    return undefined;
  }
}

/** True when the token expires within `withinSec`; used to refresh proactively. */
export function expiresSoon(claims: Claims, withinSec: number, clock: Clock = systemClock): boolean {
  return claims.exp - Math.floor(clock.now() / 1000) <= withinSec;
}

/** Splits the scope claim and checks that every required scope is present. */
export function hasScopes(claims: Claims, required: string[]): boolean {
  const granted = new Set(claims.scope.split(/\s+/).filter(Boolean));
  return required.every((scope) => granted.has(scope));
}

/**
 * Rotating secrets: tokens signed with the previous secret stay valid until they expire.
 * Verification tries the current secret first.
 */
export class KeyRing {
  private readonly secrets: string[];

  constructor(current: string, ...previous: string[]) {
    this.secrets = [current, ...previous];
  }

  get current(): string {
    return this.secrets[0] as string;
  }

  rotate(next: string, keep = 1): void {
    this.secrets.unshift(next);
    this.secrets.splice(keep + 1);
  }

  verify(token: string, options: VerifyOptions = {}): Claims {
    let lastError: unknown;
    for (const secret of this.secrets) {
      try {
        return verifyToken(token, secret, options);
      } catch (error) {
        if (error instanceof AuthError && error.code === 'bad_signature') {
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    throw lastError ?? new AuthError('bad_signature', 'no secret matched');
  }

  sign(claims: Omit<Claims, 'iat' | 'exp'>, options: SignOptions = {}): string {
    return signToken(claims, this.current, options);
  }
}
