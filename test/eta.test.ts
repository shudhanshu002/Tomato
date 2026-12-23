import { expect, test } from 'vitest';
import type { Order } from '../src/modules/orders/service.ts';
import { estimate, rideSeconds } from '../src/modules/tracking/eta.ts';

// An arc of exactly 1 km at the equator gives 1,350 road metres at the configured detour factor.
const km = 180 / (Math.PI * 6371);
const origin = { lat: 0, lng: 0 };
const door = { lat: km, lng: 0 };
const now = Date.UTC(2026, 0, 1, 12);
const base: Order = {
  id: 'order',
  restaurant_id: 'kitchen',
  customer_id: 'customer',
  rider_id: null,
  status: 'PLACED',
  payment_status: 'PENDING',
  total_paise: 3000,
  notes: null,
  pickup_lat: 0,
  pickup_lng: 0,
  dropoff_lat: km,
  dropoff_lng: 0,
  prep_minutes: 15,
  created_at: new Date(now),
  paid_at: null,
  promised_at: null,
  accepted_at: null,
  ready_at: null,
  assigned_at: null,
  picked_up_at: null,
  delivered_at: null,
  cancelled_at: null,
};
const picked: Order = { ...base, status: 'PICKED_UP', rider_id: 'rider', picked_up_at: new Date(now) };

test.each([
  [0, 270],
  [1, 486],
  [5, 270],
  [25, 162],
])('speed %i m/s yields %i seconds per km', (speed, seconds) => {
  expect(rideSeconds(origin, door, speed)).toBeCloseTo(seconds, 4);
});
test('kitchen time decreases after acceptance and stays positive for an overdue meal', () => {
  expect(estimate(base, null, [], now)).toBe(120 + 900 + 60 + 120 + 270);
  const accepted: Order = { ...base, status: 'ACCEPTED', accepted_at: new Date(now) };
  expect(estimate(accepted, null, [], now + 300000)).toBe(600 + 60 + 120 + 270);
  expect(estimate(accepted, null, [], now + 1800000)).toBe(60 + 60 + 120 + 270);
  expect(estimate({ ...base, status: 'READY' }, null)).toBe(60 + 120 + 270);
});
test('the assigned rider must get to the kitchen before handover and delivery', () => {
  const o: Order = { ...base, status: 'READY', rider_id: 'rider' };
  expect(estimate(o, { lat: -km, lng: 0, speed: 5 })).toBe(270 + 120 + 270);
  expect(estimate(o, { ...origin, speed: 5 })).toBe(120 + 270);
});
test('only closer stops add a detour and a one-minute handoff after pickup', () => {
  const rider = { ...origin, speed: 5 };
  expect(estimate(picked, rider, [{ lat: 2 * km, lng: 0 }])).toBe(270);
  expect(estimate(picked, rider, [{ lat: -km / 2, lng: 0 }])).toBe(135 + 60 + 405);
  expect(estimate(picked, { ...door, speed: 5 })).toBe(0);
});
test('without GPS after pickup the fallback counts down but never claims delivery', () => {
  expect(estimate(picked, null, [], now + 30000)).toBe(240);
  expect(estimate(picked, null, [], now + 600000)).toBe(60);
});
test.each(['CANCELLED', 'DELIVERED'] as const)('%s has no remaining ETA', (status) => {
  expect(estimate({ ...picked, status }, { ...origin, speed: 5 })).toBeNull();
});
