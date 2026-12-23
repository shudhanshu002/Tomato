import { z } from 'zod';

const flag = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0', ''])
    .optional()
    .transform((v) => (v === undefined || v === '' ? fallback : v === 'true' || v === '1'));

const optional = z
  .string()
  .optional()
  .transform((v) => v || undefined);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  ROLE: z.enum(['api', 'worker', 'all']).default('all'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.string().default('info'),
  CORS_ORIGINS: z.string().default(''),
  // How many proxies stand in front of us. Trusting more than there are lets callers fake their IP address.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),

  DATABASE_URL: z.string().min(1),
  DATABASE_POOL: z.coerce.number().int().positive().default(20),
  REDIS_URL: z.string().min(1),

  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
  METRICS_TOKEN: optional,

  EVAL_ENABLED: flag(false),
  EVAL_RIDERS_START_ONLINE: flag(false),

  OFFLINE_AFTER_MS: z.coerce.number().int().default(60_000),
  OFFER_TTL_MS: z.coerce.number().int().default(30_000),
  DISPATCH_RADIUS_M: z.coerce.number().int().positive().default(10_000),
  DISPATCH_RETRY_MS: z.coerce.number().int().default(1_000),
  DISPATCH_CONCURRENCY: z.coerce.number().int().positive().default(4),
  // How long to wait before offering an order again to a rider who ignored it.
  REOFFER_AFTER_MS: z.coerce.number().int().default(15_000),
  // An order nobody pays for is cancelled, so it does not sit in the customer's list for ever.
  UNPAID_EXPIRES_MINUTES: z.coerce.number().int().positive().default(30),
  // A rider this silent before pickup loses the order to someone else.
  UNASSIGN_AFTER_MS: z.coerce.number().int().default(180_000),

  BATCHING_ENABLED: flag(true),
  SURGE_ENABLED: flag(true),
  RATE_LIMIT_ENABLED: flag(true),

  AI_BASE_URL: optional,
  AI_API_KEY: optional,
  AI_MODEL: optional,
  AI_TIMEOUT_MS: z.coerce.number().int().default(4_000),
});

export type Config = z.output<typeof schema>;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`Invalid configuration:\n${problems}`);
}
