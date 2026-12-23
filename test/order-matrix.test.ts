import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Role } from '../src/modules/identity/tokens.ts';
import type { Status } from '../src/modules/orders/transitions.ts';
import { sign } from '../src/modules/payments/signature.ts';
import { type Actor, NEAR, SECRET, startApp, type TestApp, until } from './harness.ts';

// Both axes follow this order. Expectations come from the brief, independent of rolesFor().
// READY has an assigned rider. CANCELLED was cancelled before assignment.
const states = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
const kitchen = [
  [409, 200, 409, 409, 409, 200],
  [409, 409, 200, 409, 409, 200],
  [409, 409, 409, 403, 409, 200],
  [409, 409, 409, 409, 403, 409],
  [409, 409, 409, 409, 409, 409],
  [409, 409, 409, 409, 409, 409],
];
const expected = {
  customer: [
    [403, 403, 403, 403, 403, 200],
    [403, 403, 403, 403, 403, 200],
    [403, 403, 403, 403, 403, 403],
    [403, 403, 403, 403, 403, 409],
    [403, 403, 403, 403, 403, 409],
    [403, 403, 403, 403, 403, 409],
  ],
  restaurant: kitchen,
  rider: [
    [404, 404, 404, 404, 404, 404],
    [404, 404, 404, 404, 404, 404],
    [409, 409, 409, 200, 409, 403],
    [409, 409, 409, 409, 200, 409],
    [409, 409, 409, 409, 409, 409],
    [404, 404, 404, 404, 404, 404],
  ],
  admin: kitchen,
} satisfies Record<Role, number[][]>;
const cases = (Object.keys(expected) as Role[]).flatMap((role) =>
  states.flatMap((from, i) => states.map((to, j) => ({ role, from, to, http: expected[role][i]![j]! }))),
);
let t: TestApp;
let actors: Record<Role, Actor>;
let sequence = 0;

beforeAll(async () => {
  t = await startApp();
  const a = await t.actors();
  const admin = await t.identity.createAccount({
    name: 'Ops',
    role: 'admin',
    email: 'ops@example.org',
    password: 'test-password',
  });
  actors = {
    customer: a.customers[0]!,
    restaurant: a.restaurants[0]!,
    rider: a.riders[0]!,
    admin: { id: admin.id, token: await t.tokens.signUser(admin) },
  };
});
afterAll(async () => {
  await t?.app.close();
});

const move = (id: string, status: Status, role: Role) =>
  t.call('POST', `/api/orders/${id}/status`, actors[role].token, { status });
async function advance(id: string, status: Status, role: Role = 'restaurant') {
  const r = await move(id, status, role);
  expect([r.status, r.body.status]).toEqual([200, status]);
}

async function setup(from: Status, paid = true, assign = true) {
  const placed = await t.call(
    'POST',
    '/api/orders',
    actors.customer.token,
    {
      restaurant_id: actors.restaurant.id,
      items: [{ name: 'Dosa', quantity: 2, price: 45.25 }],
    },
    { 'idempotency-key': `matrix-${sequence++}` },
  );
  expect(placed.status).toBe(201);
  const id: string = placed.body.id;
  if (paid) {
    const raw = JSON.stringify({
      id: `evt_${id}`,
      type: 'payment.succeeded',
      data: { order_id: id, amount: 90.5 },
    });
    expect(
      (
        await t.call('POST', '/api/payments/webhook', null, raw, {
          'content-type': 'application/json',
          'x-signature': sign(SECRET, raw),
        })
      ).status,
    ).toBe(200);
  }
  if (from === 'PLACED') return id;
  if (from === 'CANCELLED') {
    await advance(id, from, 'customer');
    return id;
  }
  await advance(id, 'ACCEPTED');
  if (from === 'ACCEPTED') return id;
  await advance(id, 'READY');
  const rider = actors.rider;
  const path = `/api/riders/${rider.id}`;
  expect((await t.call('POST', `${path}/location`, rider.token, NEAR)).status).toBe(200);
  // The worker uses the database clock. Verify the specific job is due before driving it manually.
  await until(async () => {
    const { rows } = await t.ctx.db.query(
      'SELECT run_at <= clock_timestamp() AS due FROM dispatch_jobs WHERE order_id=$1',
      [id],
    );
    expect(rows).toHaveLength(1);
    return rows[0].due;
  }, 1000);
  // Completed jobs are discarded on the next worker step.
  let step = await t.dispatch.step();
  while (step === 'closed') step = await t.dispatch.step();
  expect(step).toBe('offered');
  if (!assign) return id;
  const { offers } = (await t.call('GET', `${path}/offers`, rider.token)).body;
  expect(offers).toHaveLength(1);
  expect(offers[0].order_id).toBe(id);
  expect((await t.call('POST', `${path}/offers/${offers[0].offer_id}/accept`, rider.token)).status).toBe(200);
  if (from === 'READY') return id;
  await advance(id, 'PICKED_UP', 'rider');
  if (from === 'DELIVERED') await advance(id, 'DELIVERED', 'rider');
  return id;
}

async function snapshot(id: string) {
  const result = await t.ctx.db.query(
    `SELECT to_jsonb(o) AS state, r.active,r.reserved,
    (SELECT count(*) FROM dispatch_jobs WHERE order_id=o.id) jobs,
    (SELECT json_agg(status ORDER BY created_at) FROM offers WHERE order_id=o.id) offers,
    (SELECT json_agg(e ORDER BY e.id) FROM order_events e WHERE e.order_id=o.id) events
    FROM orders o JOIN riders r ON r.id=$2 WHERE o.id=$1`,
    [id, actors.rider.id],
  );
  return result.rows[0];
}

test.each(cases)('$role $from -> $to expects $http', async ({ role, from, to, http }) => {
  const id = await setup(from);
  const before = await snapshot(id);
  expect(before.state.status).toBe(from);
  const res = await move(id, to, role);
  const after = await snapshot(id);
  try {
    expect(res.status).toBe(http);
    if (http !== 200) {
      expect(res.body.error.code).toBe(
        http === 404 ? 'NOT_FOUND' : http === 403 ? 'FORBIDDEN' : 'ILLEGAL_TRANSITION',
      );
      expect(after).toEqual(before);
      return;
    }
    expect(res.body).toMatchObject({ id, status: to, total: 90.5 });
    expect(after.state.status).toBe(to);
    expect(after.state[`${to.toLowerCase()}_at`]).toBeTruthy();
    expect(after.state.payment_status).toBe(to === 'CANCELLED' ? 'REFUND_DUE' : 'PAID');
    const events = after.events.slice(before.events.length);
    expect(events[0]).toMatchObject({ kind: to, actor_id: actors[role].id });
    const history = await t.ctx.db.query(
      'SELECT * FROM order_status_history WHERE order_id=$1 ORDER BY id DESC LIMIT 1',
      [id],
    );
    expect(history.rows[0]).toMatchObject({
      from_status: from,
      to_status: to,
      actor_id: actors[role].id,
      at: expect.any(Date),
    });
    expect(events.map((e: { kind: string }) => e.kind)).toEqual(
      to === 'CANCELLED' ? [to, 'REFUND_DUE'] : [to],
    );
    if (to === 'READY') expect(after.jobs).toBe(1);
    expect(after.active).toBe(to === 'PICKED_UP' ? 1 : 0);
    expect(after.reserved).toBe(0);
  } finally {
    if (after.state.status === 'READY') await advance(id, 'CANCELLED');
    if (after.state.status === 'PICKED_UP') await advance(id, 'DELIVERED', 'rider');
  }
});

test.each(['restaurant', 'admin'] as const)('%s needs payment before acceptance', async (role) => {
  const id = await setup('PLACED', false);
  const before = await snapshot(id);
  const r = await move(id, 'ACCEPTED', role);
  expect([r.status, r.body.error.code]).toEqual([409, 'PAYMENT_REQUIRED']);
  expect(await snapshot(id)).toEqual(before);
  await advance(id, 'CANCELLED', 'customer');
  expect((await snapshot(id)).state.payment_status).toBe('PENDING');
});

test('READY cancellation withdraws the pending offer and returns its reservation', async () => {
  const id = await setup('READY', true, false);
  expect(await snapshot(id)).toMatchObject({ reserved: 1, offers: ['PENDING'] });
  await advance(id, 'CANCELLED', 'admin');
  expect(await snapshot(id)).toMatchObject({ active: 0, reserved: 0, offers: ['WITHDRAWN'] });
});
