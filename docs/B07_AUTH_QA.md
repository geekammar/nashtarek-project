# B07-AUTH-QA — identity boundary QA notes (public-safe)

Independent QA of the B07 identity boundary, scoped to new tests under `tests/security/`.
No source, schema, migration, workflow, dependency or existing test was modified.

## Method

- Real exported functions only: `authenticateVerifiedToken` / `extractBearer` (`src/server/auth/principal.ts`), `decideNewAction` / `validatePolicyChange` (`src/modules/platform-control/verification-policy.ts`).
- Token verification is exercised through synthetic verifier stubs injected via the exported `TokenVerifier` seam. This validates the boundary logic only — it is not real Firebase token verification, and no MFA or provider integration is validated by these tests.
- No network, credentials, emulator or external services are used.

## Coverage

- Bearer extraction: missing/empty header (`AUTH_REQUIRED` vs `AUTH_REJECTED`), foreign schemes, malformed JWT shapes, whitespace/case attempts, newline/cookie injection attempts, query-string/percent-encoded tokens, and the exact 16384-byte header boundary (verifier invoked at the limit, never above it).
- Verifier failure shapes (throw, reject, null/undefined/primitive/array claims) fail closed as `AUTH_REJECTED`.
- Exact-match claims: audience, issuer (`https://securetoken.google.com/<project>` only), subject type/length (128), provider allowlist with exact strings.
- Email evidence: only `email_verified === true` plus a non-empty string email grants `verifiedEmail`; wrong types (string `'true'`, numbers, objects, missing/blank email) never do.
- Principal hygiene: provider/subject/evidence only — no email, phone, display name, picture, custom claims or token material in the returned value.
- Forged claims (`founder`, `role`, `admin`, `verifiedPhone`, `phone_verified`, provider-level extras) cannot create founder permissions or phone evidence; phone evidence stays unreachable in this phase.
- Policy composition through real authentication output: verified/unverified/anonymous evidence, guest private-public gate and public upgrade to account, intake closed, `POLICY_UNAVAILABLE` fail-closed for null/malformed policies, `PHONE_REQUIRED`, `PHONE_NOT_READY` on policy changes, `ACCOUNT_REQUIRED` with correct verified acceptance.

## SDK adapter review (`src/server/auth/firebase-admin.ts`)

- `server-only` import present; no Firebase app or network on module import (lazy `initializeApp` inside the call).
- Explicit `FIREBASE_PROJECT_ID` required and trimmed; emulator env fails closed as `AUTH_UNAVAILABLE`.
- `verifyIdToken(token, true)` (revocation/disabled check); existing app with a different project id fails closed; all errors mapped to `AUTH_UNAVAILABLE` without surfacing SDK messages or credentials.

## Results

- 29 new tests in `tests/security/` pass locally; full unit suite green (see CI for runner evidence).

## Informational observations (no source changes made)

1. `authenticateVerifiedToken` trims the project id only for its emptiness check; a caller passing an untrimmed project id fails closed on the exact audience/issuer comparison. The adapter trims the environment value before use, so production impact is nil.
2. A subject with surrounding whitespace (e.g. `' uid '`) is accepted if trimmed length and ≤128 bounds hold; downstream internal-identity resolution should normalize before lookup.
3. Inside `authenticateVerifiedToken`, a verifier rejection (including SDK/network failure reaching the verifier seam) maps to `AUTH_REJECTED`, while adapter-level failures map to `AUTH_UNAVAILABLE`. Both fail closed; the distinction is a classification nuance only.
