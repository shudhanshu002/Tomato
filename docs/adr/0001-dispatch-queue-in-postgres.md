# 1. The dispatch queue is a PostgreSQL table

**Decision.** Orders that need a rider are rows in `dispatch_jobs`, claimed with `FOR UPDATE SKIP LOCKED`.

**Why.** Making an order READY and queueing it must both happen or neither. In one database that is one transaction. With
a queue in Redis, a crash between the two writes strands cooked food until someone notices, unless we also build an
outbox, which is this same table with an extra hop.

**Cost.** Workers poll four times a second when idle. A signal inside the process wakes them at once, so polling only
matters when API and worker run apart. At 50,000 orders a day this is far from any limit. At a hundred times that, revisit.
