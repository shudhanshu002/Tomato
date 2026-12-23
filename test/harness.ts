import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { migrate } from '../src/platform/migrate.ts';

const DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato_test';
const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/9';

export const NEAR = { lat: 12.9716, lng: 77.5946 };
export const SECRET = 'whsec_test';

export interface Actor {
  id: string;
  token: string;
}

export async function startApp(overrides: Record<string, string> = {}) {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL,
    REDIS_URL,
    JWT_SECRET: 'x'.repeat(40),
    PAYMENT_WEBHOOK_SECRET: SECRET,
    EVAL_ENABLED: 'true',
    ...overrides,
  });
  const built = await createApp(config);
  const { app, ctx } = built;

  // A clean slate for each file. The name check keeps a typo from wiping something real.
  if (!new URL(DATABASE_URL).pathname.includes('test'))
    throw new Error('refusing to wipe a non-test database');
  await ctx.db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await migrate(ctx.db);
  await ctx.redis.flushdb();
  await app.ready();

  async function call(method: string, url: string, token?: string | null, body?: unknown, headers = {}) {
    const res = await app.inject({
      method: method as 'GET',
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { payload: body as object }),
    });
    // biome-ignore lint/suspicious/noExplicitAny: tests read many response shapes
    const json: any = res.headers['content-type']?.toString().includes('json') ? res.json() : null;
    return { status: res.statusCode, body: json, headers: res.headers };
  }

  async function actors(
    n: { riders?: number; restaurants?: number; customers?: number; capacity?: number } = {},
  ) {
    const res = await call('POST', '/api/eval/actors', null, {
      riders: n.riders ?? 1,
      restaurants: n.restaurants ?? 1,
      customers: n.customers ?? 1,
      near: NEAR,
      rider_capacity: n.capacity ?? 2,
    });
    return res.body as { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };
  }

  return { ...built, config, call, actors };
}

export type TestApp = Awaited<ReturnType<typeof startApp>>;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(check: () => Promise<T | null | undefined | false>, ms = 5_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(15);
  }
}
