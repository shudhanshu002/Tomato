/** What people call each step, shared by both screens. */
export const STEP = {
  PLACED: 'Order placed',
  PAID: 'Payment received',
  ACCEPTED: 'Accepted by the restaurant',
  READY: 'Food ready',
  ASSIGNED: 'Rider assigned',
  UNASSIGNED: 'Looking for another rider',
  PICKED_UP: 'Picked up',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
  REFUND_DUE: 'Refund started',
};

export const WHY = {
  PAYMENT_PENDING: 'Payment not confirmed',
  RESTAURANT_SLOW_TO_ACCEPT: 'Restaurant slow to accept',
  KITCHEN_DELAY: 'Kitchen over its time',
  NO_RIDER_AVAILABLE: 'No rider free nearby',
  OFFERS_UNANSWERED: 'Riders not answering',
  RIDER_SLOW_TO_PICKUP: 'Rider slow to reach the kitchen',
  RIDER_OFFLINE: 'Lost contact with the rider',
  SLOW_TRIP: 'Slow ride',
  ON_TIME: 'On time',
};

export const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
