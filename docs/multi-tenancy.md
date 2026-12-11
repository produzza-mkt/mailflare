# Multi-tenancy (self-hosted Node server)

One Node process (one Docker container) can serve several independent Mailflare installs, called **tenants**. Each
tenant has its own users, domains, mailboxes, settings, secrets, jobs and data. It is reached on its own host names and
mail domains. Multi-tenancy is **off by default**. With it off, nothing described here runs, and the server behaves
exactly like a single-tenant install.

This is only for the Node/Docker runtime. Cloudflare Workers and Vercel deployments are single-tenant.

## Model

- **Database per tenant.** Every tenant is a complete single-tenant runtime over its own directory
  `DATA_DIR/tenants/<id>/`: SQLite database, blob storage, job queues, mailer, rate limiters and realtime hub. The
  application code is unchanged. It still sees one install, the one the current request belongs to. There is no
  tenant column, so a query that forgets a filter cannot see another tenant's rows.
- **Control store.** `DATA_DIR/control.sqlite` holds the tenant registry: tenants and their status, HTTP host names,
  mail domains (each domain belongs to exactly one tenant), one-time setup tokens and per-tenant settings. Secret
  settings are encrypted with AES-256-GCM under a key derived from `MAILFLARE_TENANCY_KEY`.
- **Tenant context.** Every entry point runs inside its tenant's context: HTTP requests, the WebSocket upgrade, IMAP
  sessions, submission sessions, inbound SMTP (per recipient), queue consumers, scheduled jobs, migrations and shutdown.
  Code that asks for "the current install" outside a context throws (`TenantContextError`). It does not fall back to a
  default tenant (fail closed).
- **Routing.**
  - HTTP: the tenant comes from the `Host` header only. `X-Forwarded-Host`, the request path, cookies and query
    parameters never choose the tenant.
  - IMAP and SMTP submission: the tenant comes from the domain of the login address.
  - Inbound SMTP: each recipient goes to the tenant that owns the recipient's domain.

## Enabling

```sh
MAILFLARE_TENANCY=1
MAILFLARE_TENANCY_KEY=<at least 32 random characters; keep it safe, it decrypts every tenant's secrets>
```

- `DATABASE_URL` must be unset. Tenancy mode needs the local SQLite database, and the server refuses to start with
  PostgreSQL, MySQL or libSQL.
- `MAILFLARE_TENANCY_KEY` cannot be changed later. The control store records a check value, and a different key is
  refused. Back it up with the data.
- Per-tenant variables in the process environment (for example `APP_URL` or `OIDC_CLIENT_SECRET`) are **ignored** in
  tenancy mode, and the server lists them in a warning at boot. Set them per tenant instead (see the
  [environment table](#environment-variables)).
- Tenants are managed with the CLI that ships in the image. The server picks up changes while it runs.

## Tenant lifecycle (CLI)

Run the CLI in the container with the same `DATA_DIR` and `MAILFLARE_TENANCY_KEY` as the server:

```sh
docker compose exec mailflare node dist/tenancy-cli.mjs <command>
```

| Command | What it does |
| --- | --- |
| `list` | Lists tenants with their status, hosts and mail domains. |
| `create <id> --host <host> [--host ...] [--domain <d> ...] [--open-setup]` | Creates a tenant and prints a one-time setup link. With `--open-setup` there is no link, and the first visitor of a host can run `/setup`. |
| `setup-link <id> --host <host>` | Issues a new setup link, which invalidates the previous one. Works only while the tenant has no admin. |
| `host add\|remove <id> <host>` | Adds or removes an HTTP host name of the tenant. |
| `domain add\|remove <id> <domain>` | Reserves a mail domain for the tenant, or releases one. |
| `suspend <id>` / `activate <id>` | Suspends or reactivates the tenant (see [suspended tenants](#suspended-tenants)). |
| `config list <id>` | Lists the names of the tenant's settings. Values are never printed. |
| `config set <id> NAME=value [...]` / `config unset <id> NAME [...]` | Changes per-tenant settings, in one transaction. |
| `adopt <id> --host <host> [--import-env]` | Turns an existing single-tenant `DATA_DIR` into tenant `<id>` (see [adoption](#adopting-an-existing-install)). |
| `delete <id> --confirm <id> [--purge]` | Deletes a tenant. The tenant must be suspended first. Its data moves to `DATA_DIR/deleted/<id>-<time>/`, or is removed with `--purge`. |

Tenant ids are 1 to 40 characters of lowercase letters, digits and dashes.

- **Setup link.** A new tenant has no admin yet. Until it has one, every request to its hosts gets a plain 404, unless
  the request carries the tenant's setup token. The link looks like `https://<host>/?__mailflare_setup=<token>`.
  Opening it sets an HttpOnly cookie and redirects to `/setup`. Once the first admin exists, the gate is lifted for
  good and the token is discarded. The token does not expire until then, so hand it over the way you would a password.
  `setup-link` replaces it. `--open-setup` skips the gate, which matches single-tenant behaviour: whoever reaches
  `/setup` first becomes the admin.
- **When changes apply.**
  - Host, domain and status changes apply to the next request or login.
  - A suspended tenant's background jobs and runtime stop within about 15 seconds.
  - A new or reactivated tenant starts within about 15 seconds, or on its first request.
  - **Settings (`config set`) apply when the tenant's runtime starts:** restart the server, or run `suspend` then
    `activate`.
- **Mail domains.**
  - Adding a domain in the app reserves it in the control store for that tenant. A domain another tenant already holds
    is refused with "Domain is already registered".
  - The reservation stays even if the app later fails to add the domain, or the tenant deletes it in the app. Release
    it with `domain remove`.
  - `create --domain` and `domain add` reserve a domain in advance.

## Adopting an existing install

An existing single-tenant data directory becomes the first tenant without copying mailboxes by hand:

1. Stop the server. The CLI tries to take an exclusive lock on the database and refuses if it cannot, but that check
   is best effort: make sure no server runs on this `DATA_DIR`.
2. Back up `DATA_DIR`.
3. Set `MAILFLARE_TENANCY_KEY`, then run:
   `node dist/tenancy-cli.mjs adopt main --host mail.example.com --import-env`
   - Every entry of `DATA_DIR` (database, blobs, queue) moves into `DATA_DIR/tenants/main/`.
   - The domains already in the database are reserved for the tenant.
   - With `--import-env`, the per-tenant variables currently in the environment (`APP_URL`, `OIDC_*`, provider keys
     and so on) are copied into the tenant's encrypted settings.
   - If any step fails, the move is undone.
   - The adopted tenant has its admin already, so it gets no setup gate.
4. Set `MAILFLARE_TENANCY=1`, remove the per-tenant variables from the environment, and start the server.

To go back, stop the server, move `DATA_DIR/tenants/main/*` back into `DATA_DIR`, delete `control.sqlite*`, and unset
`MAILFLARE_TENANCY`.

## Environment variables

Every variable the self-hosted app reads is classified in `server/tenancy/env-vars.ts`, and this table must match it
(`tests/tenancy-env-vars.test.mjs` enforces both).

- **process**: one value for the whole process, from the environment. It cannot be set per tenant.
- **tenant**: set per tenant with `config set`. The process value is **not** used as a fallback, so an operator's OIDC
  provider, Cloudflare token or backup bucket never silently reaches every tenant. In tenancy mode a process value of
  such a variable is ignored.
- **inherit**: per tenant when set there, otherwise the process value.

Settings are encrypted at rest. The license plan (`MAILFLARE_LICENSE_PLAN`) is a per-tenant setting.

| Variable | Class | Group |
| --- | --- | --- |
| `DATA_DIR` | process | Process, network and listeners |
| `PUBLIC_DIR` | process | Process, network and listeners |
| `HOST` | process | Process, network and listeners |
| `PORT` | process | Process, network and listeners |
| `NODE_ENV` | process | Process, network and listeners |
| `MAILFLARE_RUNTIME` | process | Process, network and listeners |
| `MAX_HTTP_HEADER_SIZE` | process | Process, network and listeners |
| `MIGRATIONS_DIR` | process | Process, network and listeners |
| `TRUST_PROXY` | process | Process, network and listeners |
| `MAIL_HOSTNAME` | process | Process, network and listeners |
| `SMTP_INBOUND_PORT` | process | Process, network and listeners |
| `SMTP_INBOUND_HOST` | process | Process, network and listeners |
| `SMTP_MAX_SIZE` | process | Process, network and listeners |
| `SMTP_TLS_KEY` | process | Process, network and listeners |
| `SMTP_TLS_CERT` | process | Process, network and listeners |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | process | Process, network and listeners |
| `IMAP_ENABLED` | process | Process, network and listeners |
| `IMAP_PORT` | process | Process, network and listeners |
| `IMAP_STARTTLS_PORT` | process | Process, network and listeners |
| `IMAP_HOST` | process | Process, network and listeners |
| `IMAP_MAX_CONNECTIONS` | process | Process, network and listeners |
| `IMAP_MAX_CONNECTIONS_PER_IP` | process | Process, network and listeners |
| `IMAP_MAX_MESSAGE_SIZE` | process | Process, network and listeners |
| `IMAP_ALLOW_PLAINTEXT` | process | Process, network and listeners |
| `SUBMISSION_ENABLED` | process | Process, network and listeners |
| `SUBMISSION_PORT` | process | Process, network and listeners |
| `SUBMISSIONS_PORT` | process | Process, network and listeners |
| `SUBMISSION_HOST` | process | Process, network and listeners |
| `SUBMISSION_MAX_CONNECTIONS_PER_IP` | process | Process, network and listeners |
| `SUBMISSION_MAX_PER_HOUR` | process | Process, network and listeners |
| `SUBMISSION_MAX_RECIPIENTS_PER_HOUR` | process | Process, network and listeners |
| `SUBMISSION_ALLOW_PLAINTEXT` | process | Process, network and listeners |
| `DATABASE_URL` | process | Storage engine |
| `DATABASE_DRIVER` | process | Storage engine |
| `DATABASE_AUTH_TOKEN` | process | Storage engine |
| `MAILFLARE_DB_DIALECT` | process | Storage engine |
| `SQLITE_CACHE_KB` | process | Storage engine |
| `SQLITE_MMAP_BYTES` | process | Storage engine |
| `SQLITE_SYNCHRONOUS` | process | Storage engine |
| `SQLITE_TEMP_STORE` | process | Storage engine |
| `GITHUB_UPDATE_TOKEN` | process | Shared services whose data is not a tenant's |
| `GITHUB_UPDATE_REF` | process | Shared services whose data is not a tenant's |
| `GITHUB_UPDATE_REPO` | process | Shared services whose data is not a tenant's |
| `SPAMHAUS_DQS_KEY` | process | Shared services whose data is not a tenant's |
| `ABUSECH_AUTH_KEY` | process | Shared services whose data is not a tenant's |
| `SPAM_DOMAIN_AGE_CHECK` | process | Shared services whose data is not a tenant's |
| `APNS_KEY_ID` | process | Shared services whose data is not a tenant's |
| `APNS_TEAM_ID` | process | Shared services whose data is not a tenant's |
| `APNS_PRIVATE_KEY` | process | Shared services whose data is not a tenant's |
| `APNS_RELAY_URL` | process | Shared services whose data is not a tenant's |
| `NEXT_PUBLIC_MAILFLARE_UPLOADS` | process | Build time |
| `NEXT_PUBLIC_MAILFLARE_REALTIME` | process | Build time |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | process | Build time |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | process | Build time |
| `MAILFLARE_TENANCY` | process | Tenancy itself |
| `MAILFLARE_TENANCY_KEY` | process | Tenancy itself |
| `APP_URL` | tenant | App identity and secrets |
| `MAILFLARE_LICENSE_PLAN` | tenant | App identity and secrets |
| `INBOUND_WEBHOOK_SECRET` | tenant | Inbound webhook |
| `INBOUND_REQUIRE_SIGNED_HEADERS` | tenant | Inbound webhook |
| `BACKUP_RECOVERY_SECRET` | tenant | App identity and secrets |
| `MCP_ENCRYPTION_KEY` | tenant | App identity and secrets |
| `SMTP_URL` | tenant | Outbound mail |
| `RESEND_API_KEY` | tenant | Outbound mail |
| `RESEND_BASE_URL` | tenant | Outbound mail |
| `RESEND_CUSTOM_MESSAGE_ID` | tenant | Outbound mail |
| `RESEND_OMIT_HEADERS` | tenant | Outbound mail |
| `AWS_ACCESS_KEY_ID` | tenant | Amazon SES |
| `AWS_SECRET_ACCESS_KEY` | tenant | Amazon SES |
| `AWS_REGION` | tenant | Amazon SES |
| `AWS_DEFAULT_REGION` | tenant | Amazon SES |
| `CF_TOKEN` | tenant | Cloudflare provider |
| `CF_API_KEY` | tenant | Cloudflare provider |
| `CF_EMAIL` | tenant | Cloudflare provider |
| `CF_ACCOUNT_ID` | tenant | Cloudflare provider |
| `CF_EMAIL_WORKER_NAME` | tenant | Cloudflare provider |
| `B2_KEY_ID` | tenant | Backups |
| `B2_APPLICATION_KEY` | tenant | Backups |
| `B2_BUCKET` | tenant | Backups |
| `B2_ENDPOINT` | tenant | Backups |
| `S3_BUCKET` | tenant | Backups |
| `S3_REGION` | tenant | Backups |
| `S3_ACCESS_KEY_ID` | tenant | Backups |
| `S3_SECRET_ACCESS_KEY` | tenant | Backups |
| `AI_MODEL` | tenant | Email assistant |
| `AI_BASE_URL` | tenant | Email assistant |
| `AI_API_KEY` | tenant | Email assistant |
| `VAPID_PUBLIC_KEY` | tenant | Web push |
| `VAPID_PRIVATE_KEY` | tenant | Web push |
| `VAPID_SUBJECT` | tenant | Web push |
| `OIDC_ISSUER` | tenant | Single sign-on (OIDC) |
| `OIDC_CLIENT_ID` | tenant | Single sign-on (OIDC) |
| `OIDC_CLIENT_SECRET` | tenant | Single sign-on (OIDC) |
| `OIDC_SCOPES` | tenant | Single sign-on (OIDC) |
| `OIDC_BUTTON_LABEL` | tenant | Single sign-on (OIDC) |
| `OIDC_AUTO_PROVISION` | tenant | Single sign-on (OIDC) |
| `OIDC_DISABLE_PASSWORD_LOGIN` | tenant | Single sign-on (OIDC) |
| `OIDC_TRUST_MFA` | tenant | Single sign-on (OIDC) |
| `TURNSTILE_SECRET_KEY` | inherit | Bot check (Turnstile secret; the site key is baked into the image) |

## Per-tenant backup and restore

A tenant's data is the directory `DATA_DIR/tenants/<id>/`. Its settings, hosts and domains live in `control.sqlite`.

- **Backup.** Suspend the tenant (`suspend <id>`) and wait about 15 seconds for its runtime to close. Copy the
  directory, then `activate <id>`. A copy taken while the tenant runs may catch the SQLite database mid-write.
- **Settings are not in the tenant directory.** They live encrypted in `control.sqlite`, and the CLI never prints
  their values. A full backup is the tenant directory **plus** `control.sqlite` **plus** `MAILFLARE_TENANCY_KEY`. Keep
  your own record of the values you set (for example in your secrets manager) if you may need them outside this
  server.
- **Restore.** Suspend the tenant, replace the directory, then activate it. Migrations run at start.
- The app's own backup feature (B2/S3) works per tenant, with the tenant's own bucket settings.

## Moving a tenant to its own server

1. Suspend the tenant and copy `DATA_DIR/tenants/<id>/` to the new server's `DATA_DIR`. It is a complete
   single-tenant data directory.
2. Set the tenant's settings as ordinary environment variables there, from your own record of them: the CLI cannot
   export the values.
3. Start the new server without `MAILFLARE_TENANCY`, and point DNS (A/MX) at it.
4. On the old server, `delete <id> --confirm <id>`.

## Suspended tenants

- HTTP gets `503 Service unavailable`. Unknown hosts get `404`.
- IMAP and submission logins fail exactly like a wrong password, and open IMAP sessions end at their next credential
  check.
- Inbound SMTP answers `451` (try again later) for the tenant's recipients, so senders retry.
- Queues and scheduled jobs stop. Data is kept.

## What is NOT isolated (noisy neighbours)

Tenants share one process, so some limits and resources are shared:

- **Memory and CPU.** One busy tenant (large imports, big mailboxes, heavy IMAP sync) slows the others. Node runs
  JavaScript on one thread, so a long synchronous task (parsing a huge message, for example) delays every tenant.
- **Process-wide connection caps.** `IMAP_MAX_CONNECTIONS`, the per-IP caps for IMAP, submission and inbound SMTP, and
  inbound SMTP's client limit count connections across all tenants. One tenant's clients can use up the caps for
  everyone. The submission hourly limits are per tenant.
- **Shared gates.** IMAP append/parse concurrency gates and the SMTP size limit are process-wide.
- **Mail host name and TLS certificate.** `MAIL_HOSTNAME` and the SMTP/IMAP certificate are shared. Every tenant's
  mail clients connect to the same host name, and per-tenant certificates are not supported.
- **IP reputation.** All tenants send and receive from the same IP. One tenant's spam affects deliverability for all.
- **Build-time values.** `NEXT_PUBLIC_*` values (Turnstile site key, VAPID public key for the browser, uploads and
  realtime flags) are baked into the image.
- **Disk.** All tenants share the volume. There are no quotas.

## Limits and known gaps

- Only the local SQLite database is supported in tenancy mode.
- IMAP and submission logins must use an address on one of the tenant's mail domains. A login name without a domain,
  or an address on a domain no tenant owns, fails like a wrong password.
- Settings changes need a runtime restart (see above).
- There are no quotas, billing, tenant admin UI or per-tenant TLS.

## Module-level state (for developers)

In tenancy mode, one process holds every tenant, so a module-level cache in shared code would leak between tenants.
`server/tenancy/module-state.tsv` lists every module-level `let` and every module-level `Map`, `Set`, array or object
in `src/` and `server/`. Each entry has a class and a one-line reason:

| Class | Meaning |
| --- | --- |
| `immutable` | Never written after load (constants, lookup tables). |
| `process` | Process-wide by design (listener state, shared limits). |
| `browser` | Runs only in the browser bundle. |
| `tenant` | Per-tenant state. It must be a `TenantMap`, `TenantSet` or `TenantSlot` (`src/lib/tenancy`), which keep one collection per tenant. |
| `shared` | Safe to share: keyed by content (a hash, a URL) or holding no tenant data. |
| `env-keyed` | Keyed by the runtime env object, which is per tenant (a `WeakMap<env, ...>`). |

`tests/tenancy-module-state.test.mjs` fails when a new module-level variable appears that is not in the list, or when
an entry is stale. After an upstream sync, classify the new entries. If one holds per-tenant data, change
`new Map()` to `new TenantMap()` (or `TenantSet` / `TenantSlot`). With tenancy off, these behave as plain collections.

## Public surface (for black-box testers)

What an outside client can observe in tenancy mode:

- **HTTP**
  - `Host` matching a tenant's host: the tenant's app, as a normal install. Matching ignores case, port and a trailing
    dot.
  - `mta-sts.<domain>`, `autoconfig.<domain>` and `autodiscover.<domain>` hosts map to the tenant that owns `<domain>`.
  - Any other `Host`, or an IP literal: `404 Not found` (plain text, the same body for every unknown host). A request
    with no `Host` header gets Node's own `400`.
  - A request target in absolute form (`GET http://host/ HTTP/1.1`): `400`.
  - `X-Forwarded-Host` is overwritten with `Host`, so it cannot select or spoof a tenant.
  - A suspended tenant's hosts: `503 Service unavailable` with `Retry-After`.
  - A tenant still waiting for setup: `404` on every path, unless the request has the setup token (`?__mailflare_setup=`
    or its cookie). A wrong token gets the same `404`.
  - Health: `GET /_mailflare/health` from loopback answers `200 {"status":"ok"}`. So does `GET /api/setup/status` from
    loopback with an unregistered `Host` (the Docker HEALTHCHECK). Neither reveals any tenant. From other addresses
    they behave like any request.
  - Sessions, cookies and API keys are per tenant. A session from one tenant's host is not valid on another's (`401`).
- **IMAP / submission**
  - One listener for all tenants. The login address's domain picks the tenant.
  - Another tenant's credentials, an unknown domain and a suspended tenant all answer exactly like a wrong password
    (`NO [AUTHENTICATIONFAILED] Authentication failed` on IMAP, `535` on submission).
- **Inbound SMTP**
  - Each recipient is routed to the tenant owning its domain.
  - An unknown domain gets `550 Relay access denied`, the same as a single-tenant install that does not have it.
  - A suspended tenant gets `451`.
