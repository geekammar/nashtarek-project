# Group lifecycle, withdrawal, attestation and cutoff closure QA (B12)

Independent ephemeral-PostgreSQL QA for `src/server/groups/lifecycle.ts`
(`withdrawCommitment`, `attestSupplierAvailability`, `closeGroupAtCutoff`) on
top of the actual `createGroupDraft`, `publishGroupDraft`,
`rotatePrivateGroupLink`, `createDirectCommitment`, `resolveVerifiedAccount`
and `readVisibleGroup` services. No source, schema, migration or dependency
changes are part of this suite; the Lead-owned service code is exercised as
merged from `lead/b12-group-lifecycle`.

## Guard and environment

- The suite runs only in the `db-qa` GitHub Actions workflow against the
  disposable PostgreSQL service. It uses the strict B09 endpoint guard
  (`b09EndpointProblem`): `DB_QA_DATABASE_URL` must point at the disposable QA
  endpoint; URLs with query strings, fragments or non-postgres schemes throw
  before any connection, and an absent variable is the only legitimate
  ordinary-CI skip. No generic `DATABASE_URL` is read.
- Fresh migration on startup, unique synthetic principals per run, bounded
  pool (max 8) and test timeouts (60s, 120s for lock/race cases), policy
  snapshots restored in `finally`/`after`, and no destructive cleanup beyond
  this suite's own fixture-scoped triggers.
- All cutoff comparisons are made by the services against the exact persisted
  PostgreSQL timestamp text (never a JS Date); fixtures move the cutoff
  relative to the database clock only.

## Coverage matrix

| # | Scenario | Assertion highlights |
| --- | --- | --- |
| 1 | Private publish → commit → withdraw before cutoff | Exact `WITHDRAWN` state, confirmed quantity removed from progress, capacity restored, encrypted contact row byte-identical, no attestation artifacts |
| 2 | Withdrawal without bearer link, paused intake, deleted policy | Rotation revokes the old link, withdrawal still succeeds with no policy row; policy restored afterwards |
| 3 | WITHDRAWN retry idempotence and terminal protection | Retry returns the same status with zero new rows and no rewrite; `LOCKED`/`COMPLETED`/`CANCELLED`/`NO_SHOW` deny `STATUS_CONFLICT` |
| 4 | Re-commit after withdrawal | New commitment id, original `WITHDRAWN` row preserved, waitlist entry stays `WAITING` (no automatic promotion), capacity exact to 0 |
| 5 | Withdrawal denial matrix | Malformed ids, unverified/anonymous/unresolved/disabled accounts, another buyer, organizer, nonexistent commitment, cross-group mismatch — uniform `COMMITMENT_UNAVAILABLE` where ownership is hidden; every denial zero-write |
| 6 | Withdrawal status matrix | `DRAFT`/`READY`/`FAILED`/`CANCELLED`/`COMPLETED`/`FULFILLING` groups and terminal commitments deny; `OPEN`/`PENDING_REVIEW`/`SUSPENDED` with `CONFIRMED`/`RECONSENT_REQUIRED` succeed |
| 7 | Exact persisted cutoff, old-version consent, lock-ordered denial | Current terms govern after a version bump; blocked waiter observed, cutoff moved to the past under the held group lock, exact `CUTOFF_REACHED`, no write after the deadline; persisted cutoff carries microsecond precision |
| 8 | Attestation true → false → true | Exact organizer id, current version, database timestamp (freshness checked against the DB clock), same row revised, no premature closure/publication/approval, works with intake paused |
| 9 | Attestation denial matrix | Malformed input, unverified/anonymous/unresolved/disabled, non-owner, nonexistent group, missing policy, phone mode, stale version, `DRAFT`/`READY` status, after cutoff — no writes, and no late positive evidence |
| 10 | Public attestation gates B09/B11 | Actual false attestation invalidates public read and commit; true restores both while eligible; pending public attestation updates the row but the group never opens and no review appears |
| 11 | No early closure | Full capacity + MOQ met + supplier confirmed still denies `BEFORE_CUTOFF` with zero writes; persisted cutoff microsecond precision |
| 12 | Closure READY settlement | `LOCKED` for current confirmed units only (exact `lockedUnits`), old-version `CONFIRMED` and `RECONSENT_REQUIRED` → `CANCELLED`, `WITHDRAWN` untouched, `WAITING` → `CANCELLED`, `OFFERED` → `EXPIRED`, contacts unchanged; repeat closure `STATUS_CONFLICT` |
| 13 | Failure: MOQ and non-OPEN | Holds never satisfy the MOQ (`MINIMUM_NOT_REACHED`, zero locked units, no active current commitments, explicit reason); repeat `STATUS_CONFLICT`; missing/malformed group; `SUSPENDED` group never mutates |
| 14 | Failure: supplier evidence | Missing, false, wrong-organizer, stale-version, future and after-cutoff confirmations all yield `SUPPLIER_NOT_CONFIRMED` with `FAILED` and zero locked units |
| 15 | Failure and success: public review | Missing/rejected/stale approval fail `REVIEW_NOT_APPROVED` when other conditions are met; the approved public fixture closes `READY` |
| 16 | Competing closes | Six concurrent closes after the deadline: exactly one transition, five `STATUS_CONFLICT`, commitments locked exactly once |
| 17 | Concurrent repeated withdrawal | Six concurrent withdrawals all idempotent `WITHDRAWN`, capacity released exactly once, late retry rewrites nothing, capacity fully usable again |
| 18 | Withdrawal across the cutoff / withdrawal vs close | Withdrawal waiting on the group lock across the cutoff denies `CUTOFF_REACHED`; withdrawal racing a close ends in the single consistent state (denial + `READY`, no `WITHDRAWN` afterwards) |
| 19 | Commit vs closure around the cutoff | Blocked commit counted correctly before the cutoff while closure denies `BEFORE_CUTOFF`; a late commit after the DB deadline is rejected with zero writes |
| 20 | Rollback during closure | Fixture-scoped triggers fail the commitment update and the waitlist update after the group status mutation: complete rollback (counts, group status, commitment rows unchanged), generic error shape, trigger cleaned in `finally`, clean retry closes `READY` |
| 21 | Rollback during withdrawal and attestation | Injected commitment-update and supplier-write failures: full rollback, no partial row mutation, contact untouched, generic `{ok, reason}` errors only, successful retries |

## Running

```
node --test tests/db/group-lifecycle.qa.test.ts   # requires DB_QA_DATABASE_URL (db-qa workflow)
```

The workflow gates require the suite's exact expected count with zero
failures, skips and cancellations, after the unchanged 12/15/22/14/15 gates of
the migration, account-draft, direct-commitment, group-publication and
group-reader suites.
