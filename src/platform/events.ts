import { EventEmitter } from 'node:events';
import type { Ctx } from './context.ts';

export const orderChannel = (id: string) => `order:${id}`;
export const riderChannel = (id: string) => `rider:${id}`;
export const offersChannel = (riderId: string) => `offers:${riderId}`;
export const REFRESH_RIDER = 'refresh';

/**
 * Announces things that have already been committed. All of these are hints that make the
 * system faster: streams re-read the order on a timer and the worker polls, so a lost message
 * costs a second or two and never an order.
 */
export function createEvents({ redis, log }: Pick<Ctx, 'redis' | 'log'>) {
  const local = new EventEmitter();
  return {
    local,
    orderChanged(id: string) {
      redis
        .publish(orderChannel(id), '1')
        .catch((err) => log.warn({ err }, 'could not announce order change'));
    },
    routeChanged(riderId: string) {
      // A pickup or delivery changes the ETA of other orders in this rider's bag.
      redis
        .publish(riderChannel(riderId), REFRESH_RIDER)
        .catch((err) => log.warn({ err }, 'could not announce route change'));
    },
    offersChanged(riderId: string) {
      redis
        .publish(offersChannel(riderId), '1')
        .catch((err) => log.warn({ err }, 'could not announce an offer change'));
    },
    dispatchNeeded: () => local.emit('dispatch'),
    slotFreed: () => local.emit('slot'),
  };
}

export type Events = ReturnType<typeof createEvents>;
