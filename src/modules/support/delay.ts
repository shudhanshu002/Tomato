import type { Order } from '../orders/service.ts';
import { dropoff, pickup } from '../orders/service.ts';
import { rideSeconds } from '../tracking/eta.ts';

export const DELAY_REASONS = [
  'PAYMENT_PENDING',
  'RESTAURANT_SLOW_TO_ACCEPT',
  'KITCHEN_DELAY',
  'NO_RIDER_AVAILABLE',
  'OFFERS_UNANSWERED',
  'RIDER_SLOW_TO_PICKUP',
  'RIDER_OFFLINE',
  'SLOW_TRIP',
  'UNDETERMINED',
  'ON_TIME',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export interface DelayFacts {
  /** Offers for this order that riders let expire or turned down. */
  missedOffers: number;
  offerOpen: boolean;
  riderOnline: boolean | null;
  etaSeconds: number | null;
}

export interface Delay {
  late: boolean;
  late_by_seconds: number;
  reason: DelayReason;
}

/**
 * Plain rules over the order's own timestamps, so ops can count reasons and argue with them.
 * The reason is the step that went furthest over its time. It can be set while the order is still
 * on time overall, which is why `late` is a separate answer.
 */
export function classifyDelay(o: Order, f: DelayFacts, now = Date.now()): Delay {
  const ms = (d: Date | null) => d?.getTime() ?? null;
  const finished = ms(o.delivered_at) ?? ms(o.cancelled_at);
  if (!o.paid_at) {
    return { late: false, late_by_seconds: 0, reason: finished ? 'ON_TIME' : 'PAYMENT_PENDING' };
  }

  const arrival = finished ?? now + (f.etaSeconds ?? 0) * 1000;
  const lateBy = Math.round((arrival - (ms(o.promised_at) ?? arrival)) / 1000);
  const late = o.status !== 'CANCELLED' && lateBy > 60;

  const over = (start: Date | null, end: Date | null, allowedS: number) =>
    start ? ((ms(end) ?? finished ?? now) - start.getTime()) / 1000 - allowedS : 0;

  const steps: [DelayReason, number][] = [
    ['RESTAURANT_SLOW_TO_ACCEPT', over(o.paid_at, o.accepted_at, 180)],
    ['KITCHEN_DELAY', over(o.accepted_at, o.ready_at, o.prep_minutes * 60)],
    [f.missedOffers > 0 ? 'OFFERS_UNANSWERED' : 'NO_RIDER_AVAILABLE', over(o.ready_at, o.assigned_at, 120)],
    [
      o.status === 'READY' && f.riderOnline === false ? 'RIDER_OFFLINE' : 'RIDER_SLOW_TO_PICKUP',
      over(o.assigned_at, o.picked_up_at, 600),
    ],
    [
      o.status === 'PICKED_UP' && f.riderOnline === false ? 'RIDER_OFFLINE' : 'SLOW_TRIP',
      over(o.picked_up_at, o.delivered_at, rideSeconds(pickup(o), dropoff(o)) * 1.3 + 180),
    ],
  ];
  const [worst, overBy] = steps.reduce((a, b) => (b[1] > a[1] ? b : a));

  let reason: DelayReason = overBy > 0 ? worst : late ? 'UNDETERMINED' : 'ON_TIME';
  // No need to wait two minutes to say it: nobody is even being asked.
  const searching = o.status === 'READY' && !o.rider_id && !f.offerOpen && over(o.ready_at, null, 10) > 0;
  if (overBy <= 0 && searching) reason = f.missedOffers > 0 ? 'OFFERS_UNANSWERED' : 'NO_RIDER_AVAILABLE';
  return { late, late_by_seconds: late ? lateBy : 0, reason };
}
