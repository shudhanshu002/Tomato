import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from 'prom-client';

export const registry = new Registry();
collectDefaultMetrics({ register: registry });

const registers = [registry];

export const metrics = {
  httpSeconds: new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Time to answer a request',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers,
  }),
  firstOfferSeconds: new Histogram({
    name: 'dispatch_ready_to_first_offer_seconds',
    help: 'From READY to the first offer',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120],
    registers,
  }),
  offers: new Counter({
    name: 'dispatch_offers_total',
    help: 'Offers by outcome',
    labelNames: ['outcome'],
    registers,
  }),
  waitingOrders: new Gauge({ name: 'dispatch_waiting_orders', help: 'READY without a rider', registers }),
  oldestWaitSeconds: new Gauge({
    name: 'dispatch_oldest_wait_seconds',
    help: 'Age of the longest-waiting READY order. Alert on this one first.',
    registers,
  }),
  ridersOnline: new Gauge({ name: 'riders_online', help: 'Riders heard from recently', registers }),
  unanswered: new Counter({
    name: 'orders_unanswered_total',
    help: 'Paid orders cancelled because the restaurant never replied. Each one is owed a refund.',
    registers,
  }),
  kitchenOverdue: new Gauge({
    name: 'orders_overdue_in_kitchen',
    help: 'Accepted orders still not ready 30 minutes past their cooking time. Someone should call.',
    registers,
  }),
  silentCarriers: new Gauge({
    name: 'riders_silent_with_food',
    help: 'Riders we cannot hear who have already picked food up. Someone should call them.',
    registers,
  }),
  offerStreams: new Gauge({ name: 'rider_offer_streams', help: 'Riders connected for offers', registers }),
  openStreams: new Gauge({ name: 'tracking_open_streams', help: 'Customers watching right now', registers }),
};
