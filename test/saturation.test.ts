import { afterAll, beforeAll, expect, test } from 'vitest';
import { latencyStats } from '../scripts/dispatch-audit.ts';
import { offset } from '../src/platform/geo.ts';
import { NEAR, startApp, type TestApp, until } from './harness.ts';

let t: TestApp;
beforeAll(async () => {
  t = await startApp();
});
afterAll(() => t.app.close());

test('surge reuses ten slots without waiting for the retry timer behind completed jobs', async () => {
  const { riders, restaurants, customers } = await t.actors({ riders: 100, capacity: 2 });
  await Promise.all(riders.map((r, i) => t.locations.ping(r.id, offset(NEAR, 100 + i, 0))));
  const db = t.ctx.db;
  // Two pickups per rider, then a queue of 100 meals. Accepted jobs can still be
  // scheduled for cleanup at the original offer deadline.
  await db.query(
    `INSERT INTO orders(id, customer_id, restaurant_id, total_paise, pickup_lat, pickup_lng,
       dropoff_lat, dropoff_lng, prep_minutes, status, payment_status, paid_at, ready_at, assigned_at, picked_up_at, rider_id)
     SELECT 'rush_' || i, $1, $2, 10000, $3, $4, $3::float8 + 0.01, $4, 5,
            CASE WHEN i <= 200 THEN 'PICKED_UP' ELSE 'READY' END, 'PAID', now() - interval '5 minutes',
            now() - (310-i) * interval '50 ms',
            CASE WHEN i <= 200 THEN now() - interval '4 seconds' END,
            CASE WHEN i <= 200 THEN now() - interval '1 second' END,
            ($5::text[])[(i+1)/2]
     FROM generate_series(1,300) AS i`,
    [customers[0]!.id, restaurants[0]!.id, NEAR.lat, NEAR.lng, riders.map((r) => r.id)],
  );
  await db.query('UPDATE riders SET active=2');
  await t.dispatch.updateSurge();
  expect(await t.dispatch.load()).toMatchObject({ waiting: 100, free: 0, surge: true });
  await db.query(`INSERT INTO dispatch_jobs(order_id, run_at, attempts)
    SELECT id, clock_timestamp() + CASE WHEN rider_id IS NULL THEN interval '3 seconds' ELSE interval '20 seconds' END, 20
    FROM orders`);
  t.worker.start();
  try {
    const freeing = riders.slice(0, 10);
    await Promise.all(
      freeing.map(async (r, i) => {
        const res = await t.call('POST', `/api/orders/rush_${2 * i + 1}/status`, r.token, {
          status: 'DELIVERED',
        });
        expect(res.status).toBe(200);
      }),
    );
    await Promise.all(
      freeing.map(async (r) => {
        const offer = await until(async () => (await t.dispatch.openOffers(r.id))[0], 8000);
        const res = await t.call('POST', `/api/riders/${r.id}/offers/${offer.offer_id}/accept`, r.token);
        expect(res.status).toBe(200);
      }),
    );
    const { rows } =
      await db.query(`SELECT (extract(epoch FROM a.assigned_at - d.delivered_at) * 1000)::float8 AS ms
       FROM orders a JOIN orders d ON a.rider_id = d.rider_id
       WHERE d.status = 'DELIVERED' AND a.status = 'READY'`);
    const stats = latencyStats(rows.map((r) => r.ms));
    console.log('Slot release to accepted assignment (ms)', stats);
    expect(rows).toHaveLength(10);
    expect(rows.every((r) => r.ms >= 0)).toBe(true);
    expect(stats.max).toBeLessThan(2500);
    expect(
      (await db.query('SELECT count(*)::int AS full FROM riders WHERE active=2 AND reserved=0')).rows[0].full,
    ).toBe(100);
  } finally {
    await t.worker.stop();
  }
});
