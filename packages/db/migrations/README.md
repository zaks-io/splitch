# D1 Migrations (`@splitch/db`)

D1 migrations in this directory are **hand-authored SQL** applied by Wrangler (`wrangler d1 migrations apply`) and mirrored in TypeScript under [`../src/schema/`](../src/schema/index.ts).

## Core rules

1. **Never edit or rename historical migrations (`0000`–`0047` or any merged migration).**
   Deployed D1 environments track applied filenames in `d1_migrations`. Changing an already-applied file causes local/CI databases and production databases to diverge silently. Always ship forward migrations.

2. **Use strictly monotonic, unique 4-digit prefixes (`NNNN_snake_case.sql`).**
   Every migration from `0048` onward must have a unique 4-digit prefix matching `/^\d{4}_[a-z0-9_]+\.sql$/`. Check open PRs touching `packages/db/migrations/` before choosing the next sequence number. Historical collisions prior to `0048` (`0016`, `0019`, `0027`, `0028`, `0038`, `0039`, `0046`) are frozen in the allowlist inside [`../src/migration-hygiene-helpers.ts`](../src/migration-hygiene-helpers.ts).

3. **Separate statements with `--> statement-breakpoint` when needed and keep every migration atomic/repeatable in local checks.**
   Verify every migration against both a fresh local database (`pnpm d1:migrate:local`) and a populated fixture database (`pnpm d1:migrate:populated`).

4. **Always use ISO 8601 UTC timestamps, never `CURRENT_TIMESTAMP`.**
   SQLite's `CURRENT_TIMESTAMP` formats timestamps as `YYYY-MM-DD HH:MM:SS` (space-separated, no `T`, no `Z`), which sorts incorrectly against ISO 8601 UTC strings (`YYYY-MM-DDTHH:MM:SS.sssZ`). In defaults, updates, and triggers, always use:

   ```sql
   strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   ```

   `packages/db/src/migration-hygiene.test.ts` fails CI if any migration `>= 0048` contains executable `CURRENT_TIMESTAMP`.

5. **Keep Drizzle schema in 100% parity with applied migrations.**
   Every change to tables, columns, SQLite types, `NOT NULL` flags, generated-column status (`VIRTUAL`/`STORED`), primary keys, foreign keys (including `ON DELETE` actions), and indexes (including column order, `UNIQUE`, and `WHERE` partial predicates) must be reflected in [`../src/schema/`](../src/schema/index.ts).
   [`../src/schema-migration-parity.test.ts`](../src/schema-migration-parity.test.ts) applies the full migration sequence in Miniflare D1 and asserts exact bidirectional parity via `PRAGMA table_xinfo`, `PRAGMA foreign_key_list`, `PRAGMA index_list`, `PRAGMA index_info`, and `sqlite_master`.

6. **Table rebuild pattern (`PRAGMA defer_foreign_keys`, inbound FK actions, and trigger preservation).**
   SQLite cannot `ALTER TABLE` to modify column nullability, check constraints, primary keys, or foreign keys in place. When rebuilding a table:
   - **Audit every inbound foreign key before dropping a table.** `PRAGMA defer_foreign_keys = ON` only defers foreign-key constraint _errors_ until commit—it does **not** suppress `ON DELETE CASCADE`, `ON DELETE SET NULL`, or `ON DELETE SET DEFAULT` actions! If any child table references the rebuilt table with `ON DELETE CASCADE` (for example, `personal_access_token_rotations.token_id -> personal_access_tokens.id`), `ON DELETE SET NULL`, or `ON DELETE SET DEFAULT`, `DROP TABLE` silently deletes or rewrites dependent rows while `PRAGMA foreign_key_check` still reports zero violations.
   - When inbound `ON DELETE CASCADE`, `ON DELETE SET NULL`, or `ON DELETE SET DEFAULT` references exist, never rely on `PRAGMA defer_foreign_keys = ON` alone: stage and restore dependent rows inside the migration (or rebuild the dependent tables alongside) so no child data is lost or altered.
   - **Assert zero `pragma_foreign_key_check` violations inside the transaction before `PRAGMA defer_foreign_keys = OFF`.** In SQLite/D1, `PRAGMA defer_foreign_keys = OFF` clears pending deferred-violation counters rather than checking them—blindly turning deferral off can commit orphaned rows if any parent row was dropped during the rebuild (historical [`0014_organization_slug.sql`](./0014_organization_slug.sql) is a pre-guard example whose comment predates this finding and should **not** be copied verbatim), whereas leaving deferral on across `DROP TABLE` + `RENAME` can fail commit on valid rebuilds. Wrap non-cascading table rebuilds in `PRAGMA defer_foreign_keys = ON;`, run an executable in-transaction guard before clearing deferral so any orphan aborts the migration, and only then run `PRAGMA defer_foreign_keys = OFF;` (see [Cloudflare D1 foreign keys](https://developers.cloudflare.com/d1/sql-api/foreign-keys/)):

     ```sql
     CREATE TABLE _fk_check_guard (violations INTEGER NOT NULL CHECK (violations = 0));
     INSERT INTO _fk_check_guard (violations) SELECT count(*) FROM pragma_foreign_key_check;
     DROP TABLE _fk_check_guard;
     PRAGMA defer_foreign_keys = OFF;
     ```

   - Always extend [`scripts/check-d1-populated.mjs`](../../../scripts/check-d1-populated.mjs) to seed dependent rows for any rebuilt table and assert those child rows survive intact with their original parent references after migration (do not rely on `PRAGMA foreign_key_check` alone).
   - `DROP TABLE` automatically drops **every index and trigger** attached to the old table. Recreate **all** indexes and triggers (including `flag_change_*` and `config_webhook_*` / `cloudflare_config_*` triggers) on the rebuilt table in the same migration.
   - Prefer explicit `NOT NULL` on all `TEXT PRIMARY KEY` and composite primary key columns (SQLite permits `NULL` in non-`INTEGER PRIMARY KEY` columns unless `NOT NULL` is declared).

7. **Refresh generated architecture views when schema changes.**
   After adding or modifying tables/columns/indexes, run `pnpm --filter @splitch/architecture generate` and commit updated `.gen.c4` outputs if changed.
