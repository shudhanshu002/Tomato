# Tomato dispatch

Tomato dispatches food orders in one city. When food is ready, a background worker offers it to the nearest
eligible rider with capacity. Customers can watch the trip and see their ETA change as the rider moves.
No order goes to two riders, and no rider is given more than they can carry.

**Live:** [API docs](https://tomato-api-production-04b9c24f.up.railway.app/docs) · [OpenAPI JSON](https://tomato-api-production-04b9c24f.up.railway.app/docs/json) · [Health](https://tomato-api-production-04b9c24f.up.railway.app/readyz) · [Control room](https://tomato-api-production-04b9c24f.up.railway.app/)

| Checked locally                                                      | Result                                                               |
| -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Acceptance script, real 30 s offer and 60 s offline waits            | 54 of 54 passed                                                      |
| Automated tests on PostgreSQL 16 and Redis 7                         | 380 passed                                                           |
| 300 orders, 100 riders, 2 minutes                                    | All delivered, 0 double assignments, no rider above 2 orders         |
| 900 orders, 500 riders, 2 minutes, on top of 1.5 million past orders | All delivered, 0 double assignments, first offer within 12 ms at p95 |

| Checked on the live site, from a home connection in India | Result                                                                   |
| --------------------------------------------------------- | ------------------------------------------------------------------------ |
| Acceptance script                                         | 53 of 54 passed                                                          |
| 300 orders, 100 riders, 2 minutes                         | All delivered, no server errors, no rider above 2 orders                 |
| 500 pings from 100 riders, p95                            | 4,107 ms at the client, the check that failed. About 40 ms at the server |

[What we make of the slow ping check](docs/load-tests.md#the-live-site).

The local load runs used simulated riders moving 30 times faster than real ones, on one two-core machine that also ran the
databases and the client. One in ten offers was ignored on purpose, and each of those costs the 30 seconds the brief asks
for. [All load tests](docs/load-tests.md), including slower riders and a 0.1 CPU limit.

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

## Placing an order

```
POST /api/orders
Idempotency-Key: any-unique-string
{"restaurant_id": "res_...", "items": [{"name": "Masala dosa", "quantity": 2, "price": 120}],
 "dropoff": {"lat": 12.98, "lng": 77.60}}
```

The server works out `total`, in rupees. If the restaurant has the item on its menu, the menu price is used. `dropoff` is
optional. The webhook's `amount` must equal `total`.

Then the payment provider calls `POST /api/payments/webhook`, and the restaurant can accept. The
[API guide](docs/api-guide.md) covers permissions, webhook signatures and retries, location pings, the ETA and support.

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

Every connection starts with a full snapshot, so reconnecting needs no replay. More in the
[API guide](docs/api-guide.md#live-tracking).

## What the brief asked for

| Requirement                  | Code                                                                                    | Tests                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| M1 Roles and validation      | [Auth](src/platform/auth.ts)                                                            | [Permissions](test/permissions.test.ts), [OpenAPI](test/submission.test.ts)        |
| M2 Lifecycle and idempotency | [Orders](src/modules/orders/service.ts)                                                 | [Matrix](test/order-matrix.test.ts), [concurrency](test/order-concurrency.test.ts) |
| M3 Locations                 | [Redis location store](src/modules/locations/service.ts)                                | [Locations](test/locations.test.ts)                                                |
| M4 Dispatch                  | [Worker](src/modules/dispatch/worker.ts), [assignment](src/modules/dispatch/service.ts) | [Races](test/race.test.ts), [locks](test/dispatch-locks.test.ts)                   |
| M5 Live tracking             | [SSE](src/modules/tracking/service.ts), [ETA](src/modules/tracking/eta.ts)              | [Streams](test/live.test.ts), [ETA](test/eta.test.ts)                              |
| M6 Payments                  | [Webhook](src/modules/payments/routes.ts)                                               | [Payments](test/payments.test.ts)                                                  |
| M7 Grounded support          | [Support](src/modules/support/service.ts), [tools](src/modules/support/tools.ts)        | [Support](test/support.test.ts), [delay rules](test/delay.test.ts)                 |
| G1 Dispatch races            | [Queue](src/modules/dispatch/queue.ts)                                                  | [Concurrent workers](test/dispatch-locks.test.ts)                                  |
| G2 Moving riders             | [Simulator](scripts/simulate.ts)                                                        | [Database audit](scripts/dispatch-audit.ts)                                        |
| Bonus batching               | [Candidate selection](src/modules/dispatch/service.ts)                                  | [Batching](test/dispatch.test.ts)                                                  |
| Bonus surge                  | [Surge scheduling](src/modules/dispatch/service.ts)                                     | [Saturation](test/saturation.test.ts)                                              |
| Bonus rate limits            | [Redis quotas](src/platform/rate-limit.ts)                                              | [Rate limits](test/rate-limit.test.ts)                                             |

How unclear points in the brief were read is in [ADR 5](docs/adr/0005-how-we-read-the-brief.md).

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

## Deploy

The live service runs on Railway: this repository's Dockerfile, a PostgreSQL service named `tomato-db` and a Redis service
named `Redis`, all in one project. The app needs `DATABASE_URL=${{tomato-db.DATABASE_URL}}` and
`REDIS_URL=${{Redis.REDIS_URL}}`, the secrets listed under Settings, and `/healthz` as its health check. Tables are created
at startup. A Render blueprint is included as an alternative.

### Render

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
- Refunds are marked (`REFUND_DUE`) but not sent to a provider. That includes paid orders a restaurant ignores for 15
  minutes, which are cancelled automatically.
- Finished orders are never archived. A month at full volume is about 2.4 GB.
- If a rider goes silent after pickup, `riders_silent_with_food` rises so a person can call them. Nothing is reassigned.
- Street tiles come from OpenFreeMap. If they cannot load, the map falls back to a plain 1 km grid.
- One city. A second one would need its own dispatch zone.

Design decisions, including how unclear points in the brief were read, are in [`docs/adr`](docs/adr).
