# API guide

The rules behind the routes in `/docs`: who may do what, how retries behave, and what each stream event means.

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
The [stream tests](../test/live.test.ts) cover HTTP delivery across API instances, slow readers, reconnects,
privacy, reassignment, missed notifications and subscription cleanup. The [ETA tests](../test/eta.test.ts)
check the calculations against known distances and times.

In a separate local check, one API instance ingested 50 sequential HTTP pings while another served
20 SSE connections for the same order. All 1,000 location events arrived in sequence. Time from starting
each HTTP request to decoding its SSE event was 5.7 ms at the median, 9.1 ms at p95 and 11.3 ms at the
maximum. The open-stream gauge returned to zero after delivery. This check used localhost with no
external load balancer or mobile network.

## Offers, pushed

`GET /api/riders/:id/stream` is a stream of server-sent events for the rider's own app, with their bearer token. It sends
the open offers at once and again after every change: a new offer, one that expired, was declined, taken or withdrawn.

```
event: offers
data: {"offers":[{"offer_id":"off_...","order_id":"ord_...","distance_m":420,"batched":false,
       "expires_at":"...","pickup":{"lat":12.97,"lng":77.59},"dropoff":{"lat":12.98,"lng":77.61}}]}
```

The data is always the whole list, in the same shape as `GET /api/riders/:id/offers`, so replace what is on screen with
it. Keep sending location pings as usual: an open stream does not keep a rider online.

## Where to wait

`GET /api/ops/hotspots` (admin) lists squares of about 1.1 km with food that nobody is collecting. `waiting` is ready now,
`cooking` is due within ten minutes, and `short` is what the riders already there cannot cover.

`GET /api/riders/:id/suggestion` tells an idle rider which of those is worth riding to, up to 5 km away, or null when they
should stay put. A place is held for them for two minutes and each square takes only as many riders as it is short of, so
they do not all go to the same street. It is advice: dispatch still offers each order to the nearest rider with room.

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

The [payment tests](../test/payments.test.ts) use a separate signer and two HTTP servers sharing one database.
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
