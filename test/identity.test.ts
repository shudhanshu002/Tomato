import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createTokens } from '../src/modules/identity/tokens.ts';
import { startApp, type TestApp } from './harness.ts';

let t: TestApp;
beforeAll(async () => {
  t = await startApp();
});
afterAll(() => t.app.close());

const alice = { role: 'customer', name: 'Alice', email: 'Alice@example.com', password: 'correct horse' };

test('register, then log in with any letter case', async () => {
  const made = await t.call('POST', '/api/auth/register', null, alice);
  expect(made.status).toBe(201);
  const login = await t.call('POST', '/api/auth/login', null, {
    email: 'alice@EXAMPLE.com',
    password: alice.password,
  });
  expect(login.status).toBe(200);
  expect(login.body).toMatchObject({ id: made.body.id, role: 'customer' });
  expect((await t.call('POST', '/api/auth/register', null, alice)).body.error.code).toBe('EMAIL_TAKEN');
});

test('a wrong password and an unknown email look the same', async () => {
  const wrong = await t.call('POST', '/api/auth/login', null, { email: alice.email, password: 'nope' });
  const unknown = await t.call('POST', '/api/auth/login', null, { email: 'x@example.com', password: 'nope' });
  expect(wrong.status).toBe(401);
  expect({ ...wrong.body.error, request_id: 0 }).toEqual({ ...unknown.body.error, request_id: 0 });
});

test('nobody can register as an admin', async () => {
  const res = await t.call('POST', '/api/auth/register', null, { ...alice, role: 'admin', email: 'b@x.com' });
  expect(res.status).toBe(400);
});

test('every error has the same shape', async () => {
  const cases = [
    await t.call('GET', '/nope'),
    await t.call('POST', '/api/auth/login', null, {}),
    await t.call('POST', '/api/auth/login', null, '{bad', { 'content-type': 'application/json' }),
  ];
  expect(cases.map((c) => c.status)).toEqual([404, 400, 400]);
  for (const c of cases) {
    expect(Object.keys(c.body.error).sort()).toEqual(['code', 'details', 'message', 'request_id']);
  }
  expect(cases[1]?.body.error.details.map((d: { field: string }) => d.field)).toEqual(['email', 'password']);
});

test('eval actors: the agreed shape, quickly, with working roles', async () => {
  const started = performance.now();
  const made = await t.actors({ riders: 100, restaurants: 5, customers: 50, capacity: 3 });
  expect(performance.now() - started).toBeLessThan(1000);
  expect(made.riders).toHaveLength(100);
  expect(Object.keys(made.riders[0]!).sort()).toEqual(['capacity', 'id', 'token']);
  expect(Object.keys(made.customers[0]!).sort()).toEqual(['id', 'token']);
  expect(await t.tokens.verifyUser(made.restaurants[0]!.token)).toEqual({
    id: made.restaurants[0]!.id,
    role: 'restaurant',
  });
});

test('a token with a changed payload is refused', async () => {
  const { customers } = await t.actors();
  const [head, , sig] = customers[0]!.token.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 'adm_x', role: 'admin', iss: 'tomato', aud: 'api' }));
  expect(await t.tokens.verifyUser(`${head}.${forged.toString('base64url')}.${sig}`)).toBeNull();
});

test('login is limited per account', async () => {
  const tries = [];
  for (let i = 0; i < 11; i++) {
    tries.push(await t.call('POST', '/api/auth/login', null, { email: 'c@x.com', password: 'nope' }));
  }
  expect(tries.at(-1)?.status).toBe(429);
  expect(Number(tries.at(-1)?.headers['retry-after'])).toBeGreaterThan(0);
});

test('repeated rider authentication respects expiry and separates tracking tickets', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const user = { role: 'rider', id: 'rid_cached' } as const;
    const token = await t.tokens.signUser(user, '5s');
    const first = await t.tokens.verifyUser(token);
    expect(first).toEqual(user);
    first!.id = 'changed';
    expect(await t.tokens.verifyUser(token)).toEqual(user);
    expect(await t.tokens.verifyUser(await t.tokens.signTrackTicket(user, 'ord_1'))).toBeNull();
    expect(await t.tokens.verifyUser(`${token}x`)).toBeNull();
    vi.setSystemTime(Date.now() + 5000);
    expect(await t.tokens.verifyUser(token)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('a newly issued rider token is scoped to its signing key and exact lifetime', async () => {
  const issuer = createTokens(t.config);
  const replica = createTokens(t.config);
  const other = createTokens({ ...t.config, JWT_SECRET: 'y'.repeat(40) });
  const rider = { id: 'rid_cross_replica', role: 'rider' } as const;
  const live = await issuer.signUser(rider);
  const expired = await issuer.signUser(rider, '-10s');
  expect(await issuer.verifyUser(expired)).toBeNull();
  expect(await replica.verifyUser(live)).toEqual(rider);
  expect(await other.verifyUser(live)).toBeNull();
  expect(await issuer.verifyUser(await other.signUser(rider))).toBeNull();
});
