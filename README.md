# Tomato dispatch

Tomato dispatches food orders in one city. When food is ready, a background worker offers it to the nearest
eligible rider with capacity. Customers can watch the trip and see their ETA change as the rider moves.

**Public deployment pending.** [Local API docs](http://localhost:3000/docs) · [OpenAPI JSON](http://localhost:3000/docs/json) · [Control room](http://localhost:3000/) · [Verification results](#submission-audit)

## Run it

With Docker:

```
docker compose up --build --wait
```

Then open http://localhost:3000/docs. The control room at http://localhost:3000 takes `ops@tomato.local` and
`change-this-password`. To see something happen, run `npm install && npm run simulate` in a second terminal and watch the
map (Pune).

Without Docker you need Node 22.18 or newer, PostgreSQL and Redis:

```
cp .env.example .env        # then edit it
npm install
npm run migrate
npm run dev
```

## How it fits together

```mermaid
flowchart LR
  R[Rider app] -- ping every 5 s --> L[Locations]
  C[Customer and restaurant] --> O[Orders]
  P[Payment provider] -- signed webhook --> W[Payments]
  L --> RD[(Redis<br/>positions, last seen, events)]
  O --> PG[(PostgreSQL<br/>orders, offers, dispatch jobs)]
  W --> PG
  PG <--> D[Dispatch worker]
  RD -- nearest riders --> D
  RD --> T[Tracking streams]
  T -- status, position, ETA --> C
```

One deployable. `ROLE=all` runs the API and the worker together, and `ROLE=api` or `ROLE=worker` splits them. Run as many
copies of either as you like.

| Folder                  | What lives there                                    |
| ----------------------- | --------------------------------------------------- |
| `src/modules/identity`  | Accounts, roles, tokens, the eval actors hook       |
| `src/modules/orders`    | State machine, idempotent creation, menus           |
| `src/modules/payments`  | Signature check and the webhook ledger              |
| `src/modules/locations` | Pings, nearest search, offline detection            |
| `src/modules/dispatch`  | Offers, accept, the worker, batching, surge         |
| `src/modules/tracking`  | Live streams and the ETA                            |
| `src/modules/support`   | Support answers and delay reasons                   |
| `src/modules/ops`       | Control room data and reports                       |
| `src/platform`          | Database, Redis, errors, auth, rate limits, metrics |

## Why an order cannot go to two riders

PostgreSQL checks the worker's decisions before they commit.

- `CHECK (active + reserved <= capacity)` on every rider. An open offer already holds its slot, so accepting never fails
  for lack of room.
- Unique partial indexes allow one open and one accepted offer per order.
- The job that looks for a rider is written in the same transaction that makes the order READY. It is a table row, so it
  survives a crash, and its `run_at` is also the 30 second offer timer.
- Workers lock the job, order, offer and one rider in sequence to avoid circular waits.

Dispatch starts within 3 km, then searches 6 km and finally 10 km by default. The first two empty searches
schedule a retry in 250 ms. `DISPATCH_RADIUS_M` caps the search. Within each search the worker prefers riders
who have had fewer offers for the order, then ranks by distance. If the nearest 200 riders are full, it checks
the next candidates too.

[Dispatch verification](docs/dispatch-verification.md) covers duplicate accepts, the last free slot, abrupt
worker termination and an acceptance blocked on a database lock until its deadline.

## API permissions

| Action                                                  | Customer         | Restaurant        | Rider                    | Admin             |
| ------------------------------------------------------- | ---------------- | ----------------- | ------------------------ | ----------------- |
| Create an order                                         | Yes              | No                | No                       | No                |
| List orders, open a stream or request a tracking ticket | Own              | Own restaurant    | Assigned                 | All               |
| Read one order                                          | Own              | Own restaurant    | Assigned or active offer | All               |
| Accept paid orders and mark them ready                  | No               | Own restaurant    | No                       | All               |
| Cancel                                                  | Own before READY | Own through READY | No                       | All through READY |
| Pick up and deliver                                     | No               | No                | Assigned                 | No                |
| Send location, end shift, list or answer offers         | No               | No                | Self                     | No                |
| Edit menus                                              | No               | Own restaurant    | No                       | All               |
| Ask support                                             | Own              | No                | No                       | All               |
| View operations board, dispatch or delays               | No               | No                | No                       | Yes               |

Missing or invalid credentials return `401`. A disallowed action returns `403`.
Order reads, tracking and status requests outside the caller's scope return `404` to keep order IDs private.
An offer preview ends on decline, withdrawal or expiry. Releasing a rider closes their stream and revokes access
through any outstanding tracking ticket.

Menu reads, login and non-admin registration are public. The evaluation hook exists only with
`EVAL_ENABLED=true`. Payment webhooks require a provider signature even when an admin JWT is present.
Set `METRICS_TOKEN` to protect `/metrics` with a separate bearer credential. Production hides the endpoint
when no token is configured.

Run `npm test -- test/permissions.test.ts --reporter=verbose` with dedicated test stores.
The test harness resets the PostgreSQL test schema and flushes the selected Redis database.

## Rider locations

Send `POST /api/riders/:id/location` with the rider's bearer token every five seconds.
For example, `{"lat":12.9716,"lng":77.5946,"heading":0}`. Include an ISO 8601 `recorded_at` when the phone
buffers GPS readings. Server time determines whether a rider is online. A delayed sample cannot move the
rider backwards, and replaying the last timestamped sample after sign-off cannot start another shift.

After 60 seconds of silence, location reads and nearest searches exclude the rider even before the next cleanup.
Search expands past stale entries until it finds enough online riders or exhausts the radius.
`DELETE /api/riders/:id/location` ends a shift immediately. If the location store is unavailable, both endpoints
return `503 LOCATION_STORE_DOWN`. Retry sign-off or keep sending fresh pings as appropriate.

Run `npm test -- test/locations.test.ts test/dispatch.test.ts` with dedicated test stores. The tests include
1,000 nearest searches against brute-force distances and 1,000 concurrent updates from 100 riders.

In a separate local HTTP run, 100 riders each sent one warm-up ping and 30 back-to-back measured pings.
All 3,000 requests succeeded in 2.92 seconds, with a median of 91 ms and p95 of 143 ms. All 100 final positions
matched the last coordinates sent. These figures describe a local burst with no delay between pings.

## Live tracking

`GET /api/orders/:id/track` is a stream of server-sent events. Send a bearer token, or from a browser get a one-minute
ticket from `POST /api/orders/:id/track-ticket` and open `?ticket=...`.

| Event      | When                                                                                          |
| ---------- | --------------------------------------------------------------------------------------------- |
| `snapshot` | Straight after connecting, and after every reconnect. Adds `order` and `timeline`.            |
| `status`   | Every step: `event` is `PAID`, `ACCEPTED`, `READY`, `ASSIGNED`, `PICKED_UP`, `DELIVERED`, ... |
| `location` | The rider moved or went offline. Clear the map marker when `rider_location` is null.          |
| `eta`      | The expected arrival shifted by 15 seconds or more                                            |
| `end`      | The order is finished and the stream closes                                                   |

```
event: location
data: {"type":"location","order_id":"ord_...","status":"PICKED_UP","rider_id":"rid_...",
       "rider_location":{"lat":12.97,"lng":77.59,"heading":null,"at":"..."},
       "eta_seconds":540,"eta_at":"...","at":"...","lat":12.97,"lng":77.59}
```

(Each event is one `data:` line. It is wrapped here to fit.)

The stream sends a heartbeat comment every 15 seconds and checks for missed changes. On reconnect,
replace the local timeline with the new snapshot. A browser should request a fresh ticket first.
When an assignment changes, the customer's stream follows the new rider and the former rider's stream closes.
After delivery or cancellation the final event has a null rider location and null ETA.

### How the ETA changes

Tomato estimates road distance as 1.35 times the straight-line distance. It uses a smoothed rider speed
clamped to 10–30 km/h, with an 18 km/h fallback for stationary or missing samples. Before pickup it includes
kitchen preparation, dispatch or travel to the restaurant, and a two-minute handover. After pickup it includes
closer stops in the same bag and one minute per earlier drop. Other customers' addresses stay private.

Every location event carries the latest estimate. A separate `eta` event fires when the predicted arrival
has moved by at least 15 seconds since the last snapshot, status or ETA announcement. Small changes count
toward that threshold. Pickup and delivery of another order on the route trigger an immediate recalculation.

Run `npm test -- test/live.test.ts test/eta.test.ts --reporter=verbose` against disposable test stores.
The [stream tests](test/live.test.ts) cover HTTP delivery across API instances, slow readers, reconnects,
privacy, reassignment, missed notifications and subscription cleanup. The [ETA tests](test/eta.test.ts)
check the calculations against known distances and times.

In a separate local check, one API instance ingested 50 sequential HTTP pings while another served
20 SSE connections for the same order. All 1,000 location events arrived in sequence. Time from starting
each HTTP request to decoding its SSE event was 5.7 ms at the median, 9.1 ms at p95 and 11.3 ms at the
maximum. The open-stream gauge returned to zero after delivery. This check used localhost with no
external load balancer or mobile network.

## Placing an order

```
POST /api/orders
Idempotency-Key: any-unique-string
{"restaurant_id": "res_...", "items": [{"name": "Masala dosa", "quantity": 2, "price": 120}],
 "dropoff": {"lat": 12.98, "lng": 77.60}}
```

The server works out `total`, in rupees. If the restaurant has the item on its menu, the menu price is used. `dropoff` is
optional. The webhook's `amount` must equal `total`.

## Payment webhook

Send `POST /api/payments/webhook` with a JSON body such as
`{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"ord_...","amount":240}}`.
Use the numeric order total in rupees. Sign the Unix timestamp in seconds, a period and the exact request
bytes with HMAC-SHA256 using `PAYMENT_WEBHOOK_SECRET`. Send `X-Signature: t=<timestamp>,v1=<hex digest>`.
The evaluator uses `whsec_aiopen_r2_test` on the judging deployment. Keep this test secret separate from any real integration.

| Request                                                      | HTTP | Effect                                                                 |
| ------------------------------------------------------------ | ---- | ---------------------------------------------------------------------- |
| First valid success                                          | 200  | Marks payment PAID. The restaurant or admin can now accept the order.  |
| Identical event with a current signature                     | 200  | Returns `duplicate: true` without a second payment or timeline entry.  |
| Same event ID with different bytes                           | 409  | Rejects the conflict. Preserve the original JSON bytes across retries. |
| Invalid signature or timestamp outside ±300 seconds          | 401  | Rejects the request before parsing JSON.                               |
| Invalid JSON, missing required fields or a nonnumeric amount | 400  | Rejects the payload.                                                   |
| Unknown order                                                | 404  | Leaves the event ID available for a later retry.                       |
| Positive amount different from the order total               | 422  | Leaves the order unchanged.                                            |
| Valid payment after cancellation                             | 200  | Keeps the order CANCELLED and records REFUND_DUE for manual follow-up. |
| Other valid event type                                       | 200  | Acknowledges and ignores the event.                                    |

The [payment tests](test/payments.test.ts) use a separate signer and two HTTP servers sharing one database.
Run `npm test -- test/payments.test.ts --reporter=verbose` with dedicated test stores.

## Support answers

Send a customer bearer token to `POST /api/support/ask` with a question such as
`{"question":"Why is it late?"}`. Add `order_id` to select a particular order. Support checks active orders first,
asks which one you mean if several are active, and uses the most recent finished order if none are active.
Admins must specify an order. A customer asking about another account's order gets a 404.

The server checks access before running `get_order`, `get_order_timeline`, `get_tracking` and `get_delay_reason`.
They share the same order snapshot and ETA. The response includes the tools used, status, ETA in seconds,
delay reason and a separate `late` flag. An individual step can run long while delivery remains on time.
We compare estimated arrival, or actual delivery once complete, with the original promise plus a one-minute
grace period. `UNDETERMINED` means the timeline doesn't establish a cause for a late arrival.

Set `AI_BASE_URL`, `AI_API_KEY` and `AI_MODEL` to enable OpenAI-compatible routing. The provider receives the
question with inline order IDs masked. Keep personal details out of the question. The server accepts one
known tool call with empty arguments and writes the answer itself. A valid selection yields `source: "model"`.
Missing configuration, malformed calls, provider errors and timeouts of up to four seconds fall back to
`source: "template"` (previously `"rules"`).

Admins can use `GET /api/ops/delays?hours=24` to review non-cancelled orders by reason, UTC creation hour,
and restaurants with late orders. The report reads the requested window in pages of 1,000.
Run `npm test -- test/support.test.ts test/delay.test.ts` against disposable test databases to exercise
both routing paths and the delay rules without a provider key.

## Extras

- **Batching.** Among equally near riders, prefer one already collecting at the same restaurant when the two
  drops are less than 1.5 km apart. `BATCHING_ENABLED`
- **Surge.** When at least five orders need an offer and they outnumber available riders, workers prioritize
  the oldest READY jobs and search the full radius. A slot release wakes up to five waiting orders.
  Jobs with an assigned rider or a pending offer keep their existing deadlines. `SURGE_ENABLED`
- **Rate limits.** Redis shares quotas across API instances. A 429 includes `Retry-After` in seconds.
  When limits overlap, response headers show the fewest remaining requests or the limit that blocked the call.
  `RATE_LIMIT_ENABLED`
- **Control room.** Orders hang from a rail like dockets in a kitchen, and get longer while they wait.
- **Metrics.** Prometheus format at `/metrics`. Alert on `dispatch_oldest_wait_seconds` first.

| Request                                               | Quota                               | Scope                                    |
| ----------------------------------------------------- | ----------------------------------- | ---------------------------------------- |
| Location POST                                         | 100 per 5 seconds                   | Rider                                    |
| Other authenticated requests, including going offline | 500 per 10 seconds                  | User                                     |
| Support, in addition to the authenticated quota       | 30 per minute                       | User                                     |
| Login                                                 | 10 per minute and 50 per 15 minutes | IP and email pair, then email across IPs |
| Registration                                          | 60 per minute                       | IP                                       |

The limiter logs Redis failures and lets requests proceed during an outage. See the
[dispatch verification notes](docs/dispatch-verification.md#reusing-capacity-during-a-surge) for the
slot reuse benchmark and the tests for all three features.

## Settings

Every setting, with its default, is in [`src/config.ts`](src/config.ts). The process refuses to start if one is wrong. The
ones you must provide: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (32 characters or more) and `PAYMENT_WEBHOOK_SECRET`.
`EVAL_ENABLED=true` opens `POST /api/eval/actors` to anyone, so switch it off after judging.

## Tests

The [order verification report](docs/order-verification.md) lists all 144 role and status combinations,
concurrent retry outcomes and the SQL query for auditing a single order. Run the two suites against
dedicated test stores with `npm test -- test/order-matrix.test.ts test/order-concurrency.test.ts --reporter=verbose`.

```
npm test              # needs PostgreSQL (database tomato_test) and Redis; both are wiped
npm run simulate      # 200 orders, 100 riders. Add: -- --orders 300 --url https://...
npm run smoke -- https://your-app.example.com    # one order end to end, 3 seconds
npm run verify -- https://your-app.example.com   # every area of the brief, real 30 s and 60 s waits, 2 minutes
npm run pay -- ord_... 240                       # play the payment provider for one order, by hand
```

By default only the application port is published. Set `TOMATO_PORT` if 3000 is busy.
To run Node tests on the host against the local containers, enable the development ports and create the
test database once. The optional override binds PostgreSQL and Redis to loopback.

```sh
docker compose -f compose.yaml -f compose.dev.yaml up --wait
docker compose exec postgres createdb -U tomato tomato_test
npm test
```

If 5432 or 6379 is busy, set `TOMATO_POSTGRES_PORT` or `TOMATO_REDIS_PORT` and update
`TEST_DATABASE_URL` and `TEST_REDIS_URL` accordingly. Always use `tomato_test` and a separate Redis database
such as `/9` for tests.

### Dispatch load test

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

[The database audit](scripts/dispatch-audit.ts) matches each order to its accepted offer and
assignment event, replays overlapping assignments against each rider's capacity, and checks for
unreleased slots. Without database access the simulator reports client observations only.

## Deploy

[Deploy the judging environment on Render](https://render.com/deploy?repo=https://github.com/shudhanshu002/Tomato)

The [blueprint](render.yaml) selects free plans in Singapore for the web service, PostgreSQL and
Key Value. The API and dispatch worker share a process. The Docker image runs pending migrations
before listening. Both stores accept private connections only.
Docker Compose is for local use. Its published ports bind to loopback and its credentials are public examples.

1. Use a free workspace without a payment method and check all three resources show Free before applying.
   Stop if the workspace has used its free allocation or a charge appears. Automatic deploys are off.
   The blueprint enables evaluator accounts and sets the public mock payment secret for judging.
   Render generates the JWT secret, metrics token and password for `ops@tomato.local`. Keep these private.
   Bootstrap creates a missing admin and leaves an existing admin password unchanged.
2. Use `NODE_ENV=production`. The blueprint assumes one trusted proxy hop. For a directly exposed server,
   keep the default `TRUST_PROXY_HOPS=0`. Set `CORS_ORIGINS` to a comma-separated list for cross-origin clients.
3. Confirm `/healthz` responds, `/readyz` reports both stores ready, and `/docs` and `/docs/json` load over HTTPS.
   Liveness stays up during dependency outages. Readiness checks the order and dispatch tables and Redis.
4. Run `npm run smoke -- "$BASE_URL"` and `npm run verify -- "$BASE_URL"` on the judging environment.
   These commands create accounts and orders. Verify SSE through the public proxy and publish the working URL.
5. After judging, disable `EVAL_ENABLED` and replace the public webhook test secret in the same release.
   Keep test accounts and data separate from real customers.

[Render free tier limits](https://render.com/docs/free) affect judging. The service sleeps after
15 idle minutes, which also pauses the dispatch worker. Open `/readyz` and wait for HTTP 200 before
timing a run. Free PostgreSQL expires after 30 days, so schedule judging within that window.
Free Key Value loses data on restart. Riders must resume location pings to become eligible again.

The local [direct API setup](docs/dispatch-verification.md#direct-api-on-a-small-cpu) runs
the API and worker together on 0.1 CPU with 512 MiB. It uses the optional Bun image and
requires no gateway. The default Docker image uses Node. Hosted performance remains unmeasured.

## Known limits

- The ETA uses straight-line distance and typical speeds, not a street map or live traffic.
- Refunds are marked (`REFUND_DUE`) but not sent to a provider.
- If a rider goes silent after pickup, `riders_silent_with_food` rises so a person can call them. Nothing is reassigned.
- Street tiles come from OpenFreeMap. If they cannot load, the map falls back to a plain 1 km grid.
- One city. A second one would need its own dispatch zone.

Design decisions, including how unclear points in the brief were read, are in [`docs/adr`](docs/adr).

## Submission audit

[GitHub Actions](https://github.com/shudhanshu002/Tomato/actions/runs/51415544551) passed lint,
type checking, the test suite and smoke tests for both images.
The [direct API run](docs/dispatch-verification.md#direct-load-results) passed all 52 HTTP checks
at 0.1 CPU with 1,055 ms ping p95. Of 300 orders, 256 were assigned in the first two minutes.
All 300 were delivered with zero duplicates or capacity violations. Assignment p95 was 40.06 s.

In an earlier run, all 375 local tests passed across 18 files, including recovery from a PostgreSQL idle transaction timeout.
The local production image passed 52 HTTP checks with the real 30-second offer and 60-second
offline timers. With two CPUs and 512 MiB, the 500-ping burst had a p95 of 429 ms and the slowest
tracking update took 31 ms. See [deployment limits](#deploy) for the constrained run.
Swagger Parser validated the OpenAPI 3.0.3 document for 21 operations on 18 paths.
The Render blueprint passed [schema validation](https://render.com/schema/render.yaml.json).
A hosted deployment, external SSE connectivity and grading credentials on that deployment remain unverified.

The [earlier Node benchmark](docs/dispatch-verification.md#running-with-a-cpu-limit)
covered 100 riders, 300 orders and the HTTP verification suite. With the app capped at 0.1 CPU,
the first verification through the separate 0.1-CPU gateway passed 52/52 checks with a
500-ping p95 of 896 ms. Direct verification passed 51/52 with a ping p95 of 3,600 ms.
[Load test results](docs/dispatch-verification.md#first-run-and-saturation-results) show 259 assignments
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

| Requirement                  | Implementation                                                                          | Evidence                                                                           | Latest local result                                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| M1 Roles and validation      | [Auth](src/platform/auth.ts)                                                            | [Permissions](test/permissions.test.ts), [OpenAPI](test/submission.test.ts)        | Passed                                                                                                                            |
| M2 Lifecycle and idempotency | [Orders](src/modules/orders/service.ts)                                                 | [Matrix](test/order-matrix.test.ts), [concurrency](test/order-concurrency.test.ts) | Passed all 144 transitions and concurrent retries                                                                                 |
| M3 Locations                 | [Redis location store](src/modules/locations/service.ts)                                | [Locations](test/locations.test.ts)                                                | Passed, including offline detection                                                                                               |
| M4 Dispatch                  | [Worker](src/modules/dispatch/worker.ts), [assignment](src/modules/dispatch/service.ts) | [Races](test/race.test.ts), [locks](test/dispatch-locks.test.ts)                   | Integrity passed. [Saturation and CPU measurements](docs/dispatch-verification.md#running-with-a-cpu-limit) include tail latency. |
| M5 Live tracking             | [SSE](src/modules/tracking/service.ts), [ETA](src/modules/tracking/eta.ts)              | [Streams](test/live.test.ts), [ETA](test/eta.test.ts)                              | Passed locally                                                                                                                    |
| M6 Payments                  | [Webhook](src/modules/payments/routes.ts)                                               | [Payments](test/payments.test.ts)                                                  | Passed signature, replay and amount checks                                                                                        |
| M7 Grounded support          | [Support](src/modules/support/service.ts), [tools](src/modules/support/tools.ts)        | [Support](test/support.test.ts), [delay rules](test/delay.test.ts)                 | Passed with templates and a controlled provider. External model untested                                                          |
| G1 Dispatch races            | [Queue](src/modules/dispatch/queue.ts)                                                  | [Concurrent workers](test/dispatch-locks.test.ts)                                  | Passed, including worker termination                                                                                              |
| G2 Moving riders             | [Simulator](scripts/simulate.ts)                                                        | [Database audit](scripts/dispatch-audit.ts)                                        | 300 orders submitted locally. The latest constrained run delivered all 300 and passed the database audit.                         |
| Bonus batching               | [Candidate selection](src/modules/dispatch/service.ts)                                  | [Batching](test/dispatch.test.ts)                                                  | Passed both deliveries and slot release                                                                                           |
| Bonus surge                  | [Surge scheduling](src/modules/dispatch/service.ts)                                     | [Saturation](test/saturation.test.ts)                                              | Passed controlled slot reuse test                                                                                                 |
| Bonus rate limits            | [Redis quotas](src/platform/rate-limit.ts)                                              | [Rate limits](test/rate-limit.test.ts)                                             | Passed across two API instances                                                                                                   |
