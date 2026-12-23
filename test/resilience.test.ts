import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../src/app.ts';
import { tx } from '../src/platform/db.ts';
import { type Actor, startApp, type TestApp, until } from './harness.ts';

let t: TestApp;
let customer: Actor;
let restaurant: Actor;
let n = 0;

beforeAll(async () => {
  t = await startApp({ TRUST_PROXY_HOPS: '1' });
  const made = await t.actors();
  customer = made.customers[0]!;
  restaurant = made.restaurants[0]!;
});
afterAll(() => t.app.close());

test('losing a connection between statements aborts only that transaction', async () => {
  const db = t.ctx.db;
  await expect(
    tx(db, async (c) => {
      await c.query("SET LOCAL idle_in_transaction_session_timeout = '100ms'");
      await new Promise<void>((resolve) => c.once('end', resolve));
    }),
  ).rejects.toMatchObject({ code: '25P03' });
  expect((await db.query('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
});

const body = () => ({ restaurant_id: restaurant.id, items: [{ name: 'Poha', quantity: 1, price: 40 }] });
const place = async () =>
  (await t.call('POST', '/api/orders', customer.token, body(), { 'idempotency-key': `r${n++}` })).body;

test('with Redis gone, orders still work and are not slowed down', async () => {
  const lonely = await createApp({ ...t.config, REDIS_URL: 'redis://127.0.0.1:1' });
  try {
    const base = await lonely.app.listen({ port: 0, host: '127.0.0.1' });
    const headers = { authorization: `Bearer ${customer.token}`, 'content-type': 'application/json' };
    const started = performance.now();
    const made = await fetch(`${base}/api/orders`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'no-redis' },
      body: JSON.stringify(body()),
    });
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as { id: string };
    expect((await fetch(`${base}/api/orders/${id}`, { headers })).status).toBe(200);
    expect(performance.now() - started).toBeLessThan(500);

    // Tracking still opens with the current state.
    const stream = await fetch(`${base}/api/orders/${id}/track`, { headers });
    let text = '';
    for await (const chunk of stream.body!) {
      text += Buffer.from(chunk).toString();
      if (text.includes('event: snapshot')) break;
    }
    expect(text).toContain('"status":"PLACED"');

    const rider = (await t.actors()).riders[0]!;
    const ping = await fetch(`${base}/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { ...headers, authorization: `Bearer ${rider.token}` },
      body: '{"lat":12.9,"lng":77.5}',
    });
    expect(ping.status).toBe(503);
    expect((await fetch(`${base}/readyz`)).status).toBe(503);
  } finally {
    await lonely.app.close();
  }
});

test('orders nobody pays for are cancelled, paid and recent ones are not', async () => {
  const [old, paid, recent] = [await place(), await place(), await place()];
  await t.ctx.db.query(`UPDATE orders SET created_at = now() - interval '31 minutes' WHERE id = ANY($1)`, [
    [old.id, paid.id],
  ]);
  await t.ctx.db.query(`UPDATE orders SET payment_status = 'PAID', paid_at = now() WHERE id = $1`, [paid.id]);
  expect(await t.orders.expireUnpaid(30)).toBe(1);
  const statuses = await Promise.all([old, paid, recent].map(async (o) => (await t.orders.get(o.id)).status));
  expect(statuses).toEqual(['CANCELLED', 'PLACED', 'PLACED']);
});

test('a paid order the restaurant ignores is cancelled once, with a refund due', async () => {
  const [ignored, answered, fresh] = [await place(), await place(), await place()];
  const ids = [ignored.id, answered.id, fresh.id];
  await t.ctx.db.query(`UPDATE orders SET payment_status = 'PAID', paid_at = now() WHERE id = ANY($1)`, [
    ids,
  ]);
  await t.ctx.db.query(`UPDATE orders SET paid_at = now() - interval '16 minutes' WHERE id = ANY($1)`, [
    ids.slice(0, 2),
  ]);
  const accepted = await t.call('POST', `/api/orders/${answered.id}/status`, restaurant.token, {
    status: 'ACCEPTED',
  });
  expect(accepted.status).toBe(200);

  // Two workers do this chore at the same time.
  const cancelled = await Promise.all([t.orders.expireUnanswered(15), t.orders.expireUnanswered(15)]);
  expect(cancelled.reduce((a, b) => a + b)).toBe(1);
  const read = async (id: string) => (await t.call('GET', `/api/orders/${id}`, customer.token)).body;
  const gone = await read(ignored.id);
  expect(gone).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
  expect(gone.timeline.slice(-2).map((e: { event: string }) => e.event)).toEqual(['CANCELLED', 'REFUND_DUE']);
  expect([(await read(answered.id)).status, (await read(fresh.id)).status]).toEqual(['ACCEPTED', 'PLACED']);
  const late = await t.call('POST', `/api/orders/${ignored.id}/status`, restaurant.token, {
    status: 'ACCEPTED',
  });
  expect(late.status).toBe(409);
});

test('a kitchen that goes quiet is counted, not cancelled', async () => {
  const order = await place();
  const before = await t.orders.overdueInKitchen();
  await t.ctx.db.query(
    `UPDATE orders SET payment_status = 'PAID', status = 'ACCEPTED', paid_at = now(),
       accepted_at = now() - (prep_minutes + 31) * interval '1 minute' WHERE id = $1`,
    [order.id],
  );
  expect(await t.orders.overdueInKitchen()).toBe(before + 1);
  expect((await t.orders.get(order.id)).status).toBe('ACCEPTED');
});

test('changing IP address does not get around the login limit', async () => {
  const tries = [];
  for (let i = 0; i < 51; i++) {
    tries.push(
      await t.call(
        'POST',
        '/api/auth/login',
        null,
        { email: 'target@example.com', password: 'guess' },
        { 'x-forwarded-for': `10.0.0.${i}` },
      ),
    );
  }
  expect(tries[0]?.status).toBe(401);
  expect(tries.at(-1)?.status).toBe(429);
}, 40_000);

test('two people watching one order both hear about it', async () => {
  const order = await place();
  const base = await t.app.listen({ port: 0, host: '127.0.0.1' });
  const heard = [0, 0];
  const stop = new AbortController();
  const watch = async (i: number) => {
    const res = await fetch(`${base}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${customer.token}` },
      signal: stop.signal,
    });
    void (async () => {
      for await (const chunk of res.body!) {
        heard[i]! += Buffer.from(chunk).toString().split('event: status').length - 1;
        if (Buffer.from(chunk).toString().includes('snapshot')) heard[i]! += 100;
      }
    })().catch(() => {});
  };
  await Promise.all([watch(0), watch(1)]);
  await until(async () => heard.every((h) => h >= 100));
  await t.call('POST', `/api/orders/${order.id}/status`, customer.token, { status: 'CANCELLED' });
  await until(async () => heard.every((h) => h >= 101));
  stop.abort();
});
