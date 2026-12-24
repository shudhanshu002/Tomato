# 6. Push offers to riders

**Decision.** `GET /api/riders/:id/stream` sends a rider their open offers whenever the list changes. Polling
`GET /api/riders/:id/offers` still works and the brief's tests can use it.

**Why.** In our live 300-order run about 25,700 of 36,800 requests were riders asking "anything for me?", and nearly every
answer was no. Riders also learned of an offer half a second late on average, out of the 30 they have to answer.

**How.** Each message is the whole list, not a change to it. A lost, repeated or late message then does no harm, and a
reconnecting phone needs no history. Redis Pub/Sub only says "look again"; the list always comes from PostgreSQL. The
stream also looks every 15 seconds by itself. Any API instance can serve any rider.

**Cost.** One open connection for each rider on shift. Accepting stays an ordinary request, so it keeps its idempotency
and its 409.
