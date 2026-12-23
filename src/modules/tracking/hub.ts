import type { Redis } from '../../platform/redis.ts';

type Listener = (message: string) => void;

interface Channel {
  listeners: Set<Listener>;
  confirmed: Promise<unknown>;
}

const CONFIRM_MS = 1_000;

/** One Redis connection per process, shared by every open stream. */
export function createHub(subscriber: Redis) {
  const channels = new Map<string, Channel>();
  subscriber.on('message', (name: string, message: string) => {
    for (const listener of channels.get(name)?.listeners ?? []) listener(message);
  });

  return {
    /**
     * Returns once Redis has confirmed, so nothing published after this can be missed. If Redis is
     * away it stops waiting after a second: the stream then lives on its own timer until Redis is back,
     * and the subscription completes by itself.
     */
    async subscribe(name: string, listener: Listener): Promise<() => void> {
      let channel = channels.get(name);
      if (!channel) {
        channel = { listeners: new Set(), confirmed: subscriber.subscribe(name).catch(() => {}) };
        channels.set(name, channel);
      }
      const { listeners, confirmed } = channel;
      listeners.add(listener);

      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        confirmed,
        new Promise((resolve) => {
          timer = setTimeout(resolve, CONFIRM_MS);
        }),
      ]);
      clearTimeout(timer);

      return () => {
        listeners.delete(listener);
        if (listeners.size || channels.get(name)?.listeners !== listeners) return;
        channels.delete(name);
        subscriber.unsubscribe(name).catch(() => {}); // the connection is going away anyway
      };
    },
  };
}

export type Hub = ReturnType<typeof createHub>;
