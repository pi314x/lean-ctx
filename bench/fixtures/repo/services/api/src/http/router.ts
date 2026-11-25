import type { IncomingMessage, ServerResponse } from 'node:http';
import { URL } from 'node:url';
import { logger } from '../util/logger.js';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  requestId: string;
  user?: { id: string; scope: string };
  body?: unknown;
}

export type Handler = (ctx: RequestContext) => Promise<void> | void;
export type Middleware = (ctx: RequestContext, next: () => Promise<void>) => Promise<void>;

interface Route {
  method: Method;
  pattern: string;
  regex: RegExp;
  keys: string[];
  handler: Handler;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown
  ) {
    super(message);
  }
}

/** Compiles "/orders/:id/items/:itemId" into a regex and its parameter names. "*" matches the rest of the path. */
export function compilePattern(pattern: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = [];
  const source = pattern
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        keys.push(segment.slice(1));
        return '([^/]+)';
      }
      if (segment === '*') {
        keys.push('rest');
        return '(.*)';
      }
      return segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${source}/?$`), keys };
}

/** A small router: method + pattern routes, a middleware chain, JSON error responses. */
export class Router {
  private readonly routes: Route[] = [];
  private readonly middleware: Middleware[] = [];

  use(middleware: Middleware): this {
    this.middleware.push(middleware);
    return this;
  }

  on(method: Method, pattern: string, handler: Handler): this {
    const { regex, keys } = compilePattern(pattern);
    this.routes.push({ method, pattern, regex, keys, handler });
    return this;
  }

  get(pattern: string, handler: Handler): this {
    return this.on('GET', pattern, handler);
  }

  post(pattern: string, handler: Handler): this {
    return this.on('POST', pattern, handler);
  }

  delete(pattern: string, handler: Handler): this {
    return this.on('DELETE', pattern, handler);
  }

  /** Finds the route for a method and path. A path that matches with another method is a 405, not a 404. */
  match(method: string, path: string): { route: Route; params: Record<string, string> } | { status: 404 | 405 } {
    let pathMatched = false;
    for (const route of this.routes) {
      const m = route.regex.exec(path);
      if (m === null) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      const params: Record<string, string> = {};
      route.keys.forEach((key, i) => {
        params[key] = decodeURIComponent(m[i + 1] ?? '');
      });
      return { route, params };
    }
    return { status: pathMatched ? 405 : 404 };
  }

  /** Node http handler. */
  handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const found = this.match(req.method ?? 'GET', url.pathname);
    const ctx: RequestContext = {
      req,
      res,
      params: 'route' in found ? found.params : {},
      query: url.searchParams,
      requestId: String(req.headers['x-request-id'] ?? '')
    };
    const final = async (): Promise<void> => {
      if (!('route' in found)) throw new HttpError(found.status, found.status === 404 ? 'not found' : 'method not allowed');
      await found.route.handler(ctx);
    };
    try {
      await this.compose(ctx, final);
    } catch (error) {
      sendError(res, error, ctx.requestId);
    }
  };

  private compose(ctx: RequestContext, final: () => Promise<void>): Promise<void> {
    let index = -1;
    const dispatch = async (i: number): Promise<void> => {
      if (i <= index) throw new Error('next() called twice');
      index = i;
      const fn = this.middleware[i];
      if (fn === undefined) return final();
      await fn(ctx, () => dispatch(i + 1));
    };
    return dispatch(0);
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

/** Maps any thrown value to a JSON error. Unexpected errors become 500 without leaking their message. */
export function sendError(res: ServerResponse, error: unknown, requestId: string): void {
  const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 500;
  if (status >= 500) logger.error('unhandled error', { requestId, error: String(error) });
  const message = status >= 500 ? 'internal error' : (error as Error).message;
  if (!res.headersSent) sendJson(res, status, { error: message, requestId });
}

export async function readJsonBody(req: IncomingMessage, limitBytes = 1_000_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limitBytes) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body is not valid JSON');
  }
}
