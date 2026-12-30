# DB migration QA tooling (B05)

Versioned Drizzle migrations live in `drizzle/`. They are generated only with the
pinned CLI (`drizzle-kit@0.31.11` via `pnpm exec drizzle-kit generate`) and are
never hand-edited. `drizzle push` and live/shared database targets are forbidden.

## Local, offline

- `pnpm exec drizzle-kit generate` — create the next versioned migration.
- Regenerate immediately afterwards; the tool must report no schema changes.
- `node --test tests/db/migration-sql.test.ts` — static checks of generated SQL
  (parameter placeholders, non-empty migration set). No database required.

## CI (GitHub Actions only)

`.github/workflows/db-qa.yml` runs against an ephemeral PostgreSQL service,
image `postgres:17.6-alpine` (major version 17). It applies the migrations with
the Drizzle migrator, re-runs the migrator (on a dedicated short-lived
connection) to prove idempotence, and executes `tests/db/migration.qa.test.ts`:
positive inserts on synthetic fixtures and negative cases asserting SQLSTATE
(`23514` check, `23503` foreign key, `23505` unique) and the exact constraint
name, truncated to PostgreSQL's 63-byte identifier limit where applicable.
Every negative statement runs inside its own savepoint that is rolled back and
released; each case additionally runs under a fixture-level savepoint that is
rolled back at the end. The workflow then requires 12 runtime tests executed,
all passing, with zero skipped and zero cancelled tests.

The runtime suite connects only to the disposable QA service through
`DB_QA_DATABASE_URL` and hard-fails unless the endpoint is exactly
`127.0.0.1:5432/nashtarek_db_qa` with the QA runner user. Ordinary CI runs
without the variable skip the DB integration tests. Session statements run
under a 10-second `statement_timeout`. Connection strings are never printed.
Nothing runs against a live, shared, or production database, and no provider
or billing activation is authorized.

## Defect handling

If the generated SQL or the schema is defective, do not edit the schema or the
generated migration by hand. Record the exact reproduction and hand the finding
back to the schema owner.
