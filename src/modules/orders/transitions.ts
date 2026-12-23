import type { Role } from '../identity/tokens.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/** From, to, and who may do it. Anything missing here is illegal. */
const ALLOWED: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  READY: {
    PICKED_UP: ['rider'],
    // Food is cooked and a rider may be on the way, so the customer can no longer back out alone.
    CANCELLED: ['restaurant', 'admin'],
  },
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {},
  CANCELLED: {},
};

export const rolesFor = (from: Status, to: Status): Role[] | undefined => ALLOWED[from][to];
export const nextStatuses = (from: Status) => Object.keys(ALLOWED[from]) as Status[];
export const isFinal = (status: Status) => nextStatuses(status).length === 0;
