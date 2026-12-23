# Order verification

The two focused suites passed 161 local tests on PostgreSQL 16 and Redis 7. These include 144 transition cases,
three additional payment and cancellation checks, and 14 concurrency, retry and rollback tests.

## How to reproduce

Use dedicated test stores. The harness drops the test database's public schema and flushes the selected Redis database.
Set `TEST_DATABASE_URL` and `TEST_REDIS_URL` if you need to override the defaults in [the harness](../test/harness.ts).

```sh
npm test -- test/order-matrix.test.ts test/order-concurrency.test.ts --reporter=verbose
```

## All 144 status requests

Each cell gives the HTTP result of a separate passing [test](../test/order-matrix.test.ts).
Each case builds a fresh order through the API. The order is paid before acceptance. READY, PICKED_UP and DELIVERED
have a rider assignment. The CANCELLED fixture was cancelled before assignment. The customer and restaurant own the order.

**200** committed the requested change. **403** denied the action. **404** hid the order from an unrelated rider.
**409** rejected an illegal transition. All 130 denied requests preserved the order row, event history, job count,
offer states and rider slot counts.

| From      | To        | Customer | Restaurant | Rider | Admin |
| --------- | --------- | -------- | ---------- | ----- | ----- |
| PLACED    | PLACED    | 403      | 409        | 404   | 409   |
| PLACED    | ACCEPTED  | 403      | 200        | 404   | 200   |
| PLACED    | READY     | 403      | 409        | 404   | 409   |
| PLACED    | PICKED_UP | 403      | 409        | 404   | 409   |
| PLACED    | DELIVERED | 403      | 409        | 404   | 409   |
| PLACED    | CANCELLED | 200      | 200        | 404   | 200   |
| ACCEPTED  | PLACED    | 403      | 409        | 404   | 409   |
| ACCEPTED  | ACCEPTED  | 403      | 409        | 404   | 409   |
| ACCEPTED  | READY     | 403      | 200        | 404   | 200   |
| ACCEPTED  | PICKED_UP | 403      | 409        | 404   | 409   |
| ACCEPTED  | DELIVERED | 403      | 409        | 404   | 409   |
| ACCEPTED  | CANCELLED | 200      | 200        | 404   | 200   |
| READY     | PLACED    | 403      | 409        | 409   | 409   |
| READY     | ACCEPTED  | 403      | 409        | 409   | 409   |
| READY     | READY     | 403      | 409        | 409   | 409   |
| READY     | PICKED_UP | 403      | 403        | 200   | 403   |
| READY     | DELIVERED | 403      | 409        | 409   | 409   |
| READY     | CANCELLED | 403      | 200        | 403   | 200   |
| PICKED_UP | PLACED    | 403      | 409        | 409   | 409   |
| PICKED_UP | ACCEPTED  | 403      | 409        | 409   | 409   |
| PICKED_UP | READY     | 403      | 409        | 409   | 409   |
| PICKED_UP | PICKED_UP | 403      | 409        | 409   | 409   |
| PICKED_UP | DELIVERED | 403      | 403        | 200   | 403   |
| PICKED_UP | CANCELLED | 409      | 409        | 409   | 409   |
| DELIVERED | PLACED    | 403      | 409        | 409   | 409   |
| DELIVERED | ACCEPTED  | 403      | 409        | 409   | 409   |
| DELIVERED | READY     | 403      | 409        | 409   | 409   |
| DELIVERED | PICKED_UP | 403      | 409        | 409   | 409   |
| DELIVERED | DELIVERED | 403      | 409        | 409   | 409   |
| DELIVERED | CANCELLED | 409      | 409        | 409   | 409   |
| CANCELLED | PLACED    | 403      | 409        | 404   | 409   |
| CANCELLED | ACCEPTED  | 403      | 409        | 404   | 409   |
| CANCELLED | READY     | 403      | 409        | 404   | 409   |
| CANCELLED | PICKED_UP | 403      | 409        | 404   | 409   |
| CANCELLED | DELIVERED | 403      | 409        | 404   | 409   |
| CANCELLED | CANCELLED | 409      | 409        | 404   | 409   |

Separate checks confirmed that both restaurant and admin receive `409 PAYMENT_REQUIRED` on unpaid acceptance.
Cancelling an unpaid order creates no refund. Cancelling a paid order records `REFUND_DUE`.
Cancelling READY with an open offer withdraws it and returns the reservation.

## Concurrency and retries

The [concurrency suite](../test/order-concurrency.test.ts) sends creates over HTTP to two local API instances
sharing one database and Redis. The status races use Fastify injection with real database transactions.

| Scenario                                            | Verified result                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------ |
| 20 identical creates                                | 20 successes, 19 replays, one order                                            |
| 100 identical creates                               | 100 successes, 99 replays, one order                                           |
| Two bodies, one key, 20 requests per body           | 20 successes for the winning body, 20 conflicts with HTTP 422                  |
| Two customers, one key, 20 requests each            | Two distinct orders, 19 replays per customer                                   |
| 20 distinct keys, identical body                    | 20 distinct orders                                                             |
| Retry after cancellation with equivalent aliases    | Same ID and current CANCELLED status                                           |
| Missing restaurant, missing price or invalid items  | Corrected request can reuse the key                                            |
| Key length                                          | Empty, blank and 201 characters rejected, 200 accepted                         |
| ACCEPTED followed immediately by READY              | Each response describes its own commit                                         |
| 20 simultaneous READY requests                      | One success, one event, one job and 19 conflicts                               |
| 10 customer cancellations against 10 READY requests | One winner, consistent payment status, events and job count                    |
| Stale item ID with a matching menu name             | Menu price applies, retry preserves the total after a price change             |
| Forced placement event failure                      | No order, items, event or key committed, retry succeeds                        |
| Forced enqueue failure                              | Order remains ACCEPTED without a READY timestamp, event or job, retry succeeds |

## Audit an order

Migration 005 adds a read-only view of status changes. It derives the previous state from ordered events,
excluding payment and rider assignment events. Bind the order ID to `$1`.

```sql
SELECT from_status, to_status, actor_id, at
FROM order_status_history
WHERE order_id = $1
ORDER BY id;
```
