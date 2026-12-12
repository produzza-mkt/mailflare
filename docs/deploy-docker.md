# Self-hosting Mailflare (Docker)

Run Mailflare as one container on your own server instead of Cloudflare Workers. The container includes the database (SQLite), file storage, job queue, real-time updates, backups, an SMTP listener and, when turned on, IMAP and SMTP submission for mail apps.

## Prerequisites

- A way to receive mail: open port 25, or Cloudflare Email Routing, Resend or Amazon SES.
- A way to send mail: an SMTP relay, Cloudflare Email Sending, Resend or Amazon SES.

## Quick start

```bash
git clone https://github.com/hieunc229/mailflare && cd mailflare
cp .env.docker.example .env.docker
```

1. Edit `.env.docker`: set how to [receive](#receiving-mail) and [send](#sending-mail) mail.
2. Start the app:

   ```bash
   docker compose up -d --build
   ```

3. Open `http://your-host:3000/setup`, create the admin account and add your domain.

All data lives in the `mailflare-data` volume (`/data` in the container).

## Example configuration

Receive on port 25 and send through an SMTP relay, behind an HTTPS reverse proxy. Put this in `.env.docker`:

```bash
APP_URL=https://mail.example.com
TRUST_PROXY=1
SMTP_INBOUND_PORT=25
MAIL_HOSTNAME=mail.example.com
SMTP_URL=smtps://user:pass@smtp.example.com:465
```

## Reverse proxy and HTTPS

- Set `APP_URL` to the public address. Password-reset links, JMAP and passkeys depend on it (passkeys also work over a direct HTTPS connection).
- Forward WebSocket upgrades for `/api/realtime`.
- `/api/inbound` holds each request body in memory before its signature is checked, up to `INBOUND_MAX_UNAUTH_BODIES` at once. That cap only bounds memory: slow uploads could hold every slot and starve the relay. The proxy (Traefik) must buffer request bodies for this path before passing them on, and limit requests in flight on it; the cap depends on that.
- Set `TRUST_PROXY=1`, or all users share one login rate limit.
- **Leave `TRUST_PROXY` unset if the container is exposed directly.**
- Calendar and contacts sync (CalDAV and CardDAV) needs it too: app passwords are refused over plain HTTP. Let `PROPFIND`, `PROPPATCH`, `REPORT` and `OPTIONS` through. See [Calendar and contacts sync](caldav-carddav.md).

## Prebuilt image (no build)

Every push to `main` publishes `ghcr.io/hieunc229/mailflare` for `linux/amd64` and `linux/arm64`. You need only `docker-compose.image.yml` and `.env.docker`:

```bash
docker compose -f docker-compose.image.yml up -d
```

| Tag | Meaning |
| --- | --- |
| `latest` | Newest build of `main` |
| A version number, such as `0.5.5` | Newest build of `main` with that `package.json` version; it moves while the version stays the same |
| `sha-abc1234` | One commit; never moves. Pin it to hold or roll back a version |

The prebuilt image has no Turnstile (bot protection), because its site key is set at build time. To use it, set `TURNSTILE_SECRET_KEY` and build from source:

```bash
docker build --build-arg NEXT_PUBLIC_TURNSTILE_SITE_KEY=<key> .
```

With Compose, set the same build arg under `build:` in `docker-compose.yml`.

## Receiving mail

Use one or both.

| Method | Best when |
| --- | --- |
| Built-in SMTP listener (default) | Port 25 is reachable from the internet |
| Cloudflare Email Routing relay | You keep MX records on Cloudflare |

Resend and Amazon SES also work, per domain ([providers](providers.md)).

> **Automatic replies.** They go out only for mail with a trusted authentication result: `Authentication-Results` from `mx.cloudflare.net` (the Cloudflare relay) or an SES verdict. A different relay in front of Mailflare leaves the automatic reply silent. (The built-in SMTP listener checks SPF, DKIM and DMARC itself, so it is not affected.) See [Deliverability](deliverability.md#automatic-replies-need-a-trusted-authentication-result).

### Built-in SMTP listener

1. Point the domain's MX record at your server.
2. Set `MAIL_HOSTNAME` to that host name.
3. Make sure port 25 is open. Many clouds block it by default; Hetzner and most VPS providers do not.
4. Create the MX, SPF and DMARC records listed on the domain page in the app.

Reject rules answer the sender with error 550. Forward rules relay through your outbound SMTP.

Optional: set `SMTP_TLS_KEY` and `SMTP_TLS_CERT` (paths in the container) to enable STARTTLS. Without them, encryption in transit depends on the sender.

### Cloudflare Email Routing relay

1. Deploy the Worker in [`deploy/cloudflare-email-relay`](../deploy/cloudflare-email-relay/README.md).
2. Give the relay and the server the same `INBOUND_WEBHOOK_SECRET`.
3. Set `SMTP_INBOUND_PORT=0` to turn off the listener.

The relay posts signed messages to `/api/inbound` and applies the server's reject or forward decision.

## Sending mail

| Method | Set up |
| --- | --- |
| Any SMTP relay (host, Amazon SES, Postmark, Mailgun, Postfix) | `SMTP_URL=smtps://user:pass@host:465`, or `smtp://` with STARTTLS |
| Cloudflare Email Sending (REST API, no Workers plan) | `CF_ACCOUNT_ID` and `CF_TOKEN` with Email Sending: Edit; the zone must have Email Sending set up |
| Resend or Amazon SES, per domain | Credentials on the domain page or in the variables below; see [providers](providers.md) |

Set `SMTP_TLS_REJECT_UNAUTHORIZED=false` only for a relay with a self-signed certificate on a private network. Per-domain Resend or SES needs `CF_TOKEN` so Mailflare can manage DNS, and `APP_URL` for receiving.

## Mail apps: IMAP and SMTP submission (optional)

Outlook, Apple Mail, Thunderbird, the Gmail app and phone mail apps read mail over **IMAP** and send over **SMTP submission**. Both are off by default and run only in the Docker/Node runtime (Workers cannot accept TCP connections). Users then connect with an app password that has the **IMAP** or **SMTP** protocol (Settings → App passwords); the account password never works.

### Turn it on

1. Get a certificate for `MAIL_HOSTNAME` (see [Certificates](#certificates)) and mount it into the container.
2. Set, in `.env.docker`:

   ```bash
   MAIL_HOSTNAME=mail.example.com
   SMTP_TLS_KEY=/certs/privkey.pem
   SMTP_TLS_CERT=/certs/fullchain.pem
   IMAP_ENABLED=1
   SUBMISSION_ENABLED=1
   ```

3. Publish the ports (uncomment them in `docker-compose.yml`):

   | Port | Protocol | Needed |
   | --- | --- | --- |
   | 993 | IMAP over TLS | Yes, for IMAP |
   | 465 | SMTP submission over TLS | Yes, for sending (`SUBMISSIONS_PORT`) |
   | 587 | SMTP submission, STARTTLS before login | Recommended; Outlook and some phones prefer it (`SUBMISSION_PORT`) |
   | 143 | IMAP, STARTTLS before login | No; off unless `IMAP_STARTTLS_PORT=143` |

4. Restart. The log shows `IMAP listening on …` and `SMTP submission listening on …`. If a listener cannot start (no certificate, both ports `0`), the log says why and the app password screen does not offer that protocol.

Running more than one container against the same database with IMAP or submission on is not supported: limits, IDLE notifications and the Sent de-duplication are kept in the process.

### Certificates

`SMTP_TLS_KEY` and `SMTP_TLS_CERT` are paths inside the container (PEM, full chain). The same files serve inbound SMTP STARTTLS, IMAP and submission. They are re-read every 10 minutes, so a renewed certificate is used without a restart. TLS 1.2 is the minimum.

Login is refused before TLS on every port: 587 and 143 offer no login mechanism until STARTTLS has completed. `IMAP_ALLOW_PLAINTEXT` / `SUBMISSION_ALLOW_PLAINTEXT` exist for local testing only and are ignored unless the listener is bound to a loopback address.

### Behind Traefik, Coolify or another proxy

IMAP and submission are raw TCP, not HTTP. **Publish 993, 465 and 587 directly from the container** (Docker port mapping; in Coolify, the service's "Ports Mappings") and mount the certificate files. This is the supported setup.

Do not route these ports through a TCP proxy (a Traefik TCP router, HAProxy, nginx `stream`), neither with TLS passthrough nor with TLS terminated at the proxy:

- **Every client would appear to come from the proxy's address.** Mailflare does not read the PROXY protocol yet. All clients would then share one per-address connection cap (30 IMAP, 10 submission) and **one login guess budget of 10 wrong passwords a minute**. One bad client, or a restart that makes every app log in again at once, locks everybody out for a minute.
- **TLS terminated at the proxy does not work.** The listener in the container would receive plain connections from a non-loopback address and refuses to accept a password over them. There is no setting to trust a proxy for this.

Docker's own port publishing keeps client addresses for IPv4. The userland proxy (used for IPv6 clients on an IPv4-only bridge, among others) shows the bridge gateway instead. Use host networking, or an IPv4+IPv6 bridge with `"userland-proxy": false` in `daemon.json`. Then check that the `IMAP login failed ip=` lines show real client addresses.

**Getting the certificate with Coolify/Traefik.** Traefik keeps the Let's Encrypt certificates it obtains in `acme.json`, not as PEM files. Either run a small exporter (for example `traefik-certs-dumper`) that writes `privkey.pem`/`fullchain.pem` for `MAIL_HOSTNAME` into a volume mounted into Mailflare, or obtain a separate certificate for `MAIL_HOSTNAME` with certbot (DNS challenge) and mount it. Mailflare picks up renewals by itself.

An office behind one NAT address shares the per-address limits too. Raise `IMAP_MAX_CONNECTIONS_PER_IP` if its desktop clients run out of connections; each Outlook or Apple Mail account opens several.

### Autoconfiguration

- **Thunderbird and compatible apps** (Thunderbird for Android/K-9, FairEmail, Evolution) fetch `https://autoconfig.<domain>/mail/config-v1.1.xml`. Point a DNS record for `autoconfig.<your domain>` at Mailflare's web address and route it through your HTTPS proxy like the main host. Mailflare answers that path, and `/.well-known/autoconfig/mail/config-v1.1.xml`, with the servers that are on. The document names `MAIL_HOSTNAME` and the configured ports, so publish the ports under the same numbers.
- **DNS SRV records (RFC 6186 / 8314)**, for clients that look them up:

  ```
  _imaps._tcp.example.com.       3600 IN SRV 0 1 993 mail.example.com.
  _submissions._tcp.example.com. 3600 IN SRV 0 1 465 mail.example.com.
  _submission._tcp.example.com.  3600 IN SRV 0 1 587 mail.example.com.
  _imap._tcp.example.com.        3600 IN SRV 0 0 0   .
  ```

  The last line says plain IMAP is not offered (leave it out if you set `IMAP_STARTTLS_PORT=143`).
- **Not provided yet:** Outlook Autodiscover and an Apple configuration profile for mail. Users of those apps enter the server by hand (see [Mail apps](usage/mail-apps.md)).

### What users get

- Mailboxes shared with the user appear under `Shared/<address>/`, with the same permissions as in the web app. Read-only stays read-only. Moving mail out of a shared mailbox or expunging it needs full access; other delegates keep flags and their own drafts. Drafts stay private to their author.
- Deleting follows Mailflare's Trash. An expunged message goes to Trash, and one expunged from Trash or Drafts is removed for good. Moving into Junk is "Mark as spam".
- Sending goes through the same code as the web app: the domain's sending provider, DKIM, suppression list, outgoing limits and the Sent copy. The `From` address and `MAIL FROM` must be addresses the login may send as. Messages are re-composed rather than relayed byte for byte. A message needs at least one `To` recipient; Bcc-only mail is refused. At most 50 recipients. Signed or encrypted mail (S/MIME, PGP/MIME) is refused. Each account may send `SUBMISSION_MAX_PER_HOUR` messages an hour.
- Turn off "save a copy in Sent" in the mail app if it offers it. If it uploads one anyway within 15 minutes, IMAP recognises it and does not store it twice.

### Logs and fail2ban

Every failed login writes one line to standard output, never the password:

```
IMAP login failed ip=203.0.113.7 reason=bad_secret user="me@example.com"
SMTP login failed ip=203.0.113.7 reason=throttled user="me@example.com"
```

The fields:

- `ip` is the client address. An IPv6 client is shown as its /64, the unit the limits count.
- `reason` is one of:
  - `bad_secret`: no app password with that secret and protocol;
  - `no_mailbox`: the password is right but the user name is not a mailbox it may use;
  - `throttled`: the address has spent its guesses;
  - `malformed`.

A fail2ban `failregex` such as `(IMAP|SMTP) login failed ip=<ADDR>(?:/64)? reason=` matches these lines.

## Automatic DNS setup (optional)

Give `CF_TOKEN` DNS and Email Routing edit access, and adding a domain configures Email Routing and sending for you. Without it, the DNS page lists the records to add by hand.

## Push notifications (optional)

Browsers need HTTPS for push (localhost is the exception).

1. From a source checkout, run `npm run push:keys` once.
2. Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` (a `mailto:` address or your HTTPS URL). Keep the private key secret.
3. Users turn on push under **Settings → Inbox → Notifications**.

## Email assistant (optional)

Set `AI_BASE_URL`, `AI_API_KEY` and `AI_MODEL`. Chat is then available. Automatic reply drafts stay off until a mailbox manager enables them in the assistant's settings.

- Turn off out-of-office replies before enabling auto-drafts for a mailbox.
- Auto-draft work is retried after a restart. An AI failure never rejects incoming mail.
- External AI tools connect to `/mcp` with a key from **Settings → API keys**; no AI model needed. See [Email assistant and MCP](email-assistant-and-mcp.md).

## Update

> **Back up first.** Migrations only move forward. Copy the `mailflare-data` volume, or download a backup from the admin Backups page.

Prebuilt image:

```bash
docker compose -f docker-compose.image.yml pull && docker compose -f docker-compose.image.yml up -d
```

Keep the volume and `.env.docker`. On a NAS, pull the image and recreate the container in its UI. The in-app update button is disabled.

Migrations run at startup. If one fails, the container exits; see the logs. To roll back, pin an older `sha-` tag **and** restore your backup.

## Operations

| Task | Note |
| --- | --- |
| Backups | Daily at 02:00 UTC and from the Backups page, into `/data/blobs/backups`. Back up the whole volume for a full copy. |
| Logs | `docker compose logs -f mailflare` |
| Queues | Jobs are stored in `/data/queue.sqlite` and survive restarts and crashes. On stop, running jobs get up to `OUTBOUND_DRAIN_SECONDS` (25 s) to finish and nothing new starts; anything unfinished runs again at the next start, so a job can occasionally run twice (an outbound send cut off this way is never sent twice: see [outbound delivery](outbound-delivery.md#draining-at-shutdown)). A job that still fails after 3 retries (10 s apart) is kept there as `failed` with its error for 30 days (at most 1,000 per queue), and incoming mail whose job failed is also copied to `/data/blobs/dead/`. To retry failed jobs after fixing the cause, run `docker compose exec mailflare node -e "new (require('better-sqlite3'))('/data/queue.sqlite').exec(\"UPDATE jobs SET state='pending', attempts=0, error=NULL, run_at=0 WHERE state='failed'\")"` and restart the container. The raw file of a failed incoming message is removed from `inbound/` a day later by the nightly cleanup; after that, copy it back from `dead/` to `inbound/` (same file name) before retrying. An IMAP import's pending jobs carry its IMAP password; it is removed from a job that is kept as failed. |

## Configuration reference

### Server

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | HTTP bind address. Use `127.0.0.1` when a reverse proxy on the same machine is the only entry point. |
| `DATA_DIR` | `/data` | SQLite database, files and backups |
| `APP_URL` | request origin | Public URL. Browser changes must come from this origin. **Required for password reset**; also for read receipts, unless the domain has a tracking host. |
| `TRUST_PROXY` | unset | `1` trusts `X-Forwarded-For` and `X-Forwarded-Proto` from your proxy. Without `APP_URL`, the same-origin check uses `Host` plus that scheme. |
| `OUTBOUND_DRAIN_SECONDS` | `25` | On SIGTERM, how long sends already under way get to finish before the process exits; new sends wait in the queue for the restart. `0` waits for no send (the rest still closes within 8 s, as before). **The orchestrator must wait longer than this before it kills the container:** set `stop_grace_period` (Docker Compose; Docker's default is 10 s) to at least this plus a few seconds, e.g. `stop_grace_period: 40s` for the default, or the send in flight is cut off and ends unconfirmed. |
| `MAX_HTTP_HEADER_SIZE` | `65536` | Largest request headers in bytes (minimum 16384). The email relay needs room for long header chains; too small gives error 431. |
| `CF_EMAIL_WORKER_NAME` | `mailflare` | Worker that new Email Routing rules target. If you change it, recreate rules that target `mailflare`. |
| `TURNSTILE_SECRET_KEY` | unset | Bot protection on login and reset forms (needs `NEXT_PUBLIC_TURNSTILE_SITE_KEY` at build time) |

### Database and storage

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | unset | PostgreSQL, MySQL or libSQL instead of SQLite ([databases](databases.md)) |
| `DATABASE_DRIVER` | inferred | Override the driver |
| `MIGRATIONS_DIR` | `./drizzle/migrations` | Directory of startup migrations for built-in SQLite. |
| `SQLITE_CACHE_KB` | unset | SQLite page cache in KiB. |
| `SQLITE_MMAP_BYTES` | unset | Size of SQLite’s memory-mapped window in bytes. |
| `SQLITE_SYNCHRONOUS` | unset | SQLite sync mode, `NORMAL` or `OFF`. |
| `SQLITE_TEMP_STORE` | unset | Set to `memory` to keep SQLite temporary data in memory. |
| `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_BUCKET`, `B2_ENDPOINT` | unset | Backblaze B2 for files (all four), instead of `/data/blobs` ([storage](deployment.md#object-storage-r2-backblaze-b2-or-aws-s3)) |
| `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | unset | AWS S3 for files; keys fall back to `AWS_*`. B2 wins if both are set. |

### Mail

| Variable | Default | Purpose |
| --- | --- | --- |
| `SMTP_INBOUND_PORT` | `25` | Listener port; `0` disables |
| `SMTP_INBOUND_HOST` | `0.0.0.0` | SMTP bind address. |
| `MAIL_HOSTNAME` | `mail.<domain>` | MX host and SMTP banner |
| `SMTP_MAX_SIZE` | 36 MiB | Largest raw incoming message (room for about 25 MB of attachments); larger mail is rejected |
| `SMTP_TLS_KEY`, `SMTP_TLS_CERT` | unset | Certificate (PEM paths in the container) for inbound SMTP STARTTLS, IMAP and SMTP submission; re-read every 10 minutes |
| `IMAP_ENABLED` | unset (off) | `1` starts IMAP; needs the certificate and `MAIL_HOSTNAME`. Docker/Node only |
| `IMAP_PORT` | `993` | IMAP over TLS; `0` disables |
| `IMAP_STARTTLS_PORT` | `0` (off) | Plain port that requires STARTTLS before login, usually `143` |
| `IMAP_HOST` | `::` (IPv6 and IPv4) | IMAP bind address |
| `IMAP_MAX_CONNECTIONS` | `500` | IMAP connections for the process (each account may hold 20) |
| `IMAP_MAX_CONNECTIONS_PER_IP` | `30` | IMAP connections per client address (IPv6 by /64) |
| `IMAP_MAX_MESSAGE_SIZE` | `SMTP_MAX_SIZE` | Largest APPEND (advertised as `APPENDLIMIT`), at most 85 MiB |
| `IMAP_ALLOW_PLAINTEXT` | unset | Local testing only: login without TLS when `IMAP_HOST` is loopback |
| `SUBMISSION_ENABLED` | unset (off) | `1` starts SMTP submission; needs the certificate. Docker/Node only |
| `SUBMISSION_PORT` | `587` | Submission with STARTTLS; `0` disables |
| `SUBMISSIONS_PORT` | `465` | Submission over TLS; `0` disables |
| `SUBMISSION_HOST` | `::` (IPv6 and IPv4) | Submission bind address |
| `SUBMISSION_MAX_PER_HOUR` | `200` | Messages per account per hour |
| `SUBMISSION_MAX_RECIPIENTS_PER_HOUR` | 5 × `SUBMISSION_MAX_PER_HOUR` | Recipients per account per hour |
| `SUBMISSION_MAX_CONNECTIONS_PER_IP` | `10` | Submission connections per client address (the process allows 100) |
| `SUBMISSION_ALLOW_PLAINTEXT` | unset | Local testing only: login without TLS when `SUBMISSION_HOST` is loopback |
| `SMTP_URL` | unset | Outgoing relay |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | `true` | `false` trusts self-signed relay certificates |
| `CF_ACCOUNT_ID`, `CF_TOKEN` | unset | Cloudflare sending, and DNS setup if the token allows |
| `RESEND_API_KEY` | unset | Resend key; overrides one saved in the app |
| `RESEND_BASE_URL` | `https://api.resend.com` | Use a Resend-compatible service |
| `RESEND_CUSTOM_MESSAGE_ID` | `true` | `false` if that service refuses a custom `Message-ID` |
| `RESEND_OMIT_HEADERS` | empty | Comma-separated headers to leave out, such as `Auto-Submitted` |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` | unset | Amazon SES; overrides saved credentials |
| `INBOUND_WEBHOOK_SECRET` | unset | Enables `/api/inbound` for the relay |
| `MAILFLARE_LICENSE_PLAN` | unset | `team` or `pro` keeps this install on that plan with unlimited seats, without a license key or Paymug. Other values are ignored. |
| `INBOUND_REQUIRE_SIGNED_HEADERS` | unset | `1` refuses old relays that do not sign headers with a timestamp (their requests can be replayed). Redeploy the relay first. |
| `INBOUND_MAX_UNAUTH_BODIES` | `8` | Most request bodies `/api/inbound` reads at once before their signature is checked (each up to 25 MiB); the rest get 429 with `Retry-After`. One limit for the whole process. |

### Notifications and AI

| Variable | Default | Purpose |
| --- | --- | --- |
| `VAPID_PUBLIC_KEY` | unset | Web Push public key |
| `VAPID_PRIVATE_KEY` | unset | Web Push private key |
| `VAPID_SUBJECT` | unset | Web Push contact (`mailto:` or HTTPS) |
| `AI_BASE_URL` | unset | OpenAI-compatible API address |
| `AI_API_KEY` | unset | Key for that API |
| `AI_MODEL` | `gpt-4o-mini` | Model ID |
| `MCP_ENCRYPTION_KEY` | unset | Encrypts saved MCP tokens (16+ characters; see [token encryption](email-assistant-and-mcp.md#token-encryption)) |

### Single sign-on (OpenID Connect)

Details and an Authentik walkthrough: [single sign-on](sso-oidc.md). Everything is off while `OIDC_ISSUER` is unset.

| Variable | Default | Purpose |
| --- | --- | --- |
| `OIDC_ISSUER` | unset | Issuer URL of your provider, exactly as its discovery document states it (Authentik: `https://auth.example.com/application/o/<slug>/`, with the slash). Turns SSO on. |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | unset | Confidential client registered at the provider. Required with `OIDC_ISSUER`, as is `APP_URL` (the redirect URI is `<APP_URL>/api/auth/oidc/callback`). |
| `OIDC_SCOPES` | `openid email profile` | Requested scopes; `openid` is always added. |
| `OIDC_BUTTON_LABEL` | unset | Provider name on the button ("Sign in with ..."). |
| `OIDC_AUTO_PROVISION` | unset | `1` creates an account at first sign-in for a verified address on one of this installation's domains (needs a free license seat). |
| `OIDC_DISABLE_PASSWORD_LOGIN` | unset | `1` turns password sign-in and password reset off for everyone except the primary admin. |
| `OIDC_TRUST_MFA` | unset | `1` counts the provider's sign-in as the second step for accounts that require one. |
| `OIDC_OFFBOARDING` | unset | `1` checks bound accounts at the provider (refresh token, `offline_access`) and suspends the ones it no longer accepts. See [offboarding](sso-oidc.md#offboarding). |
| `OIDC_ACCESS_CHECK_MINUTES` | `15` | Minutes between two checks of one account (5 to 1440). |
| `OIDC_REVOCATION_GRACE_MINUTES` | `15` | Minutes a refusal must persist before suspension (0 to 1440). |
| `OIDC_OFFBOARDING_MAX_PER_HOUR` | `5` | More refusals than this within an hour hold every suspension (a provider problem, not departures). |
| `OIDC_OFFBOARDING_AUTO_REINSTATE` | on | `0` keeps a provider suspension until an admin lifts it; by default the person's next provider sign-in lifts it. |
| `OIDC_OFFBOARDING_PRIMARY_ADMIN` | unset | `1` lets offboarding suspend the primary admin too. |
| `OIDC_BACKCHANNEL_LOGOUT` | unset | `1` accepts back-channel logout tokens at `<APP_URL>/api/auth/oidc/backchannel-logout`. |

## Several installs in one container (optional)

Set `MAILFLARE_TENANCY=1` and `MAILFLARE_TENANCY_KEY` to serve several independent installs (tenants) from one
container, each on its own host names and mail domains. Tenants are managed with `node dist/tenancy-cli.mjs`, and an
existing install can be adopted as the first tenant. See [multi-tenancy](multi-tenancy.md).

## Run without Docker

Needs Node.js 22.

```bash
npm ci
npm run build:node
MAILFLARE_RUNTIME=node NODE_ENV=production DATA_DIR=./data node dist/server.mjs
```

Port 25 needs root or `setcap cap_net_bind_service=+ep`. Otherwise set `SMTP_INBOUND_PORT=2525` and forward the port.

## Troubleshooting

| Problem | Cause | Fix |
| --- | --- | --- |
| No password-reset email | `APP_URL` unset | Set `APP_URL` |
| Everyone hits the login limit | Proxy IP seen as client | Set `TRUST_PROXY=1` |
| No incoming mail | Port 25 blocked or wrong MX | Open the port, fix MX, or use the relay |
| Relay gets error 431 | Header limit too small | Raise `MAX_HTTP_HEADER_SIZE` |
| Container exits after update | Migration failed | Check `docker compose logs`, restore the backup |
| Mail app: "too many login attempts" for everyone | IMAP/SMTP behind a TCP proxy; every client has the proxy's address | Publish 993/465/587 directly; see [Behind Traefik](#behind-traefik-coolify-or-another-proxy) |
| No IMAP/SMTP choice under App passwords | Listener not enabled or not startable | Check `IMAP_ENABLED`/`SUBMISSION_ENABLED`, the certificate paths and the start-up log |

More: [troubleshooting](troubleshooting.md).

## Related

- [Providers](providers.md)
- [Databases](databases.md)
- [Vercel](deploy-vercel.md)
