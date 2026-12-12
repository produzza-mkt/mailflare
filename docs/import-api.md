# Operator import API (fork)

Moves a company's data in from another provider (first user: the Google Workspace migrator) without anyone signing in
as the people being migrated. An operator tool calls it with an **import credential**, which can create accounts and
append mail, events, contacts and files, and can change only what it created. It cannot read mail, events, contacts or
files: nothing it answers contains content, only ids, names of accounts and labels, and counts.

The API is off by default. With multi-tenancy on, it is per tenant: each tenant enables it, issues its own credentials,
and is reached on its own host.

## Turning it on and issuing a credential

1. Set `MAILFLARE_IMPORT_API=1` (single install: environment; tenancy: `config set <tenant> MAILFLARE_IMPORT_API=1`,
   then restart the tenant). Without it every `/api/migration/v1/*` path answers `404`.
2. As the primary admin, issue a credential:

   ```http
   POST /api/admin/import-credentials
   {"name": "Google migration", "scopes": ["accounts","mail","settings","calendar","contacts","drive","sharing","reconcile"], "hours": 24, "allowedIps": ["203.0.113.10"], "stepUpToken": "..."}
   ```

   A credential with the `accounts` scope creates accounts and can pre-bind them to SSO identities, so issuing it needs a
   confirmation of the primary admin: `stepUpToken` is a step-up grant for `admin.import_credential` (no target account),
   from `POST /api/auth/step-up` (password), the passkey step-up or the provider step-up. Without it: `401`. A credential
   without `accounts` needs none.

   The answer holds the secret (`mfi_` + 64 hex characters) **once**. Hand it to the operator like a password.
3. When the migration is over: `DELETE /api/admin/import-credentials?id=<id>`, and unset `MAILFLARE_IMPORT_API`.

`GET /api/admin/import-credentials` lists credentials (never secrets); `GET ...?audit=<id>` lists one credential's
audit trail. Issuing and revoking are also written to the admin audit log (`import.credential_issued`,
`import.credential_revoked`). There is no screen for this yet.

## The credential

| Property | Rule |
| --- | --- |
| Storage | `import_credentials` (SHA-256 of the secret only). Separate from `api_keys`: no other authentication path (v1 API, JMAP, MCP, CalDAV/CardDAV, IMAP, submission, sessions) accepts it, and an API key is never accepted here. |
| Tenant | Lives in the tenant's own database. Another tenant's host does not know it (`401`). |
| Expiry | `hours`: 1 to 72, 24 by default, fixed at issue (a real Google import takes about 3.5 hours; issue a new one for a later delta run). Expired or revoked: `401`. |
| Client address | Optional `allowedIps` (up to 20 IPv4/IPv6 addresses, no ranges). With a list, a call from another address, or one whose client address is unknown, answers `403`. Without a list, any address. |
| Issuer | Acts as the primary admin who issued it, and only on that admin's domains. If the issuer is no longer an active admin: `403`. |
| Rate | Per credential per minute (default 1200, 60 to 6000). Over it: `429`; clients back off. |
| Audit | Settings writes (`mailbox-settings`, `forwarding`, `filters`) also go to the main audit log (`import.mailbox_settings_changed`, `import.forwarding_changed`, `import.filter_created`, with the credential id). One `import_audit` row per call (operation, outcome, target account, item and byte counts, client IP), refusals included. Kept after the credential is revoked; not in backups. |
| Scopes | `accounts`, `mail`, `settings`, `calendar`, `contacts`, `drive`, `sharing`, `reconcile`. Missing scope: `403`. |

## Operations

All under `/api/migration/v1/`. Every create takes a `sourceKey` (the source's id, at most 191 characters) and is
**idempotent** on it (`import_items`): a repeat answers `200` with the existing id and changes nothing. The key is the
`sourceKey` within one account and one kind of item: the same `sourceKey` under another account, or for another kind,
is a different item. A `sourceKey` that already names another calendar event or contact of the account (a different
resource name) is refused with `409`, so nothing the person created is replaced. `messages/state` and
`messages/delete` name only the `sourceKey`: if it exists under more than one reachable account they answer `409`.

| Method and path | Scope | What it does |
| --- | --- | --- |
| `GET whoami` | any | The credential's name, scopes, expiry and rate. |
| `GET directory` | accounts | Domains, accounts (id, email, name), mailboxes and aliases on the issuer's domains. |
| `POST domains` | accounts | Adds a domain without DNS changes (`pending`; the DNS step is the cut-over). |
| `POST accounts` | accounts | Account and personal mailbox through `createAccountResponse` (seats, licence, conflicts), with a random password nobody is shown: people sign in through SSO. Optional `oidcSubject` pre-binds the account to the person's provider identity (see "Pre-binding to the SSO identity" below); without it, nobody can confirm the password at a first provider sign-in and the primary admin has to bind the account. The mailbox answers on its own domain only unless `useAllDomains: true` is sent. |
| `POST aliases` | accounts | An alias of a mailbox. A domain still `pending` is accepted (mail reaches it only after the cut-over). |
| `POST shared-mailboxes` | accounts | A shared inbox owned by the issuer (Team licence), for a group or list. Own domain only unless `useAllDomains: true`. |
| `POST mailbox-access` | sharing | Access of an account to a shared inbox. Personal mailboxes cannot be shared in Mailflare: `422`. |
| `POST folders` | mail | The label with this name (any case), created if missing. |
| `POST messages?...` | mail | One raw message (body, up to 64 MiB). Query: `mailboxId`, `sourceKey`, `status` (received, sent, draft, spam, trash, archived), `folderId` (with received), `labels` (label ids for the conversation), `read`, `starred`, `important` (IMAP keyword `$Important`), `promotions`, `receivedAt` (ISO), `threadKey` (the source's conversation id). |
| `POST messages/state` | mail | Delta: read, starred, important, status, folder and labels of a message this API imported. |
| `POST messages/delete` | mail | Delta: moves an imported message to Trash (never purges). |
| `POST mailbox-settings` | settings | Signature and vacation responder of a mailbox. |
| `POST forwarding` | settings | Account-level forwarding address (or null), only to a mailbox or alias that exists on the issuer's domains (owning the domain is not enough). Any other address: `422` with `"code": "external_forwarding_refused"`; the admin turns it on in the app, where it needs step-up. A change raises the account's security version. |
| `POST filters` | settings | One mailbox rule, validated like the dashboard's. A forward rule follows the forwarding rule above (`422`, same code). |
| `PUT calendar?userId=&name=&sourceKey=&reminderMinutes=` | calendar | One iCalendar resource through the CalDAV PUT path. |
| `PUT contacts?userId=&name=&sourceKey=` | contacts | One vCard through the CardDAV PUT path. |
| `POST drive/folders` | drive | A folder (with the source's dates). |
| `PUT drive/files?ownerId=&parentId=&name=&contentType=&size=&sourceKey=&createdAt=&modifiedAt=&replaces=` | drive | One file, streamed to storage in 16 MiB parts; a body whose length differs from `size` is discarded. `replaces` (an item this API imported): the newer version takes over its public link (same URL) and shares, and the old one moves to Trash. |
| `POST drive/shares` | sharing | View or edit for another account, on an imported item. |
| `POST drive/link` | sharing | The read-only "anyone with the link" URL of an imported item. |
| `GET reconcile?userId=` | reconcile | Counts and sizes for one account (messages by state, labels, events, cards, Drive items, shares, links, imported items). |

## Pre-binding to the SSO identity

An imported account has a random password nobody knows. A first provider sign-in of an account that has a password
asks for that password before it binds the account (docs/sso-oidc.md, "Binding"), so an imported account could not
sign in through SSO. The import binds it beforehand instead (rc2 P6):

- `POST accounts` takes `oidcSubject`: the `sub` the provider gives that person (with Authentik and
  `sub_mode: hashed_user_id`, the user's `uid` from `GET /api/v3/core/users/?email=`). The issuer is always the
  configured `OIDC_ISSUER`; the import cannot name another one.
- The binding is recorded like the primary admin's `bind` (admin, OIDC accounts): state `unmonitored` until the person
  signs in through the provider, and an `auth.oidc_bound` row in the audit log with `source: "import"`, the issuer, the
  `sub` and the credential id. The answer carries `oidcBound: true`.
- The same call again (same account, same `sub`) answers as before and changes nothing: no second audit row, and an
  identity that has signed in since keeps its state.
- Sending `oidcSubject` to an account that already exists binds it too, which is how an account imported earlier
  without it gets bound. Only an account an import credential created (`import_audit` has its `POST accounts` answered
  `201`), that nobody has ever signed in to (on the web, or with an API key, device key or app password, and no device
  key exists, and no such sign-in is in the audit log after a revocation) and that is not an admin, can be bound this way: an import credential is a
  bearer token and must not be able to point someone's provider identity at an account another person can sign in
  to. Any other account is bound by the primary admin, with step-up.

Refusals carry a `code`, and a refused call creates no account:

| Status | `code` | When |
| --- | --- | --- |
| `400` | `oidc_subject_invalid` | `oidcSubject` is present but not a non-empty string of at most 191 characters. |
| `422` | `oidc_not_configured` | SSO is not configured (no `OIDC_ISSUER`, or an incomplete configuration). |
| `409` | `oidc_subject_taken` | This `sub` is bound to another account. |
| `409` | `oidc_account_bound` | The account is bound to another identity. |
| `409` | `oidc_prelink_refused` | The account is not one the import may bind (see above). |

A client that gets one of these can repeat the call without `oidcSubject` to get the account, and report the binding
as a manual step. Tests: `tests/rc2-import-prelink.test.mjs`.

## What imported data does and does not do

- **Mail** is stored like the existing mail import stores it: raw MIME under `imports/`, so the message's
  authentication panel says it cannot be verified (it was not received here) instead of showing a result. It never
  enters the inbound pipeline: no routing or forwarding rule, account forwarding, auto-reply, spam analysis, webhook,
  push or realtime notification, contact harvesting or outbound mail. Drafts and sent mail belong to the mailbox owner.
  The date is `receivedAt`, else the `Date` header. Messages with the same `threadKey` are one conversation; replies that
  arrive later join it through `In-Reply-To`/`References` as usual.
- **Labels**: a message keeps one place (`status`, and a folder for filed mail, which IMAP clients see), and every
  label of its conversation shows in the web app. A label is per conversation in Mailflare, not per message.
- **Calendar and contacts** are stored as a phone's PUT would store them: the whole body is kept (every reminder,
  attendee answer, attachment link, custom repeat rule; every phone and address, contacts without an email address,
  group cards). The web app shows what its columns hold (one reminder; contacts that have an address). No invitation
  or reply is sent. Limits of those paths apply: 40 events per resource, 1 MiB per PUT, 50 MiB of calendar and 20 MiB
  or 5000 cards per account.
- **Drive** has no guest access for outside addresses. Shares with outside people cannot be represented, and the API
  does not turn them into public links (that would be more public than the source). The caller reports them.

## Data

Migration `9005_import_api` (all three dialects) adds `import_credentials`, `import_audit` and `import_items`. They are in
`INTERNAL_TABLES` (not backed up). Tests: `tests/import-api.test.mjs`.
