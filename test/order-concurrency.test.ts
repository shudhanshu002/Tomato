import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../src/app.ts';
import { sign } from '../src/modules/payments/signature.ts';
import { type Actor, NEAR, SECRET, startApp, type TestApp, until } from './harness.ts';

let t: TestApp;
let second: Awaited<ReturnType<typeof createApp>>;
let ports: string[];
let customer: Actor;
let other: Actor;
let restaurant: Actor;
beforeAll(async () => {
  t = await startApp();
  second = await createApp({ ...t.config, DATABASE_POOL: 1 });
  ports = await Promise.all([t, second].map((s) => s.app.listen({ host: '127.0.0.1', port: 0 })));
  const a = await t.actors({ customers: 2 });
  customer = a.customers[0]!;
  other = a.customers[1]!;
  restaurant = a.restaurants[0]!;
});
afterAll(async () => {
  await Promise.all([t?.app.close(), second?.app.close()]);
});

const body = () => ({
  restaurant_id: restaurant.id,
  items: [{ name: 'Rice', price: 30.25, quantity: 2 }],
  dropoff: NEAR,
});
async function post(i: number, key: string, who = customer, input: object = body()) {
  const res = await fetch(`${ports[i % 2]}/api/orders`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${who.token}`,
      'content-type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify(input),
  });
  const result = (await res.json()) as {
    id: string;
    customer_id: string;
    notes: string | null;
    status: string;
    total: number;
    error?: { code: string };
  };
  return { status: res.status, body: result, replay: res.headers.get('idempotent-replayed') };
}
async function audit(key: string, who = customer) {
  const result = await t.ctx.db.query(
    `SELECT o.id, o.notes,
    (SELECT count(*) FROM order_items WHERE order_id=o.id) items,
    (SELECT count(*) FROM order_events WHERE order_id=o.id AND kind='PLACED') placements
    FROM idempotency_keys k JOIN orders o ON k.order_id=o.id WHERE k.customer_id=$1 AND k.key=$2`,
    [who.id, key],
  );
  return result.rows;
}
const burst = <T>(n: number, send: (i: number) => Promise<T>) =>
  Promise.all(Array.from({ length: n }, (_, i) => send(i)));

test.each([20, 100])('%i simultaneous identical creates across two servers commit once', async (n) => {
  const key = `burst-${n}`;
  const before = await t.ctx.db.query('SELECT count(*) AS n FROM orders');
  const results = await burst(n, (i) => post(i, key));
  const id = results[0]!.body.id;
  expect(id).toBeTruthy();
  for (const r of results) {
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ id, status: 'PLACED', total: 60.5 });
  }
  expect(results.filter((r) => r.replay === 'true')).toHaveLength(n - 1);
  expect(results.filter((r) => r.replay === null)).toHaveLength(1);
  expect(await audit(key)).toEqual([{ id, notes: null, items: 1, placements: 1 }]);
  expect((await t.ctx.db.query('SELECT count(*) AS n FROM orders')).rows[0].n).toBe(before.rows[0].n + 1);
});

test('two different payloads race for one key', async () => {
  const results = await burst(40, (i) =>
    post(i, 'mixed', customer, { ...body(), notes: i % 2 ? 'mild' : 'hot' }),
  );
  const accepted = results.filter((r) => r.status === 201);
  expect(accepted).toHaveLength(20);
  const winner = accepted[0]!.body;
  for (const [i, r] of results.entries()) {
    if (winner.notes === (i % 2 ? 'mild' : 'hot')) expect(r.body).toEqual(winner);
    else expect([r.status, r.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
  }
  expect(accepted.filter((r) => r.replay === 'true')).toHaveLength(19);
  expect(await audit('mixed')).toEqual([{ id: winner.id, notes: winner.notes, items: 1, placements: 1 }]);
});

test('two customers use the same key concurrently without sharing orders', async () => {
  const results = await burst(40, (i) => post(i, 'shared', i % 4 < 2 ? customer : other));
  for (const who of [customer, other]) {
    const rows = await audit('shared', who);
    expect(rows).toHaveLength(1);
    const own = results.filter((r) => r.body.customer_id === who.id);
    expect(own).toHaveLength(20);
    expect(own.filter((r) => r.replay === 'true')).toHaveLength(19);
    for (const r of own) expect([r.status, r.body.id]).toEqual([201, rows[0].id]);
  }
  expect(new Set(results.map((r) => r.body.id)).size).toBe(2);
});

test('different keys do not merge identical orders', async () => {
  const results = await burst(20, (i) => post(i, `independent-${i}`));
  expect(new Set(results.map((r) => r.body.id)).size).toBe(20);
  for (const r of results) expect([r.status, r.replay]).toEqual([201, null]);
});

test('failed transactions leave no key and a corrected retry succeeds', async () => {
  for (const [key, input, status] of [
    ['missing-restaurant', { ...body(), restaurant_id: 'no-such-restaurant' }, 404],
    ['zero-total', { ...body(), items: [{ name: 'Free', quantity: 1, price: 0 }] }, 422],
    ['invalid', { ...body(), items: [] }, 400],
  ] as const) {
    expect((await post(0, key, customer, input)).status).toBe(status);
    expect((await t.ctx.db.query('SELECT 1 FROM idempotency_keys WHERE key=$1', [key])).rowCount).toBe(0);
    const retry = await post(1, key);
    expect([retry.status, retry.replay]).toEqual([201, null]);
  }
});

test('empty and oversized keys fail and a 200-character key works', async () => {
  for (const key of ['', '   ', 'a'.repeat(201)]) expect((await post(0, key)).status).toBe(400);
  expect((await post(0, 'a'.repeat(200))).status).toBe(201);
});

test('aliases and reordered fields replay after cancellation without creating another order', async () => {
  const original = await post(0, 'alias');
  const id = original.body.id;
  expect(
    (await t.call('POST', `/api/orders/${id}/status`, customer.token, { status: 'CANCELLED' })).status,
  ).toBe(200);
  const retry = await post(1, 'alias', customer, {
    delivery_location: { lng: NEAR.lng, lat: NEAR.lat },
    items: [{ qty: 2, unit_price: 30.25, name: ' Rice ' }],
    restaurantId: restaurant.id,
  });
  expect([retry.status, retry.replay, retry.body.id, retry.body.status]).toEqual([
    201,
    'true',
    id,
    'CANCELLED',
  ]);
  expect(await audit('alias')).toHaveLength(1);
});

async function paid(key: string) {
  const { body: order } = await post(0, key);
  const raw = JSON.stringify({
    id: `evt_${order.id}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  expect(
    (
      await t.call('POST', '/api/payments/webhook', null, raw, {
        'content-type': 'application/json',
        'x-signature': sign(SECRET, raw),
      })
    ).status,
  ).toBe(200);
  return order.id as string;
}

test('each successful status response describes its own commit under pool pressure', async () => {
  const id = await paid('queued');
  // Hold the only connection until both HTTP handlers have reached the transaction queue.
  const pool = second.ctx.db;
  const held = await pool.connect();
  const request = (status: string) =>
    second.app
      .inject({
        method: 'POST',
        url: `/api/orders/${id}/status`,
        headers: { authorization: `Bearer ${restaurant.token}` },
        payload: { status },
      })
      .then((r) => [r.statusCode, r.json().status]);
  const accepted = request('ACCEPTED');
  let ready: ReturnType<typeof request>;
  try {
    await until(async () => pool.waitingCount === 1);
    ready = request('READY');
    await until(async () => pool.waitingCount === 2);
  } finally {
    held.release();
  }
  expect(await Promise.all([accepted, ready])).toEqual([
    [200, 'ACCEPTED'],
    [200, 'READY'],
  ]);
  expect((await t.orders.timeline(id)).map((e) => e.event)).toEqual(['PLACED', 'PAID', 'ACCEPTED', 'READY']);
});

test('20 simultaneous READY requests create exactly one job and one event', async () => {
  const id = await paid('ready');
  const path = `/api/orders/${id}/status`;
  expect((await t.call('POST', path, restaurant.token, { status: 'ACCEPTED' })).status).toBe(200);
  const results = await burst(20, () => t.call('POST', path, restaurant.token, { status: 'READY' }));
  expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  expect(results.filter((r) => r.status === 409 && r.body.error.code === 'ILLEGAL_TRANSITION')).toHaveLength(
    19,
  );
  expect((await t.ctx.db.query('SELECT 1 FROM dispatch_jobs WHERE order_id=$1', [id])).rowCount).toBe(1);
  expect((await t.orders.timeline(id)).map((e) => e.event)).toEqual(['PLACED', 'PAID', 'ACCEPTED', 'READY']);
});

test('customer cancellation races READY with only one legal outcome', async () => {
  const id = await paid('cancel');
  const path = `/api/orders/${id}/status`;
  expect((await t.call('POST', path, restaurant.token, { status: 'ACCEPTED' })).status).toBe(200);
  const results = await burst(20, (i) =>
    i % 2
      ? t.call('POST', path, customer.token, { status: 'CANCELLED' })
      : t.call('POST', path, restaurant.token, { status: 'READY' }),
  );
  const order = await t.orders.get(id);
  const cancelled = order.status === 'CANCELLED';
  expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  expect(results.filter((r) => r.status === 409)).toHaveLength(cancelled ? 19 : 9);
  expect(results.filter((r) => r.status === 403)).toHaveLength(cancelled ? 0 : 10);
  expect(order.payment_status).toBe(cancelled ? 'REFUND_DUE' : 'PAID');
  expect((await t.ctx.db.query('SELECT 1 FROM dispatch_jobs WHERE order_id=$1', [id])).rowCount).toBe(
    cancelled ? 0 : 1,
  );
  expect((await t.orders.timeline(id)).map((e) => e.event)).toEqual([
    'PLACED',
    'PAID',
    'ACCEPTED',
    ...(cancelled ? ['CANCELLED', 'REFUND_DUE'] : ['READY']),
  ]);
});

test('a stale item ID cannot override menu pricing and a retry keeps its original total', async () => {
  const update = async (price: number) => {
    const res = await t.call('PUT', `/api/restaurants/${restaurant.id}/menu`, restaurant.token, {
      items: [{ name: 'Tea', price }],
    });
    expect(res.status).toBe(200);
  };
  await update(25);
  const input = { ...body(), items: [{ menu_item_id: 'stale_id', name: 'TEA', quantity: 2, price: 0.01 }] };
  const original = await post(0, 'menu', customer, input);
  expect([original.status, original.body.total]).toEqual([201, 50]);
  await update(35);
  const retry = await post(1, 'menu', customer, input);
  expect([retry.replay, retry.body.id, retry.body.total]).toEqual(['true', original.body.id, 50]);
  expect((await post(1, 'updated-menu', customer, input)).body.total).toBe(70);
});

test('a failed event insert rolls back the order, its items and the claimed key', async () => {
  const db = t.ctx.db;
  const counts = async () =>
    (
      await db.query(`SELECT (SELECT count(*) FROM orders) orders,
    (SELECT count(*) FROM order_items) items,(SELECT count(*) FROM idempotency_keys) keys,
    (SELECT count(*) FROM order_events) events`)
    ).rows[0];
  const before = await counts();
  await db.query(
    "ALTER TABLE order_events ADD CONSTRAINT test_fail_placement CHECK (kind <> 'PLACED') NOT VALID",
  );
  try {
    expect((await post(0, 'rollback')).status).toBe(500);
    expect(await counts()).toEqual(before);
  } finally {
    await db.query('ALTER TABLE order_events DROP CONSTRAINT test_fail_placement');
  }
  expect((await post(1, 'rollback')).status).toBe(201);
  expect(await audit('rollback')).toHaveLength(1);
});

test('a failed queue insert rolls back READY, its timestamp and its event', async () => {
  const id = await paid('rollback-ready');
  const move = (status: string) => t.call('POST', `/api/orders/${id}/status`, restaurant.token, { status });
  expect((await move('ACCEPTED')).status).toBe(200);
  const db = t.ctx.db;
  await db.query('ALTER TABLE dispatch_jobs ADD CONSTRAINT test_fail_job CHECK (false) NOT VALID');
  try {
    expect((await move('READY')).status).toBe(500);
    expect(await t.orders.get(id)).toMatchObject({ status: 'ACCEPTED', ready_at: null });
    expect((await t.orders.timeline(id)).map((e) => e.event)).toEqual(['PLACED', 'PAID', 'ACCEPTED']);
    expect((await db.query('SELECT 1 FROM dispatch_jobs WHERE order_id=$1', [id])).rowCount).toBe(0);
  } finally {
    await db.query('ALTER TABLE dispatch_jobs DROP CONSTRAINT test_fail_job');
  }
  expect((await move('READY')).status).toBe(200);
});
