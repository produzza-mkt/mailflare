# Security notes

How Mailflare handles attachments, sender checks, webhooks, forwarding and app passwords. For admins who assess or operate an installation.

## Attachments

**Mailflare has no antivirus.** It blocks one-click downloads of files that are risky by design:

- SES and Resend mail flagged as infected is dropped.
- Files are judged by name and type: programs, scripts, macro-enabled Office files, double extensions (`invoice.pdf.exe`), hidden text-direction characters, and files that can hide others (HTML, SVG, disk images, archives).
- ZIP files are checked without unpacking, by reading file names (at most 1000 entries and 1 MiB). Password-protected or unreadable archives are flagged.
- A flagged file shows reasons. Download stays off until the user ticks **I understand the risk**. The server answers direct downloads without that with HTTP 409.

It cannot find malware in a normal-looking PDF or image. Add ClamAV or a provider scan in front of the server if you need that.

### Deleted attachments stay in the original message

Deleting an attachment removes the stored file, so it cannot be downloaded, previewed or shared. The original message is not rewritten: **Download original** and the JMAP raw file still contain it. **Delete the whole message** to remove it.

Public share links stop working when the message goes to Trash or Spam, or the mailbox is disabled. They also expire.

## Sender authentication (SPF, DKIM, DMARC)

| Receiving path | Source of results |
| --- | --- |
| Cloudflare | The `Authentication-Results` header written by `mx.cloudflare.net`. Any failure beats a pass. |
| SES and Resend | The provider's verdicts |
| Self-hosted SMTP | Mailflare checks them itself. If DNS takes over 10 seconds, there is no result and mail is delivered. |

The SMTP listener never trusts authentication or `Received` headers written by the sender. It refuses unmanaged domains before accepting the message.

## Webhooks

- URLs must be `https://` on a public host. Redirects are not followed. Old hooks are checked again at delivery.
- Spam and Trash mail does not trigger `message.inbound`.
- A webhook copies mail content out. Creating one, changing its URL, adding events or re-enabling it asks you to confirm your identity. Disabling it or rotating its secret does not.

## Forwarding loop protection

Forwarded mail carries `X-Mailflare-Forwarded`, signed with a server secret (`CF_TOKEN`, `CF_API_KEY` or `INBOUND_WEBHOOK_SECRET`) over the Message-ID and From address. A sender cannot add or copy it to stop forwarding. With none of those secrets, the value is `1`.

## App passwords

An **app password** lets a mail or calendar app sign in without your password or second step. Manage them under **Settings → App passwords**, which shows last use, protocol and IP, and revokes at once.

### Create and limits

- Creating one needs a fresh identity check: password plus code, or passkey, or, with [single sign-on](sso-oidc.md) configured, a forced fresh sign-in at the provider. So does an API key with the `jmap` scope.
- With single sign-on and [offboarding](sso-oidc.md#offboarding), app passwords stop working when their owner is deactivated at the provider (see below).
- 16 random characters, shown once, stored only as a SHA-256 hash.
- Limited to chosen protocols (JMAP; calendar and contacts when an admin turned a sync switch on; IMAP and SMTP submission when the self-hosted listeners are on) and mailboxes. It cannot open the web app or call `/api`.
- Exception: the mobile routes `/api/mobile/push` and `/api/mobile/avatar` accept the `jmap` scope, without the HTTPS check or guess limit.

### HTTPS

- HTTP Basic sign-in never accepts your account password. CalDAV/CardDAV and the IMAP helper accept app passwords only, over HTTPS.
- **JMAP Basic sign-in still works over plain HTTP** (for old LAN and Docker clients). Use a TLS proxy with `TRUST_PROXY` to protect the key.
- Behind a proxy, set `TRUST_PROXY` so `X-Forwarded-Proto: https` is trusted.
- The helper allows plain HTTP only from the same machine, with `Host` `localhost`, `127.0.0.1` or `[::1]`. A local proxy without `TRUST_PROXY` is refused unless it forwards that host.

### Guess limits

- Wrong guesses are limited per client IP (IPv6 by /64); without a known IP, per key.
- **No limit applies** without the rate-limit binding `DEVICE_LOGIN_RATE_LIMIT` or `LOGIN_RATE_LIMIT`.
- Bearer tokens are not rate limited.

### Calendar and contacts sync

- CalDAV (calendar) and CardDAV (contacts) are two separate switches under **Admin → General**, both off by default. While a switch is off, its paths (`/dav/*`, `/.well-known/caldav|carddav`) return 404.
- Only app passwords with **Calendar and contacts**, over HTTPS (HTTP gets 403).
- XML bodies: 256 KiB max; DOCTYPE and processing instructions are refused.
- 600 requests a minute per password (then 503 with `Retry-After`).
- Writes (`PUT`, `DELETE`) also spend 120 a minute per user on their own limiter, `DAV_WRITE_RATE_LIMIT` (503 with `Retry-After`); without the binding writes are not limited.
- Per user: 50 MB of calendar data and 5000 contacts or 20 MB of cards. A write past a limit gets 507; replacing a resource with a smaller one is always allowed.

### IMAP and SMTP submission (self-hosted)

Off by default (`IMAP_ENABLED`, `SUBMISSION_ENABLED`; Docker/Node only). Setup and proxy notes: [Docker](deploy-docker.md#mail-apps-imap-and-smtp-submission-optional).

- **Login.** Only app passwords with the `imap` or `submission` protocol, never the account password (`LOGIN`/`AUTHENTICATE PLAIN` on IMAP, `AUTH PLAIN`/`LOGIN` on SMTP). The user name must be an address of a mailbox the key covers.
- **TLS.** No password travels without TLS. Ports 993 and 465 are TLS from the first byte, and 143/587 offer no login mechanism until STARTTLS. Plain login exists only for local tests on a loopback bind. TLS 1.2 is the minimum, and the certificate is `SMTP_TLS_KEY`/`SMTP_TLS_CERT`, re-read every 10 minutes.
- **Guessing.** Wrong passwords share the app-password guess budget with CalDAV and JMAP: 10 a minute per client address (IPv6 by /64). Each failure is answered after one second. Five failed logins end an IMAP connection and three end an SMTP one. A connection must log in within 2 minutes (IMAP) or 30 seconds (SMTP). **Behind a TCP proxy every client shares the proxy's address**, and so one budget; publish the ports directly.
- **Connections and size.**
  - IMAP: 500 connections per process, 30 per address and 20 per account. Lines, literals and queued commands are capped, as is the command rate (100/s). Each FETCH may return at most 128 MB.
  - IMAP uploads (APPEND) are capped at `IMAP_MAX_MESSAGE_SIZE`, and the process spends at most 512 MiB on them at once.
  - Idle timeout: 60 s before login and 30 min after.
  - Submission: 100 connections per process and 10 per address. Message data has a process-wide memory budget, and messages are capped at 36 MiB.
- **Revocation.** The key is re-checked every minute and before every write (IMAP) or every message (SMTP). Revoking it or disabling the user ends the session. Removing a sharing ends access to that mailbox at the next command.
- **Not a relay.** Nothing is accepted before login. `MAIL FROM` and the `From` header must be addresses the login may send as. Mail goes through the web app's sending code (provider, DKIM, suppression list, limits, Sent copy). There are per-account hourly caps (`SUBMISSION_MAX_PER_HOUR`, `SUBMISSION_MAX_RECIPIENTS_PER_HOUR`), at most 50 recipients and 60 transactions a minute per connection. An `email.submit` audit entry is written.
- **Permissions.** These are the web app's, re-checked per command:
  - read-only shared mailboxes stay read-only;
  - moving or expunging mail needs full access;
  - other users' private drafts are invisible.
- **Authentication results.** A message added by a mail app (APPEND, COPY) keeps the bytes the app sent, so its `Authentication-Results` headers are not trusted. Mailflare shows SPF/DKIM/DMARC only for messages it received itself.
- **Logs.** Each failed login writes one line (`IMAP login failed ip=… reason=…`) for fail2ban; passwords are never logged. Successful logins write an audit entry at most once an hour per key and address.

### When keys are revoked

Changing or resetting the password, changing two-step sign-in, an admin reset, or **Sign out everywhere** deletes every key: app passwords, mobile, API, MCP and admin keys, and calendar links. Sends waiting for approval from those keys are cancelled.

Creating a key that reaches mail or administers the install needs a fresh identity check.

## Offboarding

Disabling an account in **Admin → Accounts** ends its access at once:

- every web session and every key is refused (app passwords on IMAP, SMTP submission, JMAP and CalDAV/CardDAV, API, MCP and admin keys);
- open IMAP and submission connections close within 60 seconds;
- mail for the account is still stored.

With [single sign-on](sso-oidc.md), people are usually managed at the provider instead. Without more, deactivating someone there changes nothing in Mailflare: their sessions and app passwords keep working until an admin also disables the account here.

`OIDC_OFFBOARDING=1` closes that gap ([details, delays and limits](sso-oidc.md#offboarding)):

- Mailflare checks every account bound to a provider identity with the provider's refresh token, every 15 minutes by default.
- It suspends (disables, reversibly) an account the provider definitively refuses, after a grace period, or at once when a back-channel logout corroborates the refusal.
- Provider outages, errors and many refusals at once never suspend anyone, and the primary admin is exempt.

Accounts that have not signed in through the provider since the switch are not covered, and the admin listing shows them.

## Related

- [API](api.md)
- [Spam protection](spam-protection.md)
- [Report a vulnerability](../.github/SECURITY.md)
