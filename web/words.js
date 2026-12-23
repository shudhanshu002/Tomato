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
  REFUND_DUE: 'Refund due',
};

export const WHY = {
  PAYMENT_PENDING: 'Payment not confirmed',
  RESTAURANT_SLOW_TO_ACCEPT: 'Restaurant slow to accept',
  KITCHEN_DELAY: 'Kitchen over its time',
  NO_RIDER_AVAILABLE: 'Wait for rider assignment',
  OFFERS_UNANSWERED: 'Offer expired or declined',
  RIDER_SLOW_TO_PICKUP: 'Pickup took longer than expected',
  RIDER_OFFLINE: 'Lost contact with the rider',
  SLOW_TRIP: 'Slow ride',
  UNDETERMINED: 'Cause unclear',
  ON_TIME: 'On time',
};

export const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
