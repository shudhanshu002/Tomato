import type { Config } from './config.ts';
import { identityRoutes } from './modules/identity/routes.ts';
import { createIdentity } from './modules/identity/service.ts';
import { createTokens } from './modules/identity/tokens.ts';
import { orderRoutes } from './modules/orders/routes.ts';
import { createOrders } from './modules/orders/service.ts';
import { paymentRoutes } from './modules/payments/routes.ts';
import { createPayments } from './modules/payments/service.ts';
import { createGuard } from './platform/auth.ts';
import type { Ctx } from './platform/context.ts';
import { createDb } from './platform/db.ts';
import { createEvents } from './platform/events.ts';
import { createHttp } from './platform/http.ts';
import { metrics, registry } from './platform/metrics.ts';
import { createRateLimiter } from './platform/rate-limit.ts';
import { createRedis } from './platform/redis.ts';

/** Builds the whole service from its config. Tests use this too, so what they exercise is what ships. */
export async function createApp(config: Config) {
  const app = await createHttp(config);
  const ctx: Ctx = {
    config,
    db: createDb(config.DATABASE_URL, config.DATABASE_POOL),
    redis: createRedis(config.REDIS_URL),
    log: app.log,
  };
  // Without a listener, a dropped idle connection would crash the process.
  ctx.db.on('error', (err) => app.log.warn({ err }, 'idle database connection lost'));
  ctx.redis.on('error', (err) => app.log.warn({ err }, 'redis connection error'));

  app.decorateRequest('user', null);
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    metrics.httpSeconds.observe(
      { method: req.method, route, status: reply.statusCode },
      reply.elapsedTime / 1000,
    );
  });

  const tokens = createTokens(config);
  const limiter = createRateLimiter(ctx);
  const guard = createGuard(tokens, limiter);
  const events = createEvents(ctx);
  const identity = createIdentity(ctx, tokens);
  const orders = createOrders(ctx, events);
  const payments = createPayments(ctx, events);

  app.get('/healthz', { schema: { hide: true } }, async () => ({ ok: true }));
  app.get('/readyz', { schema: { hide: true } }, async (_req, reply) => {
    const up = (p: Promise<unknown>) =>
      p.then(
        () => true,
        () => false,
      );
    const [postgres, redis] = await Promise.all([up(ctx.db.query('SELECT 1')), up(ctx.redis.ping())]);
    return reply.code(postgres && redis ? 200 : 503).send({ postgres, redis });
  });
  app.get('/metrics', { schema: { hide: true } }, async (req, reply) => {
    if (config.METRICS_TOKEN && req.headers.authorization !== `Bearer ${config.METRICS_TOKEN}`) {
      return reply.code(404).send();
    }
    return reply.type(registry.contentType).send(await registry.metrics());
  });

  identityRoutes(app, identity, tokens, limiter, config);
  orderRoutes(app, orders, guard, async () => ({ eta_seconds: null, eta_at: null, rider_location: null }));
  paymentRoutes(app, payments, config);

  app.addHook('onClose', async () => {
    await ctx.db.end();
    ctx.redis.disconnect();
  });

  return { app, ctx, identity, orders, tokens };
}
