import { afterAll, beforeAll, expect, test } from 'vitest';
import { createApp } from '../src/app.ts';
import { type Actor, NEAR, sleep, startApp, type TestApp } from './harness.ts';

let t: TestApp;
beforeAll(async () => {
  t = await startApp({ TRUST_PROXY_HOPS: '1' });
});
afterAll(() => t.app.close());

const ping = (r: Actor) => t.call('POST', `/api/riders/${r.id}/location`, r.token, NEAR);
const list = (r: Actor) => t.call('GET', `/api/riders/${r.id}/offers`, r.token);
const support = (c: Actor) => t.call('POST', '/api/support/ask', c.token, { question: 'Where is my order?' });
type Reply = Awaited<ReturnType<TestApp['call']>>;

function blocked(res: Reply, limit: number, windowSeconds: number) {
  expect(res.status).toBe(429);
  expect(res.body.error.code).toBe('RATE_LIMITED');
  expect(Number(res.headers['ratelimit-limit'])).toBe(limit);
  expect(Number(res.headers['ratelimit-remaining'])).toBe(0);
  expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(windowSeconds);
}

test('concurrent pings stop at 100 while another rider and the offers API remain available', async () => {
  const [a, b] = (await t.actors({ riders: 2 })).riders as [Actor, Actor];
  const replies = await Promise.all(Array.from({ length: 150 }, () => ping(a)));
  expect(replies.filter((r) => r.status === 200)).toHaveLength(100);
  for (const res of replies.filter((r) => r.status !== 200)) blocked(res, 100, 5);
  expect((await ping(b)).status).toBe(200);
  expect((await list(a)).status).toBe(200);
  // Shorten just the test key's remaining lifetime to exercise the actual Redis reset.
  await t.ctx.redis.pexpire(`rate:ping:${a.id}`, 20);
  await sleep(60);
  const reset = await ping(a);
  expect(reset.status).toBe(200);
  expect(Number(reset.headers['ratelimit-remaining'])).toBe(99);
});

test('interleaved riders keep independent counts across multiple batches', async () => {
  const [a, b] = (await t.actors({ riders: 2 })).riders as [Actor, Actor];
  const replies = await Promise.all(Array.from({ length: 165 }, (_, i) => ping(i % 3 ? a : b)));
  const first = replies.filter((_, i) => i % 3);
  const second = replies.filter((_, i) => !(i % 3));
  expect(first.filter((res) => res.status === 200)).toHaveLength(100);
  for (const res of first.filter((res) => res.status !== 200)) blocked(res, 100, 5);
  expect(second.every((res) => res.status === 200)).toBe(true);
  expect(Number((await ping(b)).headers['ratelimit-remaining'])).toBe(44);
});

test('two API instances enforce one shared rider quota', async () => {
  const { app } = await createApp(t.config);
  try {
    const rider = (await t.actors()).riders[0]!;
    await app.ready();
    const requests = Array.from({ length: 120 }, (_, i) =>
      (i % 2 ? app : t.app).inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/location`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: NEAR,
      }),
    );
    const codes = (await Promise.all(requests)).map((res) => res.statusCode);
    expect(codes.filter((code) => code === 200)).toHaveLength(100);
    expect(codes.filter((code) => code === 429)).toHaveLength(20);
  } finally {
    await app.close();
  }
});

test('an exhausted ping budget still lets the rider go offline', async () => {
  const rider = (await t.actors()).riders[0]!;
  await Promise.all(Array.from({ length: 100 }, () => ping(rider)));
  blocked(await ping(rider), 100, 5);
  expect((await t.call('DELETE', `/api/riders/${rider.id}/location`, rider.token)).status).toBe(200);
  expect(await t.locations.position(rider.id)).toBeNull();
});

test('API limit applies per user even behind one shared address', async () => {
  const [a, b] = (await t.actors({ riders: 2 })).riders as [Actor, Actor];
  const replies = await Promise.all(Array.from({ length: 505 }, () => list(a)));
  expect(replies.filter((r) => r.status === 200)).toHaveLength(500);
  for (const res of replies.filter((r) => r.status !== 200)) blocked(res, 500, 10);
  expect((await list(b)).status).toBe(200);
  expect((await ping(a)).status).toBe(200);
});

test('support has its own 30 request budget and the feature flag is honored', async () => {
  const [a, b] = (await t.actors({ customers: 2 })).customers as [Actor, Actor];
  const replies = await Promise.all(Array.from({ length: 31 }, () => support(a)));
  expect(replies.filter((r) => r.status === 200)).toHaveLength(30);
  blocked(replies.find((r) => r.status !== 200)!, 30, 60);
  expect((await support(b)).status).toBe(200);
  t.config.RATE_LIMIT_ENABLED = false;
  try {
    const res = await support(a);
    expect(res.status).toBe(200);
    expect(res.headers['ratelimit-limit']).toBeUndefined();
  } finally {
    t.config.RATE_LIMIT_ENABLED = true;
  }
});

test('login reports the tightest remaining limit and enforces it', async () => {
  const login = () =>
    t.call('POST', '/api/auth/login', null, { email: 'quota@example.com', password: 'unused' });
  const first = await login();
  expect(first.status).toBe(401);
  expect(Number(first.headers['ratelimit-limit'])).toBe(10);
  expect(Number(first.headers['ratelimit-remaining'])).toBe(9);
  for (let i = 0; i < 9; i++) expect((await login()).status).toBe(401);
  blocked(await login(), 10, 60);
});

test('registration limits repeated invalid submissions by address', async () => {
  const register = (ip: string) => t.call('POST', '/api/auth/register', null, {}, { 'x-forwarded-for': ip });
  for (let i = 0; i < 60; i++) expect((await register('10.1.1.1')).status).toBe(400);
  blocked(await register('10.1.1.1'), 60, 60);
  expect((await register('10.1.1.2')).status).toBe(400);
});
