# Group publication and private link rotation QA (B10)

Independent ephemeral-PostgreSQL QA for `src/server/groups/publish-draft.ts`
(`publishGroupDraft`, `rotatePrivateGroupLink`) on top of the actual
`createGroupDraft`, `resolveVerifiedAccount` and B09 `createDirectCommitment`
services. No source, schema, migration or dependency changes are part of this
suite; the Lead-owned service code is exercised as merged from
`lead/b10-group-publication`.

## Guard and environment

- The suite runs only in the `db-qa` GitHub Actions workflow against the
  disposable PostgreSQL service. It uses the strict B09 endpoint guard
  (`b09EndpointProblem`): `DB_QA_DATABASE_URL` must point at the disposable QA
  endpoint; URLs with query strings, fragments or non-postgres schemes throw
  before any connection, and an absent variable is the only legitimate
  ordinary-CI skip.
- Fresh migration on startup, unique synthetic principals per run
  (`buyerPrincipal`), bounded pool (max 8) and test timeouts (60s), and policy
  restoration in `finally`/`after`. There is no global destructive cleanup.

## Coverage matrix

| # | Scenario | Assertion highlights |
| --- | --- | --- |
| 1 | Publish while private intake OFF | `INTAKE_CLOSED`, zero writes, group stays `DRAFT`, no link rows |
| 2 | Publish same draft at exact current version | `OPEN`, canonical 43-char base64url token decoding to 32 bytes, sha256 equals the single active digest, no plaintext token in any scanned column, no review/commitment/supplier artifacts |
| 3 | Buyer commits via B09 with returned token | Commit + contact only; wrong 43-char token denied `GROUP_UNAVAILABLE` with zero writes |
| 4 | Denial matrix | Nonexistent group, nonowner (indistinguishable from nonexistent — no group details), unverified principal, disabled account, invalid id/version/type, missing policy (`POLICY_UNAVAILABLE`), organizer phone mode without trusted phone evidence (`PHONE_REQUIRED`), stale terms (`TERMS_CHANGED`), non-DRAFT (`STATUS_CONFLICT`), expired cutoff (`CUTOFF_REACHED`); each with zero writes |
| 5 | Amount boundaries at maximum capacity | Unit price safe alone but capacity-max quote overflow rejected `AMOUNT_OUT_OF_RANGE`; the exact safe boundary (`floor(MAX_SAFE_INTEGER / capacity)` with zero fee) publishes successfully |
| 6 | Public draft submission | Missing/false `supplierAvailable` → `SUPPLIER_REQUIRED`; `true` → `PENDING_REVIEW` with exactly one same-version supplier confirmation carrying the real organizer id and a database-clock timestamp, while public intake OFF and ON; never `OPEN`, no link/review; B09 direct commitment denied even with a token |
| 7 | Concurrent duplicate private publication (8 attempts) | Exactly one `OPEN`, seven `STATUS_CONFLICT`, exactly one active digest |
| 8 | Concurrent public submissions (8 attempts) | Exactly one pending transition and one attestation, no duplicates |
| 9 | Owner rotation with intake paused | Old digest revoked, fresh digest active, no plaintext, old token denied by actual B09, latest token accepted after re-enabling intake, existing commitments unchanged |
| 10 | Concurrent rotations (6) | Serialize; exactly one active digest; latest token identified by matching the active digest (not arrival order); every prior token revoked and denied by B09 |
| 11 | Atomic rollback | Injected fixture-scoped trigger fails the link insert (private) and the supplier confirmation insert (public): status and rows unchanged, no orphan, trigger dropped in `finally`, clean retry succeeds |
| 12 | Rotation insertion failure | Original link stays active and usable through B09; clean retry revokes it and issues the fresh digest |
| 13 | Strict DB cutoff under a group row lock | Blocked waiter observed with bounded polling, released after the database clock passes the cutoff, exact `CUTOFF_REACHED`, zero side effects |
| 14 | Cutoff boundaries | Publish just inside the cutoff succeeds; late rotation denied `CUTOFF_REACHED` with the original link still active (late-rotation audit) |

## Running

```
node --test tests/db/group-publication.qa.test.ts   # requires DB_QA_DATABASE_URL (db-qa workflow)
```

The workflow gates require the suite's exact expected count with zero
failures, skips and cancellations, after the unchanged 12/15/22 gates of the
migration, account-draft and direct-commitment suites.

## Limitations

- No real Firebase verification: principals are synthetic but shaped exactly
  like post-verification evidence.
- Public submission records an organizer availability attestation; supplier
  identity is not independently verified and founder approval/moderation is a
  separate, not-yet-built flow — neither is claimed by this suite.
- The plaintext-token scan covers `private_group_links.token_digest`,
  the `group_terms` text columns and `commitment_contacts.encrypted_payload`;
  no other persisted column can carry arbitrary text.
- Rotation while private intake is paused is intended service behaviour for
  link recovery, not a defect.
