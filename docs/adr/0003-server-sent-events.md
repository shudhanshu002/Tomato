# 3. Server-sent events for tracking

**Decision.** SSE rather than WebSocket.

**Why.** Everything flows one way, from us to the customer. SSE is ordinary HTTP, so it passes through proxies and load
balancers, and reconnecting is simple: each connection starts with a full snapshot, so there is no history to replay.

**Cost.** Browsers cannot add an Authorization header to an SSE request. A one-minute ticket that opens a single order
solves that without putting a login token in a URL.
