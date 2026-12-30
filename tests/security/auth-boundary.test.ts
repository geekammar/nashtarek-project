// B07-AUTH-QA: independent identity-boundary tests. Synthetic verifier stubs only;
// these are NOT real Firebase token verification.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authenticateVerifiedToken,
  extractBearer,
  type TokenVerifier,
} from '../../src/server/auth/principal.ts';

const project = 'demo-test-project';
const iss = 'https://securetoken.google.com/' + project;
const token = 'aaa.bbb.ccc';
const header = 'Bearer ' + token;

const baseClaims = {
  uid: 'synthetic-user',
  aud: project,
  iss,
  email: 'person@example.invalid',
  email_verified: true,
  firebase: { sign_in_provider: 'google.com' },
};

const stubVerify = (claims: unknown, onCall?: (t: string) => void): TokenVerifier =>
  async (t: string) => {
    onCall?.(t);
    return claims as Awaited<ReturnType<TokenVerifier>>;
  };

test('missing header is AUTH_REQUIRED without invoking the verifier', async () => {
  let calls = 0;
  const result = await authenticateVerifiedToken(null, project, stubVerify(baseClaims, () => { calls++; }));
  assert.deepEqual(result, { ok: false, reason: 'AUTH_REQUIRED' });
  assert.equal(calls, 0);
  assert.deepEqual(await authenticateVerifiedToken('', project, stubVerify(baseClaims)), { ok: false, reason: 'AUTH_REQUIRED' });
});

test('malformed, foreign-scheme and injection headers are AUTH_REJECTED without verifier calls', async () => {
  const bad = [
    'Basic ' + token,
    'bearer',
    'Bearer ',
    'Bearer aaa.bbb',
    'Bearer aaa.bbb.',
    'Bearer .bbb.ccc',
    'Bearer aaa.bbb.ccc.d',
    'Bearer aaa.bbb.ccc extra',
    'Bearer aaa.bbb.ccc?',
    'Bearer aaa.bbb.ccc#',
    'Bearer aaa.bbb.ccc==',
    'Bearer aaa.bb b.ccc',
    'Bearer aaa.bbb.ccc\nX-Injected: 1',
    'Bearer aaa.bbb.ccc\r\nSet-Cookie: x=1',
    'BEARER-TOKEN aaa.bbb.ccc',
    'Token aaa.bbb.ccc',
    'Bearer\t' + token,
    ' Bearer ' + token,
    'Bearer ' + token + ' ',
    'bearer token=' + token,
  ];
  for (const h of bad) {
    let calls = 0;
    const result = await authenticateVerifiedToken(h, project, stubVerify(baseClaims, () => { calls++; }));
    assert.deepEqual(result, { ok: false, reason: 'AUTH_REJECTED' }, 'header: ' + JSON.stringify(h));
    assert.equal(calls, 0, 'verifier must not run for header: ' + JSON.stringify(h));
  }
});

test('oversized headers are rejected before verification; the 16384 boundary is exact', async () => {
  const pad = (n: number) => 'a'.repeat(n);
  const atLimit = 'Bearer ' + pad(16373) + '.b.c';
  const overLimit = 'Bearer ' + pad(16374) + '.b.c';
  assert.equal(atLimit.length, 16384);
  assert.equal(overLimit.length, 16385);

  let calls = 0;
  const accepted = await authenticateVerifiedToken(atLimit, project, stubVerify(
    { ...baseClaims, uid: pad(64) }, () => { calls++; },
  ));
  assert.equal(accepted.ok, true);
  assert.equal(calls, 1);

  let callsOver = 0;
  const rejected = await authenticateVerifiedToken(overLimit, project, stubVerify(baseClaims, () => { callsOver++; }));
  assert.deepEqual(rejected, { ok: false, reason: 'AUTH_REJECTED' });
  assert.equal(callsOver, 0);
});

test('extractBearer accepts only the compact signed-JWT shape and case-insensitive scheme', () => {
  assert.equal(extractBearer(header), token);
  assert.equal(extractBearer('bEaReR ' + token), token);
  assert.equal(extractBearer(null), null);
  assert.equal(extractBearer('Bearer a.b.c.d'), null);
  assert.equal(extractBearer('Bearer <script>alert(1)</script>'), null);
  assert.equal(extractBearer('Bearer ../../../etc/passwd'), null);
  assert.equal(extractBearer('Bearer %2e%2e%2f'), null);
});

test('verifier failures of every shape fail closed as AUTH_REJECTED', async () => {
  const throwing: TokenVerifier = async () => { throw new Error('synthetic verifier crash'); };
  assert.deepEqual(await authenticateVerifiedToken(header, project, throwing), { ok: false, reason: 'AUTH_REJECTED' });

  const rejecting: TokenVerifier = () => Promise.reject(new TypeError('synthetic rejection'));
  assert.equal((await authenticateVerifiedToken(header, project, rejecting)).ok, false);

  for (const bad of [null, undefined, 'claims', 42, [], {}]) {
    const result = await authenticateVerifiedToken(header, project, stubVerify(bad));
    assert.deepEqual(result, { ok: false, reason: 'AUTH_REJECTED' }, 'claims: ' + JSON.stringify(bad));
  }
});

test('mismatched audience fails closed against exact project comparison', async () => {
  for (const aud of ['other-project', project.toUpperCase(), ' ' + project, project + ' ', 123, null, undefined, ['x']]) {
    const result = await authenticateVerifiedToken(header, project, stubVerify({ ...baseClaims, aud }));
    assert.deepEqual(result, { ok: false, reason: 'AUTH_REJECTED' }, 'aud: ' + JSON.stringify(aud));
  }
});

test('issuer must be the exact securetoken URL of the project', async () => {
  for (const badIss of [
    'https://securetoken.google.com/other-project',
    'http://securetoken.google.com/' + project,
    iss + '/',
    'https://firebaseapp.com/' + project,
    'https://evil.example/' + project,
    iss + '?x=1',
    'https://securetoken.google.com/' + project + '/extra',
    '  ' + iss,
    123,
    null,
    undefined,
  ]) {
    const result = await authenticateVerifiedToken(header, project, stubVerify({ ...baseClaims, iss: badIss }));
    assert.deepEqual(result, { ok: false, reason: 'AUTH_REJECTED' }, 'iss: ' + JSON.stringify(badIss));
  }
});

test('subject must be a non-empty trimmed string of at most 128 characters', async () => {
  for (const uid of ['', '   ', '\t\n', 123, null, undefined, {}, ['x'], true, 'u'.repeat(129)]) {
    const result = await authenticateVerifiedToken(header, project, stubVerify({ ...baseClaims, uid }));
    assert.deepEqual(result, { ok: false, reason: 'AUTH_REJECTED' }, 'uid: ' + JSON.stringify(uid));
  }
  const atLimit = await authenticateVerifiedToken(header, project, stubVerify({ ...baseClaims, uid: 'u'.repeat(128) }));
  assert.ok(atLimit.ok);
  if (atLimit.ok) assert.equal(atLimit.principal.subject, 'u'.repeat(128));
});

test('sign-in provider is restricted to the explicit allowlist with exact strings', async () => {
  for (const provider of ['custom', 'apple.com', 'github.com', 'facebook.com', 'Google.com', 'google.com ', ' google.com', 'GOOGLE.COM', 123, null, undefined, {}]) {
    const result = await authenticateVerifiedToken(header, project, stubVerify({ ...baseClaims, firebase: { sign_in_provider: provider } }));
    assert.deepEqual(result, { ok: false, reason: 'AUTH_REJECTED' }, 'provider: ' + JSON.stringify(provider));
  }
  for (const badFirebase of [null, undefined, 'anonymous', {}, { sign_in_provider: undefined }]) {
    const result = await authenticateVerifiedToken(header, project, stubVerify({ ...baseClaims, firebase: badFirebase as never }));
    assert.deepEqual(result, { ok: false, reason: 'AUTH_REJECTED' }, 'firebase: ' + JSON.stringify(badFirebase));
  }
  for (const provider of ['anonymous', 'google.com', 'password', 'phone']) {
    const result = await authenticateVerifiedToken(header, project, stubVerify({ ...baseClaims, firebase: { sign_in_provider: provider } }));
    assert.ok(result.ok, 'allowlisted provider must pass: ' + provider);
  }
});

test('the verifier receives the raw compact token unchanged and nothing else', async () => {
  const seen: string[] = [];
  await authenticateVerifiedToken(header, project, stubVerify(baseClaims, (t) => seen.push(t)));
  assert.deepEqual(seen, [token]);
});

test('verified email evidence is granted only for exactly true plus a non-empty string email', async () => {
  const evidenceOf = async (email: unknown, emailVerified: unknown) => {
    const result = await authenticateVerifiedToken(header, project, stubVerify(
      { ...baseClaims, email, email_verified: emailVerified },
    ));
    assert.ok(result.ok);
    return result.ok ? result.principal.evidence : null;
  };
  assert.deepEqual(await evidenceOf('person@example.invalid', true),
    { kind: 'account', verifiedEmail: true, verifiedPhone: false });
  for (const wrong of ['true', 'TRUE', 1, '1', 'yes', null, undefined, {}]) {
    assert.deepEqual(await evidenceOf('person@example.invalid', wrong),
      { kind: 'account', verifiedEmail: false, verifiedPhone: false },
      'email_verified: ' + JSON.stringify(wrong));
  }
  for (const badEmail of [undefined, null, '', '   ', 123, true, {}, ['a@b.c'], { address: 'a@b.c' }]) {
    assert.deepEqual(await evidenceOf(badEmail, true),
      { kind: 'account', verifiedEmail: false, verifiedPhone: false },
      'email: ' + JSON.stringify(badEmail));
  }
});

test('the principal carries no PII, contact details or raw token material', async () => {
  const secretish = 'person@example.invalid';
  const result = await authenticateVerifiedToken(header, project, stubVerify({
    ...baseClaims,
    email: secretish,
    phone_number: '+15550100',
    display_name: 'Synthetic User',
    picture: 'https://example.invalid/avatar.png',
  }));
  assert.ok(result.ok);
  if (!result.ok) return;
  assert.deepEqual(result.principal, {
    provider: 'firebase:' + project,
    subject: 'synthetic-user',
    evidence: { kind: 'account', verifiedEmail: true, verifiedPhone: false },
  });
  const serialized = JSON.stringify(result);
  for (const forbidden of [secretish, token, 'aaa.bbb', '+15550100', 'Synthetic User', 'avatar']) {
    assert.ok(!serialized.includes(forbidden), 'must not leak: ' + forbidden);
  }
});

test('anonymous evidence is exactly anonymous and carries no privileges', async () => {
  const result = await authenticateVerifiedToken(header, project, stubVerify({
    ...baseClaims,
    email: 'anon@example.invalid',
    email_verified: true,
    firebase: { sign_in_provider: 'anonymous' },
  }));
  assert.ok(result.ok);
  if (result.ok) {
    assert.deepEqual(result.principal.evidence, { kind: 'anonymous' });
    assert.equal(result.principal.provider, 'firebase:' + project);
  }
});

test('malicious extra claims cannot forge founder permissions or phone evidence', async () => {
  const forged = {
    ...baseClaims,
    firebase: { sign_in_provider: 'google.com', phone_number: '+15550100' },
    phone_number: '+15550100',
    phone_verified: true,
    verifiedPhone: true,
    verified_phone: true,
    founder: true,
    isFounder: 'true',
    role: 'founder',
    roles: ['founder'],
    admin: true,
    scope: 'founder:*',
    permissions: { '*': true },
    email_verified: true,
  };
  const result = await authenticateVerifiedToken(header, project, stubVerify(forged));
  assert.ok(result.ok);
  if (result.ok) {
    assert.deepEqual(result.principal.evidence, { kind: 'account', verifiedEmail: true, verifiedPhone: false });
    assert.equal(result.principal.subject, 'synthetic-user');
    assert.ok(!JSON.stringify(result).includes('founder'));
    assert.ok(!JSON.stringify(result).includes('+15550100'));
  }
});

test('empty or blank project ids fail unavailable before the verifier runs', async () => {
  for (const projectId of ['', '   ', '\t\n']) {
    let calls = 0;
    const result = await authenticateVerifiedToken(header, projectId, stubVerify(baseClaims, () => { calls++; }));
    assert.deepEqual(result, { ok: false, reason: 'AUTH_UNAVAILABLE' });
    assert.equal(calls, 0);
  }
});

test('project comparison is exact: an untrimmed caller project id fails closed', async () => {
  const result = await authenticateVerifiedToken(header, ' ' + project, stubVerify(baseClaims));
  assert.deepEqual(result, { ok: false, reason: 'AUTH_REJECTED' });
});

test('AUTH_REJECTED is returned for a present-but-invalid header, AUTH_REQUIRED only when absent', async () => {
  assert.equal((await authenticateVerifiedToken('Bearer nope', project, stubVerify(baseClaims))).ok, false);
  const rejected = await authenticateVerifiedToken('Bearer nope', project, stubVerify(baseClaims));
  assert.ok(!rejected.ok && rejected.reason === 'AUTH_REJECTED');
});
