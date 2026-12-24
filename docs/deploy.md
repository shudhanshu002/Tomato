# Deploying

## Railway

One project with three services: this repository, a PostgreSQL service and a Redis service, all in the same region.

| Variable                 | Value                                                                  |
| ------------------------ | ---------------------------------------------------------------------- |
| `DATABASE_URL`           | `${{tomato-db.DATABASE_URL}}`. Use the name of your PostgreSQL service |
| `REDIS_URL`              | `${{Redis.REDIS_URL}}`                                                 |
| `NODE_ENV`               | `production`                                                           |
| `TRUST_PROXY_HOPS`       | `1`                                                                    |
| `JWT_SECRET`             | 32 random characters or more                                           |
| `ADMIN_EMAIL`            | The control room account, created at first start                       |
| `ADMIN_PASSWORD`         | Its password                                                           |
| `METRICS_TOKEN`          | Protects `/metrics`                                                    |
| `PAYMENT_WEBHOOK_SECRET` | Shared with the payment provider                                       |
| `EVAL_ENABLED`           | `true` only while judging                                              |
| `AI_BASE_URL`            | Optional, for example `https://api.groq.com/openai/v1`                 |
| `AI_MODEL`               | Optional, for example `openai/gpt-oss-20b`                             |
| `AI_API_KEY`             | Optional. Without it, built-in rules route support questions           |

Set the health check path to `/healthz`. The app listens on the port Railway gives it. A variable added in the dashboard is
only staged, so press Deploy afterwards. If a deployment fails its health check, look for an empty `DATABASE_URL` or
`REDIS_URL` first: a reference to a service name that does not exist becomes an empty value.

After judging, set `EVAL_ENABLED=false` and replace `PAYMENT_WEBHOOK_SECRET` in the same deployment.

## Render

[Deploy the judging environment on Render](https://render.com/deploy?repo=https://github.com/shudhanshu002/Tomato)

The [blueprint](../render.yaml) selects free plans in Singapore for the web service, PostgreSQL and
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

The local [direct API setup](dispatch-verification.md#direct-api-on-a-small-cpu) runs
the API and worker together on 0.1 CPU with 512 MiB. It uses the optional Bun image and
requires no gateway. The default Docker image uses Node. Performance on Render has not been measured.
