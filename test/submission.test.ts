import SwaggerParser from '@apidevtools/swagger-parser';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { startApp, type TestApp } from './harness.ts';

const production = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://localhost/tomato',
  REDIS_URL: 'redis://localhost',
  JWT_SECRET: 'sample for configuration testing only',
  PAYMENT_WEBHOOK_SECRET: 'unique-test-secret',
};
test('direct production traffic trusts no forwarded hops and evaluation is opt-in', () => {
  expect(loadConfig(production)).toMatchObject({
    TRUST_PROXY_HOPS: 0,
    EVAL_ENABLED: false,
    ROLE: 'all',
    OFFER_TTL_MS: 30000,
    OFFLINE_AFTER_MS: 60000,
  });
  expect(
    loadConfig({ ...production, EVAL_ENABLED: 'true', PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test' })
      .EVAL_ENABLED,
  ).toBe(true);
});
test.each([
  ['JWT_SECRET', 'local-development-secret-change-me-please'],
  ['JWT_SECRET', ' '.repeat(40)],
  ['PAYMENT_WEBHOOK_SECRET', 'whsec_aiopen_r2_test'],
  ['ADMIN_PASSWORD', 'change-this-password'],
  ['PORT', '65536'],
  ['PORT', '0'],
  ['REDIS_COMMAND_TIMEOUT_MS', '0'],
  ['REDIS_COMMAND_TIMEOUT_MS', '5001'],
  ['OFFER_TTL_MS', '0'],
  ['DISPATCH_RETRY_MS', '-1'],
  ['OFFLINE_AFTER_MS', '0'],
])('production rejects unsafe %s settings', (key, value) => {
  expect(() => loadConfig({ ...production, [key!]: value })).toThrow(key);
});
let t: TestApp;
beforeAll(async () => {
  t = await startApp({ CORS_ORIGINS: 'https://one.example, https://two.example' });
});
afterAll(() => t.app.close());

test('OpenAPI validates and describes every success response including streaming and required headers', async () => {
  const res = await t.call('GET', '/docs/json');
  expect(res.status).toBe(200);
  const { paths } = res.body;
  for (const methods of Object.values(paths)) {
    for (const op of Object.values(methods as Record<string, { responses: Record<string, unknown> }>)) {
      expect(Object.keys(op.responses).some((status) => status.startsWith('2'))).toBe(true);
      expect(op.responses).toHaveProperty('4XX');
      expect(op.responses).toHaveProperty('5XX');
    }
  }
  const orders = paths['/api/orders'].post;
  expect(orders.parameters).toContainEqual(
    expect.objectContaining({ name: 'idempotency-key', in: 'header', required: true }),
  );
  expect(orders.responses['201'].content['application/json'].schema.required).toEqual(
    expect.arrayContaining(['id', 'status', 'total']),
  );
  expect(paths['/api/payments/webhook'].post.parameters).toContainEqual(
    expect.objectContaining({ name: 'x-signature', in: 'header', required: true }),
  );
  const track = paths['/api/orders/{id}/track'].get;
  expect(track.responses['200'].content['text/event-stream'].schema.type).toBe('string');
  expect(track.security).toEqual([{ bearer: [] }, { trackingTicket: [] }, { trackingToken: [] }]);
  await SwaggerParser.validate(res.body, { resolve: { external: false } });
});
test('CORS accepts only configured origins and responses include request IDs and security headers', async () => {
  for (const origin of ['https://one.example', 'https://two.example', 'https://unlisted.example']) {
    const res = await t.call('GET', '/healthz', null, undefined, { origin });
    expect(res.headers['access-control-allow-origin']).toBe(origin.includes('unlisted') ? undefined : origin);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-request-id']).toBeTruthy();
  }
});
test('production hides metrics without a token and reports an unavailable queue through readiness', async () => {
  const mode = t.config.NODE_ENV;
  t.config.NODE_ENV = 'production';
  try {
    expect((await t.call('GET', '/metrics')).status).toBe(404);
  } finally {
    t.config.NODE_ENV = mode;
  }
  await t.ctx.db.query('ALTER TABLE dispatch_jobs RENAME TO unavailable_jobs');
  try {
    expect((await t.call('GET', '/healthz')).status).toBe(200);
    expect(await t.call('GET', '/readyz')).toMatchObject({
      status: 503,
      body: { postgres: false, redis: true },
    });
  } finally {
    await t.ctx.db.query('ALTER TABLE unavailable_jobs RENAME TO dispatch_jobs');
  }
  expect((await t.call('GET', '/readyz')).status).toBe(200);
});
