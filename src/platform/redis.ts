import { Redis } from 'ioredis';

export type { Redis };

export function createRedis(url: string): Redis {
  // Fail a command quickly when Redis is away. A queue of stale pings is worth nothing.
  return new Redis(url, { maxRetriesPerRequest: 1, commandTimeout: 2_000 });
}

/** Subscriptions must survive a reconnect, so this one waits for as long as it takes. */
export function createSubscriber(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}
