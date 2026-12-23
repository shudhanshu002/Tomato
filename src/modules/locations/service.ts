import type { Ctx } from '../../platform/context.ts';
import { REFRESH_RIDER, riderChannel } from '../../platform/events.ts';
import type { Point } from '../../platform/schemas.ts';

const GEO = 'riders:geo';
const SEEN = 'riders:seen';
const profile = (id: string) => `rider:${id}:last`;

/**
 * One round trip per ping. Redis runs this on its own, so two pings from one rider cannot interleave.
 * A delayed ping can refresh an active shift, but cannot restart one that has ended.
 */
const PING = `
local id, lat, lng, now, recorded = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local last = redis.call('HMGET', KEYS[3], 'lat', 'lng', 'at', 'recorded', 'speed')
if last[4] and (recorded < tonumber(last[4]) or (ARGV[9] == '1' and recorded == tonumber(last[4]))) then
  local seen = redis.call('ZSCORE', KEYS[2], id)
  if seen and tonumber(seen) > now - tonumber(ARGV[8]) then
    redis.call('ZADD', KEYS[2], 'GT', now, id)
  end
  return 0
end
local speed = tonumber(last[5] or '0')
if last[3] then
  local dt = (now - tonumber(last[3])) / 1000
  if dt * 1000 >= tonumber(ARGV[8]) then
    speed = 0
  elseif dt >= 1 then
    local dy = (lat - tonumber(last[1])) * 111320
    local dx = (lng - tonumber(last[2])) * 111320 * math.cos(math.rad(lat))
    local v = math.min(math.sqrt(dx * dx + dy * dy) / dt, 25)
    speed = speed == 0 and v or speed * 0.7 + v * 0.3
  end
end
redis.call('GEOADD', KEYS[1], lng, lat, id)
redis.call('ZADD', KEYS[2], 'GT', now, id)
redis.call('HSET', KEYS[3], 'lat', ARGV[2], 'lng', ARGV[3], 'at', now, 'recorded', recorded, 'speed', speed, 'heading', ARGV[6])
redis.call('EXPIRE', KEYS[3], 86400)
redis.call('PUBLISH', ARGV[7], cjson.encode({lat = lat, lng = lng, at = now, speed = speed, heading = tonumber(ARGV[6])}))
return 1`;

// Read proximity and last-seen scores together so a shift cannot end between
// the two reads. Return the score to recheck freshness after network delay.
const NEAREST = `
local hits = redis.call('GEOSEARCH', KEYS[1], 'FROMLONLAT', ARGV[1], ARGV[2],
  'BYRADIUS', ARGV[3], 'm', 'ASC', 'COUNT', ARGV[4], 'WITHDIST')
for _, hit in ipairs(hits) do
  hit[3] = redis.call('ZSCORE', KEYS[2], hit[1]) or '0'
end
return hits`;

const POSITION = `
local seen = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not seen or tonumber(seen) <= tonumber(ARGV[2]) then return nil end
return redis.call('HMGET', KEYS[2], 'lat', 'lng', 'at', 'speed', 'heading')`;

const SWEEP = `
local silent = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 500)
if #silent > 0 then
  redis.call('ZREM', KEYS[1], unpack(silent))
  redis.call('ZREM', KEYS[2], unpack(silent))
  for _, id in ipairs(silent) do redis.call('PUBLISH', ARGV[2] .. id, ARGV[3]) end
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
      config.OFFLINE_AFTER_MS,
      p.recorded_at ? '1' : '0',
    );
  }

  /** Closest first. Silent riders are dropped here, so nobody is offered an order in the gap before a sweep. */
  async function nearest(from: Point, radiusM: number, limit = 200) {
    if (limit <= 0) return [];
    let count = limit;
    for (;;) {
      const hits = (await redis.eval(NEAREST, 2, GEO, SEEN, from.lng, from.lat, radiusM, count)) as [
        string,
        string,
        string,
      ][];
      const oldest = cutoff();
      const live = hits
        .filter(([, , seen]) => Number(seen) > oldest)
        .map(([id, distance]) => ({ id, distance: Number(distance) }));
      if (hits.length < count || live.length >= limit) return live.slice(0, limit);
      // COUNT applies before the silence check. Look farther only when stale hits filled the page.
      count *= 2;
    }
  }

  async function position(riderId: string): Promise<RiderPosition | null> {
    const h = (await redis.eval(POSITION, 2, SEEN, profile(riderId), riderId, cutoff())) as string[] | null;
    if (!h?.[2]) return null;
    const [lat, lng, at, speed, heading] = h;
    return {
      lat: Number(lat),
      lng: Number(lng),
      at: Number(at),
      speed: Number(speed),
      heading: heading ? Number(heading) : null,
    };
  }

  /** End of shift. Takes effect now instead of after a minute of silence. */
  const leave = (riderId: string) =>
    redis.multi().zrem(GEO, riderId).zrem(SEEN, riderId).publish(riderChannel(riderId), REFRESH_RIDER).exec();

  const online = () => redis.zrangebyscore(SEEN, `(${cutoff()}`, '+inf');

  const sweep = async () =>
    (await redis.eval(SWEEP, 2, GEO, SEEN, cutoff(), riderChannel(''), REFRESH_RIDER)) as string[];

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
