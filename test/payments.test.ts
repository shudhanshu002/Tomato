import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../src/app.ts';
import { verify } from '../src/modules/payments/signature.ts';
import { type Actor, startApp, type TestApp } from './harness.ts';

const secret = 'whsec_aiopen_r2_test';
const total = 45.25;
let t: TestApp;
let second: Awaited<ReturnType<typeof createApp>>;
let urls: string[];
let customer: Actor;
let restaurant: Actor;
let serial = 0;

beforeAll(async () => {
  t = await startApp({ PAYMENT_WEBHOOK_SECRET: secret });
  second = await createApp(t.config);
  urls = await Promise.all(
    [t, second].map(
      async (s) => `${await s.app.listen({ host: '127.0.0.1', port: 0 })}/api/payments/webhook`,
    ),
  );
  const actors = await t.actors();
  customer = actors.customers[0]!;
  restaurant = actors.restaurants[0]!;
});
afterAll(async () => {
  await Promise.all([second?.app.close(), t?.app.close()]);
});

async function place(): Promise<string> {
  const res = await t.call(
    'POST',
    '/api/orders',
    customer.token,
    {
      restaurant_id: restaurant.id,
      items: [{ name: 'Tea', quantity: 1, price: total }],
    },
    { 'idempotency-key': `pay-${serial++}` },
  );
  expect(res.status).toBe(201);
  return res.body.id;
}
const event = (id: string, amount: unknown = total, key = `evt_${id}`) => ({
  id: key,
  type: 'payment.succeeded',
  data: { order_id: id, amount },
});
const now = () => Math.floor(Date.now() / 1000);
// Simulate the provider independently of the backend's sign() helper.
function header(raw: string, at = now(), key = secret) {
  const digest = createHmac('sha256', key).update(`${at}.${raw}`, 'utf8').digest('hex');
  return `t=${at},v1=${digest}`;
}
async function send(raw: string, signature: string | null = header(raw), i = 0) {
  const res = await fetch(urls[i % 2]!, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(signature === null ? {} : { 'X-Signature': signature }),
    },
    body: raw,
    signal: AbortSignal.timeout(8000),
  });
  const body = (await res.json()) as { received?: boolean; duplicate?: boolean; error?: { code: string } };
  return { status: res.status, body };
}
const move = (id: string, status: 'ACCEPTED' | 'CANCELLED') =>
  t.call('POST', `/api/orders/${id}/status`, status === 'CANCELLED' ? customer.token : restaurant.token, {
    status,
  });
async function audit(id: string) {
  const { rows } = await t.ctx.db.query(
    `SELECT o.status,o.payment_status,o.paid_at,o.promised_at,
    ARRAY(SELECT outcome FROM payment_events WHERE order_id=o.id ORDER BY outcome) outcomes,
    ARRAY(SELECT kind FROM order_events WHERE order_id=o.id ORDER BY id) timeline
    FROM orders o WHERE o.id=$1`,
    [id],
  );
  return rows[0];
}
const paid = {
  status: 'PLACED',
  payment_status: 'PAID',
  paid_at: expect.any(Date),
  promised_at: expect.any(Date),
  outcomes: ['PAID'],
  timeline: ['PLACED', 'PAID'],
};
const success = { status: 200, body: { received: true, duplicate: false } };
const duplicate = { status: 200, body: { received: true, duplicate: true } };

test.each([-301, -300, 300, 301])('signature timestamp offset %i seconds', (offset) => {
  const at = 1766476800;
  const raw = '{}';
  expect(verify(secret, header(raw, at + offset), Buffer.from(raw), at * 1000)).toBe(
    Math.abs(offset) > 300 ? 'stale' : 'ok',
  );
});

test.each([
  ['missing', () => null],
  ['wrong secret', (s: string) => header(s, now(), 'wrong')],
  ['altered body', (s: string) => header(`${s} `)],
  ['stale', (s: string) => header(s, now() - 400)],
  ['future', (s: string) => header(s, now() + 400)],
  ['duplicate timestamp', (s: string) => `${header(s)},t=1`],
  ['trailing junk', (s: string) => `${header(s)}=junk`],
  ['missing digest', (s: string) => header(s).split(',')[0]!],
  ['non-hex digest', (s: string) => `${header(s).slice(0, -1)}z`],
] as const)('rejects %s signature before writing', async (_, make) => {
  const id = await place();
  const raw = JSON.stringify(event(id));
  const before = await audit(id);
  const res = await send(raw, make(raw));
  expect([res.status, res.body.error?.code]).toEqual([401, 'BAD_SIGNATURE']);
  expect(await audit(id)).toEqual(before);
});

test('raw UTF-8 bytes, key rotation, exact retry, stale retry and changed content', async () => {
  const id = await place();
  const raw = `${JSON.stringify({ ...event(id), note: '₹ चाय' }, null, 2)}\n`;
  const at = now();
  const rotated = `t=${at},v1=${'0'.repeat(64)},${header(raw, at).split(',')[1]}`;
  expect((await move(id, 'ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED');
  expect(await send(raw, rotated)).toEqual(success);
  const before = await audit(id);
  expect(before).toEqual(paid);
  expect(await send(raw, header(raw, at + 1), 1)).toEqual(duplicate);
  expect((await send(raw, header(raw, at - 400))).status).toBe(401);
  const changed = await send(raw.trim());
  expect([changed.status, changed.body.error?.code]).toEqual([409, 'EVENT_ID_REUSED']);
  expect(await audit(id)).toEqual(before);
  expect((await move(id, 'ACCEPTED')).status).toBe(200);
});

test('signature verification precedes JSON validation', async () => {
  expect((await send('{bad', null)).status).toBe(401);
  expect((await send('{bad')).body.error?.code).toBe('INVALID_JSON');
});
test.each([
  ['empty type', { type: '' }],
  ['blank id', { id: ' ' }],
  ['missing data', { data: null }],
  ['empty id', { id: '' }],
  ['invalid event ID', { id: 'evt\u0000bad' }],
  ['blank order ID', { data: { order_id: ' ', amount: total } }],
  ['invalid order ID', { data: { order_id: 'ord\u0000bad', amount: total } }],
] as const)('invalid signed envelope with %s has no effect', async (_, change) => {
  const id = await place();
  const before = await audit(id);
  const res = await send(JSON.stringify({ ...event(id), ...change }));
  expect([res.status, res.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
  expect(await audit(id)).toEqual(before);
});
test.each([
  ['45.25', 400],
  [0, 400],
  [-1, 400],
  [45.24, 422],
  [45.26, 422],
  [45.249, 422],
  [45.251, 422],
] as const)('amount %j cannot pay a 45.25 order', async (amount, status) => {
  const id = await place();
  const before = await audit(id);
  const res = await send(JSON.stringify(event(id, amount)));
  expect([res.status, res.body.error?.code]).toEqual([
    status,
    status === 400 ? 'VALIDATION_FAILED' : 'AMOUNT_MISMATCH',
  ]);
  expect(await audit(id)).toEqual(before);
  expect(await send(JSON.stringify(event(id)))).toEqual(success);
});
test('ignored types and unknown orders leave the event ID reusable', async () => {
  const id = await place();
  const e = event(id);
  expect(await send(JSON.stringify({ ...e, type: 'payment.processing' }))).toEqual(success);
  expect((await send(JSON.stringify(event('unknown', total, e.id)))).status).toBe(404);
  expect((await t.ctx.db.query('SELECT 1 FROM payment_events WHERE id=$1', [e.id])).rowCount).toBe(0);
  expect(await send(JSON.stringify(e))).toEqual(success);
});

test.each([20, 100])('%i simultaneous deliveries across two servers apply once', async (n) => {
  const id = await place();
  const raw = JSON.stringify(event(id));
  const signed = header(raw);
  const replies = await Promise.all(Array.from({ length: n }, (_, i) => send(raw, signed, i)));
  expect(replies.filter((r) => r.body.duplicate === false)).toEqual([success]);
  expect(replies.filter((r) => r.body.duplicate === true)).toEqual(Array(n - 1).fill(duplicate));
  expect(await audit(id)).toEqual(paid);
});
test('one shared event ID racing across two orders can pay only one', async () => {
  const ids = await Promise.all([place(), place()]);
  const replies = await Promise.all(
    ids.map((id, i) => {
      const raw = JSON.stringify(event(id, total, 'shared-event'));
      return send(raw, header(raw), i);
    }),
  );
  expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
  const winner = replies.findIndex((r) => r.status === 200);
  expect(await audit(ids[winner]!)).toEqual(paid);
  expect(await audit(ids[1 - winner]!)).toMatchObject({
    payment_status: 'PENDING',
    outcomes: [],
    timeline: ['PLACED'],
  });
});
test('distinct event IDs for one order produce one PAID transition', async () => {
  const id = await place();
  const replies = await Promise.all(
    Array.from({ length: 20 }, (_, i) => {
      const raw = JSON.stringify(event(id, total, `distinct-${i}`));
      return send(raw, header(raw), i);
    }),
  );
  expect(replies).toEqual(Array(20).fill(success));
  expect(await audit(id)).toEqual({ ...paid, outcomes: [...Array(19).fill('ALREADY_PAID'), 'PAID'] });
});

test.each(['before', 'after', 'during'])(
  'payment %s cancellation records exactly one refund due',
  async (when) => {
    const id = await place();
    const raw = JSON.stringify(event(id));
    const cancel = async () => expect((await move(id, 'CANCELLED')).status).toBe(200);
    const pay = async () => expect(await send(raw)).toEqual(success);
    if (when === 'before') {
      await pay();
      await cancel();
    }
    if (when === 'after') {
      await cancel();
      await pay();
    }
    if (when === 'during') await Promise.all([pay(), cancel()]);
    const state = await audit(id);
    expect(state).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
    const early = when === 'during' ? state.outcomes[0] === 'PAID' : when === 'before';
    expect(state.outcomes).toEqual([early ? 'PAID' : 'REFUND_DUE']);
    expect(state.timeline).toEqual(['PLACED', ...(early ? ['PAID'] : []), 'CANCELLED', 'REFUND_DUE']);
    expect(await send(raw)).toEqual(duplicate);
    expect(await audit(id)).toEqual(state);
  },
);

test('ledger and payment updates roll back together if the timeline insert fails', async () => {
  const id = await place();
  const before = await audit(id);
  const raw = JSON.stringify(event(id));
  const db = t.ctx.db;
  await db.query("ALTER TABLE order_events ADD CONSTRAINT test_fail_paid CHECK(kind <> 'PAID') NOT VALID");
  try {
    expect((await send(raw)).status).toBe(500);
    expect(await audit(id)).toEqual(before);
  } finally {
    await db.query('ALTER TABLE order_events DROP CONSTRAINT test_fail_paid');
  }
  expect(await send(raw)).toEqual(success);
  expect(await audit(id)).toEqual(paid);
});
