# Outbound delivery

This fork makes outbound mail reliable. A provider failure that is only temporary ends in delivery, without duplicates. A message that may already have gone out is never sent a second time. The admin is told when a provider quota runs low.

This page covers:

- delivery states and what the user sees;
- the retry schedule and the rule for ambiguous outcomes;
- the lease and the sweep;
- draining at shutdown;
- the optional secondary provider;
- usage counters and quota alerts;
- Amazon SES tenant isolation;
- the hourly sending ceiling;
- runbooks.

Code:

| Module | Purpose |
|---|---|
| `src/lib/email/outbound-outcome.ts` | Classifies provider outcomes |
| `src/lib/email/outbound-delivery.ts` | Schedule and lease |
| `src/lib/email/outbound-sweep.ts` | Delivery sweep |
| `src/lib/email/outbound-failover.ts` | Secondary provider and breaker |
| `src/lib/email/outbound-usage.ts` | Counters and alerts |
| `src/lib/email/outbound-ceiling.ts` | Sending ceiling |
| `src/lib/aws/ses-tenant.ts` | SES tenants |

Migrations (fork lane, see [fork migrations](fork-migrations.md)):

| Migration | Tables |
|---|---|
| `9010_outbound_delivery` | `outbound_delivery` |
| `9011_outbound_usage` | `outbound_usage`, `outbound_quota`, `outbound_alerts` |
| `9012_outbound_failover` | `domain_sending_fallback`, `outbound_breaker` |
| `9013_outbound_ceiling` | `outbound_sends` |

## Outcomes

Every provider call ends in one of four outcomes.

| Outcome | Examples | What happens |
|---|---|---|
| **accepted** | 2xx. This includes a 2xx whose body could not be read. | Sent. The provider that carried the message is recorded in `outbound_delivery.provider`. |
| **permanent** | Resend 4xx validation, 403 domain not verified, 409 idempotency conflict. SES `MessageRejected`, `MailFromDomainNotVerifiedException`, `BadRequestException`. Cloudflare final codes. | Failed at once. `message.failed` fires once. |
| **temporary** | 429 (rate limit or quota), 5xx. A connection refused or reset before the request was sent. Invalid credentials. SES `TooManyRequestsException`, `LimitExceededException`, `SendingPausedException`, `AccountSuspendedException`. | Retried on the schedule below. The secondary provider may take the message. |
| **ambiguous** | Timeout (120 s), or a connection lost after the request was sent. An unknown error from the Cloudflare binding. | The [ambiguity rule](#ambiguous-outcomes) applies. |

Each temporary outcome has a scope: `rate`, `quota`, `account` or `outage`. The scope sets how long the [breaker](#secondary-provider-and-circuit-breaker) keeps a provider out.

## States and what the user sees

| Job (`outbound_jobs.status`) | Delivery (`outbound_delivery.state`) | Message | User sees |
|---|---|---|---|
| `queued` / `sending` | `pending` / `sending` | queued | "Sending…" |
| `retrying` | `retrying` | queued | Composer notice: "Not sent yet. Mailflare keeps trying automatically: *reason*". `GET /api/messages/:id/send-status` returns `delivery` with state, reason, attempts and next attempt. |
| `sent` | `sent` | sent | Sent |
| `failed` | `failed` | failed | Failed, with the reason |
| `failed` | `unconfirmed` | failed | Failed: "The sending service did not confirm this message and may have delivered it. It was not sent again, to avoid a duplicate; check with the recipient before resending." |

How each channel reports a temporary or ambiguous outcome on an immediate send. None of them treats it as an error.

| Channel | Answer |
|---|---|
| Web and API | `200` with `retrying: true` or `unconfirmed: true`, plus `deliveryNote` |
| JMAP | `created` |
| SMTP submission | `250`. The client must not send the message again: Mailflare owns it now. |

`message.failed` fires exactly once, and only when a job reaches `failed` or `unconfirmed`. The guarantee comes from the conditional job update that ends the job. For an unconfirmed message the payload carries `uncertain: true`.

## Retry schedule

| Rule | Value |
|---|---|
| First retry | 30 s |
| Growth | Doubles each time: 30 s, 1 min, 2 min, 4 min and so on |
| Cap | 1 hour between tries |
| Jitter | ±20% |
| Retry window | `OUTBOUND_RETRY_HOURS`: default 24, clamped to 1–72, counted from the first attempt |

The schedule bends to what the provider says:

- A `Retry-After` header pushes the next try out.
- A known quota reset pushes it out too. For example, Resend's daily quota resets at UTC midnight.
- A try that would land after the window's end is moved to the deadline, so there is always a last try.

When the window closes, the job fails, unless an earlier attempt was ambiguous (see below).

Why this schedule:

- Most outages and rate limits clear within minutes, and the early retries catch them.
- Hourly retries over a day cover a long provider outage or a daily quota without hammering the provider.
- 24 hours also matches the life of a Resend idempotency key (next section).

## Ambiguous outcomes

An ambiguous outcome means the provider may hold the message. Mailflare never risks a duplicate.

**Resend** honours an `Idempotency-Key` for 24 hours.

- The key is the job id, and the body is byte-identical on every attempt: the RFC Message-ID is minted once and stored in `outbound_delivery.rfc_message_id`.
- A retry is therefore a no-op if Resend already holds the message.
- Mailflare retries ambiguous Resend attempts only within 23 hours of the first ambiguous one. That leaves an hour of margin before the key expires.
- After that, the job ends `unconfirmed`.

**SES, SMTP and the Cloudflare binding** have no idempotency.

- The job ends `unconfirmed` at once and is never sent again.

**After any ambiguous attempt:**

- The job is pinned to the provider that may hold it, so it never fails over.
- The job can end only `sent` or `unconfirmed`, never a plain `failed`.

## Lease and sweep

Claiming a job is a conditional update from `queued` or `retrying` to `sending`. The claim writes a lease in `outbound_delivery`:

- `lease_owner` and `lease_expires_at`: 15 minutes ahead.
- `call_started_at`: set just before the provider call.

Every later write is fenced on `lease_owner`. A worker that lost its lease changes nothing.

The **delivery sweep** runs once, one second after the server starts, and then every minute (the scheduled job "Outbound delivery sweep"). It works on 25 jobs per pass, in each tenant's own database:

- **Expired lease.** If the provider was called (`call_started_at` set), the attempt counts as ambiguous. Otherwise it counts as temporary.
- **`retrying` job more than 60 s past due**, or with no delivery row: the sweep wakes it.
- **`queued` job never claimed**: the sweep wakes it after 2 minutes for an immediate send, or 5 minutes for a scheduled one.
- **Job from before this feature** that is `sending` with no delivery row: the sweep treats it as an expired lease with the provider called, so it ends `unconfirmed`.

## Draining at shutdown

On SIGTERM or SIGINT the self-hosted server drains outbound mail before it exits (`server/runtime/shutdown.ts`):

1. **Nothing new is claimed.** The queues stop starting jobs and the scheduler stops. Once the runtime's outbound queue is stopped, no send claims a job, whatever started it.
2. **Queued jobs stay queued.** A send that arrives during the drain (a request on a connection still open, an SMTP submission session finishing, an automatic reply from inbound mail being processed) is stored as usual and answered as accepted (`retrying: true`, SMTP `250`), but not claimed. Its wake-up is written to `queue.sqlite`, so it goes out right after the restart. A queue consumer that had started just before the signal does the same. The delivery sweep is the fallback.
3. **Claimed sends get to finish.** Sends already `sending`, from the queue or from a request, have up to `OUTBOUND_DRAIN_SECONDS` (default 25) to end. One that finishes in time is `sent` (or `retrying`, `failed`, `unconfirmed`, as usual).
4. **Then the process exits**, sooner if nothing is left. A send still running then keeps its lease: after the restart the sweep settles it as described above (ambiguous if the provider was called, so never sent twice).

IMAP, SMTP submission and the HTTP server close as before (IMAP up to 4 s, submission up to 2 s, everything within 8 s of the signal); they neither shorten the drain nor stretch it: an open WebSocket keeps the HTTP server from closing, so with no send in flight the process still exits after 8 s. Once the drain settles, the HTTP side gets about a second more so the answer of a send it waited for is written. `OUTBOUND_DRAIN_SECONDS=0` waits for no send. A second signal exits at once.

Why accept during the drain instead of answering `503`: the claim is the one point every channel goes through (web, API, JMAP, SMTP submission, automatic replies), and a send that is stored but not claimed cannot be duplicated. A `503` would only cover HTTP, and the HTTP listener already stops accepting connections at the signal.

**The orchestrator must wait longer than the drain.** Docker's default stop timeout is 10 s: set `stop_grace_period` above `OUTBOUND_DRAIN_SECONDS` (for example `40s` for the default 25), or the container is killed mid-drain and what was in flight ends `unconfirmed`.

## Secondary provider and circuit breaker

A domain may name a secondary provider: Resend or SES, other than its primary.

Endpoint `GET|PUT /api/domains/:id/sending/fallback`:

- `GET` shows the secondary and, for each possible one, its DNS records and whether it verifies.
- `POST {provider}` registers the domain with that provider and publishes its DNS records, so it can verify.
- `PUT {provider}` enables one. It is refused unless that provider has credentials and has verified the domain's DNS (DKIM and return path).
- `PUT {provider: null}` removes it.

The secondary uses that provider's existing credentials in this install.

**Failover**

- Mailflare fails over only after the primary **certainly** did not take the message, that is, after a temporary outcome.
- It never fails over after an ambiguous outcome, and never for a job pinned by an earlier ambiguous attempt.
- If the secondary then refuses permanently (for example, its DNS broke), the message keeps waiting for the primary rather than failing.

**Breaker** (one per provider, kept in the tenant database)

- It opens after a quota or account refusal, after 3 temporary failures within 10 minutes, or when a probe fails.
- A 4xx answer to one recipient (`RCPT TO`, other than 421) is retried, but it does not count toward the breaker.
- While open, mail goes straight to the secondary.

How long a provider stays out:

| Cause | Cooling time |
|---|---|
| Quota | Until the reset, or 1 h |
| Account problem | 15 min |
| Rate limit | `Retry-After`, or 1 min |
| Outage | 2 min, doubling up to 30 min |

When the cooling time ends, a single message probes the primary. A success closes the breaker. A failure reopens it.

## Usage counters and quota alerts

**Counters.** Each provider's messages and recipients are counted per UTC day and month in `outbound_usage`.

**Reconciliation.** Quota readings (`outbound_quota`) come from:

- Resend's `x-resend-daily-quota` / `x-resend-monthly-quota` headers on every send;
- Resend `GET /usage`, which needs a full-access key;
- SES `GetAccount` (`SendQuota`). For SES, recipients are what count against the quota.

The scheduled job "Outbound quota reconcile" asks the providers every 5 minutes, and at most every 30 minutes per provider.

**Alerts.** Thresholds come from `OUTBOUND_QUOTA_ALERTS`: default `80,100`; `off` disables them. Each threshold fires once per provider, scope and period. A quota refusal from the provider raises the 100% alert at once. Alerts go through channels that do not depend on the failing provider:

- a banner on admin pages (`outbound_alerts`, dismissable);
- an `outbound.quota` webhook to every admin;
- a log line.

`GET /api/admin/outbound` returns usage, alerts and queue counts; `POST {acknowledge: id}` dismisses an alert. The operator CLI `tenancy outbound <tenant>` prints the same as JSON.

Not done: an alert e-mail sent through the other provider.

## Amazon SES tenant isolation

Tenants that share one AWS account can still be kept apart in SES.

| Setting (tenant scope) | Effect |
|---|---|
| `SES_TENANT_NAME` | Named as `TenantName` on every SES send. When a domain sets up SES sending, Mailflare creates the SES tenant (`SuppressionScope: TENANT`, so its suppression list is its own) and associates the domain identity with it. The bounce feed uses the SNS topic `mailflare-feedback-<tenant>`. |
| `SES_CONFIGURATION_SET` | Named as `ConfigurationSetName` on every send, and associated with the SES tenant. |

SES refuses a send that names a tenant unless every resource it references is associated with that tenant. Domains set up for SES before `SES_TENANT_NAME` was set need **Set up SES sending** run again.

The bounce and complaint feed was already correct per tenant. A tenant records a suppression only for sender domains it owns, so events reaching another tenant are ignored. The per-tenant topic also stops tenants from receiving each other's events at all.

## Sending ceiling

Every `sendEmail` takes a slot in `outbound_sends`. That covers web, API, JMAP, SMTP submission and automatic replies.

| Setting | Default | Scope |
|---|---|---|
| `OUTBOUND_MAX_PER_HOUR` | 200 messages | Per account |
| `OUTBOUND_MAX_RECIPIENTS_PER_HOUR` | 5 × messages | Per account |
| `OUTBOUND_TENANT_MAX_PER_HOUR` | 2000 messages | Per tenant |

`0` disables a ceiling. The window slides over the last hour.

When a send is over a ceiling:

- Nothing is stored.
- The sender gets `429` (web and API), `451` (SMTP) or `forbiddenToSend` (JMAP), with the time to wait.
- Admins get one alert per account or tenant per hour, through the banner, the webhook and a log line.

The ceiling counts automatic mail as well (invitations, booking confirmations). Automatic replies have their own quota, below.

SMTP submission keeps its in-memory `SubmissionLimiter` as well. The ceiling lives in the database instead, so it holds across processes and restarts, and per tenant.

**Order of the check.** A send counts the window, stores its slot, then counts again over the slots up to its own (ties broken by id). So the slot is reserved before the final count, and concurrent sends see each other. A send that is over gives its slot back, and nothing is stored.

**Recipients.** A recipient entry is one address. An entry holding a comma-separated list is split first, so each address counts toward the recipient ceiling on its own. A repeated address in the same field is dropped.

**Automatic replies.** They have a quota of their own: 20 per account per hour, and 200 per tenant per hour (the whole instance without multi-tenancy). They count apart from the account's and the tenant's ceilings, so they cannot use up what people send by hand. An automatic reply is not sent in answer to mail whose DMARC check failed.

## Settings

| Variable | Scope | Default |
|---|---|---|
| `OUTBOUND_RETRY_HOURS` | inherit | 24 |
| `OUTBOUND_DRAIN_SECONDS` | process | 25 |
| `OUTBOUND_QUOTA_ALERTS` | inherit | `80,100` |
| `OUTBOUND_MAX_PER_HOUR` | inherit | 200 |
| `OUTBOUND_MAX_RECIPIENTS_PER_HOUR` | inherit | 5 × the above |
| `OUTBOUND_TENANT_MAX_PER_HOUR` | inherit | 2000 |
| `SES_TENANT_NAME` | tenant | none |
| `SES_CONFIGURATION_SET` | tenant | none |

## Runbooks

### Provider down

1. **Look at the state.** Messages show "Not sent yet…" and nothing is lost. Run `tenancy outbound <tenant>`, or call `GET /api/admin/outbound`, for the retrying count. The log shows `Outbound job …: temporary provider failure, retrying at …`.
2. **With a secondary configured,** mail is already moving through it: the breaker opened. Check the log line `Outbound provider X kept out until …`.
3. **Without one,** you can add a secondary for the affected domains. It must be verified first: publish its DNS records from `GET /api/domains/:id/sending/fallback`, then `PUT`. New attempts use it. Jobs pinned by an ambiguous attempt stay on the primary.
4. **If the outage will outlast the retry window** (`OUTBOUND_RETRY_HOURS`), raise the window (up to 72) before jobs start failing.
5. **After recovery,** the probe closes the breaker by itself. Messages marked `unconfirmed` need a human check with the recipient: never bulk-resend them.

### Account suspended or quota exhausted

1. You see a 100% quota alert, or a refusal with `account` scope in the log (`AccountSuspendedException`, `SendingPausedException`, or a Resend 401 / `suspended_api_key`).
2. Messages keep retrying for the retry window. With a secondary, they fail over at once.
3. Resolve the account with the provider: billing, a sending review, or a quota raise. For SES, a paused tenant affects only that tenant.
4. If the account will not come back within the window, make the secondary the primary for the affected domains, or raise `OUTBOUND_RETRY_HOURS`.
5. Dismiss the alert once it is resolved. A new period raises a fresh one if needed.
