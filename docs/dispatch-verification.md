# Dispatch verification

## Reproducing the races

Use disposable PostgreSQL and Redis stores. The harness resets the test schema and flushes the configured Redis database.
Set `TEST_DATABASE_URL` and `TEST_REDIS_URL` if the local test stores differ from [the defaults](../test/harness.ts).

```sh
npm test -- test/dispatch.test.ts test/dispatch-locks.test.ts test/race.test.ts --reporter=verbose
```

The [two-server test](../test/race.test.ts) ran ten times consecutively on PostgreSQL 16 and Redis 7.
Each run created 160 orders and 40 moving riders with two slots each. One server stopped during each run.
The test uses a 1.2-second offer lifetime so ignored offers expire repeatedly during the run.

- All 1,600 orders reached DELIVERED, with one ASSIGNED event each.
- Each audit counted pending offers and active orders in one database snapshot. Those counts matched the rider
  counters and stayed within capacity. All active and reserved counters finished at zero.
- Riders submitted duplicate accepts while another rider tried to take the same offer. The unrelated rider received 404.

## Lock contention and recovery

The [lock tests](../test/dispatch-locks.test.ts) and the [accept versus cancel test](../test/dispatch.test.ts)
also passed ten consecutive runs. The lock tests wait for PostgreSQL to report an actual blocked request.

| Scenario                                                      | Observed result                                                            |
| ------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Two workers try to reserve the same last slot                 | One reservation commits. The losing worker retries with a different rider. |
| Acceptance waits on the order lock past expiry                | The late request receives 409. The next rider can accept.                  |
| Worker killed mid-transaction while waiting on the rider lock | The database releases its job claim. The surviving worker makes one offer. |
| 25 simultaneous accept and cancel pairs per run               | Across 250 pairs, every cancellation completed and returned the slot.      |

A separate wall-clock run used the default 30-second lifetime. The second offer was created 93 ms after the first
expired. The original rider received `409 OFFER_EXPIRED` and the replacement received 200.

To check whether the test detects a broken reservation, a temporary test transform removed the capacity predicate
from the reservation update in memory. The last-slot test failed because PostgreSQL's `rider_never_over_capacity`
constraint rejected the second reservation. The normal application and database guards remained in place.

## Finding the nearest rider

Search now continues when all 200 nearby candidates are full. A regression test puts the only free rider in
position 201. Separate tests verify that a compatible batch wins a distance tie and that a rider 100 m away wins
over a compatible rider 300 m away. The default search expands through 3, 6 and 10 km. A rider 11 km away stays
outside the search. A rider who goes silent after pickup retains the order for operations to investigate.

## Local HTTP simulation

The public API received 300 orders from the simulator over 119.59 seconds. The run used 100 moving riders,
two slots each, the normal 30-second offer lifetime and a 10% chance that a rider ignores an offer.
Travel ran at 100 times real speed to exercise rapid slot reuse. The simulator default is 10 times real speed,
so this run cannot establish production delivery times or a speedup over the previous README benchmark.

```sh
npm run simulate -- --orders 300 --riders 100 --minutes 2 --speed 100
```

Set `DATABASE_URL` to the simulator's dedicated database for its final SQL audit. The API must use the same
database and have the evaluation hook enabled.

| Measurement                                                    | Result                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------- |
| First offer created after READY, measured in PostgreSQL        | Median 18 ms, p95 51 ms, maximum 259 ms                    |
| First offer seen by a polling rider, measured by the simulator | Median 480 ms, p95 859 ms                                  |
| Deliveries                                                     | 251 at the two-minute mark, all 300 after 163 seconds      |
| Offers                                                         | 40 expired, 300 accepted, including two compatible batches |
| Assignment history                                             | 300 ASSIGNED events, zero orders assigned twice            |
| Peak rider load                                                | Two orders with a capacity of two                          |
| Final active and reserved slots                                | Zero each                                                  |

To check first-offer latency in a fresh simulation database, run the following query.

```sql
WITH waits AS (
  SELECT o.id, extract(epoch FROM min(f.created_at) - o.ready_at) * 1000 AS ms
  FROM orders o LEFT JOIN offers f ON f.order_id = o.id
  WHERE o.ready_at IS NOT NULL
  GROUP BY o.id
)
SELECT count(*) AS ready, count(ms) AS offered,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS median_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95_ms,
       max(ms) AS max_ms
FROM waits;
```

## Reusing capacity during a surge

Use disposable test stores as described above.

```sh
npm test -- test/dispatch.test.ts test/saturation.test.ts test/rate-limit.test.ts --reporter=verbose
```

The [saturation test](../test/saturation.test.ts) starts with 100 riders holding two orders each and
100 more orders waiting for a rider. It seeds the database with the queue state, starts the real worker
and submits ten deliveries through the status API. The test polls the offer service and accepts the
next offer for each of those riders through the API. PostgreSQL measures the time from each rider's
delivery to the next assignment on that same rider.

An accepted order can still have a queue entry scheduled for cleanup at its original offer deadline.
Previously, these entries consumed the five jobs woken by a delivery. The waiting meals stayed asleep
until their three-second retry. The worker now wakes only unassigned READY orders without pending
offers. It also wakes waiting orders when surge starts or a rider declines or lets an offer expire.
The 30-second acceptance window and capacity checks are unchanged.

| Local run                         | Median release to acceptance | p95 release to acceptance |
| --------------------------------- | ---------------------------: | ------------------------: |
| Before the fix                    |                     3,155 ms |                  3,206 ms |
| First run after the fix           |                       112 ms |                    225 ms |
| Range across five additional runs |                   144–226 ms |                201–329 ms |

Each run measured ten releases, so the nearest-rank p95 is the slowest observation in that run.
All 50 follow-up assignments finished within 329 ms. This test deliberately polls for offers quickly.
It isolates the time to reuse newly freed capacity. It excludes the time an order spends waiting for
a slot to become available.

The [batching tests](../test/dispatch.test.ts) complete both deliveries and check that both slots return.
They cover distance ties, a closer competitor, incompatible destinations, different restaurants,
pickup already completed and the disabled feature. The surge tests check the five-order threshold,
full-radius search, oldest-first scheduling, pending offers and the feature flag.

The [rate limit tests](../test/rate-limit.test.ts) send 150 simultaneous pings from one rider.
Exactly 100 succeed. With 120 requests split between two API instances, the shared quota still allows
100. Tests also verify user isolation, reset after Redis expiry, ending a shift after a burst, login,
registration, support, the general API limit and the disabled feature.

### Full workload after the queue change

The default simulation submitted 300 orders to 100 riders over 120 seconds with 10× simulated
travel and a 10% probability of leaving an offer unanswered. At 120 seconds, 295 orders were READY
or further along, 256 had assignments and 58 had arrived. Seven accepted offers were compatible
batches. The last assignment happened 228.96 seconds after the first order.

| READY to acceptance | Earlier default run | New default run |
| ------------------- | ------------------: | --------------: |
| Median              |              659 ms |          702 ms |
| p95                 |             31.20 s |         41.97 s |
| Expired offers      |                  33 |              38 |

The longer overall waits remain a limitation. Routes and ignored offers vary between runs.
The new run averaged 199.95 occupied slots out of 200 across the 74.56 seconds between the first
and last periods at full capacity. This estimate counts accepted offers from creation through
delivery, and expired offers from creation through their deadline. Thirty orders had one expiry
and four had two. New work can only use a slot once it opens.

The simulator timed out at 423 seconds with 298 deliveries. Two riders still had food in transit.
Both trips resumed separately from their last recorded coordinates at the same simulated speed,
using the location and order status APIs. The last delivery finished at 450.71 seconds including
the interruption. The final audit verified all 300 assignments, zero duplicates, a peak of two
orders per rider, zero capacity violations and zero slots left in use.

For longer routes, the simulator accepts `--drain-seconds` to control the delivery timeout after
the last READY response. The default remains 300 seconds. A separate 20-order run with 10 riders
and a 90-second delivery window completed all deliveries and passed the audit.

## Running with a CPU limit

The [Compose overlay](../compose.constrained.yaml) runs the API and queue worker together with
0.1 CPU and 512 MiB. A [local HAProxy gateway](../haproxy.cfg) has its own 0.1 CPU and 64 MiB.
PostgreSQL, Redis and the test client run separately. This setup exercises connection reuse
locally. It makes no assumptions about the public hosting provider's proxy.

The gateway reuses up to 32 upstream API connections. SSE uses a separate backend so an open
tracking stream never takes a polling slot. Only the gateway publishes a port. It overwrites
X-Forwarded-For before the API trusts one proxy hop.

In a POSIX shell with Docker Compose, use a fresh project and keep the same environment until teardown.
The local evaluator creates accounts and sends mock payments. The cleanup command removes this
benchmark project's database volume.

```sh
export JWT_SECRET="$(openssl rand -hex 32)"
export ADMIN_PASSWORD="$(openssl rand -hex 24)"
export TOMATO_PORT=28087
bench() { docker compose -p tomato-cpu -f compose.yaml -f compose.constrained.yaml "$@"; }
bench up --build -d --wait
docker run --rm --network tomato-cpu_default tomato-cpu-app node scripts/verify.ts http://gateway:8080
docker run --rm --network tomato-cpu_default \
  -e DATABASE_URL=postgres://tomato:tomato@postgres:5432/tomato \
  tomato-cpu-app node scripts/simulate.ts --url http://gateway:8080 \
  --orders 300 --riders 100 --minutes 2 --drain-seconds 480
bench down -v
```

Use `http://app:3000` from the test container to measure direct connections. Record the first
verification after startup separately from a repeat on the same service. Run the simulator on a
fresh stack for an independent load measurement. The 480 seconds allow trips to finish after
the last READY. The two-minute results always use the database clock starting at the first order.

### What changed

- The API reuses its signing key and keeps at most 4,096 verified rider identities for up to
  60 seconds or token expiry, whichever comes first. Each request still checks ownership and quota.
- Concurrent offer polls share a database read. Responses are grouped by rider and discarded
  immediately. Redis pipelines concurrent commands and the HTTP server builds its security policy once.
- One worker polls frequently while idle. Each local notification wakes a single sleeper.
  During a surge with no free riders, workers continue to expire offers and clean up jobs.
  A released slot resumes matching immediately. Housekeeping also checks for newly online riders.
- Acceptance transfers the reserved slot, records the assignment and updates the order in one
  database statement inside the existing transaction. The order lock and expiry check still apply.

### Earlier results with the CPU limit

The initial direct run on the previous release passed 51 of 52 HTTP checks. Its 500-ping
burst measured 6,437 ms at p95. On the revised image the same check measured 3,432 ms
directly and 2,195 ms on the first verification through the capped gateway. Both missed
the 1,500 ms target. The second verification through the gateway passed all 52 checks
with 1,001 ms p95 and a 456 ms checkout-to-offer time. With 40 open SSE streams that
had each received a snapshot, a separate offer poll returned in 12 ms.

Both load runs submitted 300 orders in two minutes with 100 moving riders, capacity two,
10× travel and a 10% probability of ignoring an offer. The first run tested the worker
and polling changes directly. The second also used the combined acceptance write and
the separate gateway. Routes, ignored offers and host load varied. These are individual
observations, not an isolated estimate of the benefit from any one change.

| Database measurement                                 |    Direct |    Pooled |
| ---------------------------------------------------- | --------: | --------: |
| Placed / ready at 120 s                              | 300 / 293 | 300 / 292 |
| Assigned / delivered at 120 s                        |  234 / 41 |  233 / 44 |
| READY to first offer, median                         |  22.336 s |   2.384 s |
| READY to assignment, median                          |  24.356 s |   6.299 s |
| READY to assignment, p95                             |  61.387 s |  48.954 s |
| Assigned within 5 s                                  |        15 |       108 |
| Expired offers                                       |        24 |        40 |
| Last assignment                                      |  211.83 s |  197.18 s |
| Last delivery                                        |  517.45 s |  443.02 s |
| Delivered by the end                                 |       300 |       300 |
| Peak load per rider                                  |         2 |         2 |
| Invalid histories / duplicates / capacity violations | 0 / 0 / 0 | 0 / 0 / 0 |
| Slots still occupied at the end                      |         0 |         0 |

Assignment delays remain significant. All 200 slots were occupied for a combined
43.29 seconds in the pooled run, counting accepted offers from creation until delivery
and expired reservations until their deadline. Even the 264 orders without an expiry
had a p95 assignment time of 45.661 seconds. Reusing connections cannot remove that queue.

### First run and saturation results

On [5bfb682](https://github.com/shudhanshu002/Tomato/commit/5bfb682), the first verification
after a fresh Compose startup passed all 52 checks through the gateway. The API began
listening 14.8 s after container start. The 896 ms figure below measures the first burst
of 500 pings after readiness, excluding startup. The test used no warm-up run. A separate
fresh stack bypassing the gateway passed 51 of 52 checks with 3,600 ms ping p95. The
1,500 ms threshold and the original simulator were unchanged.

The server caches the exact rider JWT it just signed, with the same expiry and size
bounds as a verified incoming token. A cache miss still requires verification. Request IDs
use Node's UUID generator. Dispatch reads each job and locks the matching order in one
database call. Redis returns distance and freshness together. Outside surges, the worker
starts with 16 nearby riders and expands if it cannot choose an untried rider or a distance
tie crosses the page boundary. During surges the initial search still covers 200 riders.

The workload used a separate fresh stack, 100 riders, two slots each, 300 orders over 120 s,
10× travel speed and a 10% probability of ignoring each offer. Both runs used the same
resource limits from the overlay. The comparison describes two observations. Random routes,
ignored offers and machine load vary.

| Measurement                                          | Earlier pooled run | Revised pooled run |
| ---------------------------------------------------- | -----------------: | -----------------: |
| First burst p95                                      |           2,195 ms |             896 ms |
| Placed / ready at 120 s                              |          300 / 292 |          300 / 297 |
| Assigned / delivered at 120 s                        |           233 / 44 |           259 / 65 |
| READY to first offer, median                         |            2.384 s |            0.299 s |
| READY to assignment, median                          |            6.299 s |            1.293 s |
| READY to assignment, p95                             |           48.954 s |           34.907 s |
| Assignment p95 for orders without an expiry          |           45.661 s |           22.271 s |
| Assigned within 5 s                                  |                108 |                229 |
| Expired offers                                       |                 40 |                 32 |
| Last assignment                                      |           197.18 s |           191.76 s |
| Last delivery                                        |           443.02 s |           383.04 s |
| Delivered by the end                                 |                300 |                300 |
| Peak load per rider                                  |                  2 |                  2 |
| Invalid histories / duplicates / capacity violations |          0 / 0 / 0 |          0 / 0 / 0 |
| Outstanding slots at the end                         |                  0 |                  0 |

The revised fleet first filled all slots at 93.96 s and spent a combined 56.42 s at capacity,
using the reservation intervals described above. The longest assignment took 73.32 s.
The system still queues when every slot is occupied. Expired offers also add a 30-second
wait before reassignment. The database audit uses the first order as time zero. A client
snapshot counted 258 confirmed assignments at its own cutoff, one fewer than the database.

## Direct API on a small CPU

[compose.direct.yaml](../compose.direct.yaml) runs only the API with its background worker,
PostgreSQL and Redis. No gateway is created. The API listens on port 3000 and trusts zero
forwarded hops. The API and worker share 0.1 CPU and 512 MiB. The database, Redis and client
are separate containers on the same computer. Redis has a 25 MB limit with no eviction.

The Docker target named `direct` uses a pinned Bun 1.5.0 image. It copies the application
and locked npm dependencies from the Node build. Both runtimes use the same Fastify routes,
authentication, queue, migrations and SQL constraints. The default Docker image, development
commands and benchmark clients still use Node. GitHub Actions smoke-tests both images.

The direct profile allows 2,500 ms for Redis commands to return on a throttled event loop.
The default remains 1,000 ms and disconnected clients still fail immediately. The verification
threshold for 500 location requests remains 1,500 ms at p95. The 30-second offer deadline,
60-second silence window and 100-request ping quota are unchanged.

### Reproduction

Use a new Compose project for each run. The following POSIX shell commands keep the benchmark
isolated from an existing development database. The last command removes only the test
project and its volume. Run once for verification, then repeat on a fresh stack with the
simulator command in place of verification.

```sh
export JWT_SECRET="$(openssl rand -hex 32)"
export ADMIN_PASSWORD="$(openssl rand -hex 24)"
export TOMATO_PORT=28093
bench() { docker compose -p tomato-direct-test -f compose.yaml -f compose.direct.yaml "$@"; }
docker build -t tomato-client .
bench up -d --build --wait
docker run --rm --network tomato-direct-test_default tomato-client node scripts/verify.ts http://app:3000
bench down -v
```

For a fresh simulation replace the verification command with this command.

```sh
docker run --rm --network tomato-direct-test_default \
  -e DATABASE_URL=postgres://tomato:tomato@postgres:5432/tomato \
  tomato-client node scripts/simulate.ts --url http://app:3000 \
  --orders 300 --riders 100 --minutes 2 --drain-seconds 480
```

The extra 480 seconds let trips finish after the last READY response. The simulator measures
the first two minutes independently from the first order in PostgreSQL. It uses two slots per
rider, 10× travel speed and a 10% probability of ignoring each offer. An expired offer still
consumes its slot until the worker releases it.

### Dispatch changes

The worker reserves a rider slot, inserts the offer and reschedules the job in one PostgreSQL
statement. If another worker takes the last slot, the conditional update returns no row,
so the insert and reschedule do nothing. The losing worker retries. Expiry now closes the
offer, releases the slot and schedules the next attempt in one statement as well. Existing
row locks and unique indexes remain in place.

Concurrent requests with the same quota type share one Redis command for up to 64 hits
per event loop turn. Each hit increments its own key, including repeat hits from a single
rider. Redis returns the count and remaining time for each request in sequence.

### Direct load results

On a fresh stack, the first 500-ping burst measured 742 ms p95. A separate fresh run
passed **52/52** HTTP checks with 1,055 ms ping p95, 1,530 ms from checkout to nearest
offer and a slowest tracking update of 80 ms. The unanswered offer moved after 30.0 s.
The unchanged Node baseline measured 4,667 ms ping p95 and passed 51/52 in this round.

The final run on [de22e1b](https://github.com/shudhanshu002/Tomato/commit/de22e1b) used a
fresh database and ran separately from the HTTP checks. The client saw 299 creation responses
at its cutoff. PostgreSQL recorded 300 orders within 120 seconds of the first creation.

| Database measurement          | Earlier Node direct | Earlier Node with gateway | Bun direct |
| ----------------------------- | ------------------: | ------------------------: | ---------: |
| Placed / ready at 120 s       |           300 / 293 |                 300 / 297 |  300 / 295 |
| Assigned / delivered at 120 s |            234 / 41 |                  259 / 65 |   256 / 61 |
| READY to assignment, median   |            24.356 s |                   1.293 s |    1.291 s |
| READY to assignment, p95      |            61.387 s |                  34.907 s |   40.063 s |
| Assigned within 5 s           |                  15 |                       229 |        223 |
| Expired offers                |                  24 |                        32 |         30 |
| Last assignment               |            211.83 s |                  191.76 s |   193.84 s |
| Last delivery                 |            517.45 s |                  383.04 s |   440.16 s |

All 300 orders were delivered. The audit found 100 distinct riders, zero invalid histories,
zero duplicate assignments, zero capacity violations and zero outstanding slots. Peak load
was two per rider. The median time to first offer was 297 ms and p95 was 34.96 seconds.
During the simulation, HTTP p95 was 240 ms for location pings, 191 ms for listing offers,
677 ms for accepting an offer and 1,098 ms for creating an order.

All 200 slots were first occupied 97.13 seconds into the direct run and stayed full for
63.85 seconds in total, using the reservation intervals above. Of 16 orders that took at
least 40 seconds to assign, eight had an expired offer. Among the 271 orders with no
expiry, p95 was still 35.47 seconds. Waiting for free slots remains a bottleneck.

The historical runs used different revisions and randomized trips. The gateway also had
its own 0.1 CPU. The direct p95 fell 34.7% against the earlier direct run and took 5.16 s
longer than the best gateway result. These observations cannot isolate the effect of
the runtime, SQL changes or quota batching.
