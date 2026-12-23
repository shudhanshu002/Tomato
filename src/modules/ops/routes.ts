import { z } from 'zod';
import type { Guard } from '../../platform/auth.ts';
import type { Ctx } from '../../platform/context.ts';
import { tx } from '../../platform/db.ts';
import type { App } from '../../platform/http.ts';
import { type Point, point } from '../../platform/schemas.ts';
import type { Dispatch } from '../dispatch/service.ts';
import type { Locations } from '../locations/service.ts';
import { orderView, toView } from '../orders/routes.ts';
import type { Order } from '../orders/service.ts';
import { classifyDelay, DELAY_REASONS, type DelayReason } from '../support/delay.ts';
import { OFFER_COUNTS } from '../support/tools.ts';
import { estimate } from '../tracking/eta.ts';

type OrderWithOffers = Order & { missed: number; open: number; drops: Point[] };

const WITH_OFFERS = `
  SELECT o.*, CASE WHEN o.status='PICKED_UP' THEN ARRAY(
   SELECT json_build_object('lat',d.dropoff_lat,'lng',d.dropoff_lng) FROM orders d
   WHERE d.rider_id=o.rider_id AND d.status='PICKED_UP' AND d.id<>o.id
  ) ELSE '{}' END AS drops, coalesce(f.missed, 0) AS missed, coalesce(f.open, 0) AS open FROM orders o
  LEFT JOIN LATERAL (
    SELECT ${OFFER_COUNTS}
    FROM offers WHERE order_id = o.id) f ON true`;

const board = z.object({
  orders: z.array(
    orderView.extend({ late: z.boolean(), delay_reason: z.enum(DELAY_REASONS), offer_open: z.boolean() }),
  ),
  riders: z.array(point.extend({ id: z.string() })),
  load: z.object({ waiting: z.number(), free: z.number(), online: z.number(), surge: z.boolean() }),
});

export function opsRoutes(app: App, { db }: Ctx, dispatch: Dispatch, locations: Locations, guard: Guard) {
  const security = [{ bearer: [] }];

  async function delaysFor(rows: OrderWithOffers[]) {
    const ids = new Set(
      rows.flatMap((o) =>
        o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP') ? [o.rider_id] : [],
      ),
    );
    const positions = new Map(
      await Promise.all(
        [...ids].map(async (id) => [id, await locations.position(id).catch(() => undefined)] as const),
      ),
    );
    return rows.map((o) => {
      const rider = o.rider_id ? positions.get(o.rider_id) : undefined;
      return classifyDelay(o, {
        missedOffers: o.missed,
        offerOpen: o.open > 0,
        riderOnline: rider === undefined ? null : rider !== null,
        etaSeconds: estimate(o, rider ?? null, o.drops),
      });
    });
  }

  app.get(
    '/api/ops/dispatch',
    {
      onRequest: guard('admin'),
      schema: {
        tags: ['ops'],
        summary: 'How dispatch is coping right now',
        security,
        response: {
          200: z.object({
            waiting: z.number(),
            oldest_s: z.number(),
            open_offers: z.number(),
            free: z.number().describe('Online riders with room'),
            online: z.number(),
            surge: z.boolean(),
          }),
        },
      },
    },
    () => dispatch.load(),
  );

  app.get(
    '/api/ops/board',
    {
      onRequest: guard('admin'),
      schema: {
        tags: ['ops'],
        summary: 'Live orders and riders for the control room',
        security,
        response: { 200: board },
      },
    },
    async () => {
      const [{ rows }, riders, load] = await Promise.all([
        db.query<OrderWithOffers>(
          `${WITH_OFFERS} WHERE o.status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY o.created_at LIMIT 300`,
        ),
        locations.onlinePositions(),
        dispatch.load(),
      ]);
      const delays = await delaysFor(rows);
      return {
        orders: rows.map((o, i) => {
          const delay = delays[i]!;
          return { ...toView(o), late: delay.late, delay_reason: delay.reason, offer_open: o.open > 0 };
        }),
        riders,
        load,
      };
    },
  );

  app.get(
    '/api/ops/delays',
    {
      onRequest: guard('admin'),
      schema: {
        tags: ['ops'],
        summary: 'What is holding orders up, by reason',
        security,
        querystring: z.object({ hours: z.coerce.number().min(1).max(168).default(24) }),
        response: {
          200: z.object({
            hours: z.number(),
            orders: z.number(),
            late: z.number(),
            reasons: z.array(
              z.object({ reason: z.enum(DELAY_REASONS), orders: z.number(), late: z.number() }),
            ),
            hourly: z.array(z.object({ hour: z.string(), orders: z.number(), late: z.number() })),
            restaurants: z.array(
              z.object({ restaurant_id: z.string(), late: z.number(), top_reason: z.enum(DELAY_REASONS) }),
            ),
          }),
        },
      },
    },
    async (req) =>
      tx(db, async (c) => {
        // A cursor keeps the report on one snapshot without loading a week's orders into memory.
        await c.query(
          `DECLARE report NO SCROLL CURSOR FOR ${WITH_OFFERS}
       WHERE o.created_at > now() - $1 * interval '1 hour' AND o.status <> 'CANCELLED'`,
          [req.query.hours],
        );
        const hourly = new Map<string, { orders: number; late: number }>();
        let orders = 0;
        const byReason = new Map<DelayReason, { orders: number; late: number }>();
        const byRestaurant = new Map<string, Map<DelayReason, number>>();
        let late = 0;
        for (;;) {
          const { rows } = await c.query<OrderWithOffers>('FETCH FORWARD 1000 FROM report');
          if (!rows.length) break;
          orders += rows.length;
          const delays = await delaysFor(rows);
          for (const [i, o] of rows.entries()) {
            const delay = delays[i]!;
            const hour = `${o.created_at.toISOString().slice(0, 13)}:00:00.000Z`;
            const bucket = hourly.get(hour) ?? { orders: 0, late: 0 };
            bucket.orders++;
            if (delay.late) bucket.late++;
            hourly.set(hour, bucket);
            const r = byReason.get(delay.reason) ?? { orders: 0, late: 0 };
            r.orders++;
            if (delay.late) {
              r.late++;
              late++;
              const reasons = byRestaurant.get(o.restaurant_id) ?? new Map<DelayReason, number>();
              reasons.set(delay.reason, (reasons.get(delay.reason) ?? 0) + 1);
              byRestaurant.set(o.restaurant_id, reasons);
            }
            byReason.set(delay.reason, r);
          }
        }
        return {
          hours: req.query.hours,
          orders,
          hourly: [...hourly].sort(([a], [b]) => a.localeCompare(b)).map(([hour, n]) => ({ hour, ...n })),
          late,
          reasons: [...byReason].map(([reason, n]) => ({ reason, ...n })).sort((a, b) => b.orders - a.orders),
          restaurants: [...byRestaurant]
            .map(([restaurant_id, reasons]) => {
              const sorted = [...reasons].sort((a, b) => b[1] - a[1]);
              return { restaurant_id, late: sorted.reduce((s, r) => s + r[1], 0), top_reason: sorted[0]![0] };
            })
            .sort((a, b) => b.late - a.late),
        };
      }),
  );
}
