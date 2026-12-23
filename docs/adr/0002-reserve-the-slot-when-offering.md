# 2. An offer reserves the rider's slot

**Decision.** `riders.reserved` goes up when an offer is made, not when it is accepted.

**Why.** Otherwise five orders can all be offered to a rider with one free slot, and four of the accepts must fail in the
rider's face. Reserving first makes every open offer one that can be kept, and lets a plain CHECK constraint guard the limit.

**Cost.** A rider who ignores an offer blocks a slot for up to 30 seconds. Declining frees it straight away.
