# Database foundation (B05)

Schema declaration only. No database connection, migration, seed, real user data,
or deployment is part of this change. All money is integer EGP piastres.

## Boundaries
- Firebase owns identity verification; PostgreSQL uses internal user UUIDs.
- Verified email/phone evidence and founder roles must come from trusted server-side authentication.
- Policy is a deny-by-default singleton. Missing record means unavailable. Phone readiness
  is server configuration, not a client-controllable database field.
- Each group points to one version of material terms. Private links store SHA-256 digests
  of high-entropy random tokens; no public listing of private groups.
- A commitment records the accepted terms and quote; no funds custody or payment ledger.
- A waitlist offer is a capacity hold, never an MOQ commitment.
- Public approval and supplier availability bind to the relevant terms version.

## Before enabling any writes
The schema alone cannot enforce cross-row and temporal business invariants.
Implement and test transaction-scoped group locks, server/DB clock cutoff,
current-version and ownership checks, trusted price calculation, capacity and
hold conversion, idempotency keys, immutable historical terms, re-consent and
public re-review, supplier confirmation ownership and closing rules.
Founder authorization, fresh MFA and append-only audit events, separate least
privilege database roles, encryption/key rotation, and retention must be implemented
before real identity/contact data or founder settings can be written.

Generation of versioned migrations and integration tests against an isolated
ephemeral PostgreSQL service in GitHub Actions are the next gate. Do not use
drizzle push or run migrations against a live/shared database. No provider or billing
activation is authorized.
