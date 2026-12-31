# Account and draft persistence QA tooling (MISTRAL B08)

Service-level QA for `resolveVerifiedAccount` (`src/server/auth/accounts.ts`),
`createGroupDraft` (`src/server/groups/create-draft.ts`) and `withWriteTransaction`
(`src/server/db/transaction.ts`). Lead-owned source code, schema, migrations and the
existing gate are untouched; this suite only adds new tests.

## Test files

- `tests/db/account-draft.qa.test.ts` — 15 runtime integration tests against the real
  exported service functions with synthetic verified principals (no Firebase SDK, no
  token verification, no network).
- `tests/db/account-draft-qa-support.ts` — test-support helpers: the endpoint guard,
  principal factories, unique run-seeded fixtures, table-count snapshots and the
  default-policy bootstrap.

## Coverage

- Concurrency: 12 same-identity `resolveVerifiedAccount` requests over multiple pooled
  connections produce exactly one user, one identity, one `created=true` and no orphan user.
- Repeated resolution of a resolved identity stays stable (`created=false`, same user id).
- Opaque subjects are preserved exactly: whitespace-padded subjects and distinct project
  namespaces resolve to distinct users; the identity tables carry no email columns, so
  email-only linking is impossible.
- Unverified, anonymous, disabled and missing accounts are denied with byte-for-byte
  unchanged table counts; invalid principals (provider shape, empty/null-byte/oversized
  subjects) are rejected as `IDENTITY_INVALID` (resolution) / `ACCOUNT_REQUIRED` (draft).
- `withWriteTransaction` commits successful work and rolls back completely when the
  injected work throws.
- Draft validation through the service: quantity/MOQ/capacity bounds, money and fee
  rules, receipt-method requirement, text limits, visibility and cutoff shape.
- Missing `platform_policy` denies with `POLICY_UNAVAILABLE`; `organizer_mode='phone'`
  denies with `PHONE_REQUIRED`; both write nothing.
- A past cutoff is rejected (`CUTOFF_INVALID`) using the database clock comparison.
- Under the default closed-intake policy both private and public drafts persist in
  `DRAFT` status with the resolved owner, exact trimmed terms at version 1 and the
  `current_group_terms` pointer bound to version 1; no private link, commitment,
  waitlist, review or supplier-confirmation rows are written.
- Injected lock failures (a helper transaction holding `LOCK TABLE group_terms IN SHARE
  ROW EXCLUSIVE MODE`, or `SELECT ... FOR UPDATE` on the user row) force the service
  transaction to hit its 5-second `lock_timeout` and prove zero partial rows survive.

## Endpoint guard and hygiene

The suite connects only through `DB_QA_DATABASE_URL` and hard-fails unless the endpoint
is exactly `127.0.0.1:5432/nashtarek_db_qa` with the `qa_runner` user, mirroring the
existing migration QA guard. Generic `DATABASE_URL` is never read. Without the QA
variable the tests legitimately skip in ordinary CI. Pools use bounded connection,
statement and query timeouts and are always closed. Fixtures are unique per run and no
rows are deleted except the `platform_policy` singleton, which each policy test restores
in a `finally` block; the suite also defensively bootstraps the default policy row at
startup.

## CI

`.github/workflows/db-qa.yml` runs the suite on the same pinned ephemeral PostgreSQL
service (`postgres:17.6-alpine`) after the existing 12/12 migration QA gate, then
requires 15 tests executed, all passing, with zero skipped and zero cancelled tests.
