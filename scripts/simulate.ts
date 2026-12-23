import { parseArgs } from 'node:util';
import pg from 'pg';
import { sign } from '../src/modules/payments/signature.ts';
import { distanceM, offset } from '../src/platform/geo.ts';
import type { Point } from '../src/platform/schemas.ts';

/*
 * A lunch rush, played through the public API only.
 *
 *   npm run simulate                                       200 orders, 100 riders, 2 minutes
 *   npm run simulate -- --url https://... --orders 300
 *
 * The default city is Pune, on purpose. Riders created here stay online while it runs, so pointing
 * it at the place somebody else is testing would steal their orders.
 */
const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    restaurants: { type: 'string', default: '15' },
    minutes: { type: 'string', default: '2' },
    near: { type: 'string', default: '18.5204,73.8567' },
    ignore: { type: 'string', default: '0.1' }, // share of offers a rider never answers
    speed: { type: 'string', default: '10' }, // riders ride this many times faster than real life
    secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
  },
});
const ORDERS = Number(args.orders);
const SPREAD_MS = Number(args.minutes) * 60_000;
const [lat = 0, lng = 0] = args.near.split(',').map(Number);
const CENTRE = { lat, lng };
const METRES_PER_S = 6 * Number(args.speed);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const scatter = (metres: number) =>
  offset(CENTRE, (Math.random() - 0.5) * 2 * metres, (Math.random() - 0.5) * 2 * metres);

const latency = new Map<string, number[]>();
const failures = new Map<string, number>();
const note = (name: string, ms: number) => latency.set(name, [...(latency.get(name) ?? []), ms]);

interface Reply {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: a client reading JSON
  body: any;
}

async function call(
  name: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  headers = {},
): Promise<Reply> {
  const started = performance.now();
  try {
    const res = await fetch(args.url + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const json = await res.json();
    note(name, performance.now() - started);
    if (res.status >= 500)
      failures.set(`${name} ${res.status}`, (failures.get(`${name} ${res.status}`) ?? 0) + 1);
    return { status: res.status, body: json };
  } catch (err) {
    const key = `${name} ${(err as Error).name}`;
    failures.set(key, (failures.get(key) ?? 0) + 1);
    return { status: 0, body: null };
  }
}

async function must(name: string, ...rest: [string, string, string?, unknown?, object?]) {
  for (let attempt = 1; ; attempt++) {
    const res = await call(name, ...rest);
    if (res.status >= 200 && res.status < 300) return res.body;
    if (attempt === 3) throw new Error(`${name}: ${res.status} ${JSON.stringify(res.body)}`);
    await sleep(500 * attempt);
  }
}

interface Actor {
  id: string;
  token: string;
}
const actors: { riders: Actor[]; restaurants: Actor[]; customers: Actor[] } = {
  riders: [],
  restaurants: [],
  customers: [],
};
// Each restaurant is created around its own spot, so the food is spread over the city.
await Promise.all(
  Array.from({ length: Number(args.restaurants) }, async (_, i) => {
    const made = await must('eval/actors', 'POST', '/api/eval/actors', undefined, {
      riders: i === 0 ? Number(args.riders) : 0,
      customers: i === 0 ? Math.max(1, Math.ceil(ORDERS / 4)) : 0,
      restaurants: 1,
      near: scatter(2500),
      rider_capacity: 2,
    });
    actors.restaurants.push(...made.restaurants);
    if (i === 0) Object.assign(actors, { riders: made.riders, customers: made.customers });
  }),
);
console.log(
  `${ORDERS} orders and ${actors.riders.length} riders over ${args.minutes} min against ${args.url}`,
);

let finished = false;
const readyAt = new Map<string, number>();
const offeredAt = new Map<string, number>();
const holders = new Map<string, string>(); // order -> rider, as the riders themselves saw it
const violations: string[] = [];
const delivered = new Set<string>();

async function ride(rider: Actor) {
  let at: Point = scatter(3000);
  let goal: Point = scatter(3000);
  const bag: { order: string; pickup: Point; dropoff: Point; collected: boolean }[] = [];
  const seen = new Set<string>();
  let lastMove = Date.now();
  let lastPing = 0;

  const move = () => {
    const step = ((Date.now() - lastMove) / 1000) * METRES_PER_S;
    lastMove = Date.now();
    const left = distanceM(at, goal);
    const k = left <= step ? 1 : step / left;
    at = { lat: at.lat + (goal.lat - at.lat) * k, lng: at.lng + (goal.lng - at.lng) * k };
    return k === 1;
  };
  const sendPing = () => {
    lastPing = Date.now();
    return call('location ping', 'POST', `/api/riders/${rider.id}/location`, rider.token, at);
  };

  await sleep(Math.random() * 1000);
  await sendPing();
  while (!finished) {
    await sleep(700 + Math.random() * 300);
    const arrived = move();
    if (Date.now() - lastPing > 5000) void sendPing();

    const { body } = await call('list offers', 'GET', `/api/riders/${rider.id}/offers`, rider.token);
    for (const offer of body?.offers ?? []) {
      if (seen.has(offer.offer_id)) continue;
      seen.add(offer.offer_id);
      if (!offeredAt.has(offer.order_id)) offeredAt.set(offer.order_id, Date.now());
      if (Math.random() < Number(args.ignore)) continue;
      const res = await call(
        'accept offer',
        'POST',
        `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
        rider.token,
      );
      if (res.status !== 200) continue;
      const holder = holders.get(offer.order_id);
      if (holder) violations.push(`${offer.order_id} accepted by ${holder} and ${rider.id}`);
      holders.set(offer.order_id, rider.id);
      bag.push({ order: offer.order_id, pickup: offer.pickup, dropoff: offer.dropoff, collected: false });
      if (bag.length > 2) violations.push(`${rider.id} is carrying ${bag.length}`);
    }

    const next = bag.find((b) => !b.collected) ?? bag[0];
    if (!next) {
      if (arrived) goal = scatter(3000);
      continue;
    }
    const target = next.collected ? next.dropoff : next.pickup;
    if (goal !== target) {
      goal = target;
      continue;
    }
    if (!arrived) continue;
    await sendPing();
    const status = next.collected ? 'DELIVERED' : 'PICKED_UP';
    const res = await call('change status', 'POST', `/api/orders/${next.order}/status`, rider.token, {
      status,
    });
    if (res.status !== 200) continue;
    if (next.collected) {
      bag.splice(bag.indexOf(next), 1);
      delivered.add(next.order);
    } else next.collected = true;
  }
  await call('go offline', 'DELETE', `/api/riders/${rider.id}/location`, rider.token);
}

const run = Math.random().toString(36).slice(2, 8);
const placed: string[] = [];

async function order(i: number) {
  await sleep((i / ORDERS) * SPREAD_MS);
  const customer = actors.customers[i % actors.customers.length]!;
  const restaurant = actors.restaurants[Math.floor(Math.random() * actors.restaurants.length)]!;
  const made = await must(
    'create order',
    'POST',
    '/api/orders',
    customer.token,
    {
      restaurant_id: restaurant.id,
      items: [{ name: 'Lunch thali', quantity: 1 + Math.floor(Math.random() * 3), price: 180 }],
      dropoff: scatter(3500),
    },
    { 'idempotency-key': `sim-${run}-${i}` },
  );
  placed.push(made.id);
  const raw = JSON.stringify({
    id: `evt_sim_${run}_${i}`,
    type: 'payment.succeeded',
    data: { order_id: made.id, amount: made.total },
  });
  await must('payment webhook', 'POST', '/api/payments/webhook', undefined, raw, {
    'x-signature': sign(args.secret, raw),
  });
  const status = (s: string) =>
    must('change status', 'POST', `/api/orders/${made.id}/status`, restaurant.token, { status: s });
  await status('ACCEPTED');
  await sleep(500 + Math.random() * 2500);
  await status('READY');
  readyAt.set(made.id, Date.now());
}

const started = Date.now();
const fleet = actors.riders.map(ride);
const progress = setInterval(() => {
  console.log(
    `  ${Math.round((Date.now() - started) / 1000)} s: ${placed.length} placed, ${delivered.size} delivered`,
  );
}, 15_000);

await Promise.all(Array.from({ length: ORDERS }, (_, i) => order(i)));
const giveUp = Date.now() + 5 * 60_000;
while (delivered.size < placed.length && Date.now() < giveUp) await sleep(250);
clearInterval(progress);
finished = true;
await Promise.all(fleet);

const pct = (list: number[], p: number) => {
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
};
const waits = [...offeredAt].flatMap(([id, at]) =>
  readyAt.has(id) ? [Math.max(0, at - readyAt.get(id)!)] : [],
);
console.log(
  `\nDelivered ${delivered.size} of ${placed.length} in ${Math.round((Date.now() - started) / 1000)} s`,
);
console.log(
  `READY until a rider saw the offer: median ${Math.round(pct(waits, 0.5))} ms, p95 ${Math.round(pct(waits, 0.95))} ms (riders look about once a second)`,
);
console.table(
  Object.fromEntries(
    [...latency].map(([name, list]) => [
      name,
      {
        calls: list.length,
        'p50 ms': Math.round(pct(list, 0.5)),
        'p95 ms': Math.round(pct(list, 0.95)),
        'max ms': Math.round(Math.max(...list)),
      },
    ]),
  ),
);

// With database access, count again from the raw rows instead of trusting what the riders saw.
if (process.env.DATABASE_URL) {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const twice = await db.query(
    `SELECT order_id FROM offers WHERE status = 'ACCEPTED' AND order_id = ANY($1) GROUP BY 1 HAVING count(*) > 1`,
    [placed],
  );
  // Replays every assignment and delivery in time order to find each rider's fullest moment.
  const load = await db.query(
    `SELECT max(carrying)::int AS most FROM (
       SELECT sum(n) OVER (PARTITION BY rider_id ORDER BY at, n) AS carrying FROM (
         SELECT rider_id, assigned_at AS at, 1 AS n FROM orders WHERE id = ANY($1) AND rider_id IS NOT NULL
         UNION ALL
         SELECT rider_id, delivered_at, -1 FROM orders WHERE id = ANY($1) AND delivered_at IS NOT NULL) moves) x`,
    [placed],
  );
  await db.end();
  if (twice.rowCount) violations.push(`${twice.rowCount} orders with two accepted offers in the database`);
  if (load.rows[0].most > 2) violations.push(`a rider held ${load.rows[0].most} orders in the database`);
  console.log(
    `Database audit: ${twice.rowCount} double assignments, fullest rider carried ${load.rows[0].most} (limit 2)`,
  );
}

if (failures.size) console.log('Failed requests:', Object.fromEntries(failures));
if (violations.length) console.log('RULES BROKEN:\n', violations.join('\n '));
const ok = !violations.length && !failures.size && delivered.size === placed.length;
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
