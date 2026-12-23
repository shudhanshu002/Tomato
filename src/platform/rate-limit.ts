import type { FastifyReply } from 'fastify';
import type { Ctx } from './context.ts';
import { AppError } from './errors.ts';

/**
 * Signed-in calls are counted per user, never per IP. A whole office, or a load test with
 * 100 riders, can share one address.
 */
const LIMITS = {
  api: { max: 500, seconds: 10 },
  ping: { max: 100, seconds: 5 }, // 20 times the normal rate, so sped-up simulations still work
  support: { max: 30, seconds: 60 },
  login: { max: 10, seconds: 60 },
  account: { max: 50, seconds: 900 },
  register: { max: 60, seconds: 60 },
} as const;

const HIT = `
local counts = {}
for i, key in ipairs(KEYS) do
  local n = redis.call('INCR', key)
  if n == 1 then redis.call('PEXPIRE', key, ARGV[1]) end
  counts[i] = {n, redis.call('PTTL', key)}
end
return counts`;

type Kind = keyof typeof LIMITS;
type Count = [hits: number, msLeft: number];
interface Batch {
  keys: string[];
  result: Promise<Count[]>;
}

export function createRateLimiter({ config, redis, log }: Ctx) {
  // Count each request (including repeated keys) in arrival order. Share a
  // bounded Redis command across concurrent callers with the same quota window.
  const pending = new Map<Kind, Batch>();
  async function flush(kind: Kind, keys: string[]) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (pending.get(kind)?.keys === keys) pending.delete(kind);
    return redis.eval(HIT, keys.length, ...keys, LIMITS[kind].seconds * 1000) as Promise<Count[]>;
  }

  async function count(kind: Kind, who: string) {
    let batch = pending.get(kind);
    if (!batch) {
      const keys: string[] = [];
      batch = { keys, result: flush(kind, keys) };
      pending.set(kind, batch);
    }
    const index = batch.keys.push(`rate:${kind}:${who}`) - 1;
    if (batch.keys.length === 64) pending.delete(kind);
    return (await batch.result)[index]!;
  }

  return {
    async check(reply: FastifyReply, kind: Kind, who: string) {
      if (!config.RATE_LIMIT_ENABLED) return;
      const { max } = LIMITS[kind];
      let hits: number;
      let msLeft: number;
      try {
        [hits, msLeft] = await count(kind, who);
      } catch (err) {
        // Losing Redis should cost us rate limiting, not the whole API.
        log.warn({ err }, 'rate limiter unavailable');
        return;
      }
      // Login and support have overlapping quotas. Show the one closest to exhaustion,
      // or the one that actually refused this request.
      const remaining = Math.max(0, max - hits);
      const previous = reply.getHeader('ratelimit-remaining');
      if (hits > max || previous === undefined || remaining < Number(previous)) {
        reply.header('ratelimit-limit', max).header('ratelimit-remaining', remaining);
      }
      if (hits <= max) return;
      const wait = Math.max(1, Math.ceil(msLeft / 1000));
      reply.header('retry-after', wait);
      throw new AppError(429, 'RATE_LIMITED', `Too many requests. Try again in ${wait} s`);
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
