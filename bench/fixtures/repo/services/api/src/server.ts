import { createServer } from 'node:http';
import { Router, readJsonBody, sendJson } from './http/router.js';
import { accessLog, cors, rateLimit, requestId, requireAuth } from './http/middleware.js';
import { OrderService } from './orders/orderService.js';
import { SessionStore } from './auth/session.js';
import { Pool } from './db/pool.js';
import { logger } from './util/logger.js';

export interface AppConfig {
  port: number;
  jwtSecret: string;
  corsOrigins: string[];
  rateLimitPerSec: number;
  rateLimitBurst: number;
}

/** Reads configuration from the environment; missing required values stop the process at startup. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const secret = env.JWT_SECRET;
  if (secret === undefined || secret.length < 32) throw new Error('JWT_SECRET must be set (32+ characters)');
  return {
    port: Number(env.PORT ?? 8080),
    jwtSecret: secret,
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').filter(Boolean),
    rateLimitPerSec: Number(env.RATE_LIMIT_PER_SEC ?? 20),
    rateLimitBurst: Number(env.RATE_LIMIT_BURST ?? 40)
  };
}

export function buildRouter(config: AppConfig, orders: OrderService, sessions: SessionStore): Router {
  const router = new Router()
    .use(requestId)
    .use(accessLog)
    .use(cors({ origins: config.corsOrigins }))
    .use(rateLimit({ ratePerSec: config.rateLimitPerSec, burst: config.rateLimitBurst }));

  const auth = requireAuth(config.jwtSecret, ['orders']);

  router.get('/healthz', (ctx) => sendJson(ctx.res, 200, { ok: true }));

  router.post('/orders', async (ctx) => {
    await auth(ctx, async () => {
      const body = (await readJsonBody(ctx.req)) as { items: never[]; shippingAddress: never; couponCode?: string };
      const order = await orders.create(ctx.user?.id ?? '', body.items, body.shippingAddress, body.couponCode);
      sendJson(ctx.res, 201, order);
    });
  });

  router.get('/orders/:id', async (ctx) => {
    await auth(ctx, async () => sendJson(ctx.res, 200, await orders.get(ctx.params.id as string)));
  });

  router.post('/orders/:id/pay', async (ctx) => {
    await auth(ctx, async () => sendJson(ctx.res, 200, await orders.pay(ctx.params.id as string)));
  });

  router.post('/orders/:id/cancel', async (ctx) => {
    await auth(ctx, async () => {
      const body = (await readJsonBody(ctx.req)) as { reason?: string } | undefined;
      sendJson(ctx.res, 200, await orders.cancel(ctx.params.id as string, body?.reason ?? 'customer request'));
    });
  });

  router.delete('/sessions/:id', (ctx) => {
    sessions.revoke(ctx.params.id as string);
    ctx.res.writeHead(204).end();
  });

  return router;
}

export async function start(config: AppConfig, deps: { orders: OrderService; sessions: SessionStore; pool: Pool }): Promise<() => Promise<void>> {
  const router = buildRouter(config, deps.orders, deps.sessions);
  const server = createServer(router.handle);
  await new Promise<void>((resolve) => server.listen(config.port, resolve));
  logger.info('listening', { port: config.port });
  const sweeper = setInterval(() => deps.sessions.sweep(), 60_000);
  return async () => {
    clearInterval(sweeper);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await deps.pool.close();
  };
}
