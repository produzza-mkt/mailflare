# Single sign-on (OpenID Connect)

Sign in through your own identity provider (Keycloak, Authentik, Okta, Auth0, Google and others) with a **Continue with …** button. It is off unless you set the variables below.

Single sign-on only signs in accounts that already exist and are linked to the provider. It never creates an account and never matches by email address.

## What you need

- An identity provider that supports OpenID Connect.
- A client registered there (authorization code flow). It gives you a client ID and a client secret.
- The redirect address `<APP_URL>/api/auth/oidc/callback` registered on that client. `APP_URL` must be the public https address of Mailflare.
- The latest Mailflare with its database updates applied (two new tables).

## Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `COWORKINC_OIDC_ISSUER` | unset | Issuer address of the provider, such as `https://tenant.auth0.com`. Without a scheme, `https://` is added (`http://` on `localhost`). Unset turns single sign-on off. A half-set or malformed setup also turns it off, with a warning in the log. |
| `COWORKINC_OIDC_CLIENT_ID` | unset | Client ID (required with the issuer) |
| `COWORKINC_OIDC_CLIENT_SECRET` | unset | Client secret (required with the issuer; keep it secret) |
| `COWORKINC_OIDC_LABEL` | `SSO` | Text on the sign-in button (at most 40 characters) |
| `COWORKINC_OIDC_REQUIRED_CLAIMS` | unset | JSON object of facts the login must carry, such as `{"idp":"github"}`. A missing or different value refuses the sign-in. |
| `COWORKINC_PASSWORD_LOGIN` | unset | `off` refuses password sign-in, step-up by password, password change and reset. Passkeys and single sign-on keep working. |

Each variable also works without the `COWORKINC_` prefix (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_LABEL`, `OIDC_REQUIRED_CLAIMS`, `PASSWORD_LOGIN`). The prefixed name wins when both are set; an empty prefixed value counts as unset.

Where to set them:

- **Cloudflare:** the client secret as a Worker secret, the rest as variables (or in `.dev.vars` while developing).
- **Docker / Node:** in `.env` (see `.env.docker.example`).
- **Vercel:** project environment variables.

## Turn it on

1. Register the client and set the variables.
2. Redeploy or restart, and apply the database updates (Admin → System).
3. Sign in with your password, open **Settings → Security → Single sign-on** and link your account.
4. Sign out and check the **Continue with …** button works.
5. Only then set `COWORKINC_PASSWORD_LOGIN=off`, if you want it.

Do step 4 before step 5, and keep a passkey as a way back in.

## Getting everyone set up

With `COWORKINC_PASSWORD_LOGIN=off` nobody can sign in until their account is linked to the provider, so admins have two tools. Both need `APP_URL` set to the public address, and both need the **manage users** permission.

- **New accounts:** the create form asks for a personal email instead of a password. The setup link is mailed there. With no personal email, the link is copied for you to pass on.
- **Existing accounts:** when single sign-on is on, the **Accounts** list gets an **SSO** column (free installs too). A green check means the account is linked. With password sign-in off, a red warning marks an account that cannot sign in yet. Select accounts, open the **⋮** menu and choose **Send SSO setup email** (to each personal email, the one used for password resets) or **Create SSO setup links** (copy them yourself).

A setup link works once, expires after 7 days, and a newer link for the same account replaces the older one. Whoever opens it signs in at the provider, and that identity is linked to the account, then they are signed in. Treat it like a password reset link: send it privately. Sending needs a domain that can send mail.

## Limits

- The mobile app signs in with email and password only. With `COWORKINC_PASSWORD_LOGIN=off` it cannot sign in yet.
- One provider per installation, and one linked identity per account.
- Unlinking signs out the account's other devices and deletes its app passwords and API keys.

See also [account security](usage/account-security.md).
