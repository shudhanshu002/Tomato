import { expect, test } from 'vitest';
import type { Order } from '../src/modules/orders/service.ts';
import { classifyDelay, type DelayFacts } from '../src/modules/support/delay.ts';

const now = Date.UTC(2026, 0, 10, 12);
const ago = (seconds: number) => new Date(now - seconds * 1000);
const paid: Order = {
  id: 'order',
  customer_id: 'one',
  restaurant_id: 'two',
  rider_id: null,
  status: 'PLACED',
  payment_status: 'PAID',
  total_paise: 5000,
  notes: null,
  pickup_lat: 12,
  pickup_lng: 77,
  dropoff_lat: 12.01,
  dropoff_lng: 77,
  prep_minutes: 10,
  created_at: ago(1800),
  paid_at: ago(60),
  promised_at: ago(-1800),
  accepted_at: null,
  ready_at: null,
  assigned_at: null,
  picked_up_at: null,
  delivered_at: null,
  cancelled_at: null,
};
const ready: Order = {
  ...paid,
  status: 'READY',
  paid_at: ago(1000),
  accepted_at: ago(900),
  ready_at: ago(800),
};
const assigned: Order = { ...ready, rider_id: 'rider', assigned_at: ago(750) };
const facts: DelayFacts = { missedOffers: 0, offerOpen: false, riderOnline: true, etaSeconds: 600 };
test.each([
  ['PAYMENT_PENDING', { ...paid, paid_at: null, payment_status: 'PENDING' }, {}],
  ['ON_TIME', paid, {}],
  ['RESTAURANT_SLOW_TO_ACCEPT', { ...paid, paid_at: ago(181) }, {}],
  ['KITCHEN_DELAY', { ...paid, status: 'ACCEPTED', paid_at: ago(800), accepted_at: ago(700) }, {}],
  ['NO_RIDER_AVAILABLE', ready, {}],
  ['OFFERS_UNANSWERED', ready, { missedOffers: 1 }],
  ['RIDER_SLOW_TO_PICKUP', assigned, {}],
  ['RIDER_OFFLINE', assigned, { riderOnline: false }],
  ['RIDER_SLOW_TO_PICKUP', assigned, { riderOnline: null }],
  ['SLOW_TRIP', { ...assigned, status: 'PICKED_UP', picked_up_at: ago(700) }, {}],
] as const)('classifies %s independently of lateness', (reason, order, signals) => {
  expect(classifyDelay(order, { ...facts, ...signals }, now)).toEqual({
    reason,
    late: false,
    late_by_seconds: 0,
  });
});
test('keeps the one-minute grace period and avoids attributing an unexplained delay', () => {
  expect(classifyDelay(paid, { ...facts, etaSeconds: 1860 }, now).late).toBe(false);
  expect(classifyDelay(paid, { ...facts, etaSeconds: 1861 }, now)).toEqual({
    late: true,
    late_by_seconds: 61,
    reason: 'UNDETERMINED',
  });
});
