# Load tests

Every number here comes from one run, on a development machine unless it says otherwise, with the conditions stated beside it.
[Dispatch verification](dispatch-verification.md) covers the races and the small-CPU runs in depth.

## 300 orders in two minutes

To reproduce the two local runs, start the API and worker with evaluation actors enabled on isolated
PostgreSQL and Redis stores. Set the simulator's `DATABASE_URL` to the API database for the audit.
Use the same payment webhook secret on both sides. Run each command against its own empty environment.

```sh
npm run simulate -- --orders 300 --riders 100 --minutes 2
npm run simulate -- --orders 300 --riders 100 --minutes 2 --speed 30 --ignore 0 --finish-seconds 5
```

Each run used 100 moving riders with two slots each, 15 restaurants and 75 customers. Both used
the regular queue worker, 30-second offer expiry and rate limits. The default run submitted orders
over 120 seconds with 10× travel speed and a 10% chance of ignoring each offer. The second run
submitted them over 115 seconds, allowed five seconds for preparation and acceptance, used 30× travel
speed and accepted every offer. The two runs overlapped on one development machine with separate
databases. These are individual measurements with randomized routes.

| PostgreSQL measurement                      |               Default | Faster travel, all offers answered |
| ------------------------------------------- | --------------------: | ---------------------------------: |
| Placed / READY by 120 s                     |             300 / 296 |                          300 / 300 |
| Assigned / delivered by 120 s               |              257 / 66 |                          300 / 212 |
| Time of last assignment                     |              176.64 s |                           117.27 s |
| READY to first offer, median / p95          |     27 ms / 21,024 ms |                      24 ms / 44 ms |
| READY to assignment, median / p95           |    659 ms / 31,202 ms |                    454 ms / 936 ms |
| READY to assignment, p99 / max              | 41,961 ms / 60,690 ms |                1,015 ms / 1,246 ms |
| Assigned within 1 s / 5 s of READY          |             215 / 225 |                          295 / 300 |
| Expired offers                              |                    33 |                                  0 |
| Final deliveries / time of last delivery    |        300 / 398.69 s |                     300 / 183.35 s |
| Duplicate assignments / capacity violations |                 0 / 0 |                              0 / 0 |
| Peak load per rider / configured capacity   |                 2 / 2 |                              2 / 2 |
| Unreleased slots after delivery             |                     0 |                                  0 |

The default run filled all 200 slots. Pending offers reserve capacity until acceptance or expiry.
Of 300 orders, 31 had one expired offer and one had two. Even among the 268 orders without an
expiry, p95 assignment time was 21.8 seconds. Faster turnover and prompt responses both affect
latency. The second run changes both conditions, so it cannot isolate their individual effects.

The window starts at the first stored order. Assignment means the rider accepted the offer.
Latency uses PostgreSQL timestamps and nearest-rank percentiles across all 300 orders, including
those assigned after the window. The simulator continues through delivery, allowing up to five
extra minutes after the last READY response by default. For longer trips, set `--drain-seconds 480`
to allow eight minutes without changing the submission window. Its pass check covers completion and data integrity.
Use the separate window counts to judge any two-minute assignment target.

[The database audit](../scripts/dispatch-audit.ts) matches each order to its accepted offer and
assignment event, replays overlapping assignments against each rider's capacity, and checks for
unreleased slots. Without database access the simulator reports client observations only.

## Riders asking against riders being told

The same rush twice on one two-core machine, each on an empty database: 300 orders, 100 riders, 30× travel, every offer
answered. The second run adds `--push`, which uses the offer stream instead of asking every second.

| Measurement                                    |  Asking |  Pushed |
| ---------------------------------------------- | ------: | ------: |
| Requests in the whole run                      |  27,134 |   6,388 |
| READY to the rider seeing the offer, p50       |  430 ms |   10 ms |
| READY to the rider seeing the offer, p95       |  857 ms |   17 ms |
| READY to assignment, p95, from the database    |  866 ms |   29 ms |
| CPU time used by the server                    |    32 s |    18 s |
| Delivered / double assignments / over capacity | 300/0/0 | 300/0/0 |

With two API processes and two separate workers behind a round-robin proxy, the pushed run also delivered all 300 with no
double assignment. Offers were seen after 124 ms at p50 there, because a worker in another process finds new work by
polling every 250 ms.

## Riders who never ping

A client written from the brief alone: 100 riders created `near` a point, no location pings, asking for offers once a
second and delivering 15 seconds after accepting. All 300 orders over two minutes were assigned and delivered, and none
changed hands. Before test riders were placed at `near`, the same client got no offers at all.

## The live site

Run on 24 December 2026 from a home connection in India, against Railway in Singapore.

```sh
npm run verify -- https://tomato-api-production-04b9c24f.up.railway.app
npm run simulate -- --orders 300 --drain-seconds 480 --url https://tomato-api-production-04b9c24f.up.railway.app
```

The acceptance script, which had 54 checks at the time, passed 53. The one that failed was 500 pings from 100 riders, with a p95 of
4,107 ms at the client against a limit of 1,500 ms. A single small request took 574 ms from the same place.
Railway's own request log for both runs puts location pings at 39 ms p95 inside the service, and 133 ms in the
slowest minute. The API never used more than a quarter of a CPU core. So the time went on the way there and back.
The limit stays as it is.

| Order rush, seen by the client | Result                                    |
| ------------------------------ | ----------------------------------------- |
| Placed / assigned / delivered  | 300 / 300 / 300                           |
| Assigned / delivered by 120 s  | 233 / 44                                  |
| Time of last delivery          | 446 s                                     |
| Peak load per rider            | 2 of 2                                    |
| READY to first offer seen, p50 | 914 ms                                    |
| READY to first offer seen, p95 | 44,537 ms, waiting for a free rider       |
| Server errors                  | 0 in about 36,800 requests over both runs |

That run printed FAIL, because three requests never got a reply and the simulator then allowed none. All three were
retried and no order was lost. It now allows one unanswered request in a thousand and still fails on any error the server
sends. There was no database access from outside, so this run has no database audit.

### The same service from another network

Run on 25 December 2026 from a Railway sandbox through the public address, with clients written from the brief alone and
none of this repository's scripts. 100 riders pinged every 5 seconds and asked for offers every second, and each accept
was sent twice at once.

| Measurement                         | Result                           |
| ----------------------------------- | -------------------------------- |
| Placed / assigned / delivered       | 300 / 300 / 300, placed in 120 s |
| Orders given to two riders          | 0                                |
| Most orders held by one rider       | 2 of 2                           |
| READY to accepted, p50 / p95 / max  | 912 / 1,521 / 1,835 ms           |
| Location pings during the rush, p95 | 252 ms                           |
| 500 pings, 100 at once, p95         | 263 ms                           |
| Failed requests                     | 0 of about 18,000                |

The burst of 500 pings that took 4,107 ms from a home connection took 263 ms here, so the delay was in that connection.
In the same session 72 checks of the contract, roles, state machine and webhooks passed, and 21 of dispatch and tracking.

## Earlier audits

[GitHub Actions](https://github.com/shudhanshu002/Tomato/actions/runs/51415544551) passed lint,
type checking, the test suite and smoke tests for both images.
The [direct API run](dispatch-verification.md#direct-load-results) passed all 52 HTTP checks
at 0.1 CPU with 1,055 ms ping p95. Of 300 orders, 256 were assigned in the first two minutes.
All 300 were delivered with zero duplicates or capacity violations. Assignment p95 was 40.06 s.

In an earlier run, all 375 local tests passed across 18 files, including recovery from a PostgreSQL idle transaction timeout.
The local production image passed 52 HTTP checks with the real 30-second offer and 60-second
offline timers. With two CPUs and 512 MiB, the 500-ping burst had a p95 of 429 ms and the slowest
tracking update took 31 ms. See [deployment limits](../README.md#deploy) for the constrained run.
Swagger Parser validated the OpenAPI 3.0.3 document for 21 operations on 18 paths.
The Render blueprint passed [schema validation](https://render.com/schema/render.yaml.json).
A hosted deployment, external SSE connectivity and grading credentials on that deployment remain unverified.

The [earlier Node benchmark](dispatch-verification.md#running-with-a-cpu-limit)
covered 100 riders, 300 orders and the HTTP verification suite. With the app capped at 0.1 CPU,
the first verification through the separate 0.1-CPU gateway passed 52/52 checks with a
500-ping p95 of 896 ms. Direct verification passed 51/52 with a ping p95 of 3,600 ms.
[Load test results](dispatch-verification.md#first-run-and-saturation-results) show 259 assignments
in two minutes and a 34.91 s assignment p95 over the full run. The fleet reached its 200-slot limit.

In an earlier local run with 512 MiB and no CPU cap, 100 riders handled 300 orders submitted
over two minutes with 10% simulated offer ignores and 10× travel speed. The database counted
298 READY, 262 assigned and 67 delivered by 120 seconds from the first order. The last assignment
was at 173.0 s and the last delivery at 437.5 s. With `--drain-seconds 480`, the audit finished
with zero duplicate assignments, zero capacity violations and a peak load of two. Median assignment
latency from READY was 761 ms, p95 was 31.62 s and 220 of 300 orders were assigned within five seconds.
The extended delivery window does not change the two-minute counts.

In a local recovery drill a READY order survived an API container restart. Replaying the original creation
request returned the same ID. Pausing Redis produced a 503 on location updates while the order could still
be retrieved. Temporarily preventing PostgreSQL connections caused readiness to return 503.
In both cases liveness stayed at 200. After recovery, the queued order received an offer and reached DELIVERED.

## A month of history and a larger rush

The database held 1.5 million delivered orders with their offers and events (2.4 GB). 900 orders from 40 restaurants then
arrived over two minutes for 500 riders, which is about 13 times the average rate of 50,000 orders a day. Riders moved at 30
times real speed and ignored one offer in ten. API, worker, PostgreSQL, Redis and the client shared two cores.

| Measure                                           |    p50 |    p95 |    p99 |
| ------------------------------------------------- | -----: | -----: | -----: |
| READY to first offer                              |   7 ms |  12 ms |  19 ms |
| READY to assignment, offers answered (819 orders) | 449 ms | 856 ms | 937 ms |
| READY to assignment, all orders                   | 493 ms | 30.4 s | 30.8 s |
| Create order over HTTP                            |   6 ms |  11 ms |  21 ms |

All 900 were delivered with no duplicate assignment, a peak load of two and no slot left in use. The delay report over seven
days (348,000 orders) took 5 seconds.

## Does batching deserve a head start?

We tried letting a rider who is already collecting at a restaurant win a second order from further away than the nearest
rider. 200 orders, 80 riders and 4 restaurants, one run each:

| Head start |  Batched | Median READY to door |
| ---------: | -------: | -------------------: |
|        0 m | 3 of 200 |                109 s |
|      150 m | 6 of 200 |                102 s |
|      500 m | 7 of 200 |                106 s |

The differences are within what random routes produce, so the nearest rider still always wins and batching only settles
ties. Riders also batch whenever they happen to be nearest to both.
