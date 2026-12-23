import { Redis } from 'ioredis';

export type { Redis };

export function createRedis(url: string, commandTimeout: number): Redis {
  // While Redis is away, fail at once instead of queueing. Orders do not need it, and must not wait for it.
  return new Redis(url, {
    enableOfflineQueue: false,
    enableAutoPipelining: true,
    maxRetriesPerRequest: 0,
    commandTimeout,
  });
}

/** Gives Redis a moment to connect at boot. The service starts either way. */
export async function waitUntilReady(redis: Redis, ms: number): Promise<void> {
  if (redis.status === 'ready') return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    redis.once('ready', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Subscriptions must survive a reconnect, so this one waits for as long as it takes. */
export function createSubscriber(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}
