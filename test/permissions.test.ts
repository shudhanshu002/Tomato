import { SignJWT } from 'jose';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../src/app.ts';
import { ROLES, type Role } from '../src/modules/identity/tokens.ts';
import { sign } from '../src/modules/payments/signature.ts';
import { type Actor, NEAR, SECRET, startApp, type TestApp } from './harness.ts';

let t: TestApp;
let base: string;
let people: Record<Role, Actor>;
let other: Record<Exclude<Role, 'admin'>, Actor>;
let id: string;
let menu: string;
let riderPath: string;
let key = 0;

async function check(
  who: Actor | null,
  method: string,
  path: string,
  status: number,
  body?: unknown,
  headers = {},
) {
  const res = await t.call(method, path, who?.token, body, headers);
  expect(res.status, `${method} ${path}`).toBe(status);
  if (status >= 400) {
    expect(res.body.error).toHaveProperty('details');
    expect(res.body.error).toEqual({
      code: expect.any(String),
      message: expect.any(String),
      details: res.body.error.details,
      request_id: expect.any(String),
    });
  }
  return res.body;
}

async function place(who: Actor | null, expected = 201) {
  return check(
    who,
    'POST',
    '/api/orders',
    expected,
    {
      restaurant_id: people.restaurant.id,
      items: [{ name: 'Rice', quantity: 1, price: 90 }],
      dropoff: NEAR,
    },
    { 'idempotency-key': `permissions-${key++}` },
  );
}
const move = (order: string, who: Actor | null, status: string, expected = 200) =>
  check(who, 'POST', `/api/orders/${order}/status`, expected, { status });

beforeAll(async () => {
  t = await startApp({ UNASSIGN_AFTER_MS: '60000', METRICS_TOKEN: 'test-metrics' });
  base = await t.app.listen({ host: '127.0.0.1', port: 0 });
  const a = await t.actors({ riders: 2, restaurants: 2, customers: 2 });
  const credentials = { email: 'ops@example.org', password: 'local-test-pass' };
  await t.identity.createAccount({ ...credentials, name: 'Ops', role: 'admin' });
  const admin = await check(null, 'POST', '/api/auth/login', 200, credentials);
  expect(admin.role).toBe('admin');
  people = { admin, customer: a.customers[0]!, restaurant: a.restaurants[0]!, rider: a.riders[0]! };
  other = { customer: a.customers[1]!, restaurant: a.restaurants[1]!, rider: a.riders[1]! };
  id = (await place(people.customer)).id;
  menu = `/api/restaurants/${people.restaurant.id}/menu`;
  riderPath = `/api/riders/${people.rider.id}`;
});
afterAll(async () => {
  await t?.app.close();
});

async function stream(order: string, who: Actor | null, expected: number) {
  const res = await fetch(`${base}/api/orders/${order}/track`, {
    headers: who ? { authorization: `Bearer ${who.token}` } : {},
    signal: AbortSignal.timeout(3000),
  });
  try {
    expect(res.status).toBe(expected);
    if (expected === 200) expect(res.headers.get('content-type')).toContain('text/event-stream');
  } finally {
    await res.body?.cancel();
  }
}

const ask = () => ({ order_id: id, question: 'Where is my order?' });
const prices = { items: [{ name: 'Soup', price: 40 }] };

test.each(['anonymous', ...ROLES] as const)(
  '%s permissions across orders, tracking, support, menus, riders and ops',
  async (role) => {
    const who = role === 'anonymous' ? null : people[role];
    const denied = who ? 403 : 401;
    const read = !who ? 401 : role === 'rider' ? 404 : 200;
    const order = `/api/orders/${id}`;
    await place(who, role === 'customer' ? 201 : denied);
    const list = await check(who, 'GET', '/api/orders', who ? 200 : 401);
    if (who) expect(list.orders.some((o: Actor) => o.id === id)).toBe(role !== 'rider');
    await check(who, 'GET', order, read);
    await check(who, 'POST', `${order}/track-ticket`, read);
    await stream(id, who, read);
    await move(
      id,
      who,
      'ACCEPTED',
      role === 'restaurant' || role === 'admin' ? 409 : role === 'rider' ? 404 : denied,
    );
    await check(
      who,
      'POST',
      '/api/support/ask',
      role === 'admin' || role === 'customer' ? 200 : denied,
      ask(),
    );
    await check(who, 'GET', menu, 200);
    await check(who, 'PUT', menu, role === 'restaurant' || role === 'admin' ? 200 : denied, prices);
    for (const page of ['board', 'delays', 'dispatch'])
      await check(who, 'GET', `/api/ops/${page}`, role === 'admin' ? 200 : denied);
    const own = role === 'rider';
    await check(who, 'POST', `${riderPath}/location`, own ? 200 : denied, NEAR);
    await check(who, 'GET', `${riderPath}/offers`, own ? 200 : denied);
    for (const action of ['accept', 'decline'])
      await check(who, 'POST', `${riderPath}/offers/missing/${action}`, own ? 404 : denied);
    await check(who, 'DELETE', `${riderPath}/location`, own ? 200 : denied);
    await check(who, 'POST', '/api/payments/webhook', 401, {});
  },
);

test('another account cannot read, track or modify private resources', async () => {
  for (const who of Object.values(other)) {
    expect((await check(who, 'GET', '/api/orders', 200)).orders).toEqual([]);
    await check(who, 'GET', `/api/orders/${id}`, 404);
    await check(who, 'POST', `/api/orders/${id}/track-ticket`, 404);
    await stream(id, who, 404);
    await move(id, who, 'CANCELLED', 404);
  }
  await check(other.customer, 'POST', '/api/support/ask', 404, ask());
  await check(other.restaurant, 'PUT', menu, 403, prices);
  await check(other.rider, 'POST', `${riderPath}/location`, 403, NEAR);
  await check(other.rider, 'DELETE', `${riderPath}/location`, 403);
  await check(other.rider, 'GET', `${riderPath}/offers`, 403);
  expect((await t.orders.get(id)).status).toBe('PLACED');
});

test('bad credentials fail before body validation', async () => {
  const expired = await t.tokens.signUser({ id: people.customer.id, role: 'customer' }, '-1h');
  const ticket = await t.tokens.signTrackTicket({ id: people.customer.id, role: 'customer' }, id);
  for (const token of ['bad.jwt', expired, ticket])
    await check({ id, token }, 'POST', '/api/orders', 401, {});
  await check(people.restaurant, 'POST', '/api/orders', 403, {});
  await check(people.customer, 'POST', '/api/orders', 400, {});
  await check(people.rider, 'POST', `${riderPath}/location`, 400, { lat: 100, lng: 0 });
});

test.each(['customer', 'rider', 'restaurant'] as const)(
  '%s can register and sign in with the same role',
  async (role) => {
    const credentials = { email: `${role}@example.org`, password: 'local-test-password' };
    const created = await check(null, 'POST', '/api/auth/register', 201, {
      ...credentials,
      name: role,
      role,
      location: NEAR,
    });
    const session = await check(null, 'POST', '/api/auth/login', 200, credentials);
    expect(session).toMatchObject({ id: created.id, role });
    expect(await t.tokens.verifyUser(session.token)).toEqual({ id: created.id, role });
  },
);

test('a valid signature without an expiry is insufficient', async () => {
  const token = await new SignJWT({ role: 'customer' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('tomato')
    .setAudience('api')
    .setSubject(people.customer.id)
    .sign(new TextEncoder().encode(t.config.JWT_SECRET));
  await check({ id, token }, 'GET', '/api/orders', 401);
});

test.each([undefined, 'unknown'])('JWT role %s cannot open the order list', async (role) => {
  const token = await new SignJWT({ role })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('tomato')
    .setAudience('api')
    .setSubject(people.customer.id)
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(t.config.JWT_SECRET));
  await check({ id, token }, 'GET', '/api/orders', 401);
});

test('eval can be turned off and metrics require their own credential', async () => {
  const disabled = await createApp({ ...t.config, EVAL_ENABLED: false });
  try {
    await disabled.app.ready();
    expect(
      (
        await disabled.app.inject({
          method: 'POST',
          url: '/api/eval/actors',
          payload: { near: NEAR, riders: 1 },
        })
      ).statusCode,
    ).toBe(404);
    expect(disabled.app.swagger().paths).not.toHaveProperty('/api/eval/actors');
  } finally {
    await disabled.app.close();
  }
  expect((await t.call('GET', '/metrics', people.admin.token)).status).toBe(404);
  expect((await t.call('GET', '/metrics', 'test-metrics')).status).toBe(200);
});

async function offer(by: Actor) {
  const order = await place(people.customer);
  const raw = JSON.stringify({
    id: `pay-${order.id}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  await check(null, 'POST', '/api/payments/webhook', 200, raw, {
    'content-type': 'application/json',
    'x-signature': sign(SECRET, raw),
  });
  await move(order.id, by, 'ACCEPTED');
  await move(order.id, by, 'READY');
  await check(people.rider, 'POST', `${riderPath}/location`, 200, NEAR);
  // A previous assignment or cancellation may have left a completed queue job.
  let step = await t.dispatch.step();
  while (step === 'closed') step = await t.dispatch.step();
  expect(step).toBe('offered');
  const offers = (await check(people.rider, 'GET', `${riderPath}/offers`, 200)).offers;
  return {
    order: order.id as string,
    offerId: offers.find((o: { order_id: string }) => o.order_id === order.id).offer_id as string,
  };
}

test('only the assigned rider can collect and deliver', async () => {
  const { order, offerId } = await offer(people.restaurant);
  for (const action of ['accept', 'decline']) {
    await check(other.rider, 'POST', `${riderPath}/offers/${offerId}/${action}`, 403);
    await check(other.rider, 'POST', `/api/riders/${other.rider.id}/offers/${offerId}/${action}`, 404);
  }
  await check(people.rider, 'POST', `${riderPath}/offers/${offerId}/accept`, 200);
  await stream(order, people.rider, 200);
  await check(people.rider, 'POST', `/api/orders/${order}/track-ticket`, 200);
  for (const status of ['PICKED_UP', 'DELIVERED']) {
    for (const who of [people.customer, people.restaurant, people.admin, other.rider])
      await move(order, who, status, who === other.rider ? 404 : 403);
    await move(order, people.rider, status);
  }
});

test('a pending offer permits preview only until its deadline, never live tracking', async () => {
  const { order, offerId } = await offer(people.admin);
  const path = `/api/orders/${order}`;
  try {
    await check(people.rider, 'GET', path, 200);
    await check(people.rider, 'POST', `${path}/track-ticket`, 404);
    await stream(order, people.rider, 404);
    await t.ctx.db.query('UPDATE offers SET expires_at=clock_timestamp() WHERE id=$1', [offerId]);
    await check(people.rider, 'GET', path, 404);
    await check(people.rider, 'POST', `${riderPath}/offers/${offerId}/decline`, 409);
  } finally {
    await move(order, people.admin, 'CANCELLED');
  }
});

test.each(['customer', 'restaurant', 'admin'] as const)('%s can cancel a placed order', async (role) => {
  const order = await place(people.customer);
  await move(order.id, people[role], 'CANCELLED');
  expect((await t.orders.get(order.id)).status).toBe('CANCELLED');
});

test('declining a live offer immediately revokes preview', async () => {
  const { order, offerId } = await offer(people.restaurant);
  await check(people.rider, 'POST', `${riderPath}/offers/${offerId}/decline`, 200);
  await check(people.rider, 'GET', `/api/orders/${order}`, 404);
  await move(order, people.restaurant, 'CANCELLED');
});

test('release closes the assigned rider stream and revokes its ticket', async () => {
  const { order, offerId } = await offer(people.restaurant);
  await check(people.rider, 'POST', `${riderPath}/offers/${offerId}/accept`, 200);
  const path = `/api/orders/${order}`;
  const { ticket } = await check(people.rider, 'POST', `${path}/track-ticket`, 200);
  const url = `${base + path}/track?ticket=${ticket}`;
  const live = await fetch(url, { signal: AbortSignal.timeout(4000) });
  expect(live.status).toBe(200);
  const reader = live.body!.pipeThrough(new TextDecoderStream()).getReader();
  let data = '';
  while (!data.includes('event: snapshot')) {
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    data += chunk.value;
  }
  await check(people.rider, 'DELETE', `${riderPath}/location`, 200);
  // Sign-off clears the location while the order is still assigned. Release must then close the stream.
  // The fallback ETA also changes because the last known position was at the restaurant.
  while (!data.includes('event: eta') || !data.endsWith('\n\n')) {
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    data += chunk.value;
  }
  expect(data).toContain('event: location');
  for (const line of data.slice(data.indexOf('event: location')).split('\n')) {
    if (line.startsWith('data: ')) expect(JSON.parse(line.slice(6)).rider_location).toBeNull();
  }
  await t.ctx.db.query("UPDATE orders SET assigned_at = now() - interval '1 hour' WHERE id = $1", [order]);
  await t.dispatch.releaseSilentRiders();
  expect((await reader.read()).done).toBe(true);
  expect((await fetch(url, { signal: AbortSignal.timeout(3000) })).status).toBe(404);
  await check(people.rider, 'GET', path, 404);
  await move(order, people.admin, 'CANCELLED');
});
