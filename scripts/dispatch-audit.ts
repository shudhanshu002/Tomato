import type { Queryable } from '../src/platform/db.ts';

/** Nearest-rank percentiles. Missing samples should never appear as zero latency. */
export function latencyStats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) => (sorted.length ? Math.round(sorted[Math.ceil(p * sorted.length) - 1]!) : null);
  return { samples: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

/** For a simulator run with no cancellations or rider releases. Read timestamps on one clock. */
export async function auditDispatch(db: Queryable, ids: string[], windowMs: number) {
  const { rows } = await db.query<{
    ready_ms: number | null;
    assigned_ms: number | null;
    delivered_ms: number | null;
    created_ms: number;
    offer_ms: number | null;
    accepted: number;
    assignments: number;
    matches: boolean;
    expired: number;
  }>(
    `WITH run AS (
       SELECT *, min(created_at) OVER () AS started FROM orders WHERE id = ANY($1)
     )
     SELECT (extract(epoch FROM o.created_at - o.started) * 1000)::float8 AS created_ms,
            (extract(epoch FROM o.ready_at - o.started) * 1000)::float8 AS ready_ms,
            (extract(epoch FROM o.assigned_at - o.started) * 1000)::float8 AS assigned_ms,
            (extract(epoch FROM o.delivered_at - o.started) * 1000)::float8 AS delivered_ms,
            (extract(epoch FROM f.first_offer - o.started) * 1000)::float8 AS offer_ms,
            f.accepted, f.expired, e.assignments,
            coalesce(f.rider = o.rider_id AND e.rider = o.rider_id, false) AS matches
     FROM run o
     CROSS JOIN LATERAL (
       SELECT min(created_at) AS first_offer,
              count(*) FILTER (WHERE status = 'ACCEPTED')::int AS accepted,
              min(rider_id) FILTER (WHERE status = 'ACCEPTED') AS rider,
              count(*) FILTER (WHERE status = 'EXPIRED')::int AS expired
       FROM offers WHERE order_id = o.id
     ) f
     CROSS JOIN LATERAL (
       SELECT count(*)::int AS assignments, min(actor_id) AS rider
       FROM order_events WHERE order_id = o.id AND kind = 'ASSIGNED'
     ) e`,
    [ids],
  );

  // Replay each rider's load at every change, including riders who have already finished.
  const { rows: loads } = await db.query<{
    peak: number;
    capacity: number;
    active: number;
    reserved: number;
  }>(
    `WITH moves AS (
       SELECT rider_id, assigned_at AS at, 1 AS delta FROM orders
       WHERE id = ANY($1) AND assigned_at IS NOT NULL
       UNION ALL
       SELECT rider_id, delivered_at, -1 FROM orders
       WHERE id = ANY($1) AND delivered_at IS NOT NULL
     ), history AS (
       SELECT rider_id, sum(delta) OVER (PARTITION BY rider_id ORDER BY at, delta) AS load FROM moves
     )
     SELECT coalesce(max(h.load), 0)::int AS peak, r.capacity, r.active, r.reserved
     FROM riders r LEFT JOIN history h ON r.id = h.rider_id
     WHERE r.id IN (SELECT rider_id FROM offers WHERE order_id = ANY($1))
     GROUP BY r.id`,
    [ids],
  );
  const byDeadline = (ms: number | null) => ms !== null && ms <= windowMs;
  const offers: number[] = [];
  const assignments: number[] = [];
  const firstTry: number[] = [];
  let invalid = 0;
  for (const o of rows) {
    if (o.ready_ms === null || o.offer_ms === null || o.offer_ms < o.ready_ms) {
      invalid++;
      continue;
    }
    offers.push(o.offer_ms - o.ready_ms);
    if (
      o.assigned_ms === null ||
      o.assigned_ms < o.offer_ms ||
      o.assignments !== 1 ||
      o.accepted !== 1 ||
      !o.matches
    ) {
      invalid++;
      continue;
    }
    if (o.delivered_ms === null || o.delivered_ms < o.assigned_ms) invalid++;
    assignments.push(o.assigned_ms - o.ready_ms);
    if (!o.expired) firstTry.push(o.assigned_ms - o.ready_ms);
  }
  const duplicates = rows.filter((o) => o.assignments > 1 || o.accepted > 1).length;
  const overCapacity = loads.filter((r) => r.peak > r.capacity).length;
  const outstanding = loads.filter((r) => r.active !== 0 || r.reserved !== 0).length;
  return {
    window: {
      placed: rows.filter((o) => byDeadline(o.created_ms)).length,
      ready: rows.filter((o) => byDeadline(o.ready_ms)).length,
      assigned: rows.filter((o) => byDeadline(o.assigned_ms)).length,
      delivered: rows.filter((o) => byDeadline(o.delivered_ms)).length,
    },
    lastAssignmentMs: Math.max(0, ...rows.map((o) => o.assigned_ms ?? 0)),
    lastDeliveryMs: Math.max(0, ...rows.map((o) => o.delivered_ms ?? 0)),
    latencyMs: {
      firstOffer: latencyStats(offers),
      assignment: latencyStats(assignments),
      withoutExpiry: latencyStats(firstTry),
    },
    checks: {
      orders: rows.length,
      ridersAssigned: loads.filter((r) => r.peak > 0).length,
      assignedWithin1s: assignments.filter((ms) => ms <= 1000).length,
      assignedWithin5s: assignments.filter((ms) => ms <= 5000).length,
      invalid,
      duplicates,
      overCapacity,
      peak: Math.max(0, ...loads.map((r) => r.peak)),
      outstanding,
      expiredOffers: rows.reduce((n, o) => n + o.expired, 0),
    },
    ok:
      rows.length === ids.length &&
      rows.length > 0 &&
      rows.every((o) => byDeadline(o.created_ms)) &&
      invalid === 0 &&
      overCapacity === 0 &&
      outstanding === 0,
  };
}
