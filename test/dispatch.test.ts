import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { auditDispatch, latencyStats } from '../scripts/dispatch-audit.ts';
import { sign } from '../src/modules/payments/signature.ts';
import { distanceM, offset } from '../src/platform/geo.ts';
import { type Actor, NEAR, SECRET, startApp, type TestApp, until } from './harness.ts';

let t: TestApp;
let customer: Actor;
let restaurant: Actor;
let n = 0;

// No background worker here: each test drives the steps itself, so nothing depends on timing.
beforeAll(async () => {
  t = await startApp({ REOFFER_AFTER_MS: '200', DISPATCH_RETRY_MS: '10' });
});
afterAll(() => t.app.close());

beforeEach(async () => {
  await t.ctx.redis.flushdb();
  await t.ctx.db.query(
    'TRUNCATE dispatch_jobs, offers, order_events, order_items, idempotency_keys, payment_events, orders',
  );
  await t.ctx.db.query('UPDATE riders SET active = 0, reserved = 0');
  const made = await t.actors({ riders: 0 });
  customer = made.customers[0]!;
  restaurant = made.restaurants[0]!;
});

const ping = (r: Actor, eastM: number, northM = 0) =>
  t.call('POST', `/api/riders/${r.id}/location`, r.token, offset(NEAR, northM, eastM));
const offers = async (r: Actor) =>
  (await t.call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers as {
    batched: boolean;
    offer_id: string;
    order_id: string;
  }[];
const accept = (r: Actor, offerId: string) =>
  t.call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, r.token);
const move = (id: string, status: string, who = restaurant) =>
  t.call('POST', `/api/orders/${id}/status`, who.token, { status });

async function riders(count: number, capacity = 2) {
  return (await t.actors({ riders: count, restaurants: 0, customers: 0, capacity })).riders;
}

async function readyOrder(): Promise<string> {
  const body = { restaurant_id: restaurant.id, items: [{ name: 'Biryani', quantity: 1, price: 250 }] };
  const { id, total } = (
    await t.call('POST', '/api/orders', customer.token, body, { 'idempotency-key': `d${n++}` })
  ).body;
  const raw = JSON.stringify({
    id: `evt_d${n++}`,
    type: 'payment.succeeded',
    data: { order_id: id, amount: total },
  });
  await t.call('POST', '/api/payments/webhook', null, raw, {
    'content-type': 'application/json',
    'x-signature': sign(SECRET, raw),
  });
  await move(id, 'ACCEPTED');
  expect((await move(id, 'READY')).status).toBe(200);
  return id;
}

test('nearest search agrees with checking every rider by hand, 1,000 times', async () => {
  const spots = new Map<string, { lat: number; lng: number }>();
  for (let i = 0; i < 300; i++) {
    const p = offset(NEAR, (Math.random() - 0.5) * 12_000, (Math.random() - 0.5) * 12_000);
    spots.set(`r${i}`, p);
    await t.locations.ping(`r${i}`, p);
  }
  for (let i = 0; i < 1000; i++) {
    const from = offset(NEAR, (Math.random() - 0.5) * 8_000, (Math.random() - 0.5) * 8_000);
    const best = Math.min(...[...spots.values()].map((p) => distanceM(from, p)));
    const [found] = await t.locations.nearest(from, 20_000);
    // Redis stores positions to within about a metre.
    expect(Math.abs(distanceM(from, spots.get(found!.id)!) - best)).toBeLessThan(2);
  }
});

test('one ping brings a rider online; 61 seconds of silence takes them offline', async () => {
  const [r] = await riders(1);
  expect(await t.locations.nearest(NEAR, 5000)).toEqual([]);
  await ping(r!, 100);
  expect((await t.locations.nearest(NEAR, 5000)).map((x) => x.id)).toEqual([r!.id]);
  await t.ctx.redis.zadd('riders:seen', Date.now() - 61_000, r!.id);
  expect(await t.locations.nearest(NEAR, 5000)).toEqual([]);
  expect(await t.locations.sweep()).toEqual([r!.id]);
  await ping(r!, 100);
  expect(await t.locations.nearest(NEAR, 5000)).toHaveLength(1);
});

test('an old ping does not move a rider back, and riders cannot ping for each other', async () => {
  const [a, b] = await riders(2);
  await ping(a!, 100);
  const late = { ...offset(NEAR, 0, 3000), recorded_at: new Date(Date.now() - 60_000).toISOString() };
  await t.call('POST', `/api/riders/${a!.id}/location`, a!.token, late);
  expect(distanceM(NEAR, (await t.locations.position(a!.id))!)).toBeLessThan(110);
  expect((await t.call('POST', `/api/riders/${a!.id}/location`, b!.token, NEAR)).status).toBe(403);
  expect((await t.call('POST', `/api/riders/${a!.id}/location`, a!.token, { lat: 200, lng: 0 })).status).toBe(
    400,
  );
});

test('the nearest rider with room is asked; full, silent and distant riders are not', async () => {
  const [silent, full, far, right, next] = await riders(5);
  await ping(silent!, 10);
  await t.ctx.redis.zadd('riders:seen', Date.now() - 61_000, silent!.id);
  await ping(full!, 20);
  await t.ctx.db.query('UPDATE riders SET active = 2 WHERE id = $1', [full!.id]);
  await ping(far!, 6000);
  await ping(next!, 400);
  await ping(right!, 300);
  const id = await readyOrder();
  expect(await t.dispatch.step()).toBe('offered');
  expect((await offers(right!)).map((o) => o.order_id)).toEqual([id]);
  for (const r of [silent, full, far, next]) expect(await offers(r!)).toEqual([]);
});

test('an unanswered offer goes to the next rider, then back to the first', async ({ onTestFinished }) => {
  // Only this test waits out the clock. Race tests need the normal acceptance window.
  const ttl = t.config.OFFER_TTL_MS;
  t.config.OFFER_TTL_MS = 400;
  onTestFinished(() => {
    t.config.OFFER_TTL_MS = ttl;
  });
  const [a, b] = await riders(2);
  await ping(a!, 100);
  await ping(b!, 200);
  await readyOrder();
  await t.dispatch.step();
  // Use the same clock as the acceptance predicate, even when PostgreSQL runs in a VM.
  const waitForDeadline = (id: string) =>
    until(async () => {
      const { rows } = await t.ctx.db.query(
        'SELECT expires_at <= clock_timestamp() AS expired FROM offers WHERE id = $1',
        [id],
      );
      return rows[0]?.expired;
    });
  const [first] = await offers(a!);
  await waitForDeadline(first!.offer_id);
  const late = await accept(a!, first!.offer_id);
  expect([late.status, late.body.error.code]).toEqual([409, 'OFFER_EXPIRED']);
  expect(await offers(a!)).toEqual([]);
  expect(await t.dispatch.step()).toBe('expired');
  expect(await t.dispatch.step()).toBe('offered');
  const next = await offers(b!);
  expect(next).toHaveLength(1);
  await waitForDeadline(next[0]!.offer_id);
  await t.dispatch.step();
  await until(async () => (await t.dispatch.step()) === 'offered');
  expect(await offers(a!)).toHaveLength(1);
});

test('declining moves on at once, and does not come back to that rider', async () => {
  const [a, b] = await riders(2);
  await ping(a!, 100);
  await ping(b!, 200);
  await readyOrder();
  await t.dispatch.step();
  const [mine] = await offers(a!);
  const res = await t.call('POST', `/api/riders/${a!.id}/offers/${mine!.offer_id}/decline`, a!.token);
  expect(res.status).toBe(200);
  expect(await t.dispatch.step()).toBe('offered');
  expect(await offers(b!)).toHaveLength(1);
});

test('fifty accepts at once assign once, and nobody can take another rider’s offer', async () => {
  const [a, b] = await riders(2);
  await ping(a!, 100);
  const id = await readyOrder();
  await t.dispatch.step();
  const [mine] = await offers(a!);
  const all = await Promise.all([
    ...Array.from({ length: 50 }, () => accept(a!, mine!.offer_id)),
    accept(b!, mine!.offer_id),
  ]);
  expect(all.map((r) => r.status)).toEqual([...Array(50).fill(200), 404]);
  const { rows } = await t.ctx.db.query('SELECT active, reserved FROM riders WHERE id = $1', [a!.id]);
  expect(rows[0]).toEqual({ active: 1, reserved: 0 });
  const events = await t.ctx.db.query(
    `SELECT 1 FROM order_events WHERE order_id = $1 AND kind = 'ASSIGNED'`,
    [id],
  );
  expect(events.rowCount).toBe(1);
});

test('accept and cancel at the same moment: exactly one story, and the slot is always returned', async () => {
  const [a] = await riders(1);
  for (let i = 0; i < 25; i++) {
    await ping(a!, 100);
    const id = await readyOrder();
    await until(async () => (await t.dispatch.step()) === 'offered');
    const [mine] = await offers(a!);
    expect(mine?.order_id).toBe(id);
    const [accepted, cancelled] = await Promise.all([accept(a!, mine!.offer_id), move(id, 'CANCELLED')]);
    expect(cancelled.status).toBe(200);
    expect([200, 409]).toContain(accepted.status);
    const { rows } = await t.ctx.db.query('SELECT active + reserved AS load FROM riders WHERE id = $1', [
      a!.id,
    ]);
    expect(rows[0].load).toBe(0);
  }
});

test('a rider is never offered more than they can carry, and delivery frees the slot', async () => {
  const [a] = await riders(1, 2);
  await ping(a!, 100);
  const ids = [await readyOrder(), await readyOrder(), await readyOrder()];
  await Promise.all(Array.from({ length: 12 }, () => t.dispatch.step()));
  const held = await offers(a!);
  expect(held).toHaveLength(2);
  for (const o of held) expect((await accept(a!, o.offer_id)).status).toBe(200);
  const waiting = ids.find((id) => !held.some((o) => o.order_id === id))!;

  expect((await move(held[0]!.order_id, 'PICKED_UP', a!)).status).toBe(200);
  expect((await move(held[0]!.order_id, 'DELIVERED', a!)).status).toBe(200);
  await until(async () => {
    await t.dispatch.step();
    return (await offers(a!)).length === 1;
  });
  expect((await offers(a!))[0]!.order_id).toBe(waiting);
});

test('equally near riders favour the one already collecting a compatible order', async () => {
  const [a, b] = await riders(2);
  await ping(a!, 300);
  await readyOrder();
  await t.dispatch.step();
  await accept(a!, (await offers(a!))[0]!.offer_id);
  await ping(b!, 300);
  await readyOrder();
  await until(async () => (await t.dispatch.step()) === 'offered');
  const [second] = await offers(a!);
  expect(second?.batched).toBe(true);
  expect(await offers(b!)).toEqual([]);
  expect((await accept(a!, second!.offer_id)).status).toBe(200);
  const { rows } = await t.ctx.db.query("SELECT id FROM orders WHERE rider_id=$1 AND status='READY'", [
    a!.id,
  ]);
  expect(rows).toHaveLength(2);
  for (const status of ['PICKED_UP', 'DELIVERED']) {
    for (const { id } of rows) expect((await move(id, status, a!)).status).toBe(200);
  }
  expect((await t.ctx.db.query('SELECT active,reserved FROM riders WHERE id=$1', [a!.id])).rows[0]).toEqual({
    active: 0,
    reserved: 0,
  });
});

test.each(['disabled', 'far drop', 'different restaurant', 'already collected'])(
  'batching excludes %s',
  async (scenario) => {
    const rider = (await riders(1))[0]!;
    await ping(rider, 200);
    const first = await readyOrder();
    expect(await t.dispatch.step()).toBe('offered');
    expect((await accept(rider, (await offers(rider))[0]!.offer_id)).status).toBe(200);
    if (scenario === 'already collected') expect((await move(first, 'PICKED_UP', rider)).status).toBe(200);
    if (scenario === 'different restaurant') restaurant = (await t.actors({ riders: 0 })).restaurants[0]!;
    const id = await readyOrder();
    if (scenario === 'far drop')
      await t.ctx.db.query('UPDATE orders SET dropoff_lat=dropoff_lat+0.02 WHERE id=$1', [id]);
    const original = t.config.BATCHING_ENABLED;
    try {
      t.config.BATCHING_ENABLED = scenario !== 'disabled';
      await until(async () => (await t.dispatch.step()) === 'offered');
      expect(await offers(rider)).toMatchObject([{ order_id: id, batched: false }]);
    } finally {
      t.config.BATCHING_ENABLED = original;
    }
  },
);

test('a rider who vanishes before pickup loses the order to the next one', async () => {
  const [a, b] = await riders(2);
  await ping(a!, 100);
  const id = await readyOrder();
  await t.dispatch.step();
  await accept(a!, (await offers(a!))[0]!.offer_id);
  await t.dispatch.step();
  await ping(b!, 200);
  await t.ctx.redis.zadd('riders:seen', Date.now() - 61_000, a!.id);

  await t.dispatch.releaseSilentRiders();
  expect((await t.orders.get(id)).rider_id).toBe(a!.id); // silent, but still within the grace period
  const realNow = Date.now;
  Date.now = () => realNow() + 121_000;
  try {
    await t.ctx.redis.zadd('riders:seen', Date.now(), b!.id);
    await t.dispatch.releaseSilentRiders();
    // Long silent, but they accepted this order seconds ago. It is theirs for now.
    expect((await t.orders.get(id)).rider_id).toBe(a!.id);
    await t.ctx.db.query("UPDATE orders SET assigned_at = now() - interval '181 seconds' WHERE id = $1", [
      id,
    ]);
    await t.dispatch.releaseSilentRiders();
  } finally {
    Date.now = realNow;
  }
  expect((await t.orders.get(id)).rider_id).toBeNull();
  await until(async () => (await t.dispatch.step()) === 'offered');
  expect(await offers(b!)).toHaveLength(1);
});

test('surge turns on when orders outnumber free riders, and widens the search', async () => {
  const [a] = await riders(1, 5);
  await ping(a!, 6500); // outside both early search radii
  for (let i = 0; i < 6; i++) await readyOrder();
  expect(await t.dispatch.step()).toBe('no_rider');
  expect((await t.dispatch.load()).surge).toBe(true);
  await t.dispatch.updateSurge();
  await until(async () => (await t.dispatch.step()) === 'offered');
  await t.ctx.db.query("TRUNCATE dispatch_jobs; DELETE FROM offers; UPDATE orders SET status = 'CANCELLED'");
  await t.dispatch.updateSurge();
  expect((await t.dispatch.load()).surge).toBe(false);
});

test('a free rider behind 200 full riders still receives the order', async () => {
  const group = await riders(201, 1);
  const free = group.at(-1)!;
  await t.ctx.db.query('UPDATE riders SET active=capacity WHERE id=ANY($1)', [
    group.slice(0, 200).map((r) => r.id),
  ]);
  await Promise.all(group.map((r, i) => t.locations.ping(r.id, offset(NEAR, 0, 100 + i))));
  const id = await readyOrder();
  expect(await t.dispatch.step()).toBe('offered');
  expect((await offers(free)).map((o) => o.order_id)).toEqual([id]);
});

test('batching cannot skip a closer available rider', async () => {
  const [a, b] = (await riders(2)) as [Actor, Actor];
  await ping(a, 300);
  await readyOrder();
  await t.dispatch.step();
  expect((await accept(a, (await offers(a))[0]!.offer_id)).status).toBe(200);
  await ping(b, 100);
  const id = await readyOrder();
  await until(async () => (await t.dispatch.step()) === 'offered');
  expect((await offers(b)).map((o) => o.order_id)).toEqual([id]);
});

test('a rider who disappears after pickup keeps the order and slot', async () => {
  const [a, b] = (await riders(2)) as [Actor, Actor];
  await ping(a, 100);
  const id = await readyOrder();
  await t.dispatch.step();
  await accept(a, (await offers(a))[0]!.offer_id);
  expect((await move(id, 'PICKED_UP', a)).status).toBe(200);
  await t.locations.leave(a.id);
  await ping(b, 50);
  await t.dispatch.releaseSilentRiders();
  const realNow = Date.now;
  Date.now = () => realNow() + 181000;
  try {
    await ping(b, 50);
    await t.dispatch.releaseSilentRiders();
    await t.dispatch.step();
    expect(await offers(b)).toEqual([]);
    expect(await t.orders.get(id)).toMatchObject({ status: 'PICKED_UP', rider_id: a.id });
    expect((await t.ctx.db.query('SELECT active,reserved FROM riders WHERE id=$1', [a.id])).rows[0]).toEqual({
      active: 1,
      reserved: 0,
    });
  } finally {
    Date.now = realNow;
  }
});

test('search expands to 6 km then 10 km and stops at the configured boundary', async () => {
  const [a, b, c] = (await riders(3)) as [Actor, Actor, Actor];
  await ping(a, 5500);
  await ping(b, 9000);
  await ping(c, 11000);
  const id = await readyOrder();
  const step = async () => {
    await t.ctx.db.query('UPDATE dispatch_jobs SET run_at=clock_timestamp() WHERE order_id=$1', [id]);
    return t.dispatch.step();
  };
  expect(await step()).toBe('no_rider');
  expect(await step()).toBe('offered');
  const decline = async (r: Actor) => {
    const [o] = await offers(r);
    expect(o?.order_id).toBe(id);
    expect((await t.call('POST', `/api/riders/${r.id}/offers/${o!.offer_id}/decline`, r.token)).status).toBe(
      200,
    );
  };
  await decline(a);
  expect(await step()).toBe('offered');
  await decline(b);
  expect(await step()).toBe('no_rider');
  expect(await offers(c)).toEqual([]);
});

test('the simulator reports nearest-rank latency and keeps missing samples visible', () => {
  expect(latencyStats([])).toEqual({ samples: 0, p50: null, p95: null, p99: null, max: null });
  expect(latencyStats(Array.from({ length: 100 }, (_, i) => 100 - i))).toEqual({
    samples: 100,
    p50: 50,
    p95: 95,
    p99: 99,
    max: 100,
  });
});

test('the simulator catches duplicate assignment events and overloaded riders after delivery', async () => {
  const rider = (await riders(1))[0]!;
  await ping(rider, 25);
  const ids = [await readyOrder(), await readyOrder()];
  for (const id of ids) {
    expect(await t.dispatch.step()).toBe('offered');
    const offer = (await offers(rider)).find((o) => o.order_id === id)!;
    expect((await accept(rider, offer.offer_id)).status).toBe(200);
  }
  const audit = () => auditDispatch(t.ctx.db, ids, 120000);
  expect((await audit()).ok).toBe(false);
  for (const id of ids) {
    expect((await move(id, 'PICKED_UP', rider)).status).toBe(200);
    expect((await move(id, 'DELIVERED', rider)).status).toBe(200);
  }
  expect(await audit()).toMatchObject({
    ok: true,
    window: { placed: 2, ready: 2, assigned: 2, delivered: 2 },
    checks: { peak: 2, overCapacity: 0, duplicates: 0, outstanding: 0 },
    latencyMs: { assignment: { samples: 2 } },
  });
  expect((await auditDispatch(t.ctx.db, [...ids, 'missing'], 120000)).ok).toBe(false);
  // Corrupt the isolated fixture after both slots have been released.
  await t.ctx.db.query('UPDATE riders SET capacity=1 WHERE id=$1', [rider.id]);
  expect(await audit()).toMatchObject({ ok: false, checks: { peak: 2, overCapacity: 1 } });
  await t.ctx.db.query(`INSERT INTO order_events(order_id,actor_id,kind) VALUES ($1,$2,'ASSIGNED')`, [
    ids[0],
    rider.id,
  ]);
  expect(await audit()).toMatchObject({ ok: false, checks: { duplicates: 1, invalid: 1 } });
});

test('surge wakes the oldest waiting order even if its retry timer is still running', async () => {
  const rider = (await riders(1, 1))[0]!;
  await ping(rider, 6500);
  const oldest = await readyOrder();
  await t.ctx.db.query("UPDATE dispatch_jobs SET run_at=now()+interval '3 seconds' WHERE order_id=$1", [
    oldest,
  ]);
  for (let i = 0; i < 3; i++) await readyOrder();
  expect((await t.dispatch.load()).surge).toBe(false);
  await readyOrder();
  expect((await t.dispatch.load()).surge).toBe(true);
  const original = t.config.SURGE_ENABLED;
  try {
    t.config.SURGE_ENABLED = false;
    expect((await t.dispatch.load()).surge).toBe(false);
    t.config.SURGE_ENABLED = true;
    await t.dispatch.updateSurge();
    expect(await t.dispatch.step()).toBe('offered');
    expect((await offers(rider))[0]?.order_id).toBe(oldest);
    expect(await t.dispatch.load()).toMatchObject({ waiting: 5, open_offers: 1, surge: false });
  } finally {
    t.config.SURGE_ENABLED = original;
    await t.ctx.db.query("UPDATE orders SET status='CANCELLED'");
    await t.dispatch.updateSurge();
  }
});

test.each(['decline', 'expiry'])('a freed reservation after %s wakes another waiting order', async (mode) => {
  const rider = (await riders(1, 1))[0]!;
  await ping(rider, 100);
  const first = await readyOrder();
  expect(await t.dispatch.step()).toBe('offered');
  const [offer] = await offers(rider);
  const second = await readyOrder();
  await t.ctx.db.query("UPDATE dispatch_jobs SET run_at=now()+interval '3 seconds' WHERE order_id=$1", [
    second,
  ]);
  if (mode === 'decline') await t.dispatch.decline(rider.id, offer!.offer_id);
  else {
    await t.ctx.db.query('UPDATE offers SET expires_at=clock_timestamp() WHERE order_id=$1', [first]);
    await t.ctx.db.query('UPDATE dispatch_jobs SET run_at=clock_timestamp() WHERE order_id=$1', [first]);
    expect(await t.dispatch.step()).toBe('expired');
  }
  await until(
    async () =>
      (
        await t.ctx.db.query('SELECT run_at<=clock_timestamp() AS due FROM dispatch_jobs WHERE order_id=$1', [
          second,
        ])
      ).rows[0].due,
    600,
  );
});

test('simultaneous polls stay private and a later poll sees the acceptance', async () => {
  const [a, b, c] = (await riders(3, 1)) as [Actor, Actor, Actor];
  await Promise.all([ping(a, 30), ping(b, 60), ping(c, 90)]);
  const first = await readyOrder();
  const second = await readyOrder();
  await t.dispatch.step();
  await t.dispatch.step();
  const poll = (r: Actor) => t.dispatch.openOffers(r.id);
  const [left, right, empty, again] = await Promise.all([poll(a), poll(b), poll(c), poll(a)]);
  expect(left.map((o) => o.order_id)).toEqual([first]);
  expect(right.map((o) => o.order_id)).toEqual([second]);
  expect(empty).toEqual([]);
  expect(again).toEqual(left);
  await t.dispatch.accept(a.id, left[0]!.offer_id);
  expect(await poll(a)).toEqual([]);
  expect(await poll(b)).toEqual(right);
});

test('a full fleet still expires reservations and resumes dispatch when a rider joins', async () => {
  const [a, b] = (await riders(2, 1)) as [Actor, Actor];
  await ping(a, 20);
  const first = await readyOrder();
  await t.dispatch.step();
  for (let i = 0; i < 6; i++) await readyOrder();
  await t.ctx.redis.del('riders:placed', 'riders:placed_at'); // the one who joins later has not arrived yet
  await t.dispatch.updateSurge();
  expect(await t.dispatch.step()).toBe('idle');
  await t.ctx.db.query("UPDATE offers SET expires_at = clock_timestamp() - interval '1 ms'");
  await t.ctx.db.query('UPDATE dispatch_jobs SET run_at = clock_timestamp() WHERE order_id = $1', [first]);
  expect(await t.dispatch.step()).toBe('expired');
  await ping(b, 10);
  await t.dispatch.updateSurge();
  expect(await t.dispatch.step()).toBe('offered');
  expect((await offers(b))[0]?.order_id).toBe(first);
});

test('a distance tie across the first search page still considers a compatible route', async () => {
  const group = await riders(24);
  const point = offset(NEAR, 0, 100);
  const report = (r: Actor) => t.locations.ping(r.id, point);
  await Promise.all(group.map(report));
  const page = await t.locations.nearest(NEAR, 3000, 16);
  const match = group.find((r) => !page.some((p) => p.id === r.id))!;
  const others = group.filter((r) => r.id !== match.id);
  await t.ctx.db.query('UPDATE riders SET active=capacity WHERE id=ANY($1)', [others.map((r) => r.id)]);
  await readyOrder();
  expect(await t.dispatch.step()).toBe('offered');
  await t.dispatch.accept(match.id, (await offers(match))[0]!.offer_id);
  await t.ctx.db.query('UPDATE riders SET active=0 WHERE id=ANY($1)', [others.map((r) => r.id)]);
  const id = await readyOrder();
  expect(await t.dispatch.step()).toBe('offered');
  expect(await offers(match)).toMatchObject([{ order_id: id, batched: true }]);
});

/** Steps until nothing more can be offered at this moment. */
async function settle() {
  for (let quiet = 0; quiet < 25; ) {
    const did = await t.dispatch.step();
    quiet = did === 'offered' ? 0 : quiet + 1;
    if (did === 'no_rider' || did === 'idle')
      await t.ctx.db.query(
        `UPDATE dispatch_jobs SET run_at = now() WHERE order_id NOT IN (SELECT order_id FROM offers WHERE status = 'PENDING')`,
      );
  }
}

test('a test rider who has not pinged yet is asked, but only when no pinging rider can go', async () => {
  const [quiet, far] = (await riders(2, 1)) as [Actor, Actor];
  await ping(far, 2500);
  const first = await readyOrder();
  await settle();
  expect(await offers(quiet)).toEqual([]);
  expect((await offers(far))[0]!.order_id).toBe(first);

  // The one who pings is now full, so the other is next. And still no more than they can carry.
  const second = await readyOrder();
  await readyOrder();
  await settle();
  expect((await offers(quiet)).map((o) => o.order_id)).toEqual([second]);
  expect((await accept(quiet, (await offers(quiet))[0]!.offer_id)).status).toBe(200);
});

test('having pinged once, or a minute of saying nothing, ends that', async () => {
  const [left, silent, old] = (await riders(3)) as [Actor, Actor, Actor];
  await ping(left, 10);
  await t.call('DELETE', `/api/riders/${left.id}/location`, left.token);
  await ping(silent, 10);
  await t.ctx.redis.zadd('riders:seen', Date.now() - 61_000, silent.id);
  await t.ctx.redis.zadd('riders:placed_at', Date.now() - 61_000, old.id);
  await readyOrder();
  await settle();
  for (const r of [left, silent, old]) expect(await offers(r)).toEqual([]);
});

test('a test rider who keeps asking for offers stays available past the first minute', async () => {
  const [asking, gone] = (await riders(2)) as [Actor, Actor];
  await t.ctx.redis.zadd('riders:placed_at', Date.now() - 50_000, asking.id, Date.now() - 50_000, gone.id);
  await offers(asking);
  await until(
    async () => Number(await t.ctx.redis.zscore('riders:placed_at', asking.id)) > Date.now() - 5_000,
  );
  await t.ctx.redis.zadd('riders:placed_at', Date.now() - 61_000, gone.id);
  const id = await readyOrder();
  await settle();
  expect((await offers(asking)).map((o) => o.order_id)).toEqual([id]);
  expect(await offers(gone)).toEqual([]);
});

test('a rush with a fleet that never pings still reaches every rider, and nobody gets too much', async () => {
  const fleet = await riders(6, 2);
  for (let i = 0; i < 15; i++) await readyOrder();
  await t.dispatch.updateSurge();
  await settle();
  const held = await Promise.all(fleet.map(async (r) => (await offers(r)).length));
  expect(held).toEqual([2, 2, 2, 2, 2, 2]);
  await t.ctx.redis.flushdb();
  await t.dispatch.updateSurge(); // leave the shared service as we found it
});
