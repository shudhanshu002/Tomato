import { sign } from '../src/modules/payments/signature.ts';

/*
 * One order from checkout to the door against a running deployment. Run it after every deploy:
 *
 *   npm run smoke -- https://your-app.example.com
 *
 * Needs EVAL_ENABLED on the server, and PAYMENT_WEBHOOK_SECRET here to match the server's.
 */
const base = (process.argv[2] ?? 'http://localhost:3000').replace(/\/$/, '');
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const near = { lat: 19.076, lng: 72.8777 };

async function call(
  method: string,
  path: string,
  token?: string,
  body?: object | string,
  headers = {},
): // biome-ignore lint/suspicious/noExplicitAny: a client reading JSON
Promise<any> {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  return { status: res.status, ...((await res.json().catch(() => ({}))) as object), http: res.status };
}

function check(name: string, ok: unknown, detail?: unknown) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (ok) return;
  if (detail !== undefined) console.log(detail);
  process.exit(1);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ready = await call('GET', '/readyz');
check('PostgreSQL and Redis are reachable', ready.postgres && ready.redis, ready);
check('docs are up', (await fetch(`${base}/docs`)).ok);

const { riders, restaurants, customers, ...rest } = await call('POST', '/api/eval/actors', undefined, {
  riders: 1,
  restaurants: 1,
  customers: 1,
  near,
  rider_capacity: 2,
});
check('test actors', riders?.length === 1, rest);
const [rider, restaurant, customer] = [riders[0], restaurants[0], customers[0]];

const body = { restaurant_id: restaurant.id, items: [{ name: 'Vada pav', quantity: 2, price: 45 }] };
const key = { 'idempotency-key': `smoke-${Date.now()}` };
const order = await call('POST', '/api/orders', customer.token, body, key);
check('order placed', order.http === 201 && order.total === 90, order);
check('same key, same order', (await call('POST', '/api/orders', customer.token, body, key)).id === order.id);

const seen: string[] = [];
const stop = new AbortController();
const stream = await fetch(`${base}/api/orders/${order.id}/track`, {
  headers: { authorization: `Bearer ${customer.token}` },
  signal: stop.signal,
});
void (async () => {
  try {
    for await (const chunk of stream.body!) {
      for (const [, type] of Buffer.from(chunk)
        .toString()
        .matchAll(/^event: (\w+)$/gm))
        seen.push(type!);
    }
  } catch {
    // we hang up ourselves at the end
  }
})();

const move = (token: string, status: string) =>
  call('POST', `/api/orders/${order.id}/status`, token, { status });
check('unpaid order is not accepted', (await move(restaurant.token, 'ACCEPTED')).http === 409);
const raw = JSON.stringify({
  id: `evt_${order.id}`,
  type: 'payment.succeeded',
  data: { order_id: order.id, amount: order.total },
});
const pay = (header: string) =>
  call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': header });
check('forged webhook refused', (await pay(sign('not the secret', raw))).http === 401);
check('signed webhook taken', (await pay(sign(secret, raw))).received === true);
check('accepted', (await move(restaurant.token, 'ACCEPTED')).status === 'ACCEPTED');

const ping = () => call('POST', `/api/riders/${rider.id}/location`, rider.token, near);
await ping();
const started = performance.now();
check('ready', (await move(restaurant.token, 'READY')).status === 'READY');
let offer: { offer_id: string } | undefined;
while (!offer && performance.now() - started < 10_000) {
  [offer] = (await call('GET', `/api/riders/${rider.id}/offers`, rider.token)).offers;
  if (!offer) await sleep(50);
}
check(`offer reached the rider in ${Math.round(performance.now() - started)} ms`, offer);
const taken = await call('POST', `/api/riders/${rider.id}/offers/${offer!.offer_id}/accept`, rider.token);
check('offer accepted', taken.http === 200, taken);
await sleep(300);
await ping();
const help = await call('POST', '/api/support/ask', customer.token, { question: 'Where is my order?' });
check(`support: ${help.answer}`, help.order_id === order.id);
check('picked up', (await move(rider.token, 'PICKED_UP')).status === 'PICKED_UP');
check('delivered', (await move(rider.token, 'DELIVERED')).status === 'DELIVERED');
await sleep(1000);
stop.abort();
await call('DELETE', `/api/riders/${rider.id}/location`, rider.token);
check(
  `live events arrived: ${seen.join(', ')}`,
  ['snapshot', 'status', 'location', 'end'].every((e) => seen.includes(e)),
);
console.log('\nAll good.');
process.exit(0);
