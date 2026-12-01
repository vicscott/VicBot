# VicBot telemetry collector

A Cloudflare Worker with a D1 database that receives VicBot's anonymous daily usage reports. It is
not part of the daemon; deploy it once and point VicBot at it.

## What is collected

Exactly the fields of `TelemetryReport` in `src/telemetry.ts` (schema 1): a random install id,
VicBot version, OS, OS release, CPU architecture, CPU count, memory in GB, the Bun version, device
counts by scope, whether Telegram or WeChat is configured, built-in harness ids and versions, the
number of third-party plugins, run counts by harness and model (pass/fail, minutes, tokens, cost)
and task counts by outcome. The Worker rebuilds every record from these fields and drops anything
else. It never stores the IP address; it keeps only the country code Cloudflare derives from the
connection.

VicBot sends nothing until the person agrees (a card on first start, or `vic telemetry on`), and
never when `DO_NOT_TRACK=1` or `VICBOT_TELEMETRY=0` is set.

## Deploy

```sh
cd telemetry
bunx wrangler login
bunx wrangler d1 create vicbot-telemetry        # copy the database_id into wrangler.toml
bunx wrangler d1 execute vicbot-telemetry --remote --file schema.sql
bunx wrangler secret put ADMIN_TOKEN            # any long random string
bunx wrangler deploy                            # prints https://vicbot-telemetry.<account>.workers.dev
```

Then set `DEFAULT_TELEMETRY_URL` in `src/telemetry.ts` to `https://…workers.dev/v1/report`, or set
`VICBOT_TELEMETRY_URL` for one daemon.

## Read

```sh
curl -H "Authorization: Bearer $ADMIN_TOKEN" "https://…workers.dev/v1/summary?days=30"
bunx wrangler d1 execute vicbot-telemetry --remote --command "SELECT * FROM runs ORDER BY received_at DESC LIMIT 20"
```

The free Workers and D1 tiers cover this comfortably: one small request per install per day.

## Self-hosting on a small Linux host

`tencent.ts` is a Bun listener for a host without Cloudflare. It uses `bun:sqlite` and reuses
`src/index.ts`, so the Worker and the self-hosted collector accept the same validated reports.

```sh
VICBOT_TELEMETRY_DB=/var/lib/vicbot-telemetry/telemetry.db \
VICBOT_TELEMETRY_HOST=127.0.0.1 \
VICBOT_TELEMETRY_PORT=8787 \
ADMIN_TOKEN='a long random token' \
bun telemetry/tencent.ts
```

Put Caddy or nginx in front of it and expose only `POST /v1/report`; keep `GET /v1/summary` behind
the admin token and preferably reachable only over SSH or a private network. The provided
`deploy/tencent/` files use this layout.

The collector does not store client IP addresses. Reverse-proxy access logs may still contain them;
disable or shorten those logs if that matters for your privacy policy. Without a public hostname,
plain HTTP is a temporary deployment; add TLS before treating the endpoint as production.
