# Single sign-on (OpenID Connect)

Let people sign in to Mailflare with an OpenID Connect provider such as Authentik or Keycloak. Mailflare is the relying party: it uses the provider's discovery document and the authorization code flow with PKCE (S256), `state` and `nonce`. Password, passkey and authenticator sign-in keep working unless you turn password sign-in off.

Configuration is by environment variables only. Nothing changes while `OIDC_ISSUER` is unset.

## Before you start: trust

Version 1 matches accounts by email address. The provider's ID token must carry `email` and `email_verified: true`. The address is compared, ignoring case, with the account's sign-in address.

**Mailflare believes whatever the provider says about email addresses.** Anyone who can make the provider assert `alice@example.com` as verified can sign in as that account, including an administrator. Only configure a provider you control, and make sure its users cannot set their own unverified address. The provider's subject id (`sub`) is not stored yet; binding accounts to it is a planned follow-up.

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

`1`, `true`, `yes` and `on` all switch a flag on.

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

Other providers work the same way. They must publish a discovery document, support the authorization code flow with PKCE S256 and `client_secret_basic` or `client_secret_post`, and put `email` and `email_verified` in the ID token.

## How sign-in works

1. The button opens `/api/auth/oidc/start`, which sends the browser to the provider. State, nonce and PKCE verifier stay in a signed, httpOnly cookie for ten minutes. Starting a second sign-in in another tab replaces the first.
2. The provider sends the browser back to `/api/auth/oidc/callback`. Mailflare checks `state`, exchanges the code with the client secret and the PKCE verifier, and validates the ID token: the signature against the provider's keys, issuer, audience (and `azp` when there are several audiences), expiry, issue time (60 seconds of clock difference allowed) and nonce.
3. The account is found by its verified email. A disabled or deleted account is refused.
4. If the account requires a second step, the usual code or passkey screen follows (see below). Otherwise Mailflare signs the browser in, exactly like a password sign-in.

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

Some changes ask you to confirm your identity first, for example creating an app password. With SSO configured, **Settings → App passwords** also offers **Confirm with <provider>**. Mailflare sends you to the provider with a forced fresh sign-in (`prompt=login`, `max_age=0`; Authentik honours both and reports `auth_time`), checks that the ID token's `auth_time` is no older than the moment you clicked, and that the provider account has the same verified email as the signed-in account. It then issues the same single-use, ten-minute confirmation as the password and passkey paths, bound to this session, this change and your current security settings. The page restores the form and creates the app password.

The same rules as the password path apply:

- An account that requires a second step also enters an authenticator code, unless `OIDC_TRUST_MFA` is on.
- Turning the authenticator off always needs one of its codes.
- An account whose second step is only a passkey confirms with the passkey.

This is how an account that signs in only through SSO creates app passwords for mail, calendar and contacts apps, including IMAP and SMTP submission ones when those listeners are on: the protocols and mailboxes chosen before the redirect are kept for the trip.

Only app password creation offers the provider confirmation so far. Other confirmations (passkeys, password, two-step settings, API and MCP keys, forwarding, webhooks, account changes by administrators) still need a password or a passkey.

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

Signing out ends the Mailflare session only. Mailflare does not sign you out of the provider (single logout is not implemented), so the next **Sign in with ...** may go straight through.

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

## Related

- [Security notes](security.md)
- [Self-hosting with Docker](deploy-docker.md)
