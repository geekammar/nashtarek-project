# Visible group reader QA (B11)

Independent ephemeral-PostgreSQL QA for the anonymous group projection
`src/server/groups/read-visible.ts` (`readVisibleGroup`) plus the targeted B10
authorization addendum for `publishGroupDraft` and `rotatePrivateGroupLink`.
The suite exercises the real exported services on top of the actual B09
direct-commitment and B10 publication flows against the project's own
migrations. No source, schema, migration, dependency, route, cache or UI
changes are part of this suite, and all earlier QA suites and their gates stay
unchanged.

## Guard and environment

- The suite runs only in the `db-qa` GitHub Actions workflow against the
  disposable PostgreSQL service, behind the strict B09 endpoint guard
  (`b09EndpointProblem`): `DB_QA_DATABASE_URL` must point at the disposable
  endpoint; URLs with query strings, fragments or non-postgres schemes fail
  closed before any connection, and an absent variable is the only legitimate
  skip in ordinary CI.
- Fresh migration on startup, synthetic per-run principals, bounded pool
  (max 8), bounded test timeouts (60–120s), policy snapshot/restore around
  every policy mutation, and no destructive global cleanup. Bearer tokens,
  digests and contact data are never logged.

## Coverage matrix

| # | Scenario | Assertion highlights |
| --- | --- | --- |
| 1 | Full private flow: publish → anonymous read → actual B09 purchase → reread | Exact 15-key DTO with no token/digest/identity/policy/review fields, cutoff from the DB clock, committed 0→2, available 10→8, `groupId` documented as returned; snapshot diff proves reads created no account and wrote nothing but the purchase |
| 2 | Reads are side-effect free and leak nothing | Valid, unknown, non-canonical and wrong-locator reads leave all watched tables unchanged; no token or digest material in any result |
| 3 | Malformed and unknown locators | Unknown canonical token, short/long/padded/illegal-alphabet/non-canonical tokens, wrong types, missing/unknown locator kind, null/undefined locator, malformed and unknown public UUIDs — uniform `GROUP_UNAVAILABLE`, denial shape exact |
| 4 | Locator mixups | Private group via public locator, public group (with an injected link row) via private token, wrong public id — uniform denial, no plaintext token persisted |
| 5 | Non-OPEN groups unreadable | DRAFT, PENDING_REVIEW, SUSPENDED and terminal statuses all deny with an active token; link stays intact |
| 6 | Public PENDING_REVIEW invisible until approval | Real B10 submission records one same-version organizer attestation and stays invisible; a synthetic approval fixture (test-only, no real founder authorization claimed) plus OPEN status makes the projection succeed |
| 7 | Public approval/evidence matrix | Missing/rejected/stale review, unavailable/stale/wrong-organizer/future/missing supplier confirmation, missing terms pointer — uniform `GROUP_UNAVAILABLE`, zero writes |
| 8 | Aggregates | Only current-version CONFIRMED commitments count; withdrawn and old-version commitments excluded; unexpired current-version OFFERED holds reduce availability only; expired offers, WAITING and old-version holds excluded; exact committed/available asserted |
| 9 | Intake status precedence | FULL at zero availability; CLOSED with intake off and with the policy row absent (view still works); DEADLINE_PASSED after the DB cutoff, which takes precedence over closed intake; group stays OPEN throughout |
| 10 | Fail-closed integrity | Committed beyond capacity, held beyond remaining capacity and a maximum-price unsafe quote all return `GROUP_UNAVAILABLE`; a broken database returns generic `DB_UNAVAILABLE` with no details |
| 11 | Concurrency | 8 actual commitments race 6 reads; every snapshot coherent (committed + available = capacity), commits all succeed, reads write nothing, final counts exact |
| 12 | B10 addendum: publish principal gates | Unresolved, unverified and anonymous principals → `ACCOUNT_REQUIRED`, zero writes, group stays DRAFT |
| | B10 addendum: rotation identity/ownership denials | Non-owner, nonexistent group, public group, unverified, unresolved, disabled owner, invalid id — exact reasons, links, revoked state, status and commitments untouched |
| B10 addendum: rotation policy/state denials | Missing policy (`POLICY_UNAVAILABLE`), phone-required organizer mode, DRAFT/PENDING_REVIEW/SUSPENDED/COMPLETED status (`STATUS_CONFLICT`), past cutoff (`CUTOFF_REACHED`), all without state change |
| B10 addendum: owner rotation success | Works with intake paused (documented recovery behaviour); old token revoked with timestamp and denied by the reader, latest token valid, exactly one new link row, no plaintext token persisted, commitments untouched |

## Running

```
node --test tests/db/group-reader.qa.test.ts
```

Requires `DB_QA_DATABASE_URL`; without it the suite skips in ordinary CI and
only the `db-qa` workflow executes it. The workflow requires 15 passing tests
with zero failures, skips and cancellations, appended after the unchanged
12/15/22/14 gates of the migration, account-draft, direct-commitment and
publication suites.

## Limitations and static review notes

- Public approval in this suite is a synthetic database fixture only: no real
  founder authentication, review UI or supplier verification is claimed; the
  B10 attestation records organizer availability, not an independent supplier.
- The reader's runtime input guard rejects malformed locators before any SQL
  runs; the suite asserts the denials but cannot observe connection attempts
  directly.
- The reader intentionally returns the group id (documented in
  `docs/VISIBLE_GROUP_READER.md`); organizer-authored offer text is not
  scrubbed — moderation and user education remain future work.
- No public routes, caching, UI, providers, referrer/token logging
  protections, or post-closure history service are implemented or exercised;
  those remain deferred as documented in `docs/VISIBLE_GROUP_READER.md`.
- Rotation while private intake is paused is intended link-recovery
  behaviour, not a defect.
