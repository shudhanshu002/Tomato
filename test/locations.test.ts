import { once } from 'node:events';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { distanceM, offset } from '../src/platform/geo.ts';
import { type Actor, NEAR, startApp, type TestApp } from './harness.ts';

let t: TestApp;
let rider: Actor;
beforeAll(async () => {
  t = await startApp();
  rider = (await t.actors()).riders[0]!;
});
beforeEach(async () => {
  await t.ctx.redis.flushdb();
});
afterAll(async () => {
  await t?.app.close();
});
const ping = (body: object, who = rider) => t.call('POST', `/api/riders/${who.id}/location`, who.token, body);

test.each([
  { lat: 85.1, lng: 0 },
  { lat: -85.1, lng: 0 },
  { lat: 0, lng: 180.1 },
  { lat: 0, lng: -180.1 },
  { lat: '12', lng: 1 },
  { lat: 12 },
  { ...NEAR, heading: 361 },
  { ...NEAR, heading: -1 },
  { ...NEAR, recorded_at: 'yesterday' },
])('invalid ping %j never goes online', async (body) => {
  const res = await ping(body);
  expect([res.status, res.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
  expect(await t.locations.online()).toEqual([]);
  expect(await t.locations.position(rider.id)).toBeNull();
});

test('zero coordinates, aliases and north heading are valid', async () => {
  expect((await ping({ latitude: 0, longitude: 0, heading: 0 })).status).toBe(200);
  expect(await t.locations.position(rider.id)).toMatchObject({ lat: 0, lng: 0, heading: 0 });
  expect(await t.locations.nearest({ lat: 0, lng: 0 }, 10)).toHaveLength(1);
});

test('a silent rider disappears exactly at 60 seconds before cleanup', async () => {
  await t.locations.ping(rider.id, NEAR);
  const at = (await t.locations.position(rider.id))!.at;
  const clock = vi.spyOn(Date, 'now');
  try {
    for (const elapsed of [59999, 60000, 61000]) {
      clock.mockReturnValue(at + elapsed);
      const expected = elapsed < 60000 ? [rider.id] : [];
      expect(await t.locations.online()).toEqual(expected);
      expect((await t.locations.nearest(NEAR, 500)).map((r) => r.id)).toEqual(expected);
      expect((await t.locations.onlinePositions()).map((r) => r.id)).toEqual(expected);
      expect(Boolean(await t.locations.position(rider.id))).toBe(elapsed < 60000);
    }
    expect(await t.locations.sweep()).toEqual([rider.id]);
  } finally {
    clock.mockRestore();
  }
  expect((await ping(NEAR)).status).toBe(200);
  expect(await t.locations.online()).toEqual([rider.id]);
});

test('a delayed packet cannot restart a finished shift or create a rider without a GEO entry', async () => {
  const old = new Date(Date.now() - 5000).toISOString();
  await ping(NEAR);
  expect((await t.call('DELETE', `/api/riders/${rider.id}/location`, rider.token)).status).toBe(200);
  await ping({ ...offset(NEAR, 500, 0), recorded_at: old });
  expect(await t.locations.online()).toEqual([]);
  expect(await t.locations.nearest(NEAR, 1000)).toEqual([]);
  expect(await t.locations.position(rider.id)).toBeNull();
  await ping(NEAR);
  expect(await t.locations.nearest(NEAR, 1000)).toHaveLength(1);
});

test('offline riders cannot crowd a live rider out of the search before cleanup', async () => {
  const ids = Array.from({ length: 220 }, (_, i) => `silent-${i}`);
  await Promise.all(ids.map((id, i) => t.locations.ping(id, offset(NEAR, i, 0))));
  const at = Date.now() - 61000;
  await t.ctx.redis.zadd('riders:seen', ...ids.flatMap((id) => [at, id]));
  await t.locations.ping(rider.id, offset(NEAR, 400, 0));
  expect((await t.locations.nearest(NEAR, 500)).map((r) => r.id)).toEqual([rider.id]);
  expect((await t.locations.nearest(NEAR, 500, 1)).map((r) => r.id)).toEqual([rider.id]);
  expect(await t.locations.sweep()).toHaveLength(220);
  expect(await t.locations.online()).toEqual([rider.id]);
});

test('replaying the last GPS sample after sign-off cannot start another shift', async () => {
  const sample = { ...NEAR, recorded_at: new Date(Date.now() - 1000).toISOString() };
  await ping(sample);
  await t.locations.leave(rider.id);
  await ping(sample);
  expect(await t.locations.online()).toEqual([]);
  expect(await t.locations.position(rider.id)).toBeNull();
});

test('speed follows five-second movement and resets after a silent minute', async () => {
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    await t.locations.ping(rider.id, NEAR);
    clock.mockReturnValue(start + 5000);
    await t.locations.ping(rider.id, offset(NEAR, 25, 0));
    expect((await t.locations.position(rider.id))?.speed).toBeCloseTo(5);
    clock.mockReturnValue(start + 65000);
    await t.locations.ping(rider.id, offset(NEAR, 1500, 0));
    expect((await t.locations.position(rider.id))?.speed).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

test('radius, ordering and limit agree with independent distances', async () => {
  for (const north of [900, 400, 20, 501, 100]) await t.locations.ping(String(north), offset(NEAR, north, 0));
  const hits = await t.locations.nearest(NEAR, 500);
  expect(hits.map((r) => r.id)).toEqual(['20', '100', '400']);
  for (const r of hits)
    expect(Math.abs(r.distance - distanceM(NEAR, offset(NEAR, Number(r.id), 0)))).toBeLessThan(1);
  expect(await t.locations.nearest(NEAR, 500, 2)).toEqual(hits.slice(0, 2));
});

test('50 concurrent phone updates keep the newest coordinates and heading', async () => {
  const start = Date.now() - 5000;
  const replies = await Promise.all(
    Array.from({ length: 50 }, (_, i) => {
      const index = (i * 17) % 50;
      return ping({
        ...offset(NEAR, index, 0),
        heading: index,
        recorded_at: new Date(start + index * 50).toISOString(),
      });
    }),
  );
  expect(replies.every((r) => r.status === 200)).toBe(true);
  expect(await t.locations.position(rider.id)).toMatchObject({ ...offset(NEAR, 49, 0), heading: 49 });
  expect(await t.locations.online()).toEqual([rider.id]);
  expect(await t.locations.nearest(offset(NEAR, 49, 0), 2)).toHaveLength(1);
});

test('a phone set to tomorrow cannot keep a rider online or block a later update', async () => {
  const start = Date.now();
  await ping({ ...NEAR, recorded_at: new Date(start + 86400000).toISOString() });
  const seen = Number(await t.ctx.redis.zscore('riders:seen', rider.id));
  expect(seen).toBeGreaterThanOrEqual(start);
  expect(seen).toBeLessThanOrEqual(Date.now());
  await ping(offset(NEAR, 100, 0));
  expect(await t.locations.position(rider.id)).toMatchObject(offset(NEAR, 100, 0));
});

test('100 moving riders keep separate positions over 1000 concurrent API pings', async () => {
  const { riders } = await t.actors({ riders: 100, restaurants: 0, customers: 0 });
  const start = Date.now() - 50000;
  const replies = await Promise.all(
    Array.from({ length: 10 }, (_, step) =>
      Promise.all(
        riders.map((r, i) =>
          ping(
            { ...offset(NEAR, i * 5, step * 5), recorded_at: new Date(start + step * 5000).toISOString() },
            r,
          ),
        ),
      ),
    ),
  );
  expect(replies.flat().filter((r) => r.status === 200)).toHaveLength(1000);
  expect(await t.locations.online()).toHaveLength(100);
  expect(await t.locations.nearest(NEAR, 1000)).toHaveLength(100);
  await Promise.all(
    riders.map(async (r, i) =>
      expect(await t.locations.position(r.id)).toMatchObject(offset(NEAR, i * 5, 45)),
    ),
  );
});

test('Redis outage returns a retryable response and the next ping restores location', async () => {
  const redis = t.ctx.redis;
  await ping(NEAR);
  const closed = once(redis, 'end');
  redis.disconnect();
  await closed;
  try {
    const res = await ping(NEAR);
    expect([res.status, res.body.error.code]).toEqual([503, 'LOCATION_STORE_DOWN']);
    const leave = await t.call('DELETE', `/api/riders/${rider.id}/location`, rider.token);
    expect([leave.status, leave.body.error.code]).toEqual([503, 'LOCATION_STORE_DOWN']);
  } finally {
    await redis.connect();
  }
  await redis.flushdb();
  expect((await ping(NEAR)).status).toBe(200);
  expect(await t.locations.nearest(NEAR, 500)).toHaveLength(1);
});
