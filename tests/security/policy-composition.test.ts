// B07-AUTH-QA: composition of the identity boundary output with the platform policy.
// Synthetic verifier stubs only; these are NOT real Firebase token verification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticateVerifiedToken, type TokenVerifier } from '../../src/server/auth/principal.ts';
import {
  INITIAL_POLICY,
  decideNewAction,
  validatePolicyChange,
  type Decision,
  type IdentityEvidence,
  type PlatformPolicy,
} from '../../src/modules/platform-control/verification-policy.ts';

const project = 'demo-test-project';
const iss = 'https://securetoken.google.com/' + project;
const header = 'Bearer aaa.bbb.ccc';

const baseClaims = {
  uid: 'synthetic-user',
  aud: project,
  iss,
  email: 'person@example.invalid',
  email_verified: true,
  firebase: { sign_in_provider: 'google.com' },
};

const stubVerify = (claims: unknown): TokenVerifier =>
  async () => claims as Awaited<ReturnType<TokenVerifier>>;

async function evidenceFor(claims: unknown): Promise<IdentityEvidence | null> {
  const result = await authenticateVerifiedToken(header, project, stubVerify(claims));
  return result.ok ? result.principal.evidence : null;
}

const verifiedEmail: IdentityEvidence = { kind: 'account', verifiedEmail: true, verifiedPhone: false };
const unverifiedAccount: IdentityEvidence = { kind: 'account', verifiedEmail: false, verifiedPhone: false };
const anonymous: IdentityEvidence = { kind: 'anonymous' };
const openPolicy: PlatformPolicy = { ...INITIAL_POLICY, privateIntake: true, publicIntake: true };

test('a correctly verified account satisfies account-mode actions through real composition', async () => {
  const evidence = await evidenceFor(baseClaims);
  assert.deepEqual(evidence, verifiedEmail);
  const expected: Decision = { allowed: true, required: 'account', policyVersion: 1 };
  assert.deepEqual(decideNewAction(openPolicy, 'private', 'commit', evidence), expected);
  assert.deepEqual(decideNewAction(openPolicy, 'public', 'commit', evidence), expected);
  assert.deepEqual(decideNewAction(openPolicy, 'private', 'organize', evidence), expected);
});

test('unverified email evidence is rejected as ACCOUNT_REQUIRED, never allowed', async () => {
  const evidence = await evidenceFor({ ...baseClaims, email_verified: 'true' });
  assert.deepEqual(evidence, unverifiedAccount);
  assert.deepEqual(decideNewAction(openPolicy, 'private', 'commit', evidence),
    { allowed: false, reason: 'ACCOUNT_REQUIRED' });
  assert.deepEqual(decideNewAction(openPolicy, 'public', 'commit', evidence),
    { allowed: false, reason: 'ACCOUNT_REQUIRED' });
});

test('anonymous evidence passes only the enabled private guest pilot and never organizes', async () => {
  const evidence = await evidenceFor({ ...baseClaims, firebase: { sign_in_provider: 'anonymous' } });
  assert.deepEqual(evidence, anonymous);
  const pilot: PlatformPolicy = { ...openPolicy, buyerMode: 'guest', guestPilotEnabled: true };
  assert.deepEqual(decideNewAction(pilot, 'private', 'commit', evidence),
    { allowed: true, required: 'guest', policyVersion: 1 });
  assert.deepEqual(decideNewAction(pilot, 'private', 'organize', evidence),
    { allowed: false, reason: 'ACCOUNT_REQUIRED' });
});

test('the guest pilot is gated to private visibility: public upgrades guest to account', async () => {
  const pilot: PlatformPolicy = { ...openPolicy, buyerMode: 'guest', guestPilotEnabled: true };
  assert.deepEqual(decideNewAction(pilot, 'public', 'commit', anonymous),
    { allowed: false, reason: 'ACCOUNT_REQUIRED' });
  assert.deepEqual(decideNewAction(pilot, 'public', 'commit', verifiedEmail),
    { allowed: true, required: 'account', policyVersion: 1 });
});

test('intake stays closed on the initial policy even for fully verified accounts', async () => {
  assert.deepEqual(decideNewAction(INITIAL_POLICY, 'private', 'commit', verifiedEmail),
    { allowed: false, reason: 'INTAKE_CLOSED' });
  assert.deepEqual(decideNewAction(INITIAL_POLICY, 'public', 'commit', verifiedEmail),
    { allowed: false, reason: 'INTAKE_CLOSED' });
  assert.deepEqual(decideNewAction(INITIAL_POLICY, 'private', 'organize', verifiedEmail),
    { allowed: true, required: 'account', policyVersion: 1 });
});

test('unavailable or malformed policies fail closed for any identity', async () => {
  const malformed: unknown[] = [
    null,
    { ...openPolicy, version: 0 },
    { ...openPolicy, version: -1 },
    { ...openPolicy, version: 1.5 },
    { ...openPolicy, version: Number.NaN },
    { ...openPolicy, buyerMode: 'anonymous' },
    { ...openPolicy, buyerMode: 'ACCOUNT' },
    { ...openPolicy, organizerMode: 'guest' },
    { ...openPolicy, guestPilotEnabled: 'true' },
    { ...openPolicy, privateIntake: 1 },
    { ...openPolicy, publicIntake: null },
    {},
  ];
  for (const policy of malformed) {
    const decision = decideNewAction(policy as PlatformPolicy, 'private', 'commit', verifiedEmail);
    assert.deepEqual(decision, { allowed: false, reason: 'POLICY_UNAVAILABLE' },
      'policy: ' + JSON.stringify(policy));
  }
});

test('phone mode requires trusted phone evidence that this phase never grants', async () => {
  const phonePolicy: PlatformPolicy = { ...openPolicy, buyerMode: 'phone' };
  assert.deepEqual(decideNewAction(phonePolicy, 'private', 'commit', verifiedEmail),
    { allowed: false, reason: 'PHONE_REQUIRED' });
  assert.deepEqual(decideNewAction(phonePolicy, 'private', 'commit', anonymous),
    { allowed: false, reason: 'PHONE_REQUIRED' });

  const forgedEvidence = await evidenceFor({
    ...baseClaims,
    firebase: { sign_in_provider: 'phone' },
    phone_verified: true,
    verifiedPhone: true,
    phone_number: '+15550100',
  });
  assert.deepEqual(forgedEvidence, { kind: 'account', verifiedEmail: true, verifiedPhone: false });
  assert.equal(forgedEvidence?.kind === 'account' && forgedEvidence.verifiedPhone, false);
  assert.deepEqual(decideNewAction(phonePolicy, 'private', 'commit', forgedEvidence),
    { allowed: false, reason: 'PHONE_REQUIRED' });

  const trustedPhone: IdentityEvidence = { kind: 'account', verifiedEmail: false, verifiedPhone: true };
  assert.deepEqual(decideNewAction(phonePolicy, 'private', 'commit', trustedPhone),
    { allowed: true, required: 'phone', policyVersion: 1 });
});

test('policy changes enabling phone fail closed without server-confirmed readiness', () => {
  const phoneProposal: PlatformPolicy = { ...INITIAL_POLICY, version: 2, buyerMode: 'phone' };
  assert.deepEqual(validatePolicyChange(INITIAL_POLICY, phoneProposal, { phoneVerifiedReady: false }),
    { allowed: false, reason: 'PHONE_NOT_READY' });
  const phoneOrganizer: PlatformPolicy = { ...INITIAL_POLICY, version: 2, organizerMode: 'phone' };
  assert.deepEqual(validatePolicyChange(INITIAL_POLICY, phoneOrganizer, { phoneVerifiedReady: false }),
    { allowed: false, reason: 'PHONE_NOT_READY' });
  assert.equal(validatePolicyChange(INITIAL_POLICY, phoneProposal, { phoneVerifiedReady: true }).allowed, true);
  assert.equal(validatePolicyChange(INITIAL_POLICY, phoneOrganizer, { phoneVerifiedReady: true }).allowed, true);
});

test('account-required decisions hold for anonymous and missing identity, with verified acceptance', async () => {
  const accountPolicy: PlatformPolicy = { ...openPolicy, buyerMode: 'account' };
  assert.deepEqual(decideNewAction(accountPolicy, 'private', 'commit', anonymous),
    { allowed: false, reason: 'ACCOUNT_REQUIRED' });
  assert.deepEqual(decideNewAction(accountPolicy, 'private', 'commit', null),
    { allowed: false, reason: 'ACCOUNT_REQUIRED' });
  assert.deepEqual(decideNewAction(accountPolicy, 'private', 'commit', unverifiedAccount),
    { allowed: false, reason: 'ACCOUNT_REQUIRED' });
  assert.deepEqual(decideNewAction(accountPolicy, 'private', 'commit', verifiedEmail),
    { allowed: true, required: 'account', policyVersion: 1 });
});

test('guest mode with a missing identity asks for an anonymous session instead of allowing', () => {
  const pilot: PlatformPolicy = { ...openPolicy, buyerMode: 'guest', guestPilotEnabled: true };
  assert.deepEqual(decideNewAction(pilot, 'private', 'commit', null),
    { allowed: false, reason: 'ACCOUNT_REQUIRED' });
});

test('malicious claims that survive the boundary cannot influence policy decisions', async () => {
  const forged = {
    ...baseClaims,
    founder: true,
    role: 'founder',
    admin: true,
    verifiedPhone: true,
    phone_verified: true,
    firebase: { sign_in_provider: 'google.com', founder: true },
  };
  const evidence = await evidenceFor(forged);
  assert.deepEqual(evidence, verifiedEmail);
  const phonePolicy: PlatformPolicy = { ...openPolicy, buyerMode: 'phone' };
  assert.deepEqual(decideNewAction(phonePolicy, 'private', 'commit', evidence),
    { allowed: false, reason: 'PHONE_REQUIRED' });
  const pilot: PlatformPolicy = { ...openPolicy, buyerMode: 'guest', guestPilotEnabled: true };
  assert.deepEqual(decideNewAction(pilot, 'public', 'commit', evidence),
    { allowed: true, required: 'account', policyVersion: 1 });
});

test('policy changes reject invalid shapes and version conflicts independently of identity', () => {
  assert.deepEqual(validatePolicyChange(INITIAL_POLICY, { ...INITIAL_POLICY, version: 3 },
    { phoneVerifiedReady: true }), { allowed: false, reason: 'VERSION_CONFLICT' });
  assert.deepEqual(validatePolicyChange(INITIAL_POLICY, { ...INITIAL_POLICY, version: 2, buyerMode: 'guest', guestPilotEnabled: false },
    { phoneVerifiedReady: true }), { allowed: false, reason: 'GUEST_DISABLED' });
  assert.deepEqual(validatePolicyChange(INITIAL_POLICY, { ...INITIAL_POLICY, version: 2, buyerMode: 'anonymous' as never },
    { phoneVerifiedReady: true }), { allowed: false, reason: 'INVALID_POLICY' });
  assert.deepEqual(validatePolicyChange(INITIAL_POLICY, { ...INITIAL_POLICY, version: 2, organizerMode: 'guest' as never },
    { phoneVerifiedReady: true }), { allowed: false, reason: 'INVALID_POLICY' });
  assert.equal(validatePolicyChange(INITIAL_POLICY, { ...INITIAL_POLICY, version: 2 },
    { phoneVerifiedReady: true }).allowed, true);
});
