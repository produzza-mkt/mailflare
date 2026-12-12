# Single sign-on (OpenID Connect)

Let people sign in to Mailflare with an OpenID Connect provider such as Authentik or Keycloak. Mailflare is the relying party: it uses the provider's discovery document and the authorization code flow with PKCE (S256), `state` and `nonce`. Password, passkey and authenticator sign-in keep working unless you turn password sign-in off.

Configuration is by environment variables only. Nothing changes while `OIDC_ISSUER` is unset.

## Before you start: trust

A person signs in with their password (or passkey) **or** with the provider, and both reach the same account. Once linked, the account is **bound** to the provider identity: the token's issuer (`iss`) and subject id (`sub`). An account's **first** provider sign-in finds it by email address: the provider's ID token must carry `email` and `email_verified: true`, and the address is compared, ignoring case, with the account's sign-in address. Email alone never binds an existing account: one with a password confirms it first, one without is pre-bound or linked from an open session (see [Binding](#binding)).

From then on:

- The account is found by `iss` + `sub`, whatever email the token carries. Renaming someone at the provider keeps their sign-in working.
- A token whose verified email names the account but whose `sub` (or issuer) differs is refused ("wrong account").
- One provider identity can be bound to one account only.

**Mailflare still believes what the provider says about email addresses** for a new account (`OIDC_AUTO_PROVISION`). Only configure a provider you control, restrict the application to the people who should use it (in Authentik, a policy binding of a group to the application), and make sure its users cannot set or change their own address. Mailflare cannot tell whether the provider really verified an address: in Authentik, a scope mapping that returns `"email_verified": True` asserts it for every address an administrator typed.

### Binding

Nothing is bound, no refresh token is stored and no suspension is lifted until the sign-in is complete: the provider, the password confirmation below when one is asked for, and the account's own second step when it needs one. Until then the provider sign-in waits, for at most ten minutes, under a single-use token (`oidc_pending_logins`).

The first provider sign-in of an account that is not bound yet:

| Account | What happens |
| --- | --- |
| Has a password (any role, the primary admin included) | The sign-in page asks for the account's **current password** to confirm it is the person's own account (`POST /api/auth/oidc/link`). One guess per provider sign-in: a wrong password ends it, and the person starts again at the provider. The usual second step follows if the account needs one. `OIDC_DISABLE_PASSWORD_LOGIN` does not block this confirmation. |
| Administrator without a password (passkeys only) | Refused with "This administrator account is not linked to single sign-on yet" (`admin_link_required`). The admin signs in with a passkey and links through [Confirming your identity](#confirming-your-identity), or the primary admin pre-binds the account. |
| Ordinary account without a password (passkeys only) | Refused with "This account is not linked to single sign-on yet" (`link_required`), whatever its second-step settings and `OIDC_TRUST_MFA`: nothing proves it is the person's own account. The person signs in with a passkey and links through [Confirming your identity](#confirming-your-identity), or the primary admin pre-binds the account. |

Other ways to bind:

- **From an open session.** A signed-in person who confirms a change with the provider ([Confirming your identity](#confirming-your-identity)) binds the account, if the provider asserts the same verified address. The session is the proof.
- **Pre-binding by the primary admin.** `POST /api/admin/oidc/accounts` with `{"userId": "...", "action": "bind", "subject": "<sub>", "stepUpToken": "..."}` binds an unbound account to the `sub` the provider gives that person, under the configured issuer (`issuer`, if sent, must equal `OIDC_ISSUER`). It needs a confirmation (`admin.oidc_bind`, for that account) and is recorded as `auth.oidc_bound`. The account is `unmonitored` until the person signs in through the provider. In Authentik, the `sub` depends on the provider's **Subject mode** (by default a hash of the user id: read it from a token or the user's consent). There is no screen for this yet.

Two cases wait for the primary admin:

- An account **imported** without an `oidcSubject` (no binding) stays locked out of single sign-on until an admin binds it (pre-binding above).
- An account with `requireSecondFactor` that has **no TOTP** cannot bind itself unless `OIDC_TRUST_MFA` is on: the provider's sign-in cannot stand in for the second step, so it is refused (`secondFactorUnavailable`) and the admin pre-binds it.

**Residual risk (pre-binding).** Before pre-binding, the check that nobody has signed in to the account cannot see an API key or app password that was used and then revoked (DAV and JMAP only, or the `legacy` and `mcp` kinds), nor evidence that has already left the audit retention. Closing that would take a persistent marker, which needs a migration; it is left out of rc2.

To move accounts to another provider (a new issuer), the primary admin unbinds them (see [the admin listing](#admin-listing-and-audit-trail)). Their next sign-in binds them again under the rules above. An auto-provisioned account has a random password nobody knows, so after an unbind only a pre-binding (or a password reset) links it again.

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `OIDC_ISSUER` | unset | Issuer URL, exactly as in the provider's discovery document. Turns SSO on. Must be `https://` (`http://` only for `localhost`). |
| `OIDC_CLIENT_ID` | unset | Client id. Required. |
| `OIDC_CLIENT_SECRET` | unset | Client secret (confidential client). Required. |
| `APP_URL` | | Required with SSO. The redirect URI is `<APP_URL>/api/auth/oidc/callback`. |
| `OIDC_SCOPES` | `openid email profile` | Requested scopes. `openid` is always added. |
| `OIDC_BUTTON_LABEL` | unset | Provider name, shown as "Sign in with <label>". Without it: "Sign in with single sign-on". |
| `OIDC_AUTO_PROVISION` | off | `1` creates accounts at first sign-in. See [New accounts](#new-accounts). |
| `OIDC_DISABLE_PASSWORD_LOGIN` | off | `1` turns password sign-in off. See [Turning password sign-in off](#turning-password-sign-in-off). |
| `OIDC_TRUST_MFA` | off | `1` counts the provider's sign-in as the second step. See [Two-step sign-in](#two-step-sign-in). |
| `OIDC_OFFBOARDING` | off | `1` checks every bound account at the provider and suspends the ones it no longer accepts. Also adds `offline_access` to the scopes. See [Offboarding](#offboarding). |
| `OIDC_ACCESS_CHECK_MINUTES` | `15` | How often each account is checked, in minutes (5 to 1440). |
| `OIDC_REVOCATION_GRACE_MINUTES` | `15` | How long a refusal must persist before the account is suspended, in minutes (0 to 1440). |
| `OIDC_OFFBOARDING_MAX_PER_HOUR` | `5` | Above this many refusals within an hour, nobody is suspended. See [When the provider is the problem](#when-the-provider-is-the-problem). |
| `OIDC_OFFBOARDING_AUTO_REINSTATE` | on | `0` keeps a suspension until an admin lifts it. By default, the person's next provider sign-in lifts it. |
| `OIDC_OFFBOARDING_PRIMARY_ADMIN` | off | `1` lets offboarding suspend the primary admin too. Off, the primary admin stays the break-glass account. |
| `OIDC_BACKCHANNEL_LOGOUT` | off | `1` accepts back-channel logout tokens at `<APP_URL>/api/auth/oidc/backchannel-logout`. |

`1`, `true`, `yes` and `on` all switch a flag on. `0`, `false`, `no` and `off` switch off a flag that is on by default. A number that cannot be read falls back to its default, and one outside its range is clamped to the range.

With [multi-tenancy](multi-tenancy.md) on, every `OIDC_*` setting is per tenant (`config set <tenant> NAME=value`). Each tenant has its own provider, bindings, checks and logout endpoint, on its own host names.

On Docker and Node, set them in `.env.docker`. On Cloudflare Workers, add them as variables, and `OIDC_CLIENT_SECRET` as a secret (`npx wrangler secret put OIDC_CLIENT_SECRET`). On Vercel, add them as environment variables.

If the configuration is incomplete, the server logs which setting is wrong, the button is hidden, and password sign-in stays available even with `OIDC_DISABLE_PASSWORD_LOGIN=1`.

## Authentik example

1. In Authentik, open **Applications → Providers → Create** and choose **OAuth2/OpenID Provider**.
2. Settings:
   - **Client type**: Confidential.
   - **Redirect URIs**: Strict, `https://mail.example.com/api/auth/oidc/callback` (your `APP_URL` plus `/api/auth/oidc/callback`).
   - **Signing Key**: choose a certificate (for example the self-signed one Authentik creates). **This is required.** Without a signing key Authentik signs ID tokens with HS256 and the client secret; Mailflare accepts only public-key signatures (RS256, RS384, RS512, PS256, ES256, ES384) and refuses those tokens.
   - **Scopes**: keep `openid`, `email` and `profile`.
   - **Include claims in id_token**: on. Mailflare reads `email`, `email_verified` and `name` from the ID token and does not call the userinfo endpoint.
3. Create an **Application** that uses this provider. Its slug goes into the issuer URL.
4. **Verified email.** Since Authentik 2025.10 the `email` scope reports `email_verified: false` unless you set up email verification ([Authentik: verify email addresses](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/verify-email-address/)). Mailflare refuses unverified addresses. Either verify addresses in Authentik, or, if only administrators set users' email addresses, use a custom scope mapping for `email` that returns `"email_verified": True`. Older Authentik versions always returned `true`.
5. Set Mailflare's environment:

   ```bash
   APP_URL=https://mail.example.com
   OIDC_ISSUER=https://auth.example.com/application/o/mailflare/
   OIDC_CLIENT_ID=<client id from Authentik>
   OIDC_CLIENT_SECRET=<client secret from Authentik>
   OIDC_BUTTON_LABEL=Authentik
   ```

   Authentik's issuer ends with a slash. Copy it from the provider's overview page, or from the `issuer` field of `https://auth.example.com/application/o/mailflare/.well-known/openid-configuration`.
6. Restart Mailflare. The sign-in page now shows **Sign in with Authentik**.
7. For [offboarding](#offboarding), also do the following:
   - **Scopes:** add the `offline_access` scope mapping (authentik default OAuth Mapping: OpenID `offline_access`) to the provider's selected scopes. Authentik issues a refresh token only when it is both requested and allowed. Without it, accounts are bound but [unmonitored](#what-is-not-covered), and the server log says so at each sign-in.
   - **Token validity:**
     - Keep **Refresh token validity** well above seven days (the default is 30 days). Mailflare treats a refusal of a token unused for seven days as "may have expired on its own", not as a revocation.
     - Keep **Refresh token threshold** at its default (0: a new refresh token on every use).
     - **Access token validity** does not matter here.
   - **Back-channel logout** (Authentik 2025.8 and later, marked preview there):
     - Set **Logout URI** to `https://mail.example.com/api/auth/oidc/backchannel-logout`.
     - Set **Logout Method** to **Back-channel**. In 2025.8 the field is called **Back-channel logout URI**.
     - Keep a **Signing Key** selected. Without one, Authentik signs logout tokens with HS256, which Mailflare refuses.
   - Set Mailflare's environment:

     ```bash
     OIDC_OFFBOARDING=1
     OIDC_BACKCHANNEL_LOGOUT=1
     ```

   - Restart Mailflare, and ask everyone to sign in once through Authentik. That sign-in gives Mailflare their refresh token.

Other providers work the same way. They must publish a discovery document, support the authorization code flow with PKCE S256 and `client_secret_basic` or `client_secret_post`, and put `email` and `email_verified` in the ID token.

## How sign-in works

1. The button opens `/api/auth/oidc/start`, which sends the browser to the provider. State, nonce and PKCE verifier stay in a signed, httpOnly cookie, `__Host-ep_oidc_flow`, for ten minutes. The sign-in result travels in `__Host-ep_oidc_result` (five minutes). Both are `__Host-` cookies, so a sibling subdomain cannot plant one. Starting a second sign-in in another tab replaces the first.
2. The provider sends the browser back to `/api/auth/oidc/callback`. Mailflare checks `state`, checks the response's `iss` when the provider sends one (RFC 9207) against the discovered issuer (and requires it when the discovery document announces `authorization_response_iss_parameter_supported: true`; Authentik 2026.11 does not announce it), exchanges the code with the client secret and the PKCE verifier, and validates the ID token: the signature against the provider's keys, issuer, audience (and `azp` when there are several audiences), expiry, issue time (60 seconds of clock difference allowed) and nonce.
3. The account is found by its bound `iss` + `sub`, or, for its first provider sign-in, by its verified email (see [trust](#before-you-start-trust)); an unbound account with a password asks for it first (see [Binding](#binding)). A disabled or deleted account is refused. The exception is an account offboarding suspended, which this sign-in reinstates unless `OIDC_OFFBOARDING_AUTO_REINSTATE=0` (see [Coming back](#coming-back)).
4. If the account requires a second step, the usual code or passkey screen follows (see below). Then, or right away without one, Mailflare binds the account if needed, reinstates it if offboarding suspended it, stores the refresh token, and signs the browser in, exactly like a password sign-in.

Errors from the provider or the checks return to the sign-in page with a short message. The provider's own error text is never shown or logged.

## New accounts

Without `OIDC_AUTO_PROVISION`, someone with no account sees "There is no account for this email address". An administrator creates the account first, with the same address.

With `OIDC_AUTO_PROVISION=1`, the first sign-in creates an ordinary user account, through the same path as **Admin → Accounts → Create**:

- Only for an address on a domain of this installation. The domain's owner acts as the creating administrator and must be allowed to manage accounts (the primary admin always is). Addresses on other domains are refused.
- The local part must be one the admin form accepts (no `+`).
- A license seat must be free. Without account management in the license, nothing is created.
- The account gets a mailbox for exactly that address, and the name from the `name` claim.
- The account also gets a long random password that nobody is ever shown. The database requires every account to keep a password or a passkey, and an SSO identity does not count as one. The person can later set a password with a reset link (unless password sign-in is off), or an administrator can.

## Two-step sign-in

By default, an account that requires a second step (an authenticator code or a passkey) still needs it after SSO, through the usual login challenge. The provider's sign-in replaces only the password.

With `OIDC_TRUST_MFA=1`, the provider's sign-in also counts as the second step. Use this when the provider enforces its own two-step sign-in.

## Confirming your identity

Some changes ask you to confirm your identity first, for example creating an app password. With SSO configured, **Settings → App passwords** also offers **Confirm with <provider>**. Mailflare sends you to the provider with a forced fresh sign-in (`prompt=login`, `max_age=0`; Authentik honours both and reports `auth_time`), checks that the ID token's `auth_time` is no older than the moment you clicked, and that the provider account is the signed-in account's bound identity (same `iss` + `sub`). If the account is not bound yet, it checks for the same verified email instead, and binds the account once the confirmation's own rules (below) passed. It then issues the same single-use, ten-minute confirmation as the password and passkey paths, bound to this session, this change and your current security settings. The page restores the form and creates the app password.

The same rules as the password path apply:

- An account that requires a second step also enters an authenticator code, unless `OIDC_TRUST_MFA` is on.
- Turning the authenticator off always needs one of its codes.
- An account whose second step is only a passkey confirms with the passkey.

This is how an account that signs in only through SSO creates app passwords for mail, calendar and contacts apps, including IMAP and SMTP submission ones when those listeners are on: the protocols and mailboxes chosen before the redirect are kept for the trip.

**Settings → API keys** offers the provider confirmation too:

- for creating an API key or an MCP key;
- for letting an MCP key approve its own sends.

The form, or the key being changed, is kept in the tab for the trip.

Other confirmations still need a password or a passkey: passkeys, password, two-step settings, forwarding, webhooks, and account changes by administrators.

## Turning password sign-in off

With `OIDC_DISABLE_PASSWORD_LOGIN=1`:

- The sign-in page shows only the SSO button and a small **Administrator sign-in** link, which opens the usual form.
- Password sign-in, the mobile app's password sign-in and password reset are refused for every account except the **primary admin**. The primary admin keeps them so you can get in if the provider is down.
- Reset links sent before the switch stop working.
- Passkey sign-in keeps working. A passkey is a stronger credential than a password, and people who added one keep it.
- App passwords keep working.
- A signed-in person who knows the account password can still use it to confirm their identity or to change it. It no longer signs anyone in.

Turning the switch off brings everything back.

## Signing out

Signing out of Mailflare ends the Mailflare session only. Mailflare does not sign you out of the provider, so the next **Sign in with ...** may go straight through.

The other direction works with `OIDC_BACKCHANNEL_LOGOUT=1`. When a provider session ends, the provider posts a logout token to `/api/auth/oidc/backchannel-logout`. This happens when you sign out at the provider, when an admin ends the session, when it expires, and on Authentik 2026.8 and later when the user is deactivated. Mailflare then ends the web sessions that this provider session signed in.

- It matches them by the provider's session id (`sid`), which it records at each provider sign-in, also when the account's own second step (authenticator code or passkey) finishes the sign-in. A provider sign-in whose session cannot be recorded is refused.
- A token with a `sid` names one provider session, never the whole account. If no web session is bound to that `sid` and it is not one a confirmation retired (see below), the `sid` is unknown: Mailflare ends only the account's provider web sessions that were recorded without a `sid` (from an ID token without one). If there is none, nothing ends: the logout is audited, but the account's next access check is not moved and the logout does not count as corroboration.
- If the token names only the user (`sub`, no `sid`), it ends every web session that the provider signed in for that account.
- Sessions started with a password or passkey are not touched.
- A logout never suspends anyone. With offboarding on, it moves the account's access check to the next run (see below).

### Step-up and back-channel logout

Confirming a security action with the provider (**Confirm with ...**) re-authenticates there (`prompt=login`), and the provider ends its previous session while doing so, then posts a logout token for the old `sid`. That logout must not end the Mailflare session that is doing the confirmation. So:

- When a confirmation starts, Mailflare marks that web session for 10 minutes (`oidc_sessions.step_up_until`).
- A logout token for the `sid` of a marked session, for the same account, is held back instead of applied (`logout_deferred_at`, audit event `auth.oidc_backchannel_logout_deferred`).
- When the confirmation succeeds, the session is bound to the `sid` of the new provider session, the mark and the held logout are dropped, and a later logout of the new provider session ends it as usual.
- When the confirmation fails, or the 10 minutes pass without it finishing, a held logout is applied: the session ends (the scheduler's "OIDC deferred logouts" job does this for abandoned confirmations, whether or not offboarding is on).
- A logout by `sub` alone (the user leaving everywhere, or deactivated), and a logout of any other session's `sid`, apply at once, marked or not.
- The provider delivers the logout for the old `sid` asynchronously, so it often arrives after the confirmation finished. When the confirmation succeeds, Mailflare therefore remembers the old `sid` as retired by that session (`oidc_retired_sids`, one row per confirmation, so several confirmations in a row are covered), for as long as a logout token for it can be accepted (10 minutes) plus 5 minutes.
- A logout for a retired `sid`, for the same account (or without `sub`), when no web session is still bound to that `sid`, does nothing: no session ends, and the account's `logout_at` and next access check are not touched, so it cannot corroborate a refusal. It is recorded as `auth.oidc_backchannel_logout_retired_sid`.
- The retired `sid` never spares a web session still bound to it: another Mailflare session signed in by that same provider session ends as usual. And a `sid` retired by another account's confirmation is not a no-op for this one: it is an unknown `sid` here.
- On the unknown-`sid` path, a session without a `sid` that has a confirmation pending is held back like above, not ended at once.
- Starting a confirmation on a provider session whose mark cannot be recorded is refused (the session must sign in again).

## Offboarding

Goal: when someone loses access at the provider (deactivated or deleted there), their Mailflare access ends within a bounded time, on every protocol, without anyone touching Mailflare. And a provider outage or misconfiguration must never lock the company out of its mail.

The feature is off until `OIDC_OFFBOARDING=1`, and needs a working OIDC configuration. Single installs and tenants (each with its own settings) work the same way.

### How it works

1. **Refresh token.** With offboarding on, sign-in asks for `offline_access`.
   - Mailflare keeps the provider's refresh token, encrypted (AES-256-GCM, with a key derived from the installation's signing secret, which is per tenant in tenancy mode).
   - Each new provider sign-in replaces it.
   - The token is used for nothing but this check. It gives no access to mail.
2. **Access check.** A scheduled job runs every minute on Node, or every five minutes on Cloudflare Workers. It sends one refresh grant per bound account that is due, oldest first, at most 50 per run.
   - Each account is due every `OIDC_ACCESS_CHECK_MINUTES`, and sooner after a logout token or a refusal.
   - The provider rotates the token at each check (Authentik does by default), and Mailflare stores the new one with a compare-and-swap, so an older token never overwrites a newer one.
3. **Only a definitive refusal counts.** That is an HTTP 400 with `error: "invalid_grant"`, which Authentik returns when the user is deactivated or deleted (deactivation also deletes their refresh tokens). Everything else is "unknown": nothing changes, and the account is checked again in five minutes.
   - Unknown answers: network errors, timeouts, redirects, 429, 5xx, a body that is not the expected JSON, and a discovery or key failure.
   - Client errors (`invalid_client`, `unauthorized_client`, `invalid_scope`, `unsupported_grant_type`, `invalid_request`, 401, 403) mean the client is misconfigured, not that the person left. They stop the run and are logged.
   - Three unanswered attempts in a row also end the run.
4. **A refusal must be confirmed** before anyone is suspended. `invalid_grant` does not say why: Authentik answers the same for a deactivated user and for an expired, revoked or reused token. So:
   - **Grace:** a first refusal marks the account `suspect`. It is suspended at a second refusal at least `OIDC_REVOCATION_GRACE_MINUTES` later. With a grace of 0, the second check still comes one run later.
   - **Corroboration:** within 15 minutes after a valid back-channel logout token for the same account, the grace is skipped: the second check comes at the next run, and a second refusal there suspends. Two independent signals agree, and one refusal alone is still never enough (rc2).
   - **Ambiguous refusals:** if the attempt just before the refusal got no answer, that lost request may have rotated the token away at the provider, so the refusal may be Mailflare's own doing. The grace is then at least 24 hours. A new sign-in in the meantime clears it.
   - **Tokens that may have lapsed:** an expired token (per the provider's `refresh_expires_in`, when it sends one), or a token not successfully used for seven days (for example after Mailflare was down), is never a revocation. The account becomes `unmonitored` and the audit log says `auth.oidc_monitoring_lapsed`.
5. **Evidence the provider is sane** (rc2). Before a confirmed refusal suspends anyone, another monitored account must have been confirmed by the provider after this account's first refusal. Checks are staggered, so when there is no such answer yet, Mailflare checks up to five other monitored accounts on the spot (those not checked since that first refusal) and judges the [mass-refusal hold](#when-the-provider-is-the-problem) again. If they are refused too, the hold applies; if none of them is confirmed (no answer), nobody is suspended in that run and the account is checked again at the next one. A refusal found while checking the others only marks that account `suspect`. With a single monitored account there is nothing to compare with, and the rules above are enough.
6. **Suspension.** The account is disabled, exactly as an admin would disable it. Its web sessions are deleted, its realtime connections are told to close, and the reason and time are recorded (see [audit trail](#admin-listing-and-audit-trail)).
   - One account, either way in: the password and the provider reach the same account, so the suspension holds for both. A suspended account cannot sign in with its password (nor by passkey), its password sessions end with the others, and its app passwords (IMAP, SMTP submission, JMAP, CalDAV, CardDAV), API keys and MCP keys are refused. Deactivating someone at the provider therefore ends their password access too. The primary admin follows the same rule with `OIDC_OFFBOARDING_PRIMARY_ADMIN=1`; without it, it stays exempt as the way in when the provider is down.

A suspended account keeps everything, so an admin (or the person, by signing in again) can bring it back as it was:

- Mail keeps arriving and is stored. Disabled accounts still receive mail.
- Messages, contacts, calendars, files, settings, passkeys and keys are kept. Only the dead refresh token is dropped.
- The license seat is freed.

### When the provider is the problem

If the provider loses its tokens (restored from an old backup, the application re-created, keys or subject mode changed), every account is refused at once. Mailflare treats many refusals at once as a provider problem, not a wave of departures, and suspends nobody while it lasts:

- **When:** more than `OIDC_OFFBOARDING_MAX_PER_HOUR` accounts (default 5) are refused, counting those waiting for confirmation and those suspended in the last hour. Or, with at least two monitored accounts, more than half of them are.
- **Signals:** the server logs an error at every run, and the audit log records `auth.oidc_suspension_held` once an hour.
- **Staggered checks:** the limit counts only refusals already seen. Since rc2 the first account refused does not wait for the others to come due: they are asked before it is suspended (see "Evidence the provider is sane" above), so a provider that lost every token arms the hold before anyone is suspended.
- **Accounts:** they stay `suspect` and keep working. They clear by themselves when the provider accepts their tokens again, or when the person signs in again.
- **Real mass departure:** the hold does not expire by itself. Accounts waiting for confirmation count however old their first refusal is, so six real departures with the default limit stay held. Disable the accounts in **Admin → Accounts**, or raise `OIDC_OFFBOARDING_MAX_PER_HOUR` above the number waiting until they are suspended, then set it back.

The primary admin is never checked or suspended unless `OIDC_OFFBOARDING_PRIMARY_ADMIN=1`, and keeps password sign-in even with `OIDC_DISABLE_PASSWORD_LOGIN`. So there is always a way in.

### Worst-case delays

These are the times from deactivation at the provider to loss of access in Mailflare, with the defaults (check every 15 minutes, grace 15 minutes) on Node. They assume the provider is reachable; unknown answers do not count, so an outage delays the check by its length. They do not hold:

- when the refusal is ambiguous (at least 24 hours, see above);
- while the [mass-refusal hold](#when-the-provider-is-the-problem) is in force (until an operator acts);
- beyond the throughput limit below.

| Access | Authentik 2026.8+ with back-channel logout, user had a live Authentik session | Otherwise (refresh check only) |
| --- | --- | --- |
| Web sessions started through the provider | Seconds: the logout token ends them | ≤ 32 minutes |
| Every other web session, sign-in by password or passkey | ≤ 3 minutes | ≤ 32 minutes |
| App passwords (IMAP, SMTP submission, JMAP, CalDAV, CardDAV): new logins and requests | ≤ 3 minutes | ≤ 32 minutes |
| Open IMAP and submission connections | ≤ 4 minutes (closed at their next 60-second recheck) | ≤ 33 minutes |
| API keys and MCP keys | ≤ 3 minutes | ≤ 32 minutes |
| Realtime connections of the web app | Closed at suspension | Closed at suspension |

How the figures add up:

- **Without back-channel logout:** up to `OIDC_ACCESS_CHECK_MINUTES` until the next check, plus `OIDC_REVOCATION_GRACE_MINUTES` until confirmation, plus up to two scheduler runs (one minute each on Node, five on Workers).
- **With back-channel logout:** two scheduler runs after the logout token arrives (the first refusal, then the second check; rc2).
- **Shorter:** `OIDC_ACCESS_CHECK_MINUTES=5` and `OIDC_REVOCATION_GRACE_MINUTES=0` bring the refresh-only figure to about 7 minutes, with more requests to the provider: one per account every 5 minutes.
- **Throughput:** one run checks at most 50 accounts, so a single Node server keeps up with about 50 × `OIDC_ACCESS_CHECK_MINUTES` monitored accounts (750 at the default). Raise the interval for more. On Workers it is a fifth of that.
- **Vercel:** frequent jobs run once a day there, so offboarding is not practical on Vercel.

### What is not covered

- **Accounts without a refresh token are `unmonitored`, and never suspended.**
  - These are accounts that have not signed in through the provider since offboarding was switched on (people who only use mail apps on a phone, for example).
  - Also accounts whose provider sent no refresh token (scope not allowed), whose token lapsed, or that an admin reinstated by hand.
  - The [admin listing](#admin-listing-and-audit-trail) shows them. They become monitored at their next provider sign-in.
- **Accounts that never signed in through the provider** are not bound, and offboarding never touches them.
- **The primary admin**, unless `OIDC_OFFBOARDING_PRIMARY_ADMIN=1`.
- **Removing someone from the application at the provider without deactivating them** is not known to end their refresh token. Examples are a group, a policy binding or an application entitlement. Whether Authentik re-checks application policies on a refresh grant has not been verified. Deactivate or delete the user.
- **Open JMAP event streams** (`/jmap/eventsource`) are not cut. They carry only state strings ("something changed"), and every request for content is refused once the account is disabled.
- **What is already on a device** (downloaded mail, a calendar copy) stays there.
- **Other runtimes:** Cloudflare Workers check every five minutes. Vercel runs frequent jobs once a day.

Accounts in the first three cases keep working after a deactivation at the provider, password included, and no deadline ends that by itself. They are listed for the operator (rc2): `uncovered` in the [admin listing](#admin-listing-and-audit-trail), and once a day, at the access check, a warning in the server log ("... active accounts are not covered by offboarding") with the count per case, also recorded as `auth.oidc_uncovered_accounts`. Nothing is logged when every active account is covered. With OIDC configured and offboarding **off**, no account is covered: the listing names every active account with the reason `offboarding_disabled`, and the daily line ("OIDC offboarding is off: none of the N active accounts is covered") comes from the scheduler's "OIDC coverage report" job, since the access check does not run.

### Coming back

- **Reactivated at the provider.** By default (`OIDC_OFFBOARDING_AUTO_REINSTATE` on), the person's next provider sign-in reinstates the account. It must be the same `iss` + `sub`, and a license seat must be free. An account that requires a second step stays disabled until that step succeeds. The account is re-enabled, and its kept app passwords and keys work again; the audit log says `auth.oidc_reinstated` by `provider_sign_in`. With `OIDC_OFFBOARDING_AUTO_REINSTATE=0`, the sign-in is refused like any disabled account's, until an admin re-enables it.
- **Re-enabled by an admin** in **Admin → Accounts.** The suspension ends at the next run (`auth.oidc_reinstated` by `admin`). The account stays `unmonitored` until the person signs in through the provider again, because its old refresh token is dead. It is not suspended again for that token.
- **Disabled by an admin** (not by offboarding). A provider sign-in never re-enables it.

### Admin listing and audit trail

- `GET /api/admin/oidc/accounts` lists every bound account for account administrators: its issuer, state (`active`, `suspect`, `suspended`, `unmonitored`), last check, last confirmation, suspension time and reason, last error, and whether it is monitored. It never shows a token.
  - With OIDC configured, `uncovered` lists the active accounts offboarding does not reach (`null` without OIDC), each with `userId`, `email`, `isPrimaryAdmin` and `reason`: `unbound` (never signed in through the provider), `unmonitored`, `no_refresh_token` (bound and `active`, but the token is gone), `primary_admin_exempt`, or, with offboarding off, `offboarding_disabled` for every active account. Disabled and deleted accounts are left out.
- `POST /api/admin/oidc/accounts` with `{"userId": "...", "action": "unbind"}` forgets a binding. It is for the primary admin only, and is recorded as `auth.oidc_unbound`.
- `POST /api/admin/oidc/accounts` with `"action": "bind"` pre-binds an account (see [Binding](#binding)), recorded as `auth.oidc_bound`.
- The audit log records these events. Each row has the time, the account and the reason:

  | Event | When |
  | --- | --- |
  | `auth.oidc_suspended` | An account is suspended. Reason `provider_refused` or `provider_refused_after_logout`, the first refusal time, and whether the account was already disabled. |
  | `auth.oidc_reinstated` | A suspension ends (`by`: `provider_sign_in` or `admin`). |
  | `auth.oidc_suspension_held` | The mass-refusal hold is in force. |
  | `auth.oidc_monitoring_lapsed` | A token lapsed, and the account is now unmonitored. |
  | `auth.oidc_uncovered_accounts` | Once a day while some active accounts are not covered: their count, per case (`unbound`, `unmonitored`, `noRefreshToken`, `primaryAdminExempt`), or `offboardingDisabled` (all of them) with offboarding off. |
  | `auth.oidc_backchannel_logout` | A logout token ended sessions (also when a logout held back during a confirmation applies later, `deferred: true`). |
  | `auth.oidc_backchannel_logout_deferred` | A logout token for a session with a confirmation pending was held back. |
  | `auth.oidc_backchannel_logout_retired_sid` | A logout token named a provider session that a confirmation of the account had already replaced: nothing was done. |

- `GET /api/admin/oidc/accounts` also returns these events (`events`, newest first, the latest 100; `?events=200` for more), with the account's address and, for admin actions, who did it.
- There is no screen for these yet: the admin audit page lists sign-ins and sign-outs only.

### Back-channel logout endpoint

`POST /api/auth/oidc/backchannel-logout` with `logout_token=<JWT>` (`application/x-www-form-urlencoded`). It answers 404 unless `OIDC_BACKCHANNEL_LOGOUT=1`.

The token is validated fully (OpenID Connect Back-Channel Logout 1.0, section 2.6):

- **Signature:** checked against the provider's keys, with public-key algorithms only. HS256 and encrypted tokens are refused.
- **`typ`:** if present, it must be `logout+jwt` or `JWT`.
- **Issuer and audience:** `iss` is the discovery document's issuer, and `aud` contains the client id.
- **Time:** `iat` must be at most 10 minutes old (60 seconds of clock difference allowed), and `exp`, if present, not passed.
- **Claims:** `events` must contain `http://schemas.openid.net/event/backchannel-logout` with an object value, `sub` and/or `sid` must be present, and there must be no `nonce`.
- **`jti`:** it is required, and accepted once (replays are refused). If applying the logout fails, the `jti` is released and the answer is `503`, so the provider's retry is accepted.

The answers:

| Answer | When |
| --- | --- |
| Empty `200` | Any valid token, whether or not it names an account here, so the endpoint does not reveal who exists. |
| `400 {"error":"invalid_request"}` | Anything invalid. It spends the sender address's sign-in budget. |
| `429` | That budget is spent. Valid tokens never spend it, so the provider is not throttled. |
| `503` | The provider's discovery document or keys cannot be fetched, or Mailflare could not record the `jti` or apply the logout (a database error), so the provider retries. It does not spend the sign-in budget. |

An unknown key id refetches the provider's keys at most once a minute.

### Runbook: an employee left

1. **At the provider: deactivate the user** (Authentik: **Directory → Users →** the user **→ Deactivate**), or delete them.
   - Deactivation is what ends their refresh tokens. Removing them from a group or application may not (see above).
2. **Wait for Mailflare.** With back-channel logout on Authentik 2026.8 or later, this takes about three minutes; otherwise at most `OIDC_ACCESS_CHECK_MINUTES` + `OIDC_REVOCATION_GRACE_MINUTES` + 2 minutes (32 by default).
   - The account appears as `suspended` in `GET /api/admin/oidc/accounts`, with an `auth.oidc_suspended` audit row.
3. **If it must be immediate,** also disable the account in **Admin → Accounts**. That takes effect at once on every protocol (open IMAP and submission connections within 60 seconds).
4. **If it does not happen,** check the listing:
   - `unmonitored`: no refresh token. Disable by hand.
   - `suspect`: confirmation pending, or held. Check the server log for "holding suspensions".
   - `lastError` shows provider or client errors.
5. **Mail:** it keeps arriving and nothing is deleted.
   - The account's own forwarding, rules and webhooks stop while it is disabled, as for any disabled account.
   - Handing the mailbox to a colleague is a separate step, with Mailflare's usual tools for a disabled account.
   - Deleting the account later is a separate decision, with its own retention period.
6. **If the person comes back,** reactivate them at the provider. Their next provider sign-in reinstates the account, unless `OIDC_OFFBOARDING_AUTO_REINSTATE=0`, in which case an admin re-enables it.

Check `uncovered` in the listing (and the daily log line) from time to time. Offboarding cannot cover someone who never signed in through the provider after it was switched on, an unmonitored account, or the exempt primary admin: for them, disable the account by hand.

## Network

Mailflare fetches the discovery document, the provider's keys and tokens from the issuer with the server's normal network access. A provider on a private address works. Redirects are not followed, and responses are limited in size and time. The discovery document and keys are cached for an hour. An ID token signed with an unknown key id makes Mailflare reload the keys once.

## Troubleshooting

| Message | Cause |
| --- | --- |
| Single sign-on is unavailable | Check the server log: discovery, keys or the token request failed, or a setting is missing. Common causes: the issuer without its trailing slash; Authentik without a signing key; `APP_URL` unset. |
| Single sign-on could not be verified | The ID token failed a check. The server log says which (`wrong issuer`, `wrong audience`, `bad signature`, ...). Check `OIDC_CLIENT_ID` and the server clock. |
| No verified email address | The ID token has no `email`, or `email_verified` is not `true`. In Authentik, see step 4. |
| No account for this email | Create the account, or set `OIDC_AUTO_PROVISION=1`. |
| This sign-in attempt has expired | More than ten minutes passed, cookies are blocked, or a second sign-in started in another tab. |
| Not linked to single sign-on yet (administrator) | An administrator account without a password is not bound. Sign in with a passkey and confirm a change with the provider, or have the primary admin pre-bind it (see [Binding](#binding)). |
| Confirmation expired or wrong password | The password confirmation of a first binding is single use. Sign in with single sign-on again and type the account's current password. |
| Wrong account | The account is bound to another provider identity (another `sub` or another issuer) than the one signing in. Unbind it if the provider changed (see [admin listing](#admin-listing-and-audit-trail)). |
| Log: "the provider issued no refresh token" | Offboarding is on, but the provider did not issue a refresh token. In Authentik, add the `offline_access` scope mapping to the provider. |
| Log: "OIDC offboarding is holding suspensions" | Many accounts were refused at once. Check the provider (see [When the provider is the problem](#when-the-provider-is-the-problem)). |
| Log: "OIDC offboarding is holding a suspension: no other account was confirmed" | A refusal is confirmed, but no other account got an answer from the provider since. It is checked again at the next run; if it lasts, check the provider. |
| Log: "... active accounts are not covered by offboarding" | Once a day: accounts a deactivation at the provider does not reach. See `uncovered` in `GET /api/admin/oidc/accounts` and disable them by hand when people leave. |
| Log: "OIDC access check stopped: Refresh refused the client" | Client id or secret wrong, or the refresh grant not allowed for the client. Nobody is suspended for this. |

## Related

- [Security notes](security.md)
- [Self-hosting with Docker](deploy-docker.md)
