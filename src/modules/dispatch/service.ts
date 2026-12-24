import type { Ctx } from '../../platform/context.ts';
import { type Tx, tx } from '../../platform/db.ts';
import { conflict, notFound } from '../../platform/errors.ts';
import type { Events } from '../../platform/events.ts';
import { newId } from '../../platform/ids.ts';
import { metrics } from '../../platform/metrics.ts';
import type { Locations } from '../locations/service.ts';
import { dropoff, lockOrder, type Order, pickup, record } from '../orders/service.ts';
import { enqueue, releaseActiveSlot } from './queue.ts';

/*
 * Locks are always taken in this order: job, order, offer, then ONE rider.
 *
 * - Nobody locks a job while holding an order. Anything that needs to nudge a job does it after commit.
 * - Nobody holds two riders in one transaction. That is why expiring an offer and making the next
 *   one are two separate steps.
 *
 * Break either rule and two workers can end up waiting for each other.
 */

export type StepResult = 'idle' | 'closed' | 'waiting' | 'expired' | 'offered' | 'no_rider' | 'lost_race';

/** The rider we picked was filled by another worker first. */
class LostRace extends Error {}

interface Candidate {
  id: string;
  distance: number;
  tries: number;
  batched: boolean;
}

export interface OpenOffer {
  offer_id: string;
  order_id: string;
  distance_m: number;
  batched: boolean;
  expires_at: Date;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
}

/** A compatible second drop breaks a distance tie at pickup. */
const BATCH_DETOUR_M = 1500;
const SEARCH_STEPS_M = [3000, 6000];

export function createDispatch({ db, config, log }: Ctx, locations: Locations, events: Events) {
  let surge = false;
  let full = false;

  const runAgain = (c: Tx, orderId: string, ms: number) =>
    c.query(
      `UPDATE dispatch_jobs SET run_at = clock_timestamp() + $2 * interval '1 ms', attempts = attempts + 1
       WHERE order_id = $1`,
      [orderId, ms],
    );

  async function claim(c: Tx) {
    const next = surge
      ? // Not enough riders for everyone: whoever has waited longest goes first.
        `SELECT j.order_id, j.attempts FROM dispatch_jobs j JOIN orders o ON o.id = j.order_id
           WHERE j.run_at <= clock_timestamp()
             AND (NOT $1 OR o.rider_id IS NOT NULL OR o.status <> 'READY'
                  OR EXISTS (SELECT 1 FROM offers f WHERE f.order_id = j.order_id AND f.status = 'PENDING'))
           ORDER BY o.ready_at, j.order_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`
      : `SELECT order_id, attempts FROM dispatch_jobs
           WHERE run_at <= clock_timestamp() ORDER BY run_at LIMIT 1 FOR UPDATE SKIP LOCKED`;
    // Acquire the job lock before locking its order, even with parallel workers.
    const { rows } = await c.query<Order & { attempts: number }>(
      `WITH job AS MATERIALIZED (${next})
       SELECT o.*, job.attempts FROM job JOIN orders o ON o.id = job.order_id FOR UPDATE OF o`,
      surge ? [full] : [],
    );
    return rows[0];
  }

  /** Nearest rider with room. Riders not asked yet come before riders who let this order go by. */
  async function pick(
    c: Tx,
    order: Order,
    radius: number,
    limit = surge ? 200 : 16,
  ): Promise<Candidate | undefined> {
    const near = await locations.nearest(pickup(order), radius, limit);
    return choose(c, order, near, () => pick(c, order, radius, Math.max(200, limit * 2)), limit);
  }

  /** The first of these riders who has room, with `widen` for when the whole page was full or already asked. */
  async function choose(
    c: Tx,
    order: Order,
    near: { id: string; distance: number }[],
    widen?: () => Promise<Candidate | undefined>,
    limit = 0,
  ): Promise<Candidate | undefined> {
    if (!near.length) return undefined;
    const to = dropoff(order);
    const { rows } = await c.query<Candidate>(
      `SELECT r.id, n.distance, coalesce(past.tries, 0) AS tries, same.run IS NOT NULL AS batched
       FROM unnest($1::text[], $2::float8[]) AS n(id, distance)
       JOIN riders r ON r.id = n.id
       LEFT JOIN (
         SELECT rider_id, count(*) AS tries, max(created_at) AS last, bool_or(status = 'DECLINED') AS declined
         FROM offers WHERE order_id = $3 GROUP BY rider_id) past ON past.rider_id = r.id
       LEFT JOIN LATERAL (
         SELECT true AS run FROM orders o
         WHERE $4 AND o.rider_id = r.id AND o.status = 'READY' AND o.restaurant_id = $5
           AND sqrt(((o.dropoff_lat - $6) * 111320) ^ 2
                  + ((o.dropoff_lng - $7) * 111320 * cos(radians($6))) ^ 2) < $8
         LIMIT 1) same ON true
       WHERE r.active + r.reserved < r.capacity
         AND (past.last IS NULL OR past.last < clock_timestamp()
              - CASE WHEN past.declined THEN interval '5 minutes' ELSE $9 * interval '1 ms' END)
       ORDER BY tries, n.distance, batched DESC, r.id
       LIMIT 1`,
      [
        near.map((n) => n.id),
        near.map((n) => n.distance),
        order.id,
        config.BATCHING_ENABLED,
        order.restaurant_id,
        to.lat,
        to.lng,
        BATCH_DETOUR_M,
        config.OFFER_TTL_MS + config.REOFFER_AFTER_MS,
      ],
    );
    // Redis knows proximity, but only Postgres knows which riders still have space.
    // Include the entire distance tie before using batching or ID as a tiebreaker.
    if (
      widen &&
      near.length === limit &&
      (!rows[0] || rows[0].tries > 0 || rows[0].distance === near.at(-1)?.distance)
    ) {
      return widen();
    }
    return rows[0];
  }

  /** Moves one order one step closer to a rider. Any number of workers can call this at the same time. */
  async function step(): Promise<StepResult> {
    let firstOfferAfterS: number | undefined;
    let rider: string | undefined; // whose list of offers changed
    let result: StepResult;
    try {
      result = await tx(db, async (c): Promise<StepResult> => {
        firstOfferAfterS = undefined;
        rider = undefined;
        const order = await claim(c);
        if (!order) return 'idle';
        if (order.status !== 'READY' || order.rider_id) {
          await c.query('DELETE FROM dispatch_jobs WHERE order_id = $1', [order.id]);
          return 'closed';
        }

        const { rows } = await c.query<{ id: string; rider_id: string; expires_at: Date; expired: boolean }>(
          `SELECT id, rider_id, expires_at, expires_at <= clock_timestamp() AS expired
           FROM offers WHERE order_id = $1 AND status = 'PENDING' FOR UPDATE`,
          [order.id],
        );
        const open = rows[0];
        if (open && !open.expired) {
          await c.query('UPDATE dispatch_jobs SET run_at = $2 WHERE order_id = $1', [
            order.id,
            open.expires_at,
          ]);
          return 'waiting';
        }
        if (open) {
          await c.query(
            `WITH expired AS (
               UPDATE offers SET status = 'EXPIRED' WHERE id = $1 RETURNING rider_id
             ), released AS (
               UPDATE riders SET reserved = reserved - 1 FROM expired WHERE id = expired.rider_id
             )
             UPDATE dispatch_jobs SET run_at = clock_timestamp(), attempts = attempts + 1 WHERE order_id = $2`,
            [open.id, order.id],
          );
          rider = open.rider_id;
          return 'expired';
        }

        const maxRadius = config.DISPATCH_RADIUS_M;
        const radius = surge ? maxRadius : Math.min(SEARCH_STEPS_M[order.attempts] ?? maxRadius, maxRadius);
        let chosen = await pick(c, order, radius);
        // Test riders who have not pinged yet are where the hook put them, and are asked only when nobody else can go.
        if (!chosen && config.EVAL_ENABLED && radius === maxRadius)
          chosen = await choose(c, order, await locations.placedNear(pickup(order), radius));
        if (!chosen) {
          // A freed slot wakes waiting orders anyway. This is for riders who come online or ride into range.
          const delay =
            radius < maxRadius ? 250 : Math.min(config.DISPATCH_RETRY_MS * (1 + order.attempts / 10), 3_000);
          await runAgain(c, order.id, delay);
          return 'no_rider';
        }
        // The guarded UPDATE serializes the last available slot. If a competitor
        // wins, INSERT and rescheduling both see zero rows and we retry the job.
        const made = await c.query<{ first: boolean }>(
          `WITH reserved AS (
             UPDATE riders SET reserved = reserved + 1
             WHERE id = $3 AND active + reserved < capacity RETURNING id
           ), made AS (
             INSERT INTO offers(id, order_id, rider_id, distance_m, batched, expires_at)
             SELECT $1, $2, id, $4, $5, clock_timestamp() + $6 * interval '1 ms' FROM reserved
             RETURNING expires_at
           )
           UPDATE dispatch_jobs SET run_at = made.expires_at, attempts = attempts + 1
           FROM made WHERE order_id = $2
           RETURNING NOT EXISTS (SELECT 1 FROM offers WHERE order_id = $2) AS first`,
          [
            newId('off'),
            order.id,
            chosen.id,
            Math.round(chosen.distance),
            chosen.batched,
            config.OFFER_TTL_MS,
          ],
        );
        if (!made.rowCount) throw new LostRace();
        rider = chosen.id;
        if (made.rows[0]?.first && order.ready_at)
          firstOfferAfterS = (Date.now() - order.ready_at.getTime()) / 1000;
        return 'offered';
      });
    } catch (err) {
      if (err instanceof LostRace) return 'lost_race';
      throw err;
    }
    // Notify after commit, when another job can actually reserve the slot.
    if (rider) events.offersChanged(rider);
    if (result === 'expired') events.slotFreed();
    if (result === 'offered' || result === 'expired') metrics.offers.inc({ outcome: result });
    if (firstOfferAfterS !== undefined) metrics.firstOfferSeconds.observe(Math.max(0, firstOfferAfterS));
    return result;
  }

  async function offerOf(c: Tx, riderId: string, offerId: string) {
    const { rows } = await c.query<{ order_id: string }>(
      'SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2',
      [offerId, riderId],
    );
    if (!rows[0]) throw notFound('Offer');
    const order = await lockOrder(c, rows[0].order_id);
    if (!order) throw notFound('Offer');
    return order;
  }

  async function accept(riderId: string, offerId: string): Promise<{ order: Order; first: boolean }> {
    const result = await tx(db, async (c) => {
      const order = await offerOf(c, riderId, offerId);
      // clock_timestamp(), not now(). now() stops at BEGIN, so an accept that sat waiting for a lock
      // would look earlier than it is and slip in after the deadline.
      const won = await c.query(
        `UPDATE offers SET status = 'ACCEPTED'
         WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
        [offerId],
      );
      if (!won.rowCount) {
        const { rows } = await c.query<{ status: string }>('SELECT status FROM offers WHERE id = $1', [
          offerId,
        ]);
        // The app retried after a lost reply. It already has the order, so say yes again.
        if (rows[0]?.status === 'ACCEPTED' && order.rider_id === riderId) return { order, first: false };
        if (rows[0]?.status === 'WITHDRAWN') throw conflict('OFFER_WITHDRAWN', 'The order was cancelled');
        throw conflict('OFFER_EXPIRED', 'This offer is no longer open');
      }
      // The order and offer are already locked. Transfer the slot and write the
      // assignment history in the same round trip, still inside the transaction.
      const assigned = await c.query<Order>(
        `WITH slot AS (
           UPDATE riders SET reserved = reserved - 1, active = active + 1 WHERE id = $2
         ), history AS (
           INSERT INTO order_events(order_id, kind, actor_id) VALUES ($1, 'ASSIGNED', $2)
         )
         UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp() WHERE id = $1 RETURNING *`,
        [order.id, riderId],
      );
      return { order: assigned.rows[0]!, first: true };
    });
    if (result.first) {
      metrics.offers.inc({ outcome: 'accepted' });
      events.orderChanged(result.order.id);
      events.offersChanged(riderId);
    }
    return result;
  }

  async function decline(riderId: string, offerId: string): Promise<void> {
    const orderId = await tx(db, async (c) => {
      const order = await offerOf(c, riderId, offerId);
      const done = await c.query(
        `UPDATE offers SET status = 'DECLINED' WHERE id = $1 AND status = 'PENDING'
         AND expires_at > clock_timestamp()`,
        [offerId],
      );
      if (!done.rowCount) throw conflict('OFFER_EXPIRED', 'This offer is no longer open');
      await c.query('UPDATE riders SET reserved = reserved - 1 WHERE id = $1', [riderId]);
      return order.id;
    });
    metrics.offers.inc({ outcome: 'declined' });
    events.offersChanged(riderId);
    await db.query('UPDATE dispatch_jobs SET run_at = clock_timestamp() WHERE order_id = $1', [orderId]);
    events.dispatchNeeded();
    events.slotFreed();
  }

  // Combine polls that arrive together. Drop the batch before querying so a later
  // request can never reuse a snapshot from before an acceptance or cancellation.
  let pending: { ids: Set<string>; result: Promise<Map<string, OpenOffer[]>> } | undefined;
  async function openOffers(riderId: string) {
    if (!pending) {
      const ids = new Set<string>();
      pending = { ids, result: readOffers(ids) };
    }
    pending.ids.add(riderId);
    return (await pending.result).get(riderId) ?? [];
  }

  async function readOffers(ids: Set<string>) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    pending = undefined;
    if (config.EVAL_ENABLED && ids.size) locations.stillAsking([...ids]).catch(() => {});
    const { rows } = await db.query<OpenOffer & { rider_id: string }>(
      `SELECT f.rider_id, f.id AS offer_id, f.order_id, f.distance_m, f.batched, f.expires_at,
              o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng
       FROM offers f JOIN orders o ON o.id = f.order_id
       WHERE f.rider_id = ANY($1::text[]) AND f.status = 'PENDING' AND f.expires_at > clock_timestamp()
       ORDER BY f.created_at`,
      [[...ids]],
    );
    const offers = new Map<string, OpenOffer[]>();
    for (const { rider_id, ...offer } of rows) {
      const list = offers.get(rider_id) ?? [];
      list.push(offer);
      offers.set(rider_id, list);
    }
    return offers;
  }

  /** Skip cleanup jobs and live offers so the oldest waiting meals get the freed slots. */
  async function wakeWaiting() {
    await db.query(
      `UPDATE dispatch_jobs SET run_at = clock_timestamp() WHERE order_id IN (
         SELECT j.order_id FROM dispatch_jobs j JOIN orders o ON o.id = j.order_id
         WHERE j.run_at > clock_timestamp() AND o.status = 'READY' AND o.rider_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = j.order_id AND f.status = 'PENDING')
         ORDER BY o.ready_at LIMIT 5 FOR UPDATE OF j SKIP LOCKED)`,
    );
    events.dispatchNeeded();
  }
  events.local.on('slot', () => {
    full = false;
    wakeWaiting().catch((err) => log.warn({ err }, 'could not wake waiting orders'));
  });

  async function unassign(orderId: string, riderId: string) {
    const released = await tx(db, async (c) => {
      const order = await lockOrder(c, orderId);
      if (order?.status !== 'READY' || order.rider_id !== riderId) return false;
      await c.query('UPDATE orders SET rider_id = NULL, assigned_at = NULL WHERE id = $1', [orderId]);
      await c.query(`UPDATE offers SET status = 'RELEASED' WHERE order_id = $1 AND status = 'ACCEPTED'`, [
        orderId,
      ]);
      await releaseActiveSlot(c, riderId);
      await record(c, orderId, 'UNASSIGNED', riderId);
      await enqueue(c, orderId);
      return true;
    });
    if (!released) return;
    log.warn(
      { order_id: orderId, rider_id: riderId },
      'rider went silent before pickup, looking for another',
    );
    events.orderChanged(orderId);
    // A quick release can reuse a job still scheduled for the original offer's deadline.
    // Wake it after commit to avoid locking a job while holding the order lock.
    await db.query(
      `UPDATE dispatch_jobs SET run_at = clock_timestamp() WHERE order_id = $1
       AND NOT EXISTS (SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING')`,
      [orderId],
    );
    events.dispatchNeeded();
  }

  // When each rider with uncollected food was first found silent. Kept here rather than read from
  // Redis so that a wiped Redis does not look like every rider vanishing at once.
  const silentSince = new Map<string, number>();

  async function releaseSilentRiders() {
    await locations.sweep();
    const { rows: carried } = await db.query<{
      id: string;
      rider_id: string;
      status: string;
      settled: boolean;
    }>(
      `SELECT id, rider_id, status, assigned_at < now() - $1 * interval '1 ms' AS settled
       FROM orders WHERE status IN ('READY', 'PICKED_UP') AND rider_id IS NOT NULL`,
      [config.UNASSIGN_AFTER_MS],
    );
    const online = new Set(await locations.online());
    if (config.EVAL_ENABLED) for (const id of await locations.placed()) online.add(id);
    // Food that has left the restaurant is never given to someone else. A person has to sort that out.
    const lost = carried.filter((o) => o.status === 'PICKED_UP' && !online.has(o.rider_id));
    metrics.silentCarriers.set(new Set(lost.map((o) => o.rider_id)).size);

    const rows = carried.filter((o) => o.status === 'READY');
    const watched = new Set(rows.map((r) => r.rider_id));
    for (const id of silentSince.keys()) if (online.has(id) || !watched.has(id)) silentSince.delete(id);
    const grace = config.UNASSIGN_AFTER_MS - config.OFFLINE_AFTER_MS;
    for (const { id, rider_id, settled } of rows) {
      if (online.has(rider_id)) continue;
      const since = silentSince.get(rider_id) ?? Date.now();
      silentSince.set(rider_id, since);
      // Accepting is a sign of life too, so an order just taken is never pulled straight back.
      if (settled && Date.now() - since >= grace) await unassign(id, rider_id);
    }
  }

  async function load() {
    const online = await locations.online();
    const { rows } = await db.query<{ waiting: number; oldest_s: number; free: number; open_offers: number }>(
      `SELECT (SELECT count(*) FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS waiting,
              (SELECT coalesce(extract(epoch FROM now() - min(ready_at)), 0)::float8
                 FROM orders WHERE status = 'READY' AND rider_id IS NULL) AS oldest_s,
              (SELECT count(*) FROM offers WHERE status = 'PENDING') AS open_offers,
              (SELECT count(*) FROM riders WHERE id = ANY($1) AND active + reserved < capacity) AS free`,
      [online],
    );
    const now = rows[0]!;
    // Orders with an open offer already have a rider in mind, so they are not competing for one.
    const looking = Math.max(0, now.waiting - now.open_offers);
    return {
      ...now,
      online: online.length,
      surge: config.SURGE_ENABLED && looking >= 5 && looking > now.free,
    };
  }

  async function updateSurge() {
    const now = await load();
    if (now.surge !== surge)
      log.info({ surge: now.surge, waiting: now.waiting, free: now.free }, 'surge changed');
    // While saturated only claim expirations and cleanup. A local release wakes
    // the queue immediately. Housekeeping discovers new riders and remote releases.
    const wasFull = full;
    // Riders the test hook has just placed are not on the live map, but they can still take orders.
    const spare = now.free > 0 || (config.EVAL_ENABLED && now.surge && (await locations.placed()).length > 0);
    full = now.surge && !spare;
    const enteringSurge = now.surge && !surge;
    surge = now.surge;
    if ((wasFull && !full) || enteringSurge) await wakeWaiting();
    metrics.waitingOrders.set(now.waiting);
    metrics.oldestWaitSeconds.set(Math.max(0, now.oldest_s));
    metrics.ridersOnline.set(now.online);
  }

  return { step, accept, decline, openOffers, wakeWaiting, releaseSilentRiders, updateSurge, load };
}

export type Dispatch = ReturnType<typeof createDispatch>;
