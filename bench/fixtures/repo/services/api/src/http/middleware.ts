import { randomUUID } from 'node:crypto';
import { verifyToken, hasScopes } from '../auth/jwt.js';
import { isAuthError } from '../auth/errors.js';
import { HttpError, type Middleware } from './router.js';
import { logger } from '../util/logger.js';

/** Assigns a request id (or keeps a valid incoming one) and echoes it in the response. */
export const requestId: Middleware = async (ctx, next) => {
  const incoming = ctx.req.headers['x-request-id'];
  ctx.requestId = typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : randomUUID();
  ctx.res.setHeader('x-request-id', ctx.requestId);
  await next();
};

/** Logs method, path, status and duration for every request. */
export const accessLog: Middleware = async (ctx, next) => {
  const started = performance.now();
  try {
    await next();
  } finally {
    logger.info('request', {
      requestId: ctx.requestId,
      method: ctx.req.method,
      path: ctx.req.url,
      status: ctx.res.statusCode,
      ms: Math.round(performance.now() - started)
    });
  }
};

export interface CorsOptions {
  origins: string[];
  methods?: string[];
  maxAgeSec?: number;
}

export function cors(options: CorsOptions): Middleware {
  const allowed = new Set(options.origins);
  return async (ctx, next) => {
    const origin = ctx.req.headers.origin;
    if (origin !== undefined && (allowed.has('*') || allowed.has(origin))) {
      ctx.res.setHeader('access-control-allow-origin', origin);
      ctx.res.setHeader('vary', 'origin');
    }
    if (ctx.req.method === 'OPTIONS') {
      ctx.res.setHeader('access-control-allow-methods', (options.methods ?? ['GET', 'POST', 'DELETE']).join(', '));
      ctx.res.setHeader('access-control-max-age', String(options.maxAgeSec ?? 600));
      ctx.res.writeHead(204).end();
      return;
    }
    await next();
  };
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export interface RateLimitOptions {
  /** Sustained requests per second. */
  ratePerSec: number;
  /** Burst size: the bucket capacity. */
  burst: number;
  /** Which client a request belongs to. */
  keyOf?: (ip: string, userId: string | undefined) => string;
  now?: () => number;
}

/**
 * Token-bucket rate limiting per client: each request takes one token, tokens refill at `ratePerSec`
 * up to `burst`. Over the limit the answer is 429 with a Retry-After header.
 */
export function rateLimit(options: RateLimitOptions): Middleware {
  const buckets = new Map<string, Bucket>();
  const now = options.now ?? Date.now;
  const keyOf = options.keyOf ?? ((ip, userId) => userId ?? ip);
  return async (ctx, next) => {
    const key = keyOf(ctx.req.socket.remoteAddress ?? 'unknown', ctx.user?.id);
    const t = now();
    const bucket = buckets.get(key) ?? { tokens: options.burst, updatedAt: t };
    const refill = ((t - bucket.updatedAt) / 1000) * options.ratePerSec;
    bucket.tokens = Math.min(options.burst, bucket.tokens + refill);
    bucket.updatedAt = t;
    if (bucket.tokens < 1) {
      const retryAfter = Math.ceil((1 - bucket.tokens) / options.ratePerSec);
      ctx.res.setHeader('retry-after', String(retryAfter));
      buckets.set(key, bucket);
      throw new HttpError(429, 'rate limit exceeded');
    }
    bucket.tokens -= 1;
    buckets.set(key, bucket);
    await next();
  };
}

/** Requires a valid bearer token, optionally with scopes, and sets ctx.user. */
export function requireAuth(secret: string, scopes: string[] = []): Middleware {
  return async (ctx, next) => {
    const header = ctx.req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (match === null) throw new HttpError(401, 'missing bearer token');
    try {
      const claims = verifyToken(match[1] as string, secret);
      if (!hasScopes(claims, scopes)) throw new HttpError(403, `missing scope: ${scopes.join(' ')}`);
      ctx.user = { id: claims.sub, scope: claims.scope };
    } catch (error) {
      if (isAuthError(error)) throw new HttpError(error.status, error.message);
      throw error;
    }
    await next();
  };
}
