import { distanceM } from '../../platform/geo.ts';
import type { Point } from '../../platform/schemas.ts';
import { dropoff, type Order, pickup } from '../orders/service.ts';

/*
 * Starting values, picked for city traffic. Replace them with medians from real trips as soon as there are any.
 */
const STREETS = 1.35; // roads are longer than a straight line
const DEFAULT_SPEED = 5; // m/s, 18 km/h
const SLOWEST = 10 / 3.6;
const FASTEST = 30 / 3.6;
const ACCEPT_S = 120;
const FIND_RIDER_S = 60;
const HANDOVER_S = 120;
const DROP_S = 60;

export interface RiderNow extends Point {
  speed: number;
}

export function rideSeconds(from: Point, to: Point, speed = DEFAULT_SPEED): number {
  // A rider at a red light, or waiting for food, says nothing about how fast they ride.
  const v = speed < 1 ? DEFAULT_SPEED : Math.min(Math.max(speed, SLOWEST), FASTEST);
  return (distanceM(from, to) * STREETS) / v;
}

function kitchenSeconds(o: Order, now: number): number {
  const prep = o.prep_minutes * 60;
  if (o.status === 'PLACED') return ACCEPT_S + prep;
  if (o.status !== 'ACCEPTED') return 0;
  const left = prep - (now - (o.accepted_at?.getTime() ?? now)) / 1000;
  // Past its time but not ready: say "a minute or so", never zero or less.
  return Math.max(60, left);
}

/** Seconds until the food is at the door, or null once the order is finished. */
export function estimate(
  o: Order,
  rider: RiderNow | null,
  otherDrops: Point[] = [],
  now = Date.now(),
): number | null {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return null;
  const door = dropoff(o);
  const lastLeg = rideSeconds(pickup(o), door);

  if (o.status === 'PICKED_UP') {
    if (!rider) {
      const riding = (now - (o.picked_up_at?.getTime() ?? now)) / 1000;
      return Math.round(Math.max(60, lastLeg - riding));
    }
    // Someone else's food in the same bag is dropped first if their door is closer.
    const mine = distanceM(rider, door);
    const first = otherDrops.filter((p) => distanceM(rider, p) < mine);
    first.sort((a, b) => distanceM(rider, a) - distanceM(rider, b));
    let at: Point = rider;
    let seconds = 0;
    for (const stop of first) {
      seconds += rideSeconds(at, stop, rider.speed) + DROP_S;
      at = stop;
    }
    return Math.round(seconds + rideSeconds(at, door, rider.speed));
  }

  if (o.rider_id) {
    const toKitchen = rider ? rideSeconds(rider, pickup(o), rider.speed) : 300;
    return Math.round(Math.max(toKitchen, kitchenSeconds(o, now)) + HANDOVER_S + lastLeg);
  }
  return Math.round(kitchenSeconds(o, now) + FIND_RIDER_S + HANDOVER_S + lastLeg);
}
