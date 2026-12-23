import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { sign } from '../src/modules/payments/signature.ts';
import { offset } from '../src/platform/geo.ts';
import { type Actor, NEAR, SECRET, startApp, type TestApp, until } from './harness.ts';

let t: TestApp;
let nearest: Actor;
let next: Actor;
let restaurant: Actor;
let customer: Actor;
let n = 0;

beforeAll(async () => {
  t = await startApp();
});
afterAll(async () => {
  await t?.app.close();
});
beforeEach(async () => {
  await t.ctx.redis.flushdb();
  await t.ctx.db.query(
    'TRUNCATE dispatch_jobs, offers, order_events, order_items, idempotency_keys, payment_events, orders',
  );
  await t.ctx.db.query('UPDATE riders SET active=0,reserved=0');
  const a = await t.actors({ riders: 2, capacity: 1 });
  [nearest, next] = a.riders as [Actor, Actor];
  customer = a.customers[0]!;
  restaurant = a.restaurants[0]!;
  await t.locations.ping(nearest.id, NEAR);
});

async function ready() {
  const res = await t.call(
    'POST',
    '/api/orders',
    customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Tea', price: 30, quantity: 1 }] },
    { 'idempotency-key': `lock-${n++}` },
  );
  expect(res.status).toBe(201);
  const id: string = res.body.id;
  const raw = JSON.stringify({
    id: `evt_${id}`,
    type: 'payment.succeeded',
    data: { order_id: id, amount: 30 },
  });
  expect(
    (
      await t.call('POST', '/api/payments/webhook', null, raw, {
        'content-type': 'application/json',
        'x-signature': sign(SECRET, raw),
      })
    ).status,
  ).toBe(200);
  for (const status of ['ACCEPTED', 'READY']) {
    expect((await t.call('POST', `/api/orders/${id}/status`, restaurant.token, { status })).status).toBe(200);
  }
  return id;
}

// Hold a real row lock so the test observes the exact point at which requests compete.
async function block(table: 'orders' | 'riders', id: string) {
  const client = await t.ctx.db.connect();
  await client.query('BEGIN');
  await client.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [id]);
  return {
    async waiting(prefix: string, count: number) {
      await until(async () => {
        const { rows } = await t.ctx.db.query(
          `SELECT count(*) n FROM pg_stat_activity
          WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock'
          AND query LIKE $1`,
          [`${prefix}%`],
        );
        return Number(rows[0].n) === count;
      }, 7000);
    },
    async release() {
      try {
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    },
  };
}

test('two workers competing for the last slot cannot both reserve it', async () => {
  await Promise.all([ready(), ready()]);
  const lock = await block('riders', nearest.id);
  const attempts = Promise.allSettled([t.dispatch.step(), t.dispatch.step()]);
  try {
    await lock.waiting('UPDATE riders SET reserved = reserved + 1', 2);
  } finally {
    await lock.release();
  }
  const results = await attempts;
  expect(results.map((r) => (r.status === 'fulfilled' ? r.value : String(r.reason))).sort()).toEqual([
    'lost_race',
    'offered',
  ]);
  expect(await t.dispatch.openOffers(nearest.id)).toHaveLength(1);
  expect(
    (await t.ctx.db.query('SELECT active,reserved FROM riders WHERE id=$1', [nearest.id])).rows[0],
  ).toEqual({ active: 0, reserved: 1 });
  await t.locations.ping(next.id, offset(NEAR, 0, 100));
  expect(await t.dispatch.step()).toBe('offered');
  expect(await t.dispatch.openOffers(next.id)).toHaveLength(1);
});

test('an accept blocked until the deadline cannot take the next rider’s order', async () => {
  const id = await ready();
  await t.locations.ping(next.id, offset(NEAR, 0, 100));
  expect(await t.dispatch.step()).toBe('offered');
  const [offer] = await t.dispatch.openOffers(nearest.id);
  const { rows } = await t.ctx.db.query(
    `SELECT f.expires_at=j.run_at AS aligned,
    extract(epoch FROM (f.expires_at-f.created_at))::float8 ttl
    FROM offers f JOIN dispatch_jobs j USING(order_id) WHERE f.id=$1`,
    [offer!.offer_id],
  );
  expect(rows[0].aligned).toBe(true);
  expect(rows[0].ttl).toBeCloseTo(30, 2);
  const lock = await block('orders', id);
  const accept = () =>
    t.call('POST', `/api/riders/${nearest.id}/offers/${offer!.offer_id}/accept`, nearest.token);
  const pending = accept();
  try {
    await lock.waiting('SELECT * FROM orders WHERE id = $1 FOR UPDATE', 1);
    // Move both deadlines to database time while the request is still waiting.
    await t.ctx.db.query(
      `WITH due AS (
      UPDATE offers SET expires_at=clock_timestamp() WHERE order_id=$1 RETURNING expires_at)
      UPDATE dispatch_jobs SET run_at=due.expires_at FROM due WHERE order_id=$1`,
      [id],
    );
  } finally {
    await lock.release();
  }
  const res = await pending;
  expect([res.status, res.body.error.code]).toEqual([409, 'OFFER_EXPIRED']);
  expect(await t.dispatch.step()).toBe('expired');
  expect(await t.dispatch.step()).toBe('offered');
  const [replacement] = await t.dispatch.openOffers(next.id);
  const [late, won] = await Promise.all([
    accept(),
    t.call('POST', `/api/riders/${next.id}/offers/${replacement!.offer_id}/accept`, next.token),
  ]);
  expect([late.status, won.status]).toEqual([409, 200]);
  expect((await t.orders.get(id)).rider_id).toBe(next.id);
  expect((await t.orders.timeline(id)).filter((e) => e.event === 'ASSIGNED')).toHaveLength(1);
});

test('a killed worker releases its claim and another worker recovers the job', async () => {
  const id = await ready();
  const lock = await block('riders', nearest.id);
  const child = spawn(process.execPath, ['src/server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      ROLE: 'worker',
      HOST: '127.0.0.1',
      PORT: '0',
      DISPATCH_CONCURRENCY: '1',
      DATABASE_URL: t.config.DATABASE_URL,
      REDIS_URL: t.config.REDIS_URL,
      JWT_SECRET: t.config.JWT_SECRET,
      PAYMENT_WEBHOOK_SECRET: SECRET,
    },
    windowsHide: true,
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  try {
    await lock.waiting('UPDATE riders SET reserved = reserved + 1', 1);
    expect(await t.dispatch.step()).toBe('idle');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await exited;
    await lock.release();
  }
  await until(async () => (await t.dispatch.step()) === 'offered');
  const offers = await t.dispatch.openOffers(nearest.id);
  expect(offers.map((o) => o.order_id)).toEqual([id]);
  expect(
    (await t.ctx.db.query('SELECT active,reserved FROM riders WHERE id=$1', [nearest.id])).rows[0],
  ).toEqual({ active: 0, reserved: 1 });
});
