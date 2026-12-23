import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../src/app.ts';
import { sign } from '../src/modules/payments/signature.ts';
import { offset } from '../src/platform/geo.ts';
import { NEAR, SECRET, sleep, startApp, type TestApp } from './harness.ts';

/*
 * Two complete copies of the service share one database, as two servers would. Riders are careless:
 * some ignore offers, some answer right on the deadline, and every accept is sent twice while
 * another rider tries to steal it. One server is stopped half way.
 */
const RIDERS = 40;
const ORDERS = 160;
const TTL = 1200;

let t: TestApp;
let second: Awaited<ReturnType<typeof createApp>>;

beforeAll(async () => {
  t = await startApp({ OFFER_TTL_MS: String(TTL), REOFFER_AFTER_MS: '600', DISPATCH_RETRY_MS: '200' });
  second = await createApp(t.config);
  await second.app.ready();
  t.worker.start();
  second.worker.start();
});
afterAll(async () => {
  await t.app.close();
});

test(`${ORDERS} orders, ${RIDERS} riders, two servers, one of them stopped mid-run`, {
  timeout: 90_000,
}, async () => {
  const { riders, restaurants, customers } = await t.actors({
    riders: RIDERS,
    restaurants: 4,
    customers: 20,
  });
  const { db } = t.ctx;
  let done = false;
  let firstFailure: unknown;
  const watch = (p: Promise<unknown>) =>
    p.catch((err) => {
      firstFailure ??= err;
    });

  let secondUp = true;
  let turn = 0;
  const api = async (
    method: 'GET' | 'POST',
    url: string,
    token: string | null,
    payload?: object,
    headers = {},
  ) => {
    const server = secondUp && turn++ % 2 ? second.app : t.app;
    const res = await server.inject({
      method,
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() };
  };
  const ok = async (p: ReturnType<typeof api>) => {
    const res = await p;
    if (res.status >= 300) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };

  // Counted from the orders themselves, never from the counters under test.
  let highestLoad = 0;
  let audits = 0;
  const audit = watch(
    (async () => {
      while (!done) {
        const { rows } = await db.query(
          `WITH carrying AS (
             SELECT rider_id, count(*) n FROM orders
             WHERE status IN ('READY','PICKED_UP') AND rider_id IS NOT NULL GROUP BY rider_id
           ), pending AS (
             SELECT rider_id, count(*) n FROM offers WHERE status='PENDING' GROUP BY rider_id
           )
           SELECT max(coalesce(c.n,0) + coalesce(p.n,0)) n,
             count(*) FILTER (WHERE r.active <> coalesce(c.n,0) OR r.reserved <> coalesce(p.n,0)
               OR coalesce(c.n,0) + coalesce(p.n,0) > r.capacity) violations
           FROM riders r LEFT JOIN carrying c ON c.rider_id=r.id LEFT JOIN pending p ON p.rider_id=r.id`,
        );
        expect(rows[0].violations).toBe(0);
        highestLoad = Math.max(highestLoad, rows[0].n);
        audits++;
        await sleep(25);
      }
    })(),
  );

  const jobs: Promise<unknown>[] = [];
  const people = riders.map((r, i) =>
    watch(
      (async () => {
        const seen = new Set<string>();
        while (!done) {
          const at = offset(NEAR, (Math.random() - 0.5) * 4000, (Math.random() - 0.5) * 4000);
          await ok(api('POST', `/api/riders/${r.id}/location`, r.token, at));
          const { offers } = await ok(api('GET', `/api/riders/${r.id}/offers`, r.token));
          for (const { offer_id: offer, order_id: order } of offers) {
            if (seen.has(offer)) continue;
            seen.add(offer);
            if (Math.random() < 0.2) continue;
            const deliver = async () => {
              await sleep(Math.random() * TTL * 1.02);
              const thief = riders[(i + 1) % RIDERS]!;
              const [a, b, c] = await Promise.all([
                api('POST', `/api/riders/${r.id}/offers/${offer}/accept`, r.token),
                api('POST', `/api/riders/${r.id}/offers/${offer}/accept`, r.token),
                api('POST', `/api/riders/${thief.id}/offers/${offer}/accept`, thief.token),
              ]);
              if (c.status !== 404) throw new Error(`a stolen offer returned ${c.status}`);
              if (a.status !== b.status) throw new Error(`the same accept got ${a.status} and ${b.status}`);
              if (a.status !== 200) {
                expect([a.status, a.body.error?.code, b.body.error?.code]).toEqual([
                  409,
                  'OFFER_EXPIRED',
                  'OFFER_EXPIRED',
                ]);
                return;
              }
              for (const reply of [a, b])
                expect(reply.body.order).toMatchObject({ id: order, rider_id: r.id });
              await sleep(200 + Math.random() * 400);
              await ok(api('POST', `/api/orders/${order}/status`, r.token, { status: 'PICKED_UP' }));
              await sleep(200 + Math.random() * 400);
              await ok(api('POST', `/api/orders/${order}/status`, r.token, { status: 'DELIVERED' }));
            };
            jobs.push(watch(deliver()));
          }
          await sleep(100);
        }
      })(),
    ),
  );

  await Promise.all(
    Array.from({ length: ORDERS }, async (_, i) => {
      await sleep(Math.random() * 2000);
      const customer = customers[i % customers.length]!;
      const restaurant = restaurants[i % restaurants.length]!;
      const order = await ok(
        api(
          'POST',
          '/api/orders',
          customer.token,
          { restaurant_id: restaurant.id, items: [{ name: 'Thali', quantity: 1, price: 180 }] },
          { 'idempotency-key': `race-${i}` },
        ),
      );
      const raw = JSON.stringify({
        id: `evt_race_${i}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      });
      await t.call('POST', '/api/payments/webhook', null, raw, {
        'content-type': 'application/json',
        'x-signature': sign(SECRET, raw),
      });
      await ok(api('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' }));
      await ok(api('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' }));
    }),
  );

  secondUp = false;
  await sleep(100); // let its last requests finish
  await second.app.close();

  const deadline = Date.now() + 60_000;
  let left = ORDERS;
  while (left && !firstFailure && Date.now() < deadline) {
    left = (await db.query(`SELECT count(*) AS n FROM orders WHERE status <> 'DELIVERED'`)).rows[0].n;
    await sleep(100);
  }
  done = true;
  await Promise.all([audit, ...people, ...jobs]);
  if (firstFailure) throw firstFailure;

  expect(left).toBe(0);
  expect((await db.query("SELECT 1 FROM orders WHERE status='DELIVERED'")).rowCount).toBe(ORDERS);
  expect((await db.query("SELECT 1 FROM order_events WHERE kind='ASSIGNED'")).rowCount).toBe(ORDERS);
  expect(audits).toBeGreaterThan(20);
  expect(highestLoad).toBeLessThanOrEqual(2);
  const twice = await db.query(
    `SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY 1 HAVING count(*) > 1`,
  );
  expect(twice.rows).toEqual([]);
  const assigned = await db.query(
    `SELECT order_id FROM order_events WHERE kind = 'ASSIGNED' GROUP BY 1 HAVING count(*) > 1`,
  );
  expect(assigned.rows).toEqual([]);
  const slots = await db.query('SELECT sum(active) AS active, sum(reserved) AS reserved FROM riders');
  expect(slots.rows[0]).toEqual({ active: 0, reserved: 0 });
});
