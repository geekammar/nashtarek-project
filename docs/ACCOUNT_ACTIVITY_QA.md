# Account activity QA (B13)

Independent ephemeral-PostgreSQL QA for the authenticated account activity
reads `src/server/account/read-my-activity.ts` (`listMyCommitments`,
`listMyOrganizedGroups`), exercising the real exported services on top of the
actual B08–B12 flows: account resolution, direct commitment, publication,
withdrawal, supplier attestation and cutoff closure. The suite also carries a
targeted B12 addendum that closes the group-lock/cutoff observation gap of the
earlier attestation coverage. No source, schema, migration, dependency, route,
cache or UI changes are part of this suite, and all earlier QA suites and their
gates stay unchanged.

## Guard and environment

- The suite runs only in the `db-qa` GitHub Actions workflow against the
  disposable PostgreSQL 17.6 service, behind the strict B09 endpoint guard
  (`b09EndpointProblem`): `DB_QA_DATABASE_URL` must point at the disposable
  endpoint; URLs with query strings, fragments or non-postgres schemes fail
  closed before any connection, and an absent variable is the only legitimate
  ordinary-CI skip.
- Fresh migration on startup, synthetic per-run principals, bounded pool
  (max 8), bounded test timeouts (60–120s), policy snapshot/restore around
  every policy mutation, fixture-scoped writes only and no destructive global
  cleanup. Provider strings, subjects, bearer material, link tokens, digests
  and contact data are never logged.

## Coverage matrix

| # | Scenario | Assertion highlights |
| --- | --- | --- |
| 1 | Buyer ownership isolation | Multiple users, groups and states; a dual buyer/organizer account; every row belongs to the caller; isolation holds unchanged under a valid foreign pagination cursor; unrelated verified account reads exactly `[]`; snapshot diff proves zero writes |
| 2 | Organizer ownership isolation | Own private and public groups only; a foreign organizer's group absent even when the caller is a buyer inside it; `privateLinkActive` true only for the private group with an active link |
| 3 | Principal denial matrix | Unresolved, unverified, anonymous and non-firebase principals → `ACCOUNT_REQUIRED`; disabled account with existing records → `ACCOUNT_DISABLED`; no implicit account creation, zero writes, recovery after re-enable |
| 4 | Empty account and policy independence | Empty legitimate account returns `[]` with `nextCursor: null` for both lists; intake paused and policy row deleted still return existing history; exact page shape asserted |
| 5 | Buyer lifecycle history | Real draft→publish→commit→withdraw→new commit→attest→close READY flow; history keeps the original WITHDRAWN and the current LOCKED with exact quantity, total, terms version, timestamps, group status and committed terms |
| 6 | Organizer lifecycle history | DRAFT, PENDING_REVIEW, OPEN, READY and FAILED all reached through the actual draft, publication, attestation and closure transitions (no labelled fixtures needed); exact set of owned groups |
| 7 | Terms pinning vs current terms | After a synthetic terms bump the historical commitment keeps version, product, price and cutoff with no repricing while the organizer list switches to the current pointer; closing moves committed 3→0 and locked 0→3 distinctly |
| 8 | Commitment DTO privacy | Exact 15 allowlisted keys; no buyer/organizer id fields; provider, subject, token, digest, contact plaintext/ciphertext and key material absent from every serialized result |
| 9 | Organizer DTO privacy | Exact 15 allowlisted keys; link-activity boolean only — rotation keeps `privateLinkActive: true` and reveals no token; revoked-only link reports false; public groups report false; missing current-terms pointer omits the group from the owner list as documented while buyer history keeps its rows |
| 10 | Commitment pagination | Default limit 20, bounds 1 and 50, limit+1 sentinel, null cursor at exhaustion, exact six-fractional-digit UTC cursor carrying the page boundary `(timestamp, id)`, stable descending keyset over fixed data with a same-timestamp tie resolved by descending id, no duplicates or omissions across the walk |
| 11 | Organizer pagination | The same contract mirrored over 21 fixed groups with exact microsecond `created_at` stamps, tie determinism and page-boundary cursors |
| 12 | Cursor spoofing and invalid input | Cross-account cursor stays a position (caller still sees only their own rows); forged valid cursors return only caller rows; five/seven-digit, missing-Z, space-separated, malformed/numeric ids, empty object, limit 0/51/1.5/-1/'20'/NaN → `INVALID_INPUT`; a refusing pool proves obvious invalids never reach the database; zero writes |
| 13 | Database failure | A refusing pool yields generic `DB_UNAVAILABLE` with exactly `{ok, reason}`, no underlying error detail and no connection material; the stub never dials any endpoint |
| 14 | Numeric boundaries | Max-safe unit price and total (9007199254740991) round-trip exactly as numbers; zero pickup fee; nullable delivery fee stays `null`; service-computed fee and stored total exact |
| 15 | Aggregate correctness | Only current-version CONFIRMED/LOCKED rows count; old-version, WITHDRAWN and CANCELLED rows excluded from sums yet fully readable with unchanged content |
| 16 | B12 addendum: attestation across the cutoff | The organizer attestation is observed blocked on the group row lock while the database clock crosses the cutoff; release resolves within 5s with `CUTOFF_REACHED`, no supplier row and unchanged group status — closing the earlier B12 gap where the late attestation was checked without waiting |
| 17 | B12 spot-check | Non-owner withdrawal denied, closure before the cutoff denied, READY closure succeeds once, second closure is `STATUS_CONFLICT`, locked commitment and supplier evidence preserved, attestation after closure denied |

## Result

17 tests, all passing in the `db-qa` workflow with zero skipped and zero
cancelled at the exact PR head recorded in the PR description. Static review of
`read-my-activity.ts` found no genuine defect to reproduce: ownership and
validity are rechecked on every page, cursors are positions rather than
credentials, the committed terms version is used verbatim, aggregates count
only current-version live rows, and all failure paths stay generic.
