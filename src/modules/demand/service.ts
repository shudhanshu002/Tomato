import type { Ctx } from '../../platform/context.ts';
import { distanceM } from '../../platform/geo.ts';
import type { Point } from '../../platform/schemas.ts';
import type { Locations } from '../locations/service.ts';

/*
 * Where riders will be short, worked out from orders that already exist. Food being cooked now needs a rider
 * in a few minutes, so there is nothing to predict: a cooking order is a known pickup at a known place.
 */

/** Hundredths of a degree, about 1.1 km. Small enough to ride across in three minutes. */
const CELL = 100;
const SOON_MINUTES = 10;
const REACH_M = 5_000;
const HOLD_MS = 120_000;
const CACHE_MS = 2_000;
const SENT = (cell: string) => `demand:sent:${cell}`;

export interface Hotspot extends Point {
  cell: string;
  /** READY and still without a rider. */
  waiting: number;
  /** Cooking, and due within ten minutes. */
  cooking: number;
  /** Free slots of riders already in this cell. */
  free_slots: number;
  /** Orders these riders cannot cover. Never negative. */
  short: number;
}

const cellOf = (p: Point) => `${Math.round(p.lat * CELL)}:${Math.round(p.lng * CELL)}`;

// Counts riders already sent to a cell and adds this one if there is still a gap. One script, so two
// riders asking together cannot both take the last place.
const CLAIM = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[2])
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then return 1 end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[4]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[3], ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1`;

export function createDemand({ db, redis }: Ctx, locations: Locations) {
  let cached: { until: number; result: Promise<Hotspot[]> } | undefined;

  async function read(): Promise<Hotspot[]> {
    const [{ rows }, riders] = await Promise.all([
      db.query<Point & { cell: string; waiting: number; cooking: number }>(
        `SELECT round(pickup_lat * ${CELL}) || ':' || round(pickup_lng * ${CELL}) AS cell,
                avg(pickup_lat)::float8 AS lat, avg(pickup_lng)::float8 AS lng,
                count(*) FILTER (WHERE status = 'READY') AS waiting,
                count(*) FILTER (WHERE status = 'ACCEPTED') AS cooking
         FROM orders
         WHERE status NOT IN ('DELIVERED', 'CANCELLED') -- the predicate of orders_live, so only live orders are read
           AND status IN ('READY', 'ACCEPTED') AND rider_id IS NULL
           AND (status = 'READY'
                OR accepted_at + prep_minutes * interval '1 minute' < now() + interval '${SOON_MINUTES} minutes')
         GROUP BY 1`,
      ),
      locations.onlinePositions(),
    ]);
    if (!rows.length) return [];
    const { rows: slots } = await db.query<{ id: string; free: number }>(
      'SELECT id, capacity - active - reserved AS free FROM riders WHERE id = ANY($1::text[])',
      [riders.map((r) => r.id)],
    );
    const free = new Map(slots.map((s) => [s.id, s.free]));
    const supply = new Map<string, number>();
    for (const r of riders) supply.set(cellOf(r), (supply.get(cellOf(r)) ?? 0) + (free.get(r.id) ?? 0));
    return rows
      .map((r) => {
        const free_slots = supply.get(r.cell) ?? 0;
        return { ...r, free_slots, short: Math.max(0, r.waiting + r.cooking - free_slots) };
      })
      .sort((a, b) => b.short - a.short || b.waiting - a.waiting || a.cell.localeCompare(b.cell));
  }

  /** Shared for two seconds, so a thousand riders asking at once cost one query. */
  function hotspots(): Promise<Hotspot[]> {
    if (!cached || cached.until < Date.now()) {
      const result = read();
      cached = { until: Date.now() + CACHE_MS, result };
      result.catch(() => {
        cached = undefined;
      });
    }
    return cached.result;
  }

  /**
   * A better place for an idle rider to wait, or null when they should stay put. Sending everyone to the same
   * busy street only moves the shortage, so each place takes as many riders as it is short of, for two minutes.
   */
  async function suggest(riderId: string) {
    const [at, { rows }] = await Promise.all([
      locations.position(riderId),
      db.query<{ busy: boolean }>('SELECT active + reserved > 0 AS busy FROM riders WHERE id = $1', [
        riderId,
      ]),
    ]);
    if (!at || rows[0]?.busy !== false) return null;
    const here = cellOf(at);
    const options = (await hotspots())
      .filter((h) => h.short > 0)
      .map((h) => ({ ...h, distance_m: Math.round(distanceM(at, h)) }))
      .filter((h) => h.distance_m <= REACH_M)
      // Two more waiting orders are worth about a kilometre of riding.
      .sort((a, b) => b.short - b.distance_m / 500 - (a.short - a.distance_m / 500));
    for (const h of options) {
      if (h.cell === here) return null;
      const now = Date.now();
      const mine = await redis.eval(CLAIM, 1, SENT(h.cell), riderId, now - HOLD_MS, now, h.short, HOLD_MS);
      if (mine === 1) return h;
    }
    return null;
  }

  return { hotspots, suggest };
}

export type Demand = ReturnType<typeof createDemand>;
