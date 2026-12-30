# Nashtarek | نشترك
Arabic-first mobile group-buying web app. Early development; not deployed or accepting real transactions.
Code is public during initial development. No credentials, private reports or real user data in Git.
Initial source includes semantic design tokens, a pure verification-policy module with tests, and an Arabic app shell. Build tooling and CI are introduced separately. Product policies and deployed auth must be enforced server-side; the pure module alone is not an authorization system.
Node 24 lightweight check: `node --test tests/verification-policy.test.ts`.
