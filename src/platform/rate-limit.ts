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
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('PTTL', KEYS[1])}`;

export function createRateLimiter({ config, redis, log }: Ctx) {
  return {
    async check(reply: FastifyReply, kind: keyof typeof LIMITS, who: string) {
      if (!config.RATE_LIMIT_ENABLED) return;
      const { max, seconds } = LIMITS[kind];
      let hits: number;
      let msLeft: number;
      try {
        [hits, msLeft] = (await redis.eval(HIT, 1, `rate:${kind}:${who}`, seconds * 1000)) as [
          number,
          number,
        ];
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
