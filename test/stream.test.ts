import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../src/app.ts';
import { sign } from '../src/modules/payments/signature.ts';
import { metrics } from '../src/platform/metrics.ts';
import { type Actor, NEAR, SECRET, startApp, type TestApp, until } from './harness.ts';

// Offers pushed to riders, over real sockets and with the worker running.
let t: TestApp;
let base: string;
let n = 0;
beforeAll(async () => {
  t = await startApp();
  base = await t.app.listen({ port: 0, host: '127.0.0.1' });
  t.worker.start();
});
afterAll(() => t.app.close());

interface Offer {
  offer_id: string;
  order_id: string;
}

async function connect(rider: Actor, url = base, token = rider.token) {
  const stop = new AbortController();
  const res = await fetch(`${url}/api/riders/${rider.id}/stream`, {
    signal: stop.signal,
    headers: { authorization: `Bearer ${token}` },
  });
  const lists: Offer[][] = [];
  let ended = false;
  if (res.ok) {
    void (async () => {
      let text = '';
      const decoder = new TextDecoder();
      try {
        for await (const chunk of res.body!) {
          text += decoder.decode(chunk, { stream: true });
          const blocks = text.split('\n\n');
          text = blocks.pop()!;
          for (const b of blocks) {
            const data = /^event: offers\ndata: (.*)$/m.exec(b)?.[1];
            if (data) lists.push(JSON.parse(data).offers);
          }
        }
        ended = true;
      } catch {
        // hung up by the test
      }
    })();
  }
  return { res, lists, now: () => lists.at(-1), isOver: () => ended, stop: () => stop.abort() };
}

const ping = (r: Actor) => t.call('POST', `/api/riders/${r.id}/location`, r.token, NEAR);
const move = async (id: string, status: string, who: Actor) =>
  expect((await t.call('POST', `/api/orders/${id}/status`, who.token, { status })).status).toBe(200);

async function readyOrder(customer: Actor, restaurant: Actor) {
  const { body: order } = await t.call(
    'POST',
    '/api/orders',
    customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Idli', quantity: 1, price: 50 }] },
    { 'idempotency-key': `stream-${n++}` },
  );
  const raw = JSON.stringify({
    id: `evt_${order.id}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  await t.call('POST', '/api/payments/webhook', null, raw, {
    'content-type': 'application/json',
    'x-signature': sign(SECRET, raw),
  });
  await move(order.id, 'ACCEPTED', restaurant);
  await move(order.id, 'READY', restaurant);
  return order.id as string;
}

test('offers arrive by themselves, match the polled list, and go away when taken', async () => {
  const { riders, restaurants, customers } = await t.actors();
  const rider = riders[0]!;
  await ping(rider);
  const live = await connect(rider);
  expect(live.res.headers.get('content-type')).toContain('text/event-stream');
  await until(async () => live.lists.length === 1);
  expect(live.now()).toEqual([]);

  const started = performance.now();
  const id = await readyOrder(customers[0]!, restaurants[0]!);
  const [offer] = await until(async () => (live.now()?.length ? live.now() : null));
  expect(performance.now() - started).toBeLessThan(1000);
  expect(offer!.order_id).toBe(id);
  expect(live.now()).toEqual(
    (await t.call('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers,
  );

  await t.call('POST', `/api/riders/${rider.id}/offers/${offer!.offer_id}/accept`, rider.token);
  await until(async () => live.now()?.length === 0);
  live.stop();
  await t.call('DELETE', `/api/riders/${rider.id}/location`, rider.token);
});

test('a declined offer moves from one rider’s stream to the next', async () => {
  const { riders, restaurants, customers } = await t.actors({ riders: 2 });
  await Promise.all(riders.map(ping));
  const streams = await Promise.all(riders.map((r) => connect(r)));
  const id = await readyOrder(customers[0]!, restaurants[0]!);
  const first = await until(async () => streams.findIndex((s) => s.now()?.length) + 1);
  const holder = riders[first - 1]!;
  const offerId = streams[first - 1]!.now()![0]!.offer_id;
  await t.call('POST', `/api/riders/${holder.id}/offers/${offerId}/decline`, holder.token);
  const other = streams[2 - first]!;
  await until(async () => other.now()?.[0]?.order_id === id);
  await until(async () => streams[first - 1]!.now()?.length === 0);

  // The restaurant gives up. The offer leaves the second rider's screen without them asking.
  await move(id, 'CANCELLED', restaurants[0]!);
  await until(async () => other.now()?.length === 0);
  for (const s of streams) s.stop();
  for (const r of riders) await t.call('DELETE', `/api/riders/${r.id}/location`, r.token);
});

test('a rider connected to another API instance is told as well', async () => {
  const second = await createApp({ ...t.config, ROLE: 'api' });
  const url = await second.app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const { riders, restaurants, customers } = await t.actors();
    await ping(riders[0]!);
    const live = await connect(riders[0]!, url);
    const id = await readyOrder(customers[0]!, restaurants[0]!);
    await until(async () => live.now()?.[0]?.order_id === id, 1000);
    await second.app.close(); // a deploy must not hang on open streams
    await until(async () => live.isOver());
    await t.call('DELETE', `/api/riders/${riders[0]!.id}/location`, riders[0]!.token);
  } finally {
    await second.app.close();
  }
});

test('only the rider may listen, and hanging up frees the stream', async () => {
  const { riders, customers } = await t.actors({ riders: 2 });
  const [a, b] = riders as [Actor, Actor];
  expect((await connect(a, base, b.token)).res.status).toBe(403);
  expect((await connect(a, base, customers[0]!.token)).res.status).toBe(403);
  expect((await connect(a, base, 'nonsense')).res.status).toBe(401);
  const count = async () => (await metrics.offerStreams.get()).values[0]?.value ?? 0;
  const before = await count();
  const live = await connect(a);
  await until(async () => (await count()) === before + 1);
  live.stop();
  await until(async () => (await count()) === before);
});
