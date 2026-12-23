import type { ServerResponse } from 'node:http';
import type { Ctx } from '../../platform/context.ts';
import { orderChannel, riderChannel } from '../../platform/events.ts';
import { metrics } from '../../platform/metrics.ts';
import type { Point } from '../../platform/schemas.ts';
import type { Locations, RiderPosition } from '../locations/service.ts';
import { type OrderExtras, toView } from '../orders/routes.ts';
import type { Order, Orders } from '../orders/service.ts';
import { isFinal, STATUSES, type Status } from '../orders/transitions.ts';
import { estimate } from './eta.ts';
import type { Hub } from './hub.ts';

const REFRESH_MS = 10_000;
const ETA_STEP_S = 15;

const isStatus = (event: string): event is Status => (STATUSES as readonly string[]).includes(event);

/** Customers see their rider from assignment until delivery, and not a minute longer. */
const riderVisible = (o: Order) => o.rider_id !== null && (o.status === 'READY' || o.status === 'PICKED_UP');

export function createTracking({ db, log }: Ctx, orders: Orders, locations: Locations, hub: Hub) {
  const open = new Set<() => void>();

  async function otherDrops(o: Order): Promise<Point[]> {
    if (o.status !== 'PICKED_UP') return [];
    const { rows } = await db.query<Point>(
      `SELECT dropoff_lat AS lat, dropoff_lng AS lng FROM orders
       WHERE rider_id = $1 AND status = 'PICKED_UP' AND id <> $2`,
      [o.rider_id, o.id],
    );
    return rows;
  }

  async function riderOf(o: Order): Promise<RiderPosition | null> {
    if (!riderVisible(o)) return null;
    // Without Redis the order page still works, just without a moving dot.
    return locations.position(o.rider_id!).catch(() => null);
  }

  async function describe(o: Order): Promise<OrderExtras> {
    const [rider, drops] = await Promise.all([riderOf(o), otherDrops(o)]);
    const eta = estimate(o, rider, drops);
    return {
      eta_seconds: eta,
      eta_at: eta === null ? null : new Date(Date.now() + eta * 1000).toISOString(),
      rider_location: rider && { lat: rider.lat, lng: rider.lng, at: new Date(rider.at).toISOString() },
    };
  }

  /** Streams one order until it is finished or the customer leaves. The response is already ours to write to. */
  async function stream(orderId: string, res: ServerResponse, viewerRiderId: string | null): Promise<void> {
    let order: Order;
    let drops: Point[] = [];
    let rider: RiderPosition | null = null;
    let etaSent: number | null = null; // the arrival time last sent, in ms
    let held: RiderPosition | null = null;
    let closed = false;
    let leaveOrder = () => {};
    let leaveRider = () => {};
    let watchedRider: string | null = null;
    let lastEvent = 0;
    let shown: Status;

    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      leaveOrder();
      leaveRider();
      open.delete(close);
      metrics.openStreams.dec();
      res.end();
    };

    const send = (type: string, extra: object = {}) => {
      if (closed) return;
      const eta = estimate(order, rider, drops);
      etaSent = eta === null ? null : Date.now() + eta * 1000;
      const data = {
        type,
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        rider_id: order.rider_id,
        rider_location: rider && {
          lat: rider.lat,
          lng: rider.lng,
          heading: rider.heading,
          at: new Date(rider.at).toISOString(),
        },
        eta_seconds: eta,
        eta_at: etaSent === null ? null : new Date(etaSent).toISOString(),
        at: new Date().toISOString(),
        ...extra,
      };
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const sendEtaIfMoved = () => {
      const eta = estimate(order, rider, drops);
      if (eta === null || etaSent === null) return;
      if (Math.abs(Date.now() + eta * 1000 - etaSent) >= ETA_STEP_S * 1000) send('eta');
    };

    const onPing = (message: string) => {
      if (closed || !riderVisible(order)) return;
      const next = JSON.parse(message) as RiderPosition;
      // A phone on a weak connection reads slowly. It wants the latest position, not a backlog of old ones.
      if (res.writableNeedDrain) {
        held = next;
        return;
      }
      rider = next;
      const before = etaSent;
      send('location', { lat: next.lat, lng: next.lng });
      if (before !== null && etaSent !== null && Math.abs(etaSent - before) >= ETA_STEP_S * 1000) send('eta');
    };
    res.on('drain', () => {
      if (!held) return;
      const latest = JSON.stringify(held);
      held = null;
      onPing(latest);
    });

    const load = async () => {
      const next = await orders.get(orderId);
      // A released rider must never follow the replacement rider's location.
      if (viewerRiderId && next.rider_id !== viewerRiderId) return close();
      const wanted = riderVisible(next) ? next.rider_id : null;
      if (wanted !== watchedRider) {
        leaveRider();
        leaveRider = () => {};
        watchedRider = wanted;
        rider = null;
        if (wanted) {
          order = next;
          const leave = await hub.subscribe(riderChannel(wanted), onPing);
          if (closed) return leave();
          leaveRider = leave;
          rider ??= await riderOf(next);
        }
      }
      drops = await otherDrops(next);
      order = next;
    };

    // Changes are handled one after the other. Several arriving together need only one more look.
    let working = false;
    let again = false;
    const refresh = async () => {
      if (working) {
        again = true;
        return;
      }
      working = true;
      try {
        do {
          again = false;
          await load();
          if (closed) return;
          const news = await orders.timeline(orderId, lastEvent);
          if (closed) return;
          // One message per change, even when two came so close together that we only looked once.
          for (const { id, event, at } of news) {
            lastEvent = id;
            if (isStatus(event)) shown = event;
            send('status', { status: shown, event, at });
          }
          if (!news.length) sendEtaIfMoved();
          if (isFinal(order.status)) {
            send('end');
            close();
          }
        } while (again && !closed);
      } catch (err) {
        log.warn({ err, order_id: orderId }, 'tracking refresh failed');
      } finally {
        working = false;
      }
    };

    // The timer keeps proxies from closing a quiet stream, and catches anything Pub/Sub dropped.
    const timer = setInterval(() => {
      res.write(': still here\n\n');
      if (ready) void refresh();
    }, REFRESH_MS);
    let ready = false;

    open.add(close);
    metrics.openStreams.inc();
    res.on('close', close);
    res.on('error', close);

    try {
      // Listen first, then read. The other way round, a change in between would be lost.
      const leave = await hub.subscribe(orderChannel(orderId), () => {
        if (ready) void refresh();
        else again = true;
      });
      if (closed) return leave();
      leaveOrder = leave;
      // Timeline before order: a change in between is then sent twice, which is harmless, and never skipped.
      const timeline = await orders.timeline(orderId);
      lastEvent = timeline.at(-1)?.id ?? 0;
      await load();
      if (closed) return;
      shown = order!.status;
      send('snapshot', { order: toView(order!), timeline: timeline.map(({ event, at }) => ({ event, at })) });
      if (isFinal(order!.status)) {
        send('end');
        return close();
      }
      ready = true;
      if (again) void refresh();
    } catch (err) {
      log.error({ err, order_id: orderId }, 'could not start a tracking stream');
      close(); // the browser reconnects by itself
    }
  }

  return {
    describe,
    stream,
    closeAll() {
      for (const close of [...open]) close();
    },
  };
}

export type Tracking = ReturnType<typeof createTracking>;
