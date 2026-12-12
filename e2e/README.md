# End-to-end harness (Docker)

Black-box integration tests of the fork in a real container, against real counterparts: Authentik, a mail sink, and
independent client implementations. Everything is driven from outside the app container.

## Stack (`compose.yml`, project name `mfe2e`)

| Service | Image | Role |
| --- | --- | --- |
| `app` | `mailflare-fork:e2e` (built from the repo `Dockerfile`), or `APP_IMAGE` | Mailflare under test. `/data` is a named volume (`APP_VOLUME`), `mem_limit` 1 GB |
| `authentik-server`, `authentik-worker`, `authentik-db` | `ghcr.io/goauthentik/server:2026.8.7`, `postgres:16-alpine` | OIDC provider. No Redis (not needed since 2025.10). Configured by its REST API with the bootstrap token (`lib/authentik.mjs`): three OAuth2 providers/applications (`mf-single`, `mf-alpha`, `mf-beta`), signing key, an `email` mapping returning `email_verified: True`, `offline_access`, back-channel logout URI |
| `caddy` | `caddy:2.10-alpine` | TLS front with a throwaway CA for `mail.e2e.test`, `auth.e2e.test`, `mail.alpha.test`, `mail.beta.test`, `autoconfig.*` |
| `toxiproxy` | `ghcr.io/shopify/toxiproxy:2.12.0` | The app reaches Authentik through it (TLS passthrough), so latency/outages hit the app only; also used to slow the outbound sink |
| `dns` | `coredns/coredns:1.12.0` | Offline resolver for the app: every external name is NXDOMAIN at once (keeps SPF/DKIM/DMARC fast, no DNS to the Internet) |
| `mailpit` | `axllent/mailpit:v1.27` | Outbound sink (`SMTP_URL`) |
| `clients` | `mfe2e-clients:local` (`clients/Dockerfile`) | mbsync (isync), OfflineIMAP 3, Python imaplib/smtplib, msmtp, swaks, python-caldav, vdirsyncer, headless Chromium via playwright-core |

IMAP/submission clients use `mx.e2e.test` (the app's alias); web uses `mail.e2e.test` through Caddy. Every port is bound
to `127.0.0.1` (18443 HTTPS, 18300 app HTTP, 18325 SMTP, 18993 IMAPS, 18465/18587 submission, 18025 Mailpit, 18474
toxiproxy). Network `10.231.77.0/24`.

## Running

```sh
export E2E_RUN_DIR=<a scratch folder>        # secrets, generated env files, results.ndjson (never committed)
node e2e/run.mjs all                         # build images, start, run every scenario, tear down
node e2e/run.mjs up                          # start the shared services only (builds images if missing)
node e2e/run.mjs test a04 a07                # selected scenarios (file-name prefix)
node e2e/run.mjs down                        # remove the stack, its volumes and the app volumes it created (label mfe2e=1)
E2E_KEEP=1 node e2e/run.mjs all              # keep the stack afterwards
```

On Git Bash set `MSYS_NO_PATHCONV=1` when calling `node e2e/run.mjs compose ...` by hand.

Leak suite against the container (scenario B13):

```sh
MAILFLARE_TENANT_LEAK=1 TENANT_LEAK_DOCKER_IMAGE=mailflare-fork:e2e TENANT_LEAK_DOCKER_NETWORK=mfe2e_net \
  TENANT_LEAK_DOCKER_DNS=10.231.77.30 node --test --test-concurrency=1 tests/tenant-leak-*.test.mjs
```

### Runtime (measured on the development machine: 6 vCPU / 12 GB Docker VM)

Measured 2026-12-11: fork image build ~10 min (cold), clients image ~3 min, Authentik first boot ~3.5 min.
Scenarios: A1 <1 min, A2 ~1, A3 ~1, A4 ~15 (300 messages + 130 MB of attachments, then 800 more for D-PIPELINE), A5 ~2.5,
A6 ~4.5 (up to 15 when the machine is busy), A8 ~6, A9 ~2.5, A10 ~4.5, A11 ~1-4, A12 <1, A7 ~75 (offboarding checks run every 5
minutes at the minimum setting), B12-B18 ~4, leak suite (B13) ~4. Whole run (`all`) about 2.5 h on a warm machine. Cold `up` with images present: ~4.5 min; `up` + A1, A2, A6, A12
from empty volumes: 10.5 min.
Part of a long scenario: `E2E_TEST_ARGS="--test-skip-pattern=outage|mass" node e2e/run.mjs test a07`.

Order matters for some scenarios: A11 needs the big mailbox from A4; B16-B18 need the tenancy volume of B12. A7 suspends
SSO accounts and deletes provider tokens on purpose: scenarios after it must not depend on SSO users (A8 sends as a
password-only user). The app container has no swap (memswap_limit = mem_limit).
`test` runs files in name order (a07 before a08).

Results: each scenario appends JSON lines to `$E2E_RUN_DIR/results.ndjson` (`pass`, `fail`, `observed`,
`expected-fail`, `unexpected-pass`).

### Expected failures

`lib/xfail.mjs`: a known defect is asserted as present; the test fails with "unexpected pass" once it is fixed, so the
marker gets removed. Current markers: D-UNKNOWN (A2), D-BCC, D-INVITE, D-MSGID (A3), D-ROTLOST (A7 Q5), D-ONEWAY (A10).
D-PIPELINE (A4), D-STEPUP-BCL (A6), D-STUCK and D-STUCK-TERM (A8), D-OOM (A11, rc2) are asserted as fixed, not expected failures.

## Substitutes for real mail apps

Outlook, Apple Mail and the Gmail app cannot be automated here. The harness uses independent, widely used
implementations instead: mbsync (C) and Python imaplib for IMAP (two unrelated code bases; OfflineIMAP is installed),
msmtp and swaks for submission, python-caldav and vdirsyncer for CalDAV/CardDAV, headless Chromium for the web and
OIDC flows.

### Manual checklist (a human with the real apps)

Not verifiable here; check by hand against a test install before moving a company's mail:

1. **Outlook (Windows/Mac/new Outlook):** add the account by hand (no Autodiscover). Initial sync of a large mailbox
   (>1000 messages: watch for disconnects, see D-PIPELINE); Sent copy duplicated or not; send a **meeting invite** and
   check the recipient sees Accept/Decline (D-INVITE predicts not); reply threading with the server-rewritten
   Message-ID (D-MSGID); 587 STARTTLS vs 465.
2. **Apple Mail (macOS/iOS):** manual IMAP setup; IDLE push on iOS (Apple Mail does not use IMAP IDLE on iOS for
   third-party servers: expect fetch intervals); Calendar invite from Apple Calendar via SMTP; the CalDAV/CardDAV Apple
   profile download.
3. **Gmail app (Android/iOS) "other account":** IMAP sync, sending, Bcc-only mail from a list (D-BCC: refused).
4. **Thunderbird:** autoconfig (A12 fetches and parses the same document and logs in to each advertised server; the
   real Thunderbird wizard is not exercised); folder subscribe/rename; "Save copy in Sent" off.
5. Everything: certificate prompts with a real certificate; behaviour after the server restarts; what users see when
   an account is suspended by offboarding (error wording in each app).
