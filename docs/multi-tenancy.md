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
| `create <id> --host <host> [--host ...] [--domain <d> ...] [--setup-valid <hours>] [--open-setup] [--force]` | Creates a tenant and prints a one-time setup link, valid 24 hours unless `--setup-valid` says otherwise. With `--open-setup` there is no link, and the first visitor of a host can run `/setup`. |
| `setup-link <id> --host <host> [--valid <hours>]` | Issues a new setup link (24 hours unless set), which invalidates the previous one. Works only while the tenant has no admin. |
| `host add\|remove <id> <host> [--force]` | Adds or removes an HTTP host name of the tenant. |
| `domain add\|remove <id> <domain> [--force]` | Reserves a mail domain for the tenant, or releases one. |
| `suspend <id>` / `activate <id>` | Suspends or reactivates the tenant (see [suspended tenants](#suspended-tenants)). |
| `config list <id>` | Lists the names of the tenant's settings. Values are never printed. |
| `config set <id> NAME=value [...]` / `config unset <id> NAME [...]` | Changes per-tenant settings, in one transaction. |
| `config export <id> --out <file>` | Writes the tenant's settings, decrypted, to a new env file readable by its owner only (see [moving a tenant](#moving-a-tenant-to-its-own-server)). Never prints them. |
| `adopt <id> --host <host> [--import-env] [--force]` | Turns an existing single-tenant `DATA_DIR` into tenant `<id>` (see [adoption](#adopting-an-existing-install)). |
| `attachments drop-copies\|restore-copies <id> [--apply]` | Removes the attachment copies that the stored original already holds, or writes them again (see [attachments without a copy](#attachments-without-a-copy)). Only counts unless `--apply`, which needs the tenant suspended. |
| `delete <id> --confirm <id> [--purge]` | Deletes a tenant. The tenant must be suspended first. Its data moves to `DATA_DIR/deleted/<id>-<time>/`, or is removed with `--purge`. |

Tenant ids are 1 to 40 characters of lowercase letters, digits and dashes.

- **Setup link.** A new tenant has no admin yet. Until it has one, every request to its hosts gets a plain 404, unless
  the request carries the tenant's setup token. The link looks like `https://<host>/_mailflare/setup#__mailflare_setup=<token>`. The token is in the fragment, so it stays out of request paths and server logs.
  Opening it sets an HttpOnly cookie and redirects to `/setup`. Once the first admin exists, the gate is lifted for
  good and the token is discarded. Until then, hand the link over the way you would a password. It expires after 24
  hours (`--setup-valid` / `--valid` change that, in hours); an expired or replaced link gets the same 404 as a wrong
  one. `setup-link` issues a new one and the old one stops working at once. `--open-setup` skips the gate, which
  matches single-tenant behaviour: whoever reaches `/setup` first becomes the admin.
- **When changes apply.**
  - Host, domain and status changes apply to the next request or login.
  - Suspending a tenant stops its new requests and logins at once, and closes its runtime within about 5 seconds (see
    [suspended tenants](#suspended-tenants)).
  - A new or reactivated tenant starts within about 5 seconds, or on its first request.
  - **Settings (`config set`) apply when the tenant's runtime starts:** restart the server, or run `suspend` then
    `activate`. The two may follow each other at once: every status change counts (the control store keeps a
    generation per tenant), so the old runtime is always closed and a new one opened with the current settings.
- **Mail domains and hosts.** A name belongs to one tenant, and so does everything next to it:
  - A mail domain another tenant holds is refused. So is a parent or subdomain of another tenant's mail domain, and a
    mail domain equal to, above or below another tenant's HTTP host (`autoconfig.<domain>`, `mta-sts.<domain>` and
    `autodiscover.<domain>` would otherwise answer for that host's tenant).
  - An HTTP host equal to, above or below another tenant's mail domain is refused for the same reason.
  - In the app the tenant sees the words a single install uses between accounts ("Domain is already registered", "A
    parent domain or subdomain is already registered to another account"); nothing names the other tenant. The CLI
    names it, and `--force` on `create`, `host add`, `domain add` or `adopt` overrides the parent/child rule (never
    an exact name another tenant has). The app has no override.
  - Adding a domain in the app reserves it for the tenant. The reservation is released when the add fails, and when
    the tenant deletes the domain in the app (after the app's own deletion delay). When the tenant's runtime starts,
    app reservations its database no longer lists are released too.
  - `create --domain` and `domain add` reserve a domain in advance, as the operator's: the app never releases those
    (an app reservation becomes the operator's when `domain add` names it). Release them with `domain remove`.
  - The operator reserves the domain before the tenant adds it in the app. A tenant's app can add only domains assigned
    to it in the CLI (`create --domain` or `domain add`).
  - Reservations made before this rule existed count as the operator's.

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
   - The tenant keeps signing with the install's secret (the first of `CF_TOKEN`, `CF_API_KEY` and
     `INBOUND_WEBHOOK_SECRET` in this environment, or else the one the install generated into
     `blobs/config/signing-secret`), so links and tokens it issued stay valid. The CLI says which it found.
4. Set `MAILFLARE_TENANCY=1`, remove the per-tenant variables from the environment, and start the server.

To go back, stop the server, move `DATA_DIR/tenants/main/*` back into `DATA_DIR`, delete `control.sqlite*`, and unset
`MAILFLARE_TENANCY`.

## Environment variables

Every variable the self-hosted app reads is classified in `server/tenancy/env-vars.ts`, and this table must match it
(`tests/tenancy-env-vars.test.mjs` enforces both).

- **process**: one value for the whole process, from the environment. It cannot be set per tenant.
- **tenant**: set per tenant with `config set`. The process value is **not** used as a fallback, so an operator's OIDC
  provider, Cloudflare token or backup bucket never silently reaches every tenant. In tenancy mode a process value of
  such a variable is ignored, and removed from the process so that a plugin reading `process.env` cannot find it.
  The plugin `email-imap` cannot be configured in tenancy mode: its `IMAP_HOST` and `IMAP_PORT` name this server's
  own IMAP listener.
- **inherit**: per tenant when set there, otherwise the process value.

Settings are encrypted at rest. The license plan (`MAILFLARE_LICENSE_PLAN`) is a per-tenant setting.

**Signing secret.** What a single install derives from `CF_TOKEN`, `CF_API_KEY` or `INBOUND_WEBHOOK_SECRET` (or
generates into its storage) to sign undo links, sign-in state, calendar replies and the forwarding-loop marker is, in
tenancy mode, a random secret per tenant kept encrypted in the control store. Two tenants never share it, even when the
operator gives them the same values. A tenant created before this existed gets one on first use, so its short-lived
links issued before the upgrade stop working once. With tenancy off nothing changes.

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
| `SMTP_TLS_HOSTS_DIR` | process | Process, network and listeners |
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
| `MAILFLARE_IMPORT_API` | tenant | Operator import API |
| `MAILFLARE_DEFAULT_LOCALE` | tenant | Language before the user picks one (`pt-BR`; default `en`) |
| `COWORKINC_OIDC_ISSUER` | tenant | Single sign-on |
| `COWORKINC_OIDC_CLIENT_ID` | tenant | Single sign-on |
| `COWORKINC_OIDC_CLIENT_SECRET` | tenant | Single sign-on |
| `COWORKINC_OIDC_LABEL` | tenant | Single sign-on |
| `COWORKINC_OIDC_REQUIRED_CLAIMS` | tenant | Single sign-on |
| `COWORKINC_PASSWORD_LOGIN` | tenant | Single sign-on |
| `OIDC_LABEL` | tenant | Single sign-on |
| `OIDC_REQUIRED_CLAIMS` | tenant | Single sign-on |
| `PASSWORD_LOGIN` | tenant | Single sign-on |
| `PLUGIN_ENCRYPTION_KEY` | tenant | Plugin secrets |
| `AUTHENTIK_URL` | tenant | Plugin app-authentik |
| `AUTHENTIK_API_TOKEN` | tenant | Plugin app-authentik |
| `AUTHENTIK_REQUIRED_GROUP` | tenant | Plugin app-authentik |
| `AUTHENTIK_MAX_SUSPENSIONS_PER_HOUR` | tenant | Plugin app-authentik |
| `MAILFLARE_ENCRYPTION_KEY` | tenant | Official plugins |
| `RESEND_SYSTEM_EMAIL_FROM` | tenant | Official plugins |
| `SES_SYSTEM_EMAIL_FROM` | tenant | Official plugins |
| `CF_SYSTEM_EMAIL_FROM` | tenant | Official plugins |
| `SMTP_HOST` | tenant | Official plugins |
| `SMTP_PORT` | tenant | Official plugins |
| `SMTP_SECURITY` | tenant | Official plugins |
| `SMTP_USER` | tenant | Official plugins |
| `SMTP_PASSWORD` | tenant | Official plugins |
| `SMTP_SYSTEM_EMAIL_FROM` | tenant | Official plugins |
| `IMAP_USER` | tenant | Official plugins |
| `IMAP_PASSWORD` | tenant | Official plugins |
| `IMAP_SECURITY` | tenant | Official plugins |
| `IMAP_MAILBOX` | tenant | Official plugins |
| `CF_VIDEO_TOKEN` | tenant | Official plugins |
| `CF_VIDEO_APP_ID` | tenant | Official plugins |
| `CF_VIDEO_PRESET` | tenant | Official plugins |
| `CF_CALL_PRESET` | tenant | Official plugins |
| `CF_VIDEO_SECRET` | tenant | Official plugins |
| `JITSI_DOMAIN` | tenant | Official plugins |
| `JITSI_SECRET` | tenant | Official plugins |
| `TURNSTILE_SECRET_KEY` | inherit | Bot check (Turnstile secret; the site key is baked into the image) |

## Per-tenant backup and restore

A tenant's data is the directory `DATA_DIR/tenants/<id>/`. Its settings, hosts and domains live in `control.sqlite`.

- **Backup.** Suspend the tenant (`suspend <id>`) and wait about 5 seconds for its runtime to close (the server logs
  `Tenant <id>: closed`). Copy the
  directory, then `activate <id>`. A copy taken while the tenant runs may catch the SQLite database mid-write.
- **Settings are not in the tenant directory.** They live encrypted in `control.sqlite`, and the CLI never prints
  their values. A full backup is the tenant directory **plus** `control.sqlite` **plus** `MAILFLARE_TENANCY_KEY`, or
  the tenant directory plus a `config export` file.
- **Restore.** Suspend the tenant, replace the directory, then activate it. Migrations run at start.
- The app's own backup feature (B2/S3) works per tenant, with the tenant's own bucket settings.

## Moving a tenant to its own server

1. `suspend <id>`, and wait for `Tenant <id>: closed` in the server log (about 5 seconds).
2. `config export <id> --out /data/<id>.env`. The file is created new (an existing file is never overwritten) with
   mode 0600, and holds the decrypted settings as `NAME=value` lines, quoted so that Node's `--env-file`, Docker
   Compose `env_file` and dotenv read the same values. A value no quoting can carry (a line break) is not written: the
   CLI names it on standard error, set it by hand. The export also writes the tenant's signing secret to
   `DATA_DIR/tenants/<id>/blobs/config/signing-secret`, where a single install keeps its own, so links the tenant
   issued keep working; the CLI warns when an exported `CF_TOKEN`, `CF_API_KEY` or `INBOUND_WEBHOOK_SECRET` would take
   precedence over it on the new server.
3. Copy `DATA_DIR/tenants/<id>/` to the new server's `DATA_DIR` (it is a complete single-tenant data directory), and
   the env file to the new server's environment (`env_file:` in Compose, or `node --env-file=<id>.env dist/server.mjs`).
   Add the process variables (`PORT`, listeners, certificates) as for any install.
4. Start the new server **without** `MAILFLARE_TENANCY`, check that the admin can sign in and the mail is there, then
   point DNS (A/MX) at it.
5. Delete the env file (it holds secrets). On the old server, `delete <id> --confirm <id>`.

`tests/tenant-leak-lifecycle.test.mjs` does this end to end: export, copy, boot the same build with tenancy off and
`--env-file`, sign in, read the plan and the mail.

## Suspended tenants

- HTTP gets `503 Service unavailable`. Unknown hosts get `404`.
- IMAP and submission logins fail exactly like a wrong password.
- Open sessions are closed when the runtime closes, before its database does: IMAP sessions get `* BYE Service
  unavailable` (a command racing the close gets `NO [UNAVAILABLE]`, never an internal error), submission sessions get
  `421 4.3.2 Service not available`, realtime WebSockets close with code 1012, and open HTTP responses (JMAP event
  streams, SSE) are ended.
- Inbound SMTP answers `451` (try again later) for the tenant's recipients, so senders retry.
- Queues, scheduled jobs and the IMAP change poller stop. Data is kept.
- `activate` opens a new runtime with the current settings; nothing of the old one is reused.

## What is NOT isolated (noisy neighbours)

Tenants share one process, so some limits and resources are shared:

- **Memory and CPU.** One busy tenant (large imports, big mailboxes, heavy IMAP sync) slows the others. Node runs
  JavaScript on one thread, so a long synchronous task (parsing a huge message, for example) delays every tenant.
- **Process-wide connection caps.** `IMAP_MAX_CONNECTIONS`, the per-IP caps for IMAP, submission and inbound SMTP, and
  inbound SMTP's client limit count connections across all tenants. One tenant's clients can use up the caps for
  everyone. The submission hourly limits are per tenant.
- **Shared gates.** IMAP append/parse concurrency gates and the SMTP size limit are process-wide.
- **Mail host name.** `MAIL_HOSTNAME` (the greeting and the default certificate) is shared. With the IMAP plugin,
  `SMTP_TLS_HOSTS_DIR` adds one certificate per host name, so each tenant's mail apps can use their own
  `mail.<domain>` for IMAP and submission. Inbound SMTP (port 25) still has the single certificate.
- **IP reputation.** All tenants send and receive from the same IP. One tenant's spam affects deliverability for all.
- **Build-time values.** `NEXT_PUBLIC_*` values (Turnstile site key, VAPID public key for the browser, uploads and
  realtime flags) are baked into the image.
- **Disk.** All tenants share the volume. There are no quotas.

## Attachments without a copy

Fork only. With the disk bucket, received, imported and IMAP-appended mail keeps its attachments only inside the stored
original (`.eml`): `message_attachments.r2_key` holds a key that starts with `mime-slice/` and names the place in the
original, and the bucket decodes it on read. Drafts, forwarded files and files saved to Drive are real files. An
attachment that is not in the original byte for byte (another encoding, for example) still gets a copy. So does mail
from external accounts (the email-client plugin); `drop-copies` can remove those later.

Mail stored before this keeps its copies until they are dropped, one tenant at a time:

1. Check that the last backup is good.
2. `attachments drop-copies <id>` counts what can go. It changes nothing.
3. `suspend <id>`, wait 5 seconds, `attachments drop-copies <id> --apply`, `activate <id>`. Each copy is compared with
   what the original gives back before it is removed; what does not match is kept.

**Going back to an older image, or moving to S3 or R2 storage:** neither can read `mime-slice/` keys, so those
attachments would not open. Run `attachments restore-copies <id> --apply` on every tenant first, with this image. It
also covers mail that arrived after the update. It exits with 1 when an attachment could not be written back; `kept`
says why.

## Limits and known gaps

- Only the local SQLite database is supported in tenancy mode.
- IMAP and submission logins must use an address on one of the tenant's mail domains. A login name without a domain,
  or an address on a domain no tenant owns, fails like a wrong password.
- Settings changes need a runtime restart (see above).
- There are no quotas, billing, tenant admin UI or per-tenant TLS.
- Next's image optimizer (`/_next/image`) is off on Node (`images.unoptimized`), and the tenancy front answers it with
  404 before Next: its disk cache (`.next/cache/images`) is keyed by URL, not by host, so one tenant's branding image
  could be served to another. The app does not use `next/image`. No other Next cache holds tenant data: there is no
  `unstable_cache`, `"use cache"`, `fetch` cache or ISR page in the app, and the only prerendered routes
  (`/_global-error`, `/manifest.webmanifest`) are the same for every tenant.

## What a tenant admin cannot do

A tenant's admin has the app's admin role inside that tenant only. In tenancy mode they cannot:

- Read or change another tenant's data, settings, sessions or mail, or learn whether another tenant or name exists
  (refusals use the words of a single install).
- Claim a mail domain another tenant holds, a parent or subdomain of one, or a name next to another tenant's HTTP host;
  there is no override in the app.
- Change process-wide settings. Every process or shared variable comes from the server's environment; the per-tenant
  ones come only from `config set` by the operator, never from the app.
- Use routes that act on the whole process. `server/tenancy/admin-routes.tsv` classifies every admin route (`process`,
  `platform` or `tenant`, with a reason); `process` routes answer 404 in tenancy mode (today: `/api/admin/update`, the
  self-update that would read the operator's `GITHUB_UPDATE_TOKEN` and replace the shared image), and
  `tests/tenancy-admin-routes.test.mjs` fails when a new admin route is not classified or a process route lacks the
  guard. `platform` routes (`/api/internal/cron`, `/api/internal/queue`, `/api/queues`) are Workers/Vercel entry
  points that need the platform's own secret and run nothing on Node.
- Suspend, reactivate, rename or delete their tenant, add HTTP hosts, read their settings' values, or issue setup
  links: those are operator commands in the CLI.
- Restore a backup or copy files into another tenant's directory, or reach the control store.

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

## Leak test suite

`tests/tenant-leak-*.test.mjs` boot the built server (`dist/server.mjs`) with two tenants and probe it from outside
over HTTP, IMAP, submission and inbound SMTP. They take a few minutes, so plain `node --test tests/*.test.mjs` skips
them. Run them after a build:

```sh
node scripts/generate-docs-bundle.mjs && MAILFLARE_RUNTIME=node npx next build && node scripts/build-server.mjs
MAILFLARE_TENANT_LEAK=1 node --test tests/tenant-leak-*.test.mjs
```

`TENANT_LEAK_TMP=<dir>` puts the data directories there, `TENANT_LEAK_KEEP=1` keeps them, `TENANT_LEAK_LOG=<dir>`
keeps each server's output. Each file ends by checking that no tenant code ran outside a tenant context.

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
  - `/_next/image`: `404` on every host.
  - `/api/admin/update` (any method): `404`, as if the route did not exist.
- **IMAP / submission**
  - One listener for all tenants. The login address's domain picks the tenant.
  - Suspension: `* BYE Service unavailable` (IMAP), `421 4.3.2` (submission).
  - Another tenant's credentials, an unknown domain and a suspended tenant all answer exactly like a wrong password
    (`NO [AUTHENTICATIONFAILED] Authentication failed` on IMAP, `535` on submission).
- **Inbound SMTP**
  - Each recipient is routed to the tenant owning its domain. One transaction carries one tenant's recipients: the first
    accepted recipient fixes the tenant, and a recipient of another tenant gets `452 4.5.3 Too many recipients for this
    transaction, send the others separately`, which senders retry in a new transaction (RFC 5321 section 4.5.3.1.10).
    A single `DATA` reply cannot report one tenant's acceptance and another's failure, and each tenant must see only
    its own recipients in the message's envelope.
  - An unknown domain gets `550 Relay access denied`, the same as a single-tenant install that does not have it.
  - A suspended tenant gets `451`.
