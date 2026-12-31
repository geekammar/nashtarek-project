import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDirectCommitment } from '../../src/server/commitments/create-direct.ts';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import type { DirectCommitmentInput, DirectCommitmentResult } from '../../src/server/commitments/create-direct.ts';
import { anonymousPrincipal, uniqueSubject } from './account-draft-qa-support.ts';
import {
  b09EndpointProblem, capturePolicy, QA_TERMS, buyerPrincipal, openPrivateGroup, openPublicGroup, bumpTermsVersion, insertWaitlistEntry,
  commitInput, ensureBaselinePolicy, restorePolicy, updatePolicy, resolvedBuyer, snapshotCounts,
  contactInsertionFails, removeContactFailureTrigger,
  type GroupFixture, type PolicySnapshot, type PublicGroupOptions, type TableCounts,
} from './direct-commitment-qa-support.ts';

const drizzleDir = new URL('../../drizzle', import.meta.url).pathname;
const caseOptions = { timeout: 60_000 };
const testKey = { key: randomBytes(32), version: 7 };
const buyerContact = { name: 'qa buyer', phone: '+201000000001' } as const;
const buyerAddress = 'qa synthetic address, building 7' as const;

let servicePool: pg.Pool | undefined;
let skipReason = '';
let originalPolicy: PolicySnapshot | undefined;
let preExistingPolicy: PolicySnapshot | null | undefined;

before(async () => {
  skipReason = b09EndpointProblem(process.env.DB_QA_DATABASE_URL);
  if (skipReason) return;
  const migratorPool = new pg.Pool({
    connectionString: process.env.DB_QA_DATABASE_URL, max: 1,
    connectionTimeoutMillis: 10_000, statement_timeout: 15_000, query_timeout: 15_000,
  });
  try {
    await migrate(drizzle(migratorPool), { migrationsFolder: drizzleDir });
  } finally {
    await migratorPool.end();
  }
  servicePool = new pg.Pool({
    connectionString: process.env.DB_QA_DATABASE_URL, max: 8,
    connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000,
    statement_timeout: 15_000, query_timeout: 15_000,
  });
  preExistingPolicy = await capturePolicy(servicePool);
  originalPolicy = await ensureBaselinePolicy(servicePool);
});

after(async () => {
  if (servicePool && preExistingPolicy !== undefined) {
    if (preExistingPolicy === null) await servicePool.query('delete from platform_policy where id = 1');
    else await restorePolicy(servicePool, preExistingPolicy);
  }
  await servicePool?.end();
});

function expectDenial(result: DirectCommitmentResult, reason: string, label: string): void {
  if (result.ok) assert.fail(`${label}: expected denial ${reason}, got success`);
  assert.equal(result.reason, reason, label);
}

async function expectDenialWithoutWrites(
  run: () => Promise<DirectCommitmentResult>, reason: string, label: string,
): Promise<void> {
  const before = await snapshotCounts(servicePool!);
  const result = await run();
  expectDenial(result, reason, label);
  const after = await snapshotCounts(servicePool!);
  assert.deepEqual(after, before, `${label}: denial must not write`);
}

function contactContext(commitmentId: string, groupId: string, buyerId: string, termsVersion: number, method: string): string {
  return JSON.stringify(['nashtarek-contact-v1', testKey.version, commitmentId, groupId, buyerId, termsVersion, method]);
}

function decryptContact(sealed: string, key: Buffer, aad: string): string {
  const parsed = JSON.parse(sealed) as { iv: string; tag: string; data: string };
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64url'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64url')), decipher.final()]).toString('utf8');
}

async function insertOldVersionCommitment(pool: pg.Pool, group: GroupFixture, buyerId: string, termsVersion: number, quantity: number): Promise<void> {
  await pool.query(
    `insert into commitments (group_id, terms_version, buyer_id, policy_version, quantity, receipt_method,
       unit_price_piastres, receipt_fee_piastres, total_piastres, status, confirmed_at, updated_at)
     values ($1, $2, $3, 1, $4, 'pickup', $5, $6, $7, 'CONFIRMED', now(), now())`,
    [group.groupId, termsVersion, buyerId, quantity,
      QA_TERMS.unitPricePiastres, QA_TERMS.pickupFeePiastres, quantity * QA_TERMS.unitPricePiastres + QA_TERMS.pickupFeePiastres],
  );
}

async function waitForBlockedGroupLock(pool: pg.Pool, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await pool.query(
      `select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid
       where not l.granted and a.wait_event_type = 'Lock' and a.query ilike '%from groups%for update%'`,
    );
    if ((res.rowCount ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('group row lock waiter was not observed before release');
}

test('a valid private link commits a pickup buyer with the exact quote and a ciphertext-only contact', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'happy-pickup');
  const input = commitInput(group, buyer.userId, { quantity: 2 });
  const result = await createDirectCommitment(servicePool!, buyer.principal, input, testKey);
  assert.ok(result.ok, `expected success, got ${(result as { reason?: string }).reason}`);
  assert.equal(result.quote.quantity, 2);
  assert.equal(result.quote.totalPiastres, 2 * 250_000 + 500);
  assert.equal(result.remainingUnits, group.capacityUnits - 2);
  const stored = await servicePool!.query<{ encrypted_payload: string }>(
    'select encrypted_payload from commitment_contacts where commitment_id = $1', [result.commitmentId]);
  assert.equal(stored.rowCount, 1);
  const sealed = JSON.parse(stored.rows[0].encrypted_payload) as { iv: string; tag: string; data: string };
  const aad = contactContext(result.commitmentId, group.groupId, buyer.userId, input.termsVersion, input.receiptMethod);
  const plaintext = decryptContact(stored.rows[0].encrypted_payload, testKey.key, aad);
  assert.deepEqual(JSON.parse(plaintext), { name: buyerContact.name, phone: buyerContact.phone });
  assert.ok(!stored.rows[0].encrypted_payload.includes(buyerContact.phone), 'ciphertext must not embed the raw phone');
  assert.ok(!stored.rows[0].encrypted_payload.includes(buyerContact.name), 'ciphertext must not embed the raw name');
});

test('invalid quantities, contacts, keys and mismatched totals are denied without writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'input-matrix');
  const base = commitInput(group, buyer.userId, { quantity: 2 });
  const before = await snapshotCounts(servicePool!);
  const cases: Array<DirectCommitmentInput> = [
    { ...base, quantity: 0 },
    { ...base, quantity: -3 },
    { ...base, quantity: 2.5 },
    { ...base, contact: { name: '', phone: buyerContact.phone } },    { ...base, contact: { name: buyerContact.name, phone: '00201000000000' } },
    { ...base, receiptMethod: 'delivery', contact: { name: buyerContact.name, phone: buyerContact.phone } },
  ];
  for (const input of cases) {
    const result = await createDirectCommitment(servicePool!, buyer.principal, input, testKey);
    expectDenial(result, 'INVALID_INPUT', JSON.stringify(input));
  }
  const quoteMismatch = await createDirectCommitment(servicePool!, buyer.principal,
    { ...commitInput(group, buyer.userId, {}), expectedTotalPiastres: 500_501 }, testKey);
  expectDenial(quoteMismatch, 'QUOTE_CHANGED', 'mismatched expected total');
  const after = await snapshotCounts(servicePool!);
  assert.deepEqual(after, before, 'denied inputs must not write');
});

test('unknown, cross-group, revoked, unknown-canonical and noncanonical tokens are denied with no leakage', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const other = await openPrivateGroup(servicePool!);
  const stranger = await resolvedBuyer(servicePool!, 'stranger');
  const unknownCanonical = randomBytes(32).toString('base64url');
  const noncanonical = `${group.token.slice(0, 42)}${group.token.endsWith('B') ? 'C' : 'B'}`;
  const before = await snapshotCounts(servicePool!);
  const noToken = await createDirectCommitment(servicePool!, stranger.principal, commitInput(group, stranger.userId, { privateLinkToken: undefined }), testKey);
  expectDenial(noToken, 'GROUP_UNAVAILABLE', 'missing token');
  const malformed = await createDirectCommitment(servicePool!, stranger.principal, commitInput(group, stranger.userId, { privateLinkToken: 'short' }), testKey);
  expectDenial(malformed, 'GROUP_UNAVAILABLE', 'malformed token');
  const crossGroup = await createDirectCommitment(servicePool!, stranger.principal, commitInput(other, stranger.userId, { privateLinkToken: group.token }), testKey);
  expectDenial(crossGroup, 'GROUP_UNAVAILABLE', 'cross-group token');
  const unknown = await createDirectCommitment(servicePool!, stranger.principal, commitInput(group, stranger.userId, { privateLinkToken: unknownCanonical }), testKey);
  expectDenial(unknown, 'GROUP_UNAVAILABLE', 'unknown canonical token');
  const noncanonicalResult = await createDirectCommitment(servicePool!, stranger.principal, commitInput(group, stranger.userId, { privateLinkToken: noncanonical }), testKey);
  expectDenial(noncanonicalResult, 'GROUP_UNAVAILABLE', 'noncanonical 43-character token');
  await servicePool!.query('update private_group_links set revoked_at = now() where group_id = $1', [group.groupId]);
  const revoked = await createDirectCommitment(servicePool!, stranger.principal, commitInput(group, stranger.userId, {}), testKey);
  expectDenial(revoked, 'GROUP_UNAVAILABLE', 'revoked token');
  const after = await snapshotCounts(servicePool!);
  assert.deepEqual(after, before, 'token denials must not write');
});

test('stale terms version denies with TERMS_CHANGED', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'stale-terms');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, { termsVersion: group.termsVersion + 1 }), testKey),
    'TERMS_CHANGED', 'stale terms version',
  );
});

test('past cutoff denies with CUTOFF_REACHED', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  await servicePool!.query("update group_terms set cutoff_at = now() - interval '1 hour', created_at = now() - interval '2 hours' where group_id = $1", [group.groupId]);
  const buyer = await resolvedBuyer(servicePool!, 'past-cutoff');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey),
    'CUTOFF_REACHED', 'past cutoff',
  );
});

test('missing platform policy fails closed', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  t.after(() => restorePolicy(servicePool!, originalPolicy!));
  await servicePool!.query('delete from platform_policy');
  const buyer = await resolvedBuyer(servicePool!, 'no-policy');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey),
    'POLICY_UNAVAILABLE', 'missing policy',
  );
});

test('closed private intake fails closed', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  await updatePolicy(servicePool!, { privateIntake: false });
  t.after(() => restorePolicy(servicePool!, originalPolicy!));
  const buyer = await resolvedBuyer(servicePool!, 'closed-intake');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey),
    'INTAKE_CLOSED', 'closed intake',
  );
});

test('disabled account fails closed', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'disabled-account');
  await servicePool!.query('update users set disabled_at = now() where id = $1', [buyer.userId]);
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey),
    'ACCOUNT_DISABLED', 'disabled account',
  );
});

test('unresolved and unverified principals are denied with no account creation', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const ghostPrincipal = buyerPrincipal('unresolved');
  const unverified: VerifiedPrincipal = {
    ...buyerPrincipal('unverified'),
    evidence: { kind: 'account', verifiedEmail: false, verifiedPhone: false },
  };
  const before = await snapshotCounts(servicePool!);
  const ghost = await createDirectCommitment(servicePool!, ghostPrincipal, commitInput(group, randomUUID(), {}), testKey);
  expectDenial(ghost, 'ACCOUNT_REQUIRED', 'unresolved valid principal');
  const unverifiedResult = await createDirectCommitment(servicePool!, unverified, commitInput(group, randomUUID(), {}), testKey);
  expectDenial(unverifiedResult, 'ACCOUNT_REQUIRED', 'unverified principal');
  const after = await snapshotCounts(servicePool!);
  assert.deepEqual(after, before, 'account gate denials must not create accounts');
});

test('phone-required policy denies accounts without trusted phone evidence', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  await updatePolicy(servicePool!, { buyerMode: 'phone' });
  t.after(() => restorePolicy(servicePool!, originalPolicy!));
  const buyer = await resolvedBuyer(servicePool!, 'phone-required');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey),
    'PHONE_REQUIRED', 'phone required without trusted phone evidence',
  );
});

test('closed public intake fails closed', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPublicGroup(servicePool!);
  await updatePolicy(servicePool!, { publicIntake: false });
  t.after(() => restorePolicy(servicePool!, originalPolicy!));
  const buyer = await resolvedBuyer(servicePool!, 'public-intake-closed');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, { privateLinkToken: undefined }), testKey),
    'INTAKE_CLOSED', 'closed public intake',
  );
});

test('a valid guest-pilot policy still serves only accounts; anonymous principals are denied', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  await updatePolicy(servicePool!, { buyerMode: 'guest', guestPilotEnabled: true });
  t.after(() => restorePolicy(servicePool!, originalPolicy!));
  const anonymous = anonymousPrincipal(`firebase:qa-b09-anon-${Date.now().toString(36)}`, uniqueSubject('anon'));
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, anonymous, commitInput(group, randomUUID(), {}), testKey),
    'ACCOUNT_REQUIRED', 'anonymous principal on the account-only service',
  );
  const accountBuyer = await resolvedBuyer(servicePool!, 'guest-pilot-account');
  const success = await createDirectCommitment(servicePool!, accountBuyer.principal, commitInput(group, accountBuyer.userId, {}), testKey);
  assert.ok(success.ok, 'a valid guest-pilot policy must not block account buyers');
});

test('non-open statuses and nonexistent groups are denied with no writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const draftPrivate = await openPrivateGroup(servicePool!);
  await servicePool!.query(`update groups set status = 'DRAFT' where id = $1`, [draftPrivate.groupId]);
  const draftPublic = await openPublicGroup(servicePool!);
  await servicePool!.query(`update groups set status = 'DRAFT' where id = $1`, [draftPublic.groupId]);
  const completedPrivate = await openPrivateGroup(servicePool!);
  await servicePool!.query(`update groups set status = 'COMPLETED' where id = $1`, [completedPrivate.groupId]);
  const buyer = await resolvedBuyer(servicePool!, 'status-gates');
  const ghostGroup: GroupFixture = { ...draftPrivate, groupId: randomUUID() };
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(draftPrivate, buyer.userId, {}), testKey),
    'GROUP_NOT_OPEN', 'draft private group',
  );
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(draftPublic, buyer.userId, { privateLinkToken: undefined }), testKey),
    'GROUP_UNAVAILABLE', 'draft public group',
  );
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(completedPrivate, buyer.userId, {}), testKey),
    'GROUP_NOT_OPEN', 'completed private group',
  );
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(ghostGroup, buyer.userId, {}), testKey),
    'GROUP_UNAVAILABLE', 'nonexistent group',
  );
});

test('unavailable receipt method and invalid contact keys are denied with no writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!, { deliveryFeePiastres: null });
  const buyer = await resolvedBuyer(servicePool!, 'method-unavailable');
  const delivery = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {
    receiptMethod: 'delivery',
    expectedTotalPiastres: 2 * 250_000 + 1_500,
    contact: { name: buyerContact.name, phone: buyerContact.phone, address: buyerAddress },
  }), testKey);
  expectDenial(delivery, 'METHOD_UNAVAILABLE', 'pickup-only terms with a valid delivery contact');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), { key: randomBytes(31), version: testKey.version }),
    'CONTACT_KEY_UNAVAILABLE', 'short key',
  );
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), { key: testKey.key, version: 0 }),
    'CONTACT_KEY_UNAVAILABLE', 'invalid key version',
  );
});

test('a public group commits a delivery buyer with the authoritative quote and persisted policy version', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPublicGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'public-delivery');
  await updatePolicy(servicePool!, { version: originalPolicy!.version + 1 });
  t.after(() => restorePolicy(servicePool!, originalPolicy!));
  const contact = { name: buyerContact.name, phone: buyerContact.phone, address: buyerAddress };
  const input = commitInput(group, buyer.userId, {
    privateLinkToken: undefined, receiptMethod: 'delivery',
    expectedTotalPiastres: 2 * 250_000 + 1_500, contact,
  });
  const result = await createDirectCommitment(servicePool!, buyer.principal, input, testKey);
  assert.ok(result.ok, `expected public success, got ${(result as { reason?: string }).reason}`);
  assert.deepEqual(result.quote, {
    termsVersion: 1, currency: 'EGP', quantity: 2, receiptMethod: 'delivery',
    unitPricePiastres: 250_000, subtotalPiastres: 500_000, receiptFeePiastres: 1_500, totalPiastres: 501_500,
  });
  assert.equal(result.remainingUnits, group.capacityUnits - 2);
  const stored = await servicePool!.query<{
    policy_version: number; terms_version: number; quantity: number; receipt_method: string;
    unit_price: string; fee: string; total: string; status: string; key_version: number; encrypted_payload: string;
  }>(
    `select c.policy_version, c.terms_version, c.quantity, c.receipt_method::text as receipt_method,
       c.unit_price_piastres::text as unit_price, c.receipt_fee_piastres::text as fee, c.total_piastres::text as total,
       c.status::text as status, cc.key_version, cc.encrypted_payload
     from commitments c join commitment_contacts cc on cc.commitment_id = c.id where c.id = $1`,
    [result.commitmentId],
  );
  assert.equal(stored.rowCount, 1);
  const row = stored.rows[0];
  assert.deepEqual(row, {
    policy_version: originalPolicy!.version + 1, terms_version: 1, quantity: 2, receipt_method: 'delivery',
    unit_price: '250000', fee: '1500', total: '501500', status: 'CONFIRMED', key_version: testKey.version,
    encrypted_payload: row.encrypted_payload,
  });
  const serialized = JSON.stringify(result);
  for (const secret of [buyerContact.name, buyerContact.phone, buyerAddress]) {
    assert.ok(!serialized.includes(secret), `serialized result must not contain ${secret}`);
    assert.ok(!row.encrypted_payload.includes(secret), 'ciphertext must not embed plaintext contact fields');
  }
  const aad = contactContext(result.commitmentId, group.groupId, buyer.userId, 1, 'delivery');
  assert.deepEqual(JSON.parse(decryptContact(row.encrypted_payload, testKey.key, aad)), contact);
  assert.throws(() => decryptContact(row.encrypted_payload, randomBytes(32), aad), 'wrong key must be rejected');
  assert.throws(() => decryptContact(row.encrypted_payload, testKey.key, contactContext(result.commitmentId, group.groupId, buyer.userId, 2, 'delivery')), 'wrong AAD must be rejected');
  const sealed = JSON.parse(row.encrypted_payload) as { iv: string; tag: string; data: string };
  sealed.tag = `${sealed.tag.slice(0, -2)}${sealed.tag.endsWith('AA') ? 'BB' : 'AA'}`;
  assert.throws(() => decryptContact(JSON.stringify(sealed), testKey.key, aad), 'tampered tag must be rejected');
});

test('public groups require current-version approval with matching organizer evidence', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const cases: Array<[string, PublicGroupOptions]> = [
    ['missing review', { review: 'missing' }],
    ['rejected review', { review: 'rejected' }],
    ['stale review and stale supplier confirmation', { review: 'stale', supplier: 'stale' }],
    ['missing supplier confirmation', { supplier: 'missing' }],
    ['unavailable supplier confirmation', { supplier: 'unavailable' }],
    ['stale supplier confirmation', { review: 'current', supplier: 'stale' }],
    ['wrong organizer confirmation', { supplier: 'wrongOrganizer' }],
    ['future supplier confirmation', { supplier: 'future' }],
  ];
  for (const [label, options] of cases) {
    const group = await openPublicGroup(servicePool!, options);
    const buyer = await resolvedBuyer(servicePool!, 'approval-matrix');
    await expectDenialWithoutWrites(
      () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, { privateLinkToken: undefined }), testKey),
      'GROUP_UNAVAILABLE', label,
    );
  }
});

test('a valid private token does not bypass public approval', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const privateGroup = await openPrivateGroup(servicePool!);
  const publicGroup = await openPublicGroup(servicePool!, { review: 'missing' });
  const buyer = await resolvedBuyer(servicePool!, 'no-bypass');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, buyer.principal, commitInput(publicGroup, buyer.userId, { privateLinkToken: privateGroup.token }), testKey),
    'GROUP_UNAVAILABLE', 'private token must not bypass public approval',
  );
});

test('waitlist holds gate capacity by expiry and current terms version only', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const w1 = await openPrivateGroup(servicePool!, { capacityUnits: 10 });
  const w1Holder = await resolvedBuyer(servicePool!, 'hold-active');
  await insertWaitlistEntry(servicePool!, w1, w1Holder.userId, { status: 'OFFERED', desiredUnits: 6, offeredUnits: 4, offerExpiresAt: 'future' });
  const w1Buyer = await resolvedBuyer(servicePool!, 'hold-victim');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, w1Buyer.principal, commitInput(w1, w1Buyer.userId, { quantity: 7, expectedTotalPiastres: 7 * 250_000 + 500 }), testKey),
    'CAPACITY_UNAVAILABLE', 'unexpired offered hold consumes capacity',
  );
  const fits = await createDirectCommitment(servicePool!, w1Buyer.principal, commitInput(w1, w1Buyer.userId, { quantity: 6, expectedTotalPiastres: 6 * 250_000 + 500 }), testKey);
  assert.ok(fits.ok, 'the remaining six units after the hold must be committable');
  if (fits.ok) assert.equal(fits.remainingUnits, 0);

  const w2 = await openPrivateGroup(servicePool!, { capacityUnits: 10 });
  const w2Holder = await resolvedBuyer(servicePool!, 'hold-expired');
  await insertWaitlistEntry(servicePool!, w2, w2Holder.userId, { status: 'OFFERED', desiredUnits: 6, offeredUnits: 4, offerExpiresAt: 'past' });
  const w2Buyer = await resolvedBuyer(servicePool!, 'expired-hold-victim');
  const full = await createDirectCommitment(servicePool!, w2Buyer.principal, commitInput(w2, w2Buyer.userId, { quantity: 10, expectedTotalPiastres: 10 * 250_000 + 500 }), testKey);
  assert.ok(full.ok, 'expired offers of other buyers must not consume capacity');

  const w3 = await openPrivateGroup(servicePool!, { capacityUnits: 10 });
  const w3Holder = await resolvedBuyer(servicePool!, 'waiting');
  await insertWaitlistEntry(servicePool!, w3, w3Holder.userId, { status: 'WAITING', desiredUnits: 10 });
  const w3Buyer = await resolvedBuyer(servicePool!, 'waiting-victim');
  const waitingIgnored = await createDirectCommitment(servicePool!, w3Buyer.principal, commitInput(w3, w3Buyer.userId, { quantity: 10, expectedTotalPiastres: 10 * 250_000 + 500 }), testKey);
  assert.ok(waitingIgnored.ok, 'WAITING rows must not consume capacity');

  const w4 = await openPrivateGroup(servicePool!, { capacityUnits: 10 });
  const w4WaitingBuyer = await resolvedBuyer(servicePool!, 'self-waiting');
  await insertWaitlistEntry(servicePool!, w4, w4WaitingBuyer.userId, { status: 'WAITING', desiredUnits: 4 });
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, w4WaitingBuyer.principal, commitInput(w4, w4WaitingBuyer.userId, {}), testKey),
    'WAITLIST_ACTIVE', 'active WAITING blocks the direct path',
  );
  const w4OfferedBuyer = await resolvedBuyer(servicePool!, 'self-offered');
  await insertWaitlistEntry(servicePool!, w4, w4OfferedBuyer.userId, { status: 'OFFERED', desiredUnits: 4, offeredUnits: 2, offerExpiresAt: 'future' });
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, w4OfferedBuyer.principal, commitInput(w4, w4OfferedBuyer.userId, {}), testKey),
    'WAITLIST_ACTIVE', 'active OFFERED blocks the direct path',
  );
  const w4ExpiredBuyer = await resolvedBuyer(servicePool!, 'self-offered-expired');
  await insertWaitlistEntry(servicePool!, w4, w4ExpiredBuyer.userId, { status: 'OFFERED', desiredUnits: 4, offeredUnits: 2, offerExpiresAt: 'past' });
  await expectDenialWithoutWrites(
    () => createDirectCommitment(servicePool!, w4ExpiredBuyer.principal, commitInput(w4, w4ExpiredBuyer.userId, {}), testKey),
    'WAITLIST_ACTIVE', 'expired same-buyer OFFERED still blocks the direct path (no expiry transition exists)',
  );

  const w5 = await openPrivateGroup(servicePool!, { capacityUnits: 10 });
  const w5Current = await bumpTermsVersion(servicePool!, w5);
  const w5OldBuyer = await resolvedBuyer(servicePool!, 'old-version-buyer');
  await insertOldVersionCommitment(servicePool!, w5, w5OldBuyer.userId, w5.termsVersion, 6);
  await insertWaitlistEntry(servicePool!, w5, w5OldBuyer.userId, { status: 'OFFERED', desiredUnits: 6, offeredUnits: 4, offerExpiresAt: 'future' });
  const w5Buyer = await resolvedBuyer(servicePool!, 'current-version-victim');
  const oldVersionIgnored = await createDirectCommitment(servicePool!, w5Buyer.principal, commitInput(w5Current, w5Buyer.userId, { quantity: 9, expectedTotalPiastres: 9 * 250_000 + 500 }), testKey);
  assert.ok(oldVersionIgnored.ok, 'only current-version confirmed units and holds may consume capacity');
  if (oldVersionIgnored.ok) assert.equal(oldVersionIgnored.remainingUnits, 1);
});

test('twelve concurrent same-buyer attempts produce one success and one contact', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'racer');
  const attempts = await Promise.all(
    Array.from({ length: 12 }, () => createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey)),
  );
  const successes = attempts.filter((attempt): attempt is Extract<typeof attempt, { ok: true }> => attempt.ok);
  assert.equal(successes.length, 1, 'exactly one success');
  assert.equal(attempts.filter((attempt) => !attempt.ok && attempt.reason === 'ALREADY_COMMITTED').length, 11, 'eleven ALREADY_COMMITTED denials');
  const commitments = await servicePool!.query('select id from commitments where group_id = $1', [group.groupId]);
  assert.equal(commitments.rowCount, 1, 'exactly one commitment row');
  const contacts = await servicePool!.query('select commitment_id from commitment_contacts where commitment_id = $1', [commitments.rows[0].id]);
  assert.equal(contacts.rowCount, 1, 'exactly one contact row');
});

test('competing buyers never oversubscribe capacity', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!, { capacityUnits: 10 });
  const first = await resolvedBuyer(servicePool!, 'first-buyer');
  const second = await resolvedBuyer(servicePool!, 'second-buyer');
  const third = await resolvedBuyer(servicePool!, 'third-buyer');
  const results = await Promise.all([
    createDirectCommitment(servicePool!, first.principal, commitInput(group, first.userId, { quantity: 6, expectedTotalPiastres: 6 * 250_000 + 500 }), testKey),
    createDirectCommitment(servicePool!, second.principal, commitInput(group, second.userId, { quantity: 6, expectedTotalPiastres: 6 * 250_000 + 500 }), testKey),
    createDirectCommitment(servicePool!, third.principal, commitInput(group, third.userId, { quantity: 6, expectedTotalPiastres: 6 * 250_000 + 500 }), testKey),
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1, 'exactly one success');
  assert.equal(results.filter((result) => !result.ok && result.reason === 'CAPACITY_UNAVAILABLE').length, 2, 'exactly two CAPACITY_UNAVAILABLE denials');
  const committed = await servicePool!.query<{ total: string }>(
    `select coalesce(sum(quantity), 0)::text as total from commitments
     where group_id = $1 and terms_version = $2 and status = 'CONFIRMED'`, [group.groupId, group.termsVersion]);
  assert.equal(Number(committed.rows[0].total), 6, 'confirmed current-version units must never exceed capacity');
  const winner = results.find((result): result is Extract<typeof result, { ok: true }> => result.ok);
  assert.ok(winner);
  const contacts = await servicePool!.query('select 1 from commitment_contacts where commitment_id = $1', [winner.commitmentId]);
  assert.equal(contacts.rowCount, 1, 'exactly one contact for the successful commitment');
  const orphans = await servicePool!.query(
    'select 1 from commitment_contacts cc left join commitments c on c.id = cc.commitment_id where c.id is null');
  assert.equal(orphans.rowCount, 0, 'no orphan contact rows');
});

test('contact insertion failure rolls back the whole commitment atomically', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'rollback');
  const before = await snapshotCounts(servicePool!);
  try {
    await contactInsertionFails(servicePool!, group.groupId);
    const result = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey);
    expectDenial(result, 'DB_UNAVAILABLE', 'injected contact failure');
  } finally {
    await removeContactFailureTrigger(servicePool!, group.groupId);
  }
  const after = await snapshotCounts(servicePool!);
  assert.deepEqual(after, before, 'rollback must leave commitment and contact counts unchanged');
  const commitments = await servicePool!.query('select id from commitments where group_id = $1', [group.groupId]);
  assert.equal(commitments.rowCount, 0, 'no commitment row after rollback');
  const orphans = await servicePool!.query(
    'select 1 from commitment_contacts cc left join commitments c on c.id = cc.commitment_id where c.id is null');
  assert.equal(orphans.rowCount, 0, 'no orphan contact rows after rollback');
  const leftovers = await servicePool!.query(`select 1 from pg_proc where proname like 'qa_b09_fail_contact_%'`);
  assert.equal(leftovers.rowCount, 0, 'injected failure function must be removed');
  const retry = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey);
  assert.ok(retry.ok, 'retry after removing injected failure succeeds');
});

test('cutoff reached while waiting for the group row lock denies without writing', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'lock-cutoff');
  const holder = await servicePool!.connect();
  let attempt: Promise<DirectCommitmentResult> | undefined;
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [group.groupId]);
    await holder.query("UPDATE group_terms SET cutoff_at = now() + interval '1 second' WHERE group_id = $1", [group.groupId]);
    attempt = createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey);
    await waitForBlockedGroupLock(servicePool!);
    await holder.query('SELECT pg_sleep(2.5)');
    await holder.query('COMMIT');
    const result = await attempt;
    attempt = undefined;
    expectDenial(result, 'CUTOFF_REACHED', 'cutoff reached while waiting for the group lock');
  } finally {
    if (attempt) await attempt.catch(() => undefined);
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
  const commitments = await servicePool!.query('select id from commitments where group_id = $1', [group.groupId]);
  assert.equal(commitments.rowCount, 0, 'no commitment written while waiting for the lock');
});
