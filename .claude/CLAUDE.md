# Mailflare quick rules

The root `CLAUDE.md` is the full upstream guide, excluded from auto-loading for token cost. For a topic, run `grep -n '^##' CLAUDE.md` and read only the relevant section with offset/limit. Do not edit it (upstream sync conflicts).

## This fork
- `main` is what we ship: upstream (`coworkinc/mailflare`) plus our changes on top. Keep the diff against upstream minimal; prefer one of our plugins over a core change.
- Take upstream with `git merge upstream/main` on a `sync/upstream-<version>` branch, then a PR merged with a merge commit. Never squash, rebase or force-push `main`.
- On conflict start from upstream's code and reapply only our change; drop ours if upstream already fixed it. Recheck `overrides` in `package.json`.
- Never use "Sync fork" with discarded commits, nor the "Dashboard Update" workflow: both replace our code.
- `npm install` removes the plugin links; run `node scripts/fetch-plugins.mjs` afterwards.

## Commands
- `npm run dev` Vite + vinext in local workerd; `npm run build` full Worker build; `npm run preview` build + local preview.
- `npm run dev:node` / `build:node` / `start:node` run the self-hosted Node/Docker runtime; `build:next` and `build:vercel` build the Next and Vercel targets.
- `npm run lint` runs vp lint (Oxlint); design-system violations show here.
- Typecheck: `npx tsc --noEmit` (the build ignores type errors; CI runs it).
- Tests: `node --test tests/*.test.mjs` (pass the glob; no Workers bindings allowed in them). `npm run test:e2e` runs Playwright.
- `npm run db:bundle` packages migrations and docs (run before lint/tsc/tests on a fresh clone).
- `npm run db:generate` / `db:generate:pg` / `db:generate:mysql` generate migrations per dialect.
- `npm run db:smoke -- <DATABASE_URL> [driver]` checks migrations on any database; `db:migrate:local` / `db:migrate:remote` apply D1.
- `npm run deploy` builds and deploys via wrangler; `npm run cf-typegen` regenerates `cloudflare-env.d.ts`.

## Where to read more
- Architecture: root `CLAUDE.md` `## Architecture` (upstream, read by section as in the pitfalls below); no separate copy here.
- `docs/` guides: `api.md`, `caldav-carddav.md`, `databases.md`, `deliverability.md`, `deployment.md` (+ `deploy-cloudflare|docker|vercel.md`), `dmarc-reports.md`, `email-assistant-and-mcp.md`, `import.md`, `mta-sts.md`, `providers.md` (+ `provider-*.md`), `security.md`, `spam-protection.md`, `troubleshooting.md`, `design-system-audit.md`; `docs/notes/` for migration notes.

## Pitfalls
- Never override a past decision without explicit user approval; read AGENTS.md first (CLAUDE.md top notes).
- A schema change needs a migration in all three dialects (SQLite, PostgreSQL, MySQL) plus trigger/seed twin; tests fail otherwise (CLAUDE.md § Schema and migrations).
- Schema is one file, `src/db/schema/index.ts`, written against the kit in `schema/kits.ts` (CLAUDE.md § The database is D1 unless `DATABASE_URL` says otherwise).
- Raw SQL must work on all dialects: no bare 0/1 booleans, no `||` on MySQL, quote reserved words; use helpers in `src/db/sql.ts` (CLAUDE.md § The database is D1 unless `DATABASE_URL` says otherwise).
- `DATABASE_URL` unset means D1 (Workers) or better-sqlite3 (self-hosted); callers always read `env.DB` (CLAUDE.md § The database is D1 unless `DATABASE_URL` says otherwise).
- `worker.ts` is the entrypoint (fetch, email, queue, scheduled); `RealtimeHub` must stay exported from it (CLAUDE.md § worker.ts is the entrypoint).
- `forward`/`reject` are actioned in `worker.ts`, never in the queue consumer; never parse mail inline in `email` (CLAUDE.md § worker.ts is the entrypoint).
- Three runtimes (Workers, Node/Docker, Vercel), one code path: reach bindings only via `getEnv()`; branch with `isOffWorkers`/`isVercelRuntime`, not just `isNodeRuntime` (CLAUDE.md § Two runtimes, one code path).
- Vercel: `vercel-queue-consumer.ts` must dispatch the same message kinds as `worker.ts`; never commit `src/pages`; new cron jobs go in `src/lib/scheduled/jobs.ts` (CLAUDE.md § Vercel is a third runtime).
- Storage goes through `env.BUCKET` (R2 API); never read `cloudflare:workers` env directly; new R2 methods must be added to `B2Bucket` too (CLAUDE.md § Object storage is `env.BUCKET`, from R2, Backblaze B2 or AWS S3).
- `CF_EMAIL_WORKER_NAME`, the Worker `name` and `WORKER_SELF_REFERENCE` service in `wrangler.jsonc` must agree (CLAUDE.md § Cloudflare is a live dependency, not just a host).
- Routing rules: always set `scope` explicitly; keep the reject, mailbox/alias, catch-all phase order (CLAUDE.md § Routing rules have two scopes).
- Webhook retries and import chunks ride `OUTBOUND_QUEUE`; no new queue bindings (CLAUDE.md § Webhook retries ride the outbound queue).
- Auth: prefer `requireSessionUser` (401) over `requireUser` (500); scope mailbox queries by accessible mailbox IDs, not `userId` (CLAUDE.md § Access control).
- Drafts are private: gate reader queries with `draftsVisibleTo`/`isOthersDraft`; D1 batches stay under 100 bound params (CLAUDE.md § Folders are mostly virtual).
- Never write `jmap_changes`, `dav_changes` or other trigger-fed tables from app code (CLAUDE.md § JMAP lives in `src/lib/jmap/`; § CalDAV/CardDAV storage and change log).
- Security: every TOTP check goes through `verifySecondFactor`; report/inbound mail is attacker-controlled, keep its caps and verified-reporter rule (CLAUDE.md § Password reset and MFA; § DMARC aggregate reports bypass mailboxes).
- Public inbound endpoints authenticate themselves (Svix, SNS token/signature, signed webhook); do not loosen them (CLAUDE.md § Sending and receiving providers are per domain).
- UI: use `@/design-system` components and tokens only; no raw `<button>`/`<input>`, hex colors or `@radix-ui/*` outside it (CLAUDE.md § Design system).
- Next.js here has breaking changes: read `node_modules/next/dist/docs/` before writing Next code (CLAUDE.md § This is NOT the Next.js you know).
- Style: tabs, `@/*` = `src/*`, types/helpers in sibling `*-types.d.ts`/`*-utils.ts`, errors as `NextResponse.json({ error }, { status })`, never hand-edit `cloudflare-env.d.ts` (CLAUDE.md § Conventions).
