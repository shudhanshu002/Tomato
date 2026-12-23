import type { Ctx } from '../../platform/context.ts';
import { distanceM } from '../../platform/geo.ts';
import type { User } from '../identity/tokens.ts';
import type { Locations } from '../locations/service.ts';
import { toView } from '../orders/routes.ts';
import { dropoff, type Order, type Orders, pickup } from '../orders/service.ts';
import type { Tracking } from '../tracking/service.ts';
import { classifyDelay } from './delay.ts';

export const TOOL_NAMES = ['get_order', 'get_tracking', 'get_delay_reason'] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** The only way support reaches order data. Each tool checks for itself that the caller may see the order. */
export function createTools({ db }: Ctx, orders: Orders, tracking: Tracking, locations: Locations) {
  async function offerFacts(orderId: string) {
    const { rows } = await db.query<{ missed: number; open: number }>(
      `SELECT count(*) FILTER (WHERE status IN ('EXPIRED', 'DECLINED')) AS missed,
              count(*) FILTER (WHERE status = 'PENDING') AS open
       FROM offers WHERE order_id = $1`,
      [orderId],
    );
    return rows[0]!;
  }

  const riderOnline = async (o: Order) =>
    o.rider_id !== null && (await locations.online().catch((): string[] => [])).includes(o.rider_id);

  return {
    async get_order(user: User, id: string) {
      const o = await orders.getFor(user, id);
      return { ...toView(o), items: await orders.items(id) };
    },
    async get_tracking(user: User, id: string) {
      const o = await orders.getFor(user, id);
      const now = await tracking.describe(o);
      const goal = o.status === 'PICKED_UP' ? dropoff(o) : pickup(o);
      return {
        eta_seconds: now.eta_seconds,
        eta_at: now.eta_at,
        rider_assigned: o.rider_id !== null,
        rider_distance_m: now.rider_location && Math.round(distanceM(now.rider_location, goal)),
      };
    },
    async get_delay_reason(user: User, id: string) {
      const o = await orders.getFor(user, id);
      const [offers, online, { eta_seconds }] = await Promise.all([
        offerFacts(id),
        riderOnline(o),
        tracking.describe(o),
      ]);
      return classifyDelay(o, {
        missedOffers: offers.missed,
        offerOpen: offers.open > 0,
        riderOnline: online,
        etaSeconds: eta_seconds,
      });
    },
  };
}

export type Tools = ReturnType<typeof createTools>;
