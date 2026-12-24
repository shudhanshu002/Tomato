import type { Config } from './config.ts';
import { demandRoutes } from './modules/demand/routes.ts';
import { createDemand } from './modules/demand/service.ts';
import { dispatchRoutes } from './modules/dispatch/routes.ts';
import { createDispatch } from './modules/dispatch/service.ts';
import { createOfferStreams } from './modules/dispatch/stream.ts';
import { createWorker } from './modules/dispatch/worker.ts';
import { identityRoutes } from './modules/identity/routes.ts';
import { createIdentity } from './modules/identity/service.ts';
import { createTokens } from './modules/identity/tokens.ts';
import { locationRoutes } from './modules/locations/routes.ts';
import { createLocations } from './modules/locations/service.ts';
import { opsRoutes } from './modules/ops/routes.ts';
import { orderRoutes } from './modules/orders/routes.ts';
import { createOrders } from './modules/orders/service.ts';
import { paymentRoutes } from './modules/payments/routes.ts';
import { createPayments } from './modules/payments/service.ts';
import { supportRoutes } from './modules/support/routes.ts';
import { createSupport } from './modules/support/service.ts';
import { createTools } from './modules/support/tools.ts';
import { createHub } from './modules/tracking/hub.ts';
import { trackingRoutes } from './modules/tracking/routes.ts';
import { createTracking } from './modules/tracking/service.ts';
import { createGuard } from './platform/auth.ts';
import type { Ctx } from './platform/context.ts';
import { createDb } from './platform/db.ts';
import { createEvents } from './platform/events.ts';
import { createHttp } from './platform/http.ts';
import { metrics, registry } from './platform/metrics.ts';
import { createRateLimiter } from './platform/rate-limit.ts';
import { createRedis, createSubscriber, waitUntilReady } from './platform/redis.ts';
import { serveWeb } from './platform/web.ts';

/** Builds the whole service from its config. Tests use this too, so what they exercise is what ships. */
export async function createApp(config: Config) {
  const app = await createHttp(config);
  const ctx: Ctx = {
    config,
    db: createDb(config.DATABASE_URL, config.DATABASE_POOL),
    redis: createRedis(config.REDIS_URL, config.REDIS_COMMAND_TIMEOUT_MS),
    log: app.log,
  };
  // Without a listener, a dropped idle connection would crash the process.
  ctx.db.on('error', (err) => app.log.warn({ err }, 'idle database connection lost'));
  ctx.redis.on('error', (err) => app.log.warn({ err }, 'redis connection error'));

  await waitUntilReady(ctx.redis, 3_000);
  const subscriber = createSubscriber(config.REDIS_URL);
  subscriber.on('error', (err) => app.log.warn({ err }, 'redis subscriber error'));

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
  const locations = createLocations(ctx);
  const identity = createIdentity(ctx, tokens, locations);
  const orders = createOrders(ctx, events);
  const payments = createPayments(ctx, events);
  const dispatch = createDispatch(ctx, locations, events);
  const hub = createHub(subscriber);
  const offerStreams = createOfferStreams(ctx, dispatch, hub);
  const tracking = createTracking(ctx, orders, locations, hub);
  const support = createSupport(ctx, orders, createTools(ctx, orders, tracking));
  const worker = createWorker(ctx, dispatch, orders, events);

  app.get('/healthz', { schema: { hide: true } }, async () => ({ ok: true }));
  app.get('/readyz', { schema: { hide: true } }, async (_req, reply) => {
    const up = (p: Promise<unknown>) =>
      p.then(
        () => true,
        () => false,
      );
    const [postgres, redis] = await Promise.all([
      up(
        ctx.db.query(
          'SELECT o.ready_at,j.run_at FROM orders o JOIN dispatch_jobs j ON o.id=j.order_id LIMIT 0',
        ),
      ),
      up(ctx.redis.ping()),
    ]);
    return reply.code(postgres && redis ? 200 : 503).send({ postgres, redis });
  });
  app.get('/metrics', { schema: { hide: true } }, async (req, reply) => {
    if (config.NODE_ENV === 'production' && !config.METRICS_TOKEN) return reply.code(404).send();
    if (config.METRICS_TOKEN && req.headers.authorization !== `Bearer ${config.METRICS_TOKEN}`) {
      return reply.code(404).send();
    }
    return reply.type(registry.contentType).send(await registry.metrics());
  });

  identityRoutes(app, identity, tokens, limiter, config);
  orderRoutes(app, orders, guard, tracking.describe);
  paymentRoutes(app, payments, config);
  locationRoutes(app, locations, guard);
  dispatchRoutes(app, dispatch, offerStreams, guard);
  demandRoutes(app, createDemand(ctx, locations), guard);
  trackingRoutes(app, tracking, orders, tokens, guard);
  supportRoutes(app, support, guard, limiter);
  opsRoutes(app, ctx, dispatch, locations, guard);

  await serveWeb(app);

  // Open streams never end by themselves, and close() would wait for them for ever.
  app.addHook('preClose', async () => {
    tracking.closeAll();
    offerStreams.closeAll();
  });
  app.addHook('onClose', async () => {
    await worker.stop();
    await ctx.db.end();
    ctx.redis.disconnect();
    subscriber.disconnect();
  });

  return { app, ctx, identity, orders, locations, dispatch, worker, tokens };
}
