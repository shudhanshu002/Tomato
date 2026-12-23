import { afterAll, beforeAll, expect, test } from 'vitest';
import { nextStatuses, STATUSES } from '../src/modules/orders/transitions.ts';
import { sign, verify } from '../src/modules/payments/signature.ts';
import { type Actor, SECRET, startApp, type TestApp } from './harness.ts';

let t: TestApp;
let customer: Actor;
let other: Actor;
let restaurant: Actor;
let rider: Actor;

beforeAll(async () => {
  t = await startApp();
  const made = await t.actors({ customers: 2, restaurants: 2 });
  [customer, other] = made.customers as [Actor, Actor];
  restaurant = made.restaurants[0]!;
  rider = made.riders[0]!;
});
afterAll(() => t.app.close());

const body = () => ({
  restaurant_id: restaurant.id,
  items: [{ name: 'Masala dosa', quantity: 2, price: 120.5 }],
});
let n = 0;
const place = (over = {}, key = `k${n++}`) =>
  t.call('POST', '/api/orders', customer.token, { ...body(), ...over }, { 'idempotency-key': key });
const move = (id: string, status: string, who = restaurant) =>
  t.call('POST', `/api/orders/${id}/status`, who.token, { status });

async function webhook(
  orderId: string,
  amount: unknown,
  o: { id?: string; header?: string; raw?: string } = {},
) {
  const raw =
    o.raw ??
    JSON.stringify({
      id: o.id ?? `evt_${n++}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount },
    });
  return t.call('POST', '/api/payments/webhook', null, raw, {
    'content-type': 'application/json',
    'x-signature': o.header ?? sign(SECRET, raw),
  });
}

test('placing an order computes the total from the items', async () => {
  const res = await place();
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ status: 'PLACED', total: 241, payment_status: 'PENDING' });
  const read = await t.call('GET', `/api/orders/${res.body.id}`, customer.token);
  expect(read.body).toMatchObject({ id: res.body.id, status: 'PLACED', total: 241 });
  expect(read.body.items).toEqual([{ name: 'Masala dosa', quantity: 2, price: 120.5 }]);
});

test('the menu price beats the price a client sends', async () => {
  await t.call('PUT', `/api/restaurants/${restaurant.id}/menu`, restaurant.token, {
    items: [{ name: 'Filter coffee', price: 40 }],
  });
  const res = await place({ items: [{ name: 'filter COFFEE', quantity: 3, price: 0.01 }] });
  expect(res.body.total).toBe(120);
});

test('other spellings of the fields work', async () => {
  const res = await t.call(
    'POST',
    '/api/orders',
    customer.token,
    { restaurantId: restaurant.id, items: [{ name: 'Idli', qty: 2, unit_price: 30 }] },
    { 'idempotency-key': 'alias' },
  );
  expect(res.body.total).toBe(60);
});

test.each([
  ['no items', { items: [] }, 400],
  ['negative price', { items: [{ name: 'x', quantity: 1, price: -1 }] }, 400],
  ['fraction of a paisa', { items: [{ name: 'x', quantity: 1, price: 1.234 }] }, 400],
  ['zero quantity', { items: [{ name: 'x', quantity: 0, price: 1 }] }, 400],
  ['impossible latitude', { dropoff: { lat: 91, lng: 0 } }, 400],
  ['no price and not on the menu', { items: [{ name: 'x', quantity: 1 }] }, 422],
  ['unknown restaurant', { restaurant_id: 'res_nope' }, 404],
])('refuses an order with %s', async (_name, over, status) => {
  expect((await place(over)).status).toBe(status);
});

test('twenty identical requests at once make one order', async () => {
  const all = await Promise.all(Array.from({ length: 20 }, () => place({}, 'same')));
  expect(new Set(all.map((r) => r.status))).toEqual(new Set([201]));
  expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
  expect(all.filter((r) => r.headers['idempotent-replayed']).length).toBe(19);
  const reused = await place({ notes: 'extra spicy' }, 'same');
  expect([reused.status, reused.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
  const { rows } = await t.ctx.db.query(`SELECT count(*) n FROM orders WHERE id = $1`, [all[0]!.body.id]);
  expect(rows[0].n).toBe(1);
});

test('a key belongs to one customer, and a failed request does not burn it', async () => {
  const mine = await place({}, 'shared');
  const theirs = await t.call('POST', '/api/orders', other.token, body(), { 'idempotency-key': 'shared' });
  expect(theirs.body.id).not.toBe(mine.body.id);
  expect((await place({ restaurant_id: 'res_nope' }, 'retry')).status).toBe(404);
  expect((await place({}, 'retry')).status).toBe(201);
  const missing = await t.call('POST', '/api/orders', customer.token, body());
  expect([missing.status, missing.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
});

test('who may see and touch an order', async () => {
  const { id } = (await place()).body;
  expect((await t.call('GET', `/api/orders/${id}`)).status).toBe(401);
  expect((await t.call('GET', `/api/orders/${id}`, other.token)).status).toBe(404);
  expect((await t.call('GET', `/api/orders/${id}`, rider.token)).status).toBe(404);
  expect((await t.call('GET', `/api/orders/${id}`, restaurant.token)).status).toBe(200);
  expect((await move(id, 'ACCEPTED', customer)).status).toBe(403);
  expect((await move(id, 'PICKED_UP', rider)).status).toBe(403);
  expect((await move(id, 'CANCELLED', other)).status).toBe(404);
  expect(
    (await t.call('POST', '/api/orders', restaurant.token, body(), { 'idempotency-key': 'x' })).status,
  ).toBe(403);
});

test('an unpaid order cannot be accepted, a paid one can', async () => {
  const { id, total } = (await place()).body;
  const early = await move(id, 'ACCEPTED');
  expect([early.status, early.body.error.code]).toEqual([409, 'PAYMENT_REQUIRED']);
  expect((await webhook(id, total)).body).toEqual({ received: true, duplicate: false });
  const paid = await t.call('GET', `/api/orders/${id}`, customer.token);
  expect(paid.body).toMatchObject({ status: 'PLACED', payment_status: 'PAID' });
  expect((await move(id, 'ACCEPTED')).body.status).toBe('ACCEPTED');
});

test('all 36 status pairs: only the listed moves are legal', async () => {
  // An admin plays every part except the rider's, whose moves need an assignment.
  const admin: Actor = { id: 'adm', token: await t.tokens.signUser({ id: 'adm', role: 'admin' }) };
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      const { id } = (await place()).body;
      await t.ctx.db.query(
        `UPDATE orders SET status = $2, payment_status = 'PAID', rider_id = $3 WHERE id = $1`,
        [id, from, rider.id],
      );
      await t.ctx.db.query('UPDATE riders SET active = 1 WHERE id = $1', [rider.id]);
      const who = to === 'PICKED_UP' || to === 'DELIVERED' ? rider : admin;
      const res = await move(id, to, who);
      const legal = nextStatuses(from).includes(to);
      expect([from, to, res.status]).toEqual([from, to, legal ? 200 : 409]);
      if (!legal) expect(res.body.error.code).toBe('ILLEGAL_TRANSITION');
      await t.ctx.db.query('UPDATE riders SET active = 0 WHERE id = $1', [rider.id]);
      await t.ctx.db.query('DELETE FROM dispatch_jobs');
    }
  }
});

test('ten restaurants tapping Accept at once accept it once', async () => {
  const { id, total } = (await place()).body;
  await webhook(id, total);
  const all = await Promise.all(Array.from({ length: 10 }, () => move(id, 'ACCEPTED')));
  expect(all.map((r) => r.status).sort()).toEqual([200, ...Array(9).fill(409)]);
});

test('cancelling a paid order marks a refund, and customers cannot cancel cooked food', async () => {
  const { id, total } = (await place()).body;
  await webhook(id, total);
  expect((await move(id, 'CANCELLED', customer)).body.payment_status).toBe('REFUND_DUE');

  const cooked = (await place()).body;
  await webhook(cooked.id, cooked.total);
  await move(cooked.id, 'ACCEPTED');
  await move(cooked.id, 'READY');
  expect((await move(cooked.id, 'CANCELLED', customer)).status).toBe(403);
  expect((await move(cooked.id, 'CANCELLED')).status).toBe(200);
});

test('signature: known vector, and each way to get it wrong', () => {
  const raw = '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"o1","amount":450}}';
  const secret = 'whsec_aiopen_r2_test';
  const t0 = 1766476800;
  const header = `t=${t0},v1=a6c541e3207de80786dd85efb86382a4a8d1d55ee968f23b1b400ac5d35e7c4b`;
  const check = (h: string | undefined, b = raw, at = t0) => verify(secret, h, Buffer.from(b), at * 1000);
  expect(sign(secret, raw, t0)).toBe(header);
  expect(check(header)).toBe('ok');
  expect(check(header, raw, t0 + 300)).toBe('ok');
  expect(check(header, raw, t0 + 301)).toBe('stale');
  expect(check(header, raw, t0 - 301)).toBe('stale');
  expect(check(header, raw.replace('450', '451'))).toBe('mismatch');
  expect(check(header.replace(String(t0), String(t0 + 1)))).toBe('mismatch');
  for (const bad of [undefined, '', 'garbage', `t=${t0}`, `t=${t0},v1=abc`, 'v1=00']) {
    expect(check(bad)).toBe('malformed');
  }
});

test('forged, altered, stale and wrong-amount webhooks change nothing', async () => {
  const { id, total } = (await place()).body;
  const raw = JSON.stringify({
    id: 'evt_bad',
    type: 'payment.succeeded',
    data: { order_id: id, amount: total },
  });
  const old = Math.floor(Date.now() / 1000) - 400;
  expect((await webhook(id, total, { raw, header: sign('wrong secret', raw) })).status).toBe(401);
  expect((await webhook(id, total, { raw: `${raw} `, header: sign(SECRET, raw) })).status).toBe(401);
  expect((await webhook(id, total, { raw, header: sign(SECRET, raw, old) })).status).toBe(401);
  expect((await webhook(id, total, { raw, header: '' })).status).toBe(401);
  expect((await webhook(id, total - 1)).body.error.code).toBe('AMOUNT_MISMATCH');
  expect((await webhook(id, String(total))).status).toBe(400);
  expect((await webhook('ord_nope', total)).status).toBe(404);
  const after = await t.call('GET', `/api/orders/${id}`, customer.token);
  expect(after.body.payment_status).toBe('PENDING');
});

test('the same event twenty times at once counts once', async () => {
  const { id, total } = (await place()).body;
  const all = await Promise.all(Array.from({ length: 20 }, () => webhook(id, total, { id: 'evt_many' })));
  expect(new Set(all.map((r) => r.status))).toEqual(new Set([200]));
  expect(all.filter((r) => !r.body.duplicate).length).toBe(1);
  const read = await t.call('GET', `/api/orders/${id}`, customer.token);
  expect(read.body.timeline.filter((e: { event: string }) => e.event === 'PAID')).toHaveLength(1);
});

test('one event id cannot pay for a second order, and late money is refunded', async () => {
  const [a, b, c] = [(await place()).body, (await place()).body, (await place()).body];
  await webhook(a.id, a.total, { id: 'evt_x' });
  expect((await webhook(b.id, b.total, { id: 'evt_x' })).status).toBe(409);
  await move(c.id, 'CANCELLED', customer);
  await webhook(c.id, c.total);
  expect((await t.call('GET', `/api/orders/${c.id}`, customer.token)).body.payment_status).toBe('REFUND_DUE');
});
