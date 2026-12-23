import type { Redis } from '../../platform/redis.ts';

type Listener = (message: string) => void;

/** One Redis connection per process, shared by every open stream. */
export function createHub(subscriber: Redis) {
  const channels = new Map<string, Set<Listener>>();
  subscriber.on('message', (channel: string, message: string) => {
    for (const listener of channels.get(channel) ?? []) listener(message);
  });

  return {
    size: () => channels.size,
    /** Returns once Redis has confirmed, so nothing published after this can be missed. */
    async subscribe(channel: string, listener: Listener): Promise<() => void> {
      const existing = channels.get(channel);
      const listeners = existing ?? new Set<Listener>();
      listeners.add(listener);
      channels.set(channel, listeners);
      if (!existing) await subscriber.subscribe(channel);
      return () => {
        listeners.delete(listener);
        if (listeners.size || channels.get(channel) !== listeners) return;
        channels.delete(channel);
        subscriber.unsubscribe(channel).catch(() => {}); // the connection is going away anyway
      };
    },
  };
}

export type Hub = ReturnType<typeof createHub>;
