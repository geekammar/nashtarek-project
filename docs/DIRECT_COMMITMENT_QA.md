# Direct commitment transaction QA (B09)

Public-safe summary of the DB QA coverage for the direct commitment service
(`tests/db/direct-commitment.qa.test.ts` + `tests/db/direct-commitment-qa-support.ts`).
The suite calls the real exported `createDirectCommitment` against an ephemeral
PostgreSQL migrated with the project's own migrations. It runs only in the
`db-qa` workflow when `DB_QA_DATABASE_URL` points at the disposable
`127.0.0.1:5432/nashtarek_db_qa` service as `qa_runner`; any other endpoint,
scheme, query string or fragment fails closed before connecting. Ordinary CI
without the QA variable skips only these DB integration tests. All fixture data
is synthetic; the contact encryption key is generated per run and never committed.

## Coverage

- Private pickup success: exact authoritative quote (unit price, fee, total),
  remaining units, ciphertext-only contact, no plaintext phone/name in payload.
- Public success: delivery receipt with address, full stored row verified
  (terms version, persisted policy version, quantity, method, prices, status,
  key version), quote deep-equality, plaintext scan of result and payload,
  AES-256-GCM decryption with the exact context AAD, and rejection of wrong
  key, wrong AAD and tampered tag.
- Public approval gating: missing review, rejected review, stale review, stale
  supplier confirmation, missing confirmation, unavailable supplier, wrong
  organizer, future `confirmed_at` — all `GROUP_UNAVAILABLE`, no writes.
- A valid private token never bypasses public approval.
- Token gating: missing, malformed, cross-group, revoked, unknown canonical,
  noncanonical 43-character token (non-zero base64url padding bits) — all
  `GROUP_UNAVAILABLE`, no writes.
- Account/policy gating: unresolved valid principal, unverified principal,
  phone-required policy without trusted phone evidence, closed private and
  public intake, disabled account, missing policy — fail closed, no writes.
  The guest-pilot policy state is exercised at runtime for anonymous denial
  and account success.
- Group state: DRAFT/COMPLETED private and public groups, nonexistent group.
- Capacity: competing buyers (exactly one success, exact two
  `CAPACITY_UNAVAILABLE` denials, confirmed current-version totals, exactly one
  contact, no orphan rows), twelve concurrent same-buyer attempts (exactly one
  success, eleven `ALREADY_COMMITTED`, one contact).
- Waitlist: unexpired `OFFERED` holds consume capacity with exact remaining
  counts; expired offers of other buyers do not; `WAITING` does not consume;
  active same-buyer `WAITING`/`OFFERED` rows block the direct path with
  `WAITLIST_ACTIVE`; only current-version confirmed units and holds count.
- Cutoff: past cutoff denied; cutoff crossing the database clock while a buyer
  waits on the group row lock (lock observed via `pg_locks`, released after the
  cutoff under the 5 s lock timeout) denies with `CUTOFF_REACHED`, no write.
- Atomicity: a uniquely scoped, per-fixture trigger fails contact insertion;
  commitment and contact counts are unchanged, no orphan rows, the mechanism is
  dropped and verified gone, and a retry succeeds.
- Every denial asserts the exact reason and unchanged targeted table state.

## Known behavior notes (reported, not fixed)

- An expired same-buyer `OFFERED` waitlist row still blocks the direct path
  (`WAITLIST_ACTIVE`): the service treats any active row as blocking because no
  expiry-transition service exists yet. This is reported behavior, not an
  assumed permission.
- A runtime `GUEST_DISABLED` state is unreachable: the `platform_policy`
  schema check forbids `buyer_mode = 'guest'` with the pilot disabled, and the
  service rejects anonymous principals before policy evaluation. The pure
  policy tests already cover `GUEST_DISABLED`.

## Limitations

- Group publication, withdrawal/closure transitions, waitlist offer
  conversion, Firebase/SMS verification, key management/rotation and contact
  disclosure are not implemented and therefore not exercised here.
- Heavy validation runs only on GitHub-hosted runners; no VPS, cloud
  provisioning, deployments or merges are involved.
