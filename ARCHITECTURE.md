# Architecture

How Tomato works and why it is built this way. The [README](README.md) covers running it and the results.

## The whole trip in one picture

```mermaid
sequenceDiagram
  participant C as Customer
  participant K as Restaurant
  participant A as API
  participant P as PostgreSQL
  participant W as Dispatch worker
  participant R as Redis
  participant D as Rider
  C->>A: POST /api/orders (Idempotency-Key)
  A->>P: order PLACED
  Note over A,P: a signed webhook marks it paid
  K->>A: ACCEPTED, then READY
  A->>P: READY and a dispatch job, in one transaction
  D->>A: ping every 5 s
  A->>R: position and last seen
  W->>P: claim the job (SKIP LOCKED)
  W->>R: who is nearest?
  W->>P: reserve a slot and make the offer
  D->>A: accept within 30 s
  A->>P: offer ACCEPTED, order gets its rider
  R-->>C: status, position and ETA over SSE
```

One codebase and one image. `ROLE=all` runs everything in one process. `ROLE=api` and `ROLE=worker` split it, and any
number of either can run side by side, because nothing that matters is kept in a process.

## Who owns what

| Store      | Holds                                                              | If it is lost                                                  |
| ---------- | ------------------------------------------------------------------ | -------------------------------------------------------------- |
| PostgreSQL | Orders, payments, offers, rider capacity, the dispatch queue       | The service stops. This is the only source of truth            |
| Redis      | Rider positions, last seen times, live messages, rate limit counts | Riders reappear with their next ping. No order or slot is lost |

Redis suggests who is near. PostgreSQL decides who gets the order. A stale answer from Redis can cost a retry but never a
wrong assignment.

## How we prevent double assignment

There are two different mistakes to prevent, and the database refuses both even if the code above it is wrong.

**Two riders for one order.** Two partial unique indexes allow an order one open offer and one accepted offer:

```sql
CREATE UNIQUE INDEX one_open_offer_per_order     ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX one_accepted_offer_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
```

**Too many orders for one rider.** Each rider row counts `active` orders and `reserved` offers:

```sql
CHECK (active + reserved <= capacity)
```

The slot is reserved when the offer is made, not when it is accepted. Otherwise three orders could be offered to a rider
with one free slot, and two accepts would have to fail.

Around those rules:

1. Making an order READY writes its row in `dispatch_jobs` in the same transaction. There is no moment when food is ready
   and nobody is looking for a rider.
2. Workers claim jobs with `FOR UPDATE SKIP LOCKED`, so two workers never hold the same order.
3. The slot is taken by `UPDATE riders SET reserved = reserved + 1 WHERE id = ... AND active + reserved < capacity`. If two
   workers want a rider's last slot, one update matches no row and that worker tries again.
4. Locks are always taken in the same order: job, order, offer, then one rider. That is what avoids deadlocks.

`test/race.test.ts` runs 160 orders and 40 riders on two servers and stops one of them halfway.

## What happens when a rider accepts after the timeout

They get `409 OFFER_EXPIRED` and nothing changes. The accept is one conditional update:

```sql
UPDATE offers SET status = 'ACCEPTED'
WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()
```

- **The deadline is enforced here, not by the worker.** An accept at 30.1 seconds fails even if no worker has noticed the
  expiry yet.
- **`clock_timestamp()`, not `now()`.** In PostgreSQL `now()` is the time the transaction began. An accept that waited on a
  lock from second 29 to second 31 would look on time.
- **Expiry and accept cannot both win.** Both lock the order first, and the second one sees what the first one did.
- **The worker then frees the slot** and offers the order to the next rider. The job's `run_at` is the offer's deadline, so
  the timer is a row in the database and survives a restart.
- **Tapping twice is fine.** If the rider already has the order, a repeated accept returns 200 again.

## How location writes scale

A ping never touches PostgreSQL. It is one Redis script, in one round trip, that updates three small things and announces
the move:

| Key               | Type       | Used for                                 |
| ----------------- | ---------- | ---------------------------------------- |
| `riders:geo`      | GEO        | Nearest search with `GEOSEARCH`          |
| `riders:seen`     | Sorted set | Who has been silent for 60 seconds       |
| `rider:<id>:last` | Hash       | Speed, heading and last position for ETA |

- **Only the latest position is kept**, so memory follows the number of riders and not the number of pings.
- **A script, not three commands,** so two pings from one rider cannot interleave and a delayed one cannot move them back.
- **Offline is decided when reading.** The nearest search drops anyone silent for 60 seconds, so correctness does not wait
  for the cleanup that runs behind it.
- **The API servers hold no positions.** Adding servers adds capacity until one Redis is full.

For scale: 2,000 riders pinging every 5 seconds would be 400 writes a second. If one city ever outgrew one Redis, the next
step is a set of keys for each zone, searching the neighbouring zones at the edges.

## Live tracking

Server-sent events, because everything flows from us to the customer. Any API server can hold any customer's stream, since
moves and status changes travel through Redis Pub/Sub. Pub/Sub may drop a message, so a stream starts with a full snapshot
and checks PostgreSQL every 15 seconds for anything it missed. A slow phone skips old positions but never a status.

The ETA adds the steps that are left: cooking, the ride to the restaurant, handover, the ride to the door, and any closer
drop in the same bag. Distance is the straight line times 1.35. Speed is smoothed from the rider's own pings and kept
between 10 and 30 km/h.

## Payments

The signature covers the timestamp and the raw bytes, so the check happens before the JSON is trusted. Signatures are
compared in constant time and are refused after 5 minutes. Each event id is stored with a hash of its body, in the same
transaction that marks the order paid. The same event again returns 200 with `duplicate: true` and does nothing, because
payment providers retry until they get a 200. A restaurant cannot accept an unpaid order.

## AI support

The model never writes an answer. It sees only the question and picks one tool: tracking, delay reason, or neither. The
server runs that tool for an order the customer is allowed to see, and writes the sentence from the result. The worst a bad
model reply or a trick question can do is pick the wrong tool, and the status in the answer is still the real one. If the
provider is slow or down, simple rules pick the tool.

Delay reasons for ops are plain rules over the order's own timestamps: the step that ran furthest over its time is the
reason. That can be counted and argued with, which a generated explanation cannot.

## What we chose against

| Instead of                 | We used              | Because                                                           |
| -------------------------- | -------------------- | ----------------------------------------------------------------- |
| A Redis or Kafka queue     | A PostgreSQL table   | READY and "find a rider" commit together, with no outbox to build |
| Reserving a slot on accept | Reserving on offer   | Every open offer can be kept                                      |
| WebSocket                  | SSE                  | One direction only, plain HTTP, and reconnecting is simple        |
| Riders polling for offers  | A push stream        | 76% fewer requests in the same rush. Polling still works          |
| Microservices              | One image, two roles | One city's load fits, and the modules can be split later          |

The cost of the first choice is that workers in another process find new work by polling every 250 ms.

## What breaks first, and what comes next

50,000 orders a day is under one a second on average. In a local test 900 orders and 500 riders ran on top of 1.5 million
past orders with a first offer in 12 ms at p95.

1. **History.** Finished orders are never archived, about 2.4 GB a month. Partition `orders` by month first.
2. **ETA.** It does not know streets or traffic. Learn speeds by area and hour from finished trips, then use a road router.
3. **Refunds.** They are marked `REFUND_DUE` but not sent to the provider.
4. **Riders lost after pickup.** Ops is alerted, but a person has to sort it out.

Shorter notes on each decision are in [`docs/adr`](docs/adr).
