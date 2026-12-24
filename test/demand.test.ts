import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { offset } from '../src/platform/geo.ts';
import type { Point } from '../src/platform/schemas.ts';
import { type Actor, NEAR, sleep, startApp, type TestApp } from './harness.ts';

let t: TestApp;
let admin: string;
let n = 0;
beforeAll(async () => {
  t = await startApp();
  admin = await t.tokens.signUser({ id: 'adm', role: 'admin' });
});
afterAll(() => t.app.close());
beforeEach(async () => {
  await t.ctx.db.query(
    'TRUNCATE dispatch_jobs, offers, order_events, order_items, idempotency_keys, orders CASCADE',
  );
  await t.ctx.db.query('UPDATE riders SET active = 0, reserved = 0');
  await t.ctx.redis.flushdb();
  await sleep(2100); // the board is shared for two seconds
});

const ping = (r: Actor, at: Point) => t.call('POST', `/api/riders/${r.id}/location`, r.token, at);
const suggest = async (r: Actor) =>
  (await t.call('GET', `/api/riders/${r.id}/suggestion`, r.token)).body.suggestion;

/** Orders placed straight in the table: this is about counting them, not about how they got there. */
async function waiting(
  at: Point,
  count: number,
  who: Awaited<ReturnType<TestApp['actors']>>,
  cookingFor?: number,
) {
  for (let i = 0; i < count; i++) {
    await t.ctx.db.query(
      `INSERT INTO orders(id, customer_id, restaurant_id, status, payment_status, total_paise, pickup_lat, pickup_lng,
         dropoff_lat, dropoff_lng, prep_minutes, accepted_at, ready_at)
       VALUES ($1, $2, $3, $4, 'PAID', 100, $5, $6, $5, $6, 15, now() - $7 * interval '1 minute', $8)`,
      [
        `ord_demand_${n++}`,
        who.customers[0]!.id,
        who.restaurants[0]!.id,
        cookingFor === undefined ? 'READY' : 'ACCEPTED',
        at.lat,
        at.lng,
        cookingFor ?? 20,
        cookingFor === undefined ? new Date() : null,
      ],
    );
  }
}

test('counts ready food, food nearly cooked, and the riders already there', async () => {
  const who = await t.actors({ riders: 1, capacity: 2 });
  await waiting(NEAR, 3, who);
  await waiting(NEAR, 2, who, 10); // five minutes left
  await waiting(NEAR, 4, who, 1); // fourteen minutes left, too early to send anyone
  await ping(who.riders[0]!, NEAR);
  const { body } = await t.call('GET', '/api/ops/hotspots', admin);
  expect(body.hotspots).toHaveLength(1);
  expect(body.hotspots[0]).toMatchObject({ waiting: 3, cooking: 2, free_slots: 2, short: 3 });
});

test('idle riders spread out instead of all going to the same place', async () => {
  const who = await t.actors({ riders: 5 });
  const busy = offset(NEAR, 2000, 0);
  const quieter = offset(NEAR, 0, 3000);
  await waiting(busy, 2, who);
  await waiting(quieter, 1, who);
  for (const r of who.riders) await ping(r, NEAR);
  const places = await Promise.all(who.riders.map(suggest));
  const goingTo = (p: Point) =>
    places.filter((s) => s && Math.abs(s.lat - p.lat) < 1e-6 && Math.abs(s.lng - p.lng) < 1e-6);
  expect(goingTo(busy)).toHaveLength(2);
  expect(goingTo(quieter)).toHaveLength(1);
  expect(places.filter((s) => s === null)).toHaveLength(2);
  // Asking again gives the same answer, it does not use up another place.
  const first = who.riders[places.findIndex(Boolean)]!;
  expect(await suggest(first)).toMatchObject({ short: expect.any(Number) });
});

test('says nothing to riders who are busy, offline, already there or too far away', async () => {
  const who = await t.actors({ riders: 4 });
  const [busy, offline, there, far] = who.riders as [Actor, Actor, Actor, Actor];
  const spot = offset(NEAR, 2000, 0);
  await waiting(spot, 9, who);
  await ping(busy, NEAR);
  await t.ctx.db.query('UPDATE riders SET active = 1 WHERE id = $1', [busy.id]);
  await ping(there, spot);
  await ping(far, offset(NEAR, -9000, 0));
  expect(await Promise.all([busy, offline, there, far].map(suggest))).toEqual([null, null, null, null]);
});

test('hotspots are for admins, and a suggestion is only for the rider themselves', async () => {
  const { riders, customers } = await t.actors({ riders: 2 });
  expect((await t.call('GET', '/api/ops/hotspots', riders[0]!.token)).status).toBe(403);
  expect((await t.call('GET', `/api/riders/${riders[0]!.id}/suggestion`, riders[1]!.token)).status).toBe(403);
  expect((await t.call('GET', `/api/riders/${riders[0]!.id}/suggestion`, customers[0]!.token)).status).toBe(
    403,
  );
});
