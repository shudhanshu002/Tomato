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
