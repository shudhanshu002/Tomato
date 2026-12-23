import type { Ctx } from '../../platform/context.ts';
import { riderChannel } from '../../platform/events.ts';
import type { Point } from '../../platform/schemas.ts';

const GEO = 'riders:geo';
const SEEN = 'riders:seen';
const profile = (id: string) => `rider:${id}:last`;

/**
 * One round trip per ping. Redis runs this on its own, so two pings from one rider cannot interleave.
 * An out-of-order ping still proves the rider is alive, but does not move them backwards.
 */
const PING = `
local id, lat, lng, now, recorded = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
redis.call('ZADD', KEYS[2], now, id)
local last = redis.call('HMGET', KEYS[3], 'lat', 'lng', 'at', 'recorded', 'speed')
if last[4] and recorded < tonumber(last[4]) then return 0 end
local speed = tonumber(last[5] or '0')
if last[3] then
  local dt = (now - tonumber(last[3])) / 1000
  if dt >= 1 and dt <= 60 then
    local dy = (lat - tonumber(last[1])) * 111320
    local dx = (lng - tonumber(last[2])) * 111320 * math.cos(math.rad(lat))
    local v = math.min(math.sqrt(dx * dx + dy * dy) / dt, 25)
    speed = speed == 0 and v or speed * 0.7 + v * 0.3
  end
end
redis.call('GEOADD', KEYS[1], lng, lat, id)
redis.call('HSET', KEYS[3], 'lat', ARGV[2], 'lng', ARGV[3], 'at', now, 'recorded', recorded, 'speed', speed, 'heading', ARGV[6])
redis.call('EXPIRE', KEYS[3], 86400)
redis.call('PUBLISH', ARGV[7], cjson.encode({lat = lat, lng = lng, at = now, speed = speed, heading = tonumber(ARGV[6])}))
return 1`;

const SWEEP = `
local silent = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 500)
if #silent > 0 then
  redis.call('ZREM', KEYS[1], unpack(silent))
  redis.call('ZREM', KEYS[2], unpack(silent))
end
return silent`;

export interface RiderPosition extends Point {
  at: number;
  /** Metres per second, smoothed over recent pings. */
  speed: number;
  heading: number | null;
}

export interface Ping extends Point {
  heading?: number | undefined;
  recorded_at?: string | undefined;
}

export function createLocations({ redis, config }: Ctx) {
  const cutoff = () => Date.now() - config.OFFLINE_AFTER_MS;

  async function ping(riderId: string, p: Ping) {
    // Phone clocks drift, so only our own clock decides who is online.
    const now = Date.now();
    const recorded = p.recorded_at ? Math.min(Date.parse(p.recorded_at), now) : now;
    const heading = p.heading === undefined ? '' : String(p.heading);
    await redis.eval(
      PING,
      3,
      GEO,
      SEEN,
      profile(riderId),
      riderId,
      p.lat,
      p.lng,
      now,
      recorded,
      heading,
      riderChannel(riderId),
    );
  }

  /** Closest first. Silent riders are dropped here, so nobody is offered an order in the gap before a sweep. */
  async function nearest(from: Point, radiusM: number, limit = 200) {
    const hits = (await redis.geosearch(
      GEO,
      'FROMLONLAT',
      from.lng,
      from.lat,
      'BYRADIUS',
      radiusM,
      'm',
      'ASC',
      'COUNT',
      limit,
      'WITHDIST',
    )) as unknown as [string, string][];
    if (!hits.length) return [];
    const seen = await redis.zmscore(SEEN, ...hits.map(([id]) => id));
    const oldest = cutoff();
    return hits
      .filter((_, i) => Number(seen[i] ?? 0) > oldest)
      .map(([id, distance]) => ({ id, distance: Number(distance) }));
  }

  async function position(riderId: string): Promise<RiderPosition | null> {
    const h = await redis.hgetall(profile(riderId));
    if (!h.at) return null;
    return {
      lat: Number(h.lat),
      lng: Number(h.lng),
      at: Number(h.at),
      speed: Number(h.speed),
      heading: h.heading ? Number(h.heading) : null,
    };
  }

  /** End of shift. Takes effect now instead of after a minute of silence. */
  const leave = (riderId: string) => redis.multi().zrem(GEO, riderId).zrem(SEEN, riderId).exec();

  const online = () => redis.zrangebyscore(SEEN, `(${cutoff()}`, '+inf');

  const sweep = async () => (await redis.eval(SWEEP, 2, GEO, SEEN, cutoff())) as string[];

  async function onlinePositions(limit = 2000) {
    const ids = (await online()).slice(-limit);
    if (!ids.length) return [];
    const at = await redis.geopos(GEO, ...ids);
    return ids.flatMap((id, i) => {
      const p = at[i];
      return p ? [{ id, lng: Number(p[0]), lat: Number(p[1]) }] : [];
    });
  }

  return { ping, leave, nearest, position, online, sweep, onlinePositions };
}

export type Locations = ReturnType<typeof createLocations>;
