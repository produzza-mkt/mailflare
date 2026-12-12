# Fork migrations

This fork carries features upstream has not merged, such as IMAP and SMTP submission from upstream PR #541. Some of them need database migrations. Upstream numbers its migrations one after another and adds new ones almost every day. If a fork migration simply took the next free number, every upstream sync would collide with it. A database that had already applied it under the old name would then diverge.

The fork therefore keeps its migrations in a separate **lane**.

## The rule

- **Reserved range.** Fork-only migrations are numbered `9000`–`9999`, for example `9001_imap_state.sql`. Upstream's numbers (`0000`–`0119` for SQLite and `0000`–`0043` for PostgreSQL/MySQL in December 2026) will not reach 9000 in practice.
- **Same file name in every dialect.** The file exists as `drizzle/migrations/9001_x.sql`, `drizzle/migrations-pg/9001_x.sql` and `drizzle/migrations-mysql/9001_x.sql`.
- **Not in any drizzle journal.** Leave `meta/_journal.json` and the snapshots as upstream has them. The journals are what conflict at every sync. Fork migrations are hand-written, as upstream's recent ones are.
- **A fork migration changes only tables that fork migrations create.** It may read upstream tables (a backfill `UPDATE ... SELECT FROM messages` is fine). It must not `ALTER`, index, trigger or write an upstream table.
- **Never rename or renumber a fork migration once a database has applied it.** Never edit it either; add a new one.

`tests/fork-migrations.test.mjs` enforces the lane:

- identical names in all dialects;
- not in any journal;
- last in every bundle;
- only fork-owned tables changed.

It also exercises:

- a fresh install;
- an upgrade from a database at upstream main;
- an upstream migration added after ours were applied.

## Why this is safe

Every runner decides what is applied **by file name** and runs what is missing in a fixed order:

| Path | Ledger | Order of pending migrations |
|---|---|---|
| Node/Docker SQLite at boot (`server/runtime/migrate.ts`) | `d1_migrations.name` | Journal entries first, then every unlisted `.sql` file by name. Fork files are unlisted, so they run last. |
| Bundle runner (`src/lib/migrations/service.ts`, setup, the admin migrate button, Node with `DATABASE_URL`) | `d1_migrations` (SQLite) or `mailflare_migrations` (PostgreSQL/MySQL) | Bundle order, which is the sorted file name (`scripts/generate-migration-bundle.mjs`). `9xxx` sorts after `0xxx`. It refuses to run when the ledger holds a name the bundle lacks ("migrations that are not part of this release"). |
| `wrangler d1 migrations apply` (Workers) | `d1_migrations.name` | Sorted file name. |

So:

1. **No collisions.** Upstream's next migration, say `0120_*`, has a different name from every `9xxx_*`.
2. **A database that applied a fork migration stays consistent after a rebase.** The name is unchanged, so the migration is not re-run, and the bundle runner does not see an unknown name.
3. **Later upstream migrations still apply.** On a fork database, upstream's `0120` runs *after* our `9001`. A fresh install runs it *before*. The two orders reach the same schema because neither side touches the other's tables (see the last rule above).

### No way back to a stock upstream build

Once a database has applied a `9xxx` migration, an upstream image without it refuses to migrate: the bundle runner sees ledger names it does not ship ("migrations that are not part of this release"). Going back to plain upstream means deleting the `9xxx` rows from the ledger and dropping the fork's tables by hand, after a backup.

### Table rebuilds

A rebuild of an upstream table could cascade into ours: `DROP TABLE messages`, or the create, copy, drop, rename pattern. Our tables reference `messages` and `mailboxes` with `ON DELETE CASCADE`. `migrate.ts` runs each file inside `BEGIN` with `foreign_keys = ON`, and SQLite ignores `PRAGMA foreign_keys` inside a transaction. A drop would therefore cascade-delete our rows too.

Upstream's own child tables are in exactly the same position: `message_attachments` and every other upstream table with a foreign key to `messages`. In 119 migrations upstream has never rebuilt `messages` or `mailboxes`. If it ever does, it has to handle its own children, and ours need the same handling. **Check every upstream sync for `DROP TABLE`, `__new_` or `RENAME TO` on `messages`, `mailboxes` or `users`.**

## Fork migrations in use (rc2)

- `9007_oidc_step_up_sessions.sql`: creates `oidc_retired_sids` (provider session ids retired by a step-up) and `oidc_pending_logins` (provider sign-ins waiting for the account's own second step), with their indexes.
- `9009_import_authz.sql`: adds `allowed_ips` to `import_credentials`, and rebuilds `import_items` with the composite primary key `(user_id, kind, source_key)`.

## Not verified on PostgreSQL or MySQL (rc2)

The rc2 code was run and tested on SQLite only, which is what the deployment uses. These paths were not verified on PostgreSQL or MySQL:

- the comparison of the evidence's time in whole seconds in `src/lib/auth/oidc/offboarding.ts`;
- `.onConflictDoNothing().returning()` (a conflict returns no row; the dialects differ in how they report it);
- the new `.returning()` calls.

Check them on the target dialect before running the fork on one.

## Adding a fork migration

1. Change `src/db/schema/index.ts` as usual (one schema for the three dialects).
2. Write `9NNN_name.sql` by hand in each of `drizzle/migrations/`, `drizzle/migrations-pg/` and `drizzle/migrations-mysql/`. Use the next free number in the range.
   - Copy the dialect style of upstream's recent migrations: backticks for SQLite and MySQL, double quotes for PostgreSQL, `--> statement-breakpoint` between statements, and VARCHAR for indexed MySQL text. CLAUDE.md "The database is D1 unless `DATABASE_URL` says otherwise" has the rules.
   - Do not run `npm run db:generate*` for it. The PostgreSQL/MySQL snapshots stop at 0032 and the SQLite generator prompts, so generated output would drag in unrelated changes.
3. Run `npm run db:bundle` and commit the three bundles.
4. If you add a table, update the backup lists as AGENTS.md says: `BACKUP_TABLES` or `INTERNAL_TABLES`, `BACKUP_TABLE_GROUPS`, `DatabaseBackupTable`, and `LATER_MIGRATION_TABLES` for a backed-up table.
5. Run `node --test tests/fork-migrations.test.mjs tests/database-dialects.test.mjs tests/backup-table-list.test.mjs tests/setup-bootstrap-schema.test.mjs`.

If a feature truly needs a column on an upstream table, do not add it in the lane. Use a side table keyed by the upstream row instead, as `imap_message_flags` does for `messages`. If that is impossible, write the decision down here. A later upstream rebuild of that table would drop the column on fork databases, so it then has to be checked at every sync.

## Syncing with upstream

1. `git fetch upstream` and merge `upstream/main` into `produzza/integration`, then into the feature branches. If you rebase instead, the lane works the same way.
2. Conflicts:
   - **Journals** (`drizzle/*/meta/_journal.json`, snapshots): take upstream's version. Fork entries never belong there.
   - **Bundles** (`src/lib/migrations/bundle*.json`): take either side, then run `npm run db:bundle`.
   - **Migration files**: none. Upstream never writes `9xxx` files.
3. Review the new upstream migrations for rebuilds of `messages`, `mailboxes` or `users` (see above). Also look for tables whose names start with a fork prefix such as `imap_`.
4. Run the tests listed in step 5 above, then the full suite.

### When upstream merges a fork feature itself

If upstream ships its own version of a fork migration, for example if PR #541 lands upstream as `0125_imap_state.sql`, the two names differ, and on fork databases upstream's file would fail with "table already exists". Handle it in one release:

1. Delete our `9xxx` files that the upstream ones replace, from all three dialects, and run `npm run db:bundle`.
2. Before the new image starts on an existing database, record upstream's names as applied and drop ours from the ledger. SQLite example:
   ```sql
   UPDATE d1_migrations SET name = '0125_imap_state.sql' WHERE name = '9001_imap_state.sql';
   ```
   PostgreSQL and MySQL use `mailflare_migrations` instead. This works only if upstream's SQL creates the same schema as ours. Compare them first, and write a small `9xxx` follow-up migration for any difference.

No code does this automatically yet. If it becomes frequent, a small alias table in both runners would be the place for it.

### Pulling a newer version of upstream PR #541

`produzza/imap-submission` merged the PR branch as it was, so its commits keep their hashes:

```bash
git fetch upstream pull/541/head:pr-541 --force
git merge pr-541          # on produzza/imap-submission
```

If the author **renumbers** the PR migrations (the maintainer asked for that), keep our `9001`–`9003` files and drop the author's renamed copies in the merge. Our databases already have the `9xxx` names. If a new PR commit **adds** a migration, rename it into the lane with the next free number and give it the same name in all three dialects.
