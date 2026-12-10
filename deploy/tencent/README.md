# Tencent Cloud deployment

This deployment is intentionally small: Caddy on ports 80/443, a Bun telemetry collector on
`127.0.0.1:8787`, SQLite under `/var/lib/vicbot-telemetry`, and a read-only static market under
`/opt/vicbot-hub/market`. The checked-in site name is `vicbot.dpdns.org`; change it in the Caddyfile
for another domain.

The VicBot daemon stays on the machine that owns the workspace and runs the harness. The optional
Relay forwards authenticated mobile requests over a reverse SSH tunnel.

## Layout

```text
/opt/vicbot-hub/
  telemetry/
    schema.sql
    tencent.ts
    src/index.ts
  market/
    catalog.json
    index.html
    packs/<id>/pack.json
  relay/
    index.html
/etc/vicbot-hub/telemetry.env
/var/lib/vicbot-telemetry/telemetry.db
```

## Install

On Ubuntu, after installing Bun at `/usr/local/bin/bun` and Caddy:

```sh
sudo useradd --system --home /var/lib/vicbot-telemetry --shell /usr/sbin/nologin vicbot
sudo install -d -o vicbot -g vicbot -m 0750 /var/lib/vicbot-telemetry
sudo install -d -m 0755 /opt/vicbot-hub
sudo install -d -m 0755 /opt/vicbot-hub/telemetry /opt/vicbot-hub/market
sudo install -d -m 0750 /etc/vicbot-hub
```

Copy `telemetry/schema.sql`, `telemetry/tencent.ts` and `telemetry/src/` into place, then install the
service and Caddyfile:

```sh
sudo install -m 0644 deploy/tencent/vicbot-telemetry.service /etc/systemd/system/vicbot-telemetry.service
sudo install -D -m 0644 deploy/tencent/relay/index.html /opt/vicbot-hub/relay/index.html
sudo install -m 0644 deploy/tencent/Caddyfile /etc/caddy/Caddyfile
sudo systemctl daemon-reload
sudo systemctl enable --now vicbot-telemetry caddy
```

## Mobile Relay

On the daemon host, verify the SSH host key and configure unattended SSH authentication. Start
VicBot with `VICBOT_RELAY_SSH=ubuntu@relay.example.com` using your server's SSH host. It forwards the cloud server's
`127.0.0.1:17420` to the daemon and reconnects after a network interruption. Keep port `17420` on
cloud loopback. Caddy serves the pairing page at `/relay/` and proxies `/relay/v1/` over HTTPS.
Each listener accommodates one daemon. If you change `VICBOT_RELAY_PORT` or `VICBOT_RELAY_URL`,
update the Caddy upstream or site name to match. `VICBOT_RELAY_IDENTITY` can select an SSH key.
When installing a daemon service, set the same Relay environment variables at service installation.

On the host, open **Devices** and generate a standard-scope pairing code. The Relay link and
QR carry a single-use code in the URL fragment. Paste the link or scan the code in the app.
The direct connection password is configured independently in **Devices**.

Create `/etc/vicbot-hub/telemetry.env` with root-only permissions:

```sh
ADMIN_TOKEN=<long-random-token>
VICBOT_TELEMETRY_DB=/var/lib/vicbot-telemetry/telemetry.db
VICBOT_TELEMETRY_HOST=127.0.0.1
VICBOT_TELEMETRY_PORT=8787
```

## Market

Generate the static directory from the checkout:

```sh
bun deploy/tencent/publish-market.ts /tmp/vicbot-market
```

Then copy it to `/opt/vicbot-hub/market`. The generated catalog is data-only. To connect it to a
daemon, set:

```sh
VICBOT_MARKET_URL=http://<public-ip>/market/catalog.json
VICBOT_MARKET_ALLOW_HTTP=1
```

The HTTP override is explicit because the public endpoint has no TLS yet. Prefer HTTPS once port 443
and a hostname are available.

## TLS

With `vicbot.dpdns.org` proxied through Cloudflare, Caddy obtains a Let's Encrypt certificate through
the HTTP-01 challenge, then Cloudflare reaches the origin over 443. Keep Cloudflare SSL/TLS on
**Full** or **Full (strict)**; do not use Flexible, which would send origin traffic as plaintext.

Open TCP 80 and 443 in the Tencent Cloud security group. The HTTP challenge must remain reachable
through Cloudflare; after issuance Caddy redirects ordinary HTTP requests to HTTPS.

The public endpoints are:

```text
https://vicbot.dpdns.org/v1/report
https://vicbot.dpdns.org/market/
```

Do not expose the admin summary route publicly. Keep `GET /v1/summary` on `127.0.0.1:8787`, reached
through SSH. For an IP-only host, use `Caddyfile.http-only` instead; that variant serves plain HTTP
and cannot be used with WeChat or a public HTTPS callback.

The WeChat Official Account callback cannot use an IP alone: Tencent's console requires a public
hostname on port 80 or 443. This domain supplies a hostname, but the account's domain eligibility
and any filing requirements still need to be confirmed with Tencent.
