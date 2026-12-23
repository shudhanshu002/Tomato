import type { Ctx } from '../../platform/context.ts';
import { distanceM } from '../../platform/geo.ts';
import type { User } from '../identity/tokens.ts';
import { toView } from '../orders/routes.ts';
import { dropoff, type Orders, pickup } from '../orders/service.ts';
import type { Tracking } from '../tracking/service.ts';
import { classifyDelay } from './delay.ts';

export const TOOL_NAMES = ['get_order', 'get_order_timeline', 'get_tracking', 'get_delay_reason'] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const OFFER_COUNTS = `count(*) FILTER (WHERE status IN ('EXPIRED', 'DECLINED')
 OR (status='PENDING' AND expires_at <= now())) AS missed,
 count(*) FILTER (WHERE status='PENDING' AND expires_at > now()) AS open`;

/** Bind every tool to the same authorized order and timeline for this question only. */
export function createTools({ db }: Ctx, orders: Orders, tracking: Tracking) {
  return async (user: User, id: string) => {
    const { order, changes } = await orders.trackingState(id, 0, user);
    const signal = tracking.describeWithSignal(order);
    const used: ToolName[] = [];
    return {
      used,
      get_order() {
        used.push('get_order');
        return toView(order);
      },
      get_order_timeline() {
        used.push('get_order_timeline');
        return changes;
      },
      async get_tracking() {
        used.push('get_tracking');
        const { details } = await signal;
        const goal = order.status === 'PICKED_UP' ? dropoff(order) : pickup(order);
        return {
          eta_seconds: details.eta_seconds,
          rider_assigned: order.rider_id !== null,
          rider_distance_m: details.rider_location && Math.round(distanceM(details.rider_location, goal)),
        };
      },
      async get_delay_reason() {
        used.push('get_delay_reason');
        const [{ online, details }, { rows }] = await Promise.all([
          signal,
          db.query<{ missed: number; open: number }>(`SELECT ${OFFER_COUNTS} FROM offers WHERE order_id=$1`, [
            id,
          ]),
        ]);
        return classifyDelay(order, {
          missedOffers: rows[0]!.missed,
          offerOpen: rows[0]!.open > 0,
          riderOnline: online,
          etaSeconds: details.eta_seconds,
        });
      },
    };
  };
}
export type Tools = ReturnType<typeof createTools>;
export type OrderTools = Awaited<ReturnType<Tools>>;
