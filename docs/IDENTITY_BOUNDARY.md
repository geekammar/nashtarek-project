# Identity boundary — B07

The backend uses Firebase ID tokens verified by Firebase Admin SDK (including revocation/disabled-account checks). The adapter is server-only, lazy, and requires an explicit FIREBASE_PROJECT_ID plus Application Default Credentials supplied outside the repository. Never store credentials or tokens in the public repository or logs. The emulator setting is rejected by the runtime adapter. No provider/project activation, key creation, login route, session cookies, database writes or deployment is part of this PR.

The returned principal is a project-scoped provider/subject reference, not an internal database user; its verified-email/anonymous evidence is a domain-policy input, not authorization. Phone evidence is deliberately false until a trusted phone flow is separately approved. Founder roles and MFA are not derived from arbitrary custom claims; founder access remains unavailable. The next service must resolve the principal to an enabled internal identity in PostgreSQL, check policy and ownership, and enforce all writes in transactions. No public API calls this adapter yet.

Reference: https://firebase.google.com/docs/auth/admin/verify-id-tokens and https://firebase.google.com/docs/auth/admin/manage-sessions .
