import { parseArgs } from 'node:util';
import pg from 'pg';
import { sign } from '../src/modules/payments/signature.ts';
import { distanceM, offset } from '../src/platform/geo.ts';
import type { Point } from '../src/platform/schemas.ts';
import { auditDispatch, latencyStats } from './dispatch-audit.ts';

/*
 * A lunch rush, played through the public API only.
 *
 *   npm run simulate                                       200 orders, 100 riders, 2 minutes
 *   npm run simulate -- --url https://... --orders 300
 *   npm run simulate -- --push                             riders are sent offers instead of asking every second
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
    'finish-seconds': { type: 'string', default: '0' }, // Leave time for the last restaurant to prepare food.
    'drain-seconds': { type: 'string', default: '300' }, // Extra time for deliveries after the final READY.
    near: { type: 'string', default: '18.5204,73.8567' },
    ignore: { type: 'string', default: '0.1' }, // share of offers a rider never answers
    speed: { type: 'string', default: '10' }, // riders ride this many times faster than real life
    push: { type: 'boolean', default: false },
    secret: { type: 'string', default: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
  },
});
const ORDERS = Number(args.orders);
for (const field of ['orders', 'riders', 'restaurants'] as const) {
  const n = Number(args[field]);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Invalid --${field}`);
}
for (const value of [args.minutes, args.speed]) {
  if (!Number.isFinite(Number(value)) || Number(value) <= 0)
    throw new Error('Minutes and speed must be positive');
}
if (!(Number(args.ignore) >= 0 && Number(args.ignore) < 1))
  throw new Error('Ignore must be between 0 and 1 (exclusive of 1)');
const WINDOW_MS = Number(args.minutes) * 60_000;
const DRAIN_MS = Number(args['drain-seconds']) * 1000;
if (!Number.isFinite(DRAIN_MS) || DRAIN_MS <= 0) throw new Error('Invalid --drain-seconds');
const SPREAD_MS = WINDOW_MS - Number(args['finish-seconds']) * 1000;
if (!(SPREAD_MS > 0 && SPREAD_MS <= WINDOW_MS)) throw new Error('Invalid --finish-seconds');
const [lat = 0, lng = 0] = args.near.split(',').map(Number);
const CENTRE = { lat, lng };
const METRES_PER_S = 6 * Number(args.speed);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const scatter = (metres: number) =>
  offset(CENTRE, (Math.random() - 0.5) * 2 * metres, (Math.random() - 0.5) * 2 * metres);

const latency = new Map<string, number[]>();
const failures = new Map<string, number>();
let sent = 0;
let unanswered = 0;
const note = (name: string, ms: number) => {
  const samples = latency.get(name) ?? [];
  samples.push(ms);
  latency.set(name, samples);
};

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
  sent++;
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
    if (!res.ok) failures.set(`${name} ${res.status}`, (failures.get(`${name} ${res.status}`) ?? 0) + 1);
    return { status: res.status, body: json };
  } catch (err) {
    unanswered++;
    const key = `${name} no reply (${(err as Error).name})`;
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
const actors: { riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] } = {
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
  `${ORDERS} orders and ${actors.riders.length} riders over ${args.minutes} min against ${args.url} (${SPREAD_MS / 1000}s submissions, ${args.speed}x travel, ${Number(args.ignore) * 100}% ignore)`,
);

if (actors.riders.length !== Number(args.riders) || actors.riders.some((r) => r.capacity !== 2))
  throw new Error('The evaluation API did not return the requested fleet with two slots each');
let finished = false;
const readyAt = new Map<string, number>();
const offeredAt = new Map<string, number>();
const acceptedAt = new Map<string, number>();
let peak = 0;
const holders = new Map<string, string>(); // order -> rider, as the riders themselves saw it
const violations: string[] = [];
const delivered = new Set<string>();

interface Offer {
  offer_id: string;
  order_id: string;
  pickup: Point;
  dropoff: Point;
}

/** Keeps the latest list a rider was sent, reconnecting until the run is over. */
function listen(rider: Actor) {
  const inbox = { offers: [] as Offer[], wake: () => {}, stop: () => {} };
  const quit = new AbortController();
  inbox.stop = () => quit.abort();
  void (async () => {
    while (!quit.signal.aborted) {
      sent++;
      const started = performance.now();
      try {
        const res = await fetch(`${args.url}/api/riders/${rider.id}/stream`, {
          headers: { authorization: `Bearer ${rider.token}` },
          signal: quit.signal,
        });
        note('open stream', performance.now() - started);
        if (!res.ok)
          failures.set(`open stream ${res.status}`, (failures.get(`open stream ${res.status}`) ?? 0) + 1);
        let text = '';
        const decoder = new TextDecoder();
        for await (const chunk of res.body!) {
          text += decoder.decode(chunk, { stream: true });
          const blocks = text.split('\n\n');
          text = blocks.pop()!;
          for (const block of blocks) {
            const data = /^event: offers\ndata: (.*)$/m.exec(block)?.[1];
            if (!data) continue;
            inbox.offers = JSON.parse(data).offers;
            const now = Date.now();
            for (const o of inbox.offers) if (!offeredAt.has(o.order_id)) offeredAt.set(o.order_id, now);
            inbox.wake();
          }
        }
      } catch (err) {
        if (quit.signal.aborted) return;
        unanswered++;
        const key = `open stream no reply (${(err as Error).name})`;
        failures.set(key, (failures.get(key) ?? 0) + 1);
      }
      await sleep(1000);
    }
  })();
  return inbox;
}

async function ride(rider: Actor & { capacity: number }) {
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
  const inbox = args.push ? listen(rider) : undefined;
  while (!finished) {
    const pause = sleep(700 + Math.random() * 300);
    // A push is acted on at once. A rider who asks only finds out on the next round.
    if (inbox) await Promise.race([pause, new Promise<void>((wake) => (inbox.wake = wake))]);
    else await pause;
    const arrived = move();
    if (Date.now() - lastPing > 5000) await sendPing();

    const open: Offer[] =
      inbox?.offers ??
      (await call('list offers', 'GET', `/api/riders/${rider.id}/offers`, rider.token)).body?.offers ??
      [];
    for (const offer of open) {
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
      acceptedAt.set(offer.order_id, Date.now());
      bag.push({ order: offer.order_id, pickup: offer.pickup, dropoff: offer.dropoff, collected: false });
      peak = Math.max(peak, bag.length);
      if (bag.length > rider.capacity) violations.push(`${rider.id} is carrying ${bag.length}`);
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
  inbox?.stop();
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
const cutoff = setTimeout(() => {
  console.log('Client observations at end of test window:', {
    placed: placed.length,
    ready: readyAt.size,
    assigned: acceptedAt.size,
    delivered: delivered.size,
  });
}, WINDOW_MS);
const progress = setInterval(() => {
  console.log(
    `  ${Math.round((Date.now() - started) / 1000)} s: ${placed.length} placed, ${acceptedAt.size} assigned, ${delivered.size} delivered`,
  );
}, 15_000);

await Promise.all(Array.from({ length: ORDERS }, (_, i) => order(i)));
const giveUp = Date.now() + DRAIN_MS;
while (delivered.size < placed.length && Date.now() < giveUp) await sleep(250);
clearInterval(progress);
clearTimeout(cutoff);
finished = true;
await Promise.all(fleet);
if (delivered.size < placed.length) {
  console.error(
    `Delivery timeout after ${DRAIN_MS / 1000} extra seconds. ${placed.length - acceptedAt.size} unassigned, ${acceptedAt.size - delivered.size} assigned but undelivered.`,
  );
}

const waits = (times: Map<string, number>) =>
  [...times].flatMap(([id, at]) => (readyAt.has(id) ? [Math.max(0, at - readyAt.get(id)!)] : []));
console.log(
  `\nDelivered ${delivered.size} of ${placed.length} in ${Math.round((Date.now() - started) / 1000)} s`,
);
console.log(`Riders confirmed ${acceptedAt.size} assignments, peak load ${peak}`);
console.log(`${sent} requests in all, riders ${args.push ? 'were sent offers' : 'asked for offers'}`);
console.log('Client latency in ms from READY response');
console.table({ sawOffer: latencyStats(waits(offeredAt)), confirmed: latencyStats(waits(acceptedAt)) });
console.log('HTTP latency in ms');
console.table(Object.fromEntries([...latency].map(([name, list]) => [name, latencyStats(list)])));

if (process.env.DATABASE_URL) {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const audit = await auditDispatch(db, placed, WINDOW_MS);
    console.log('Database counts at end of test window from first order', audit.window);
    console.log(
      'Last assignment and delivery in seconds from first order',
      audit.lastAssignmentMs / 1000,
      audit.lastDeliveryMs / 1000,
    );
    console.log('Database latency in ms from READY');
    console.table(audit.latencyMs);
    console.log('Database audit', audit.checks);
    if (!audit.ok) violations.push('Database audit failed');
  } finally {
    await db.end();
  }
}
if (
  acceptedAt.size !== ORDERS ||
  readyAt.size !== ORDERS ||
  offeredAt.size !== ORDERS ||
  placed.length !== ORDERS
)
  violations.push('Incomplete order, offer or acceptance history');

if (failures.size) console.log('Failed requests:', Object.fromEntries(failures));
if (violations.length) console.log('RULES BROKEN:\n', violations.join('\n '));
// A phone network drops a request now and then, and every caller here tries again. More than one in a
// thousand is no longer bad luck, and any error the server itself sends always fails the run.
const refused = [...failures].filter(([key]) => !key.includes('no reply'));
const lossy = unanswered > sent / 1000;
if (unanswered && !lossy) {
  console.log(
    `${unanswered} of ${sent} requests got no reply and were retried. That is within one in a thousand.`,
  );
}
const ok = !violations.length && !refused.length && !lossy && delivered.size === placed.length;
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
