import { createHash, createDecipheriv, randomBytes } from 'node:crypto';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDirectCommitment } from '../../src/server/commitments/create-direct.ts';
import { resolveVerifiedAccount } from '../../src/server/auth/accounts.ts';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import type { DirectCommitmentInput, DirectCommitmentResult } from '../../src/server/commitments/create-direct.ts';
import { qaEndpointProblem } from './account-draft-qa-support.ts';
import {
  QA_TERMS, buyerPrincipal, openPrivateGroup, openPublicGroup, commitInput,
  resetPolicy, resolvedBuyer, snapshotCounts, contactInsertionFails, removeContactFailureTrigger,
} from './direct-commitment-qa-support.ts';

const drizzleDir = new URL('../../drizzle', import.meta.url).pathname;
const caseOptions = { timeout: 60_000 };
const testKey = { key: randomBytes(32), version: 7 };
const buyerContact = { name: 'qa buyer', phone: '+201000000001' } as const;

let servicePool: pg.Pool | undefined;
let skipReason = '';

before(async () => {
  skipReason = qaEndpointProblem(process.env.DB_QA_DATABASE_URL);
  if (skipReason) return;
  const migratorPool = new pg.Pool({ connectionString: process.env.DB_QA_DATABASE_URL, max: 1 });
  try {
    await migrate(drizzle(migratorPool), { migrationsFolder: drizzleDir });
  } finally {
    await migratorPool.end();
  }
  servicePool = new pg.Pool({ connectionString: process.env.DB_QA_DATABASE_URL, max: 8 });
  await resetPolicy(servicePool);
});

after(async () => {
  await servicePool?.end();
});

function expectDenial(result: DirectCommitmentResult, reason: string, label: string): void {
  if (result.ok) assert.fail(`${label}: expected denial ${reason}, got success`);
  assert.equal(result.reason, reason, label);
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

test('a valid private link commits a pickup buyer with the exact quote and a ciphertext-only contact', async (t) => {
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
});

test('invalid quantities, contacts, keys and mismatched totals are denied without writes', async (t) => {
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

test('a valid-format token that is unknown, cross-group or revoked is denied with no leakage', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const stranger = await resolvedBuyer(servicePool!, 'stranger');
  const noToken = await createDirectCommitment(servicePool!, stranger.principal, commitInput(group, stranger.userId, { privateLinkToken: undefined }), testKey);
  expectDenial(noToken, 'GROUP_UNAVAILABLE', 'missing token');
  const malformed = await createDirectCommitment(servicePool!, stranger.principal, commitInput(group, stranger.userId, { privateLinkToken: 'short' }), testKey);
  expectDenial(malformed, 'GROUP_UNAVAILABLE', 'malformed token');
  const other = await openPrivateGroup(servicePool!);
  const crossGroup = await createDirectCommitment(servicePool!, stranger.principal, commitInput(other, stranger.userId, { privateLinkToken: group.token }), testKey);
  expectDenial(crossGroup, 'GROUP_UNAVAILABLE', 'cross-group token');
  await servicePool!.query('update private_group_links set revoked_at = now() where group_id = $1', [group.groupId]);
  const revoked = await createDirectCommitment(servicePool!, stranger.principal, commitInput(group, stranger.userId, {}), testKey);
  expectDenial(revoked, 'GROUP_UNAVAILABLE', 'revoked token');
});

test('stale terms version denies with TERMS_CHANGED', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'stale-terms');
  const result = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, { termsVersion: group.termsVersion + 1 }), testKey);
  expectDenial(result, 'TERMS_CHANGED', 'stale terms version');
});

test('past cutoff denies with CUTOFF_REACHED', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  await servicePool!.query("update group_terms set cutoff_at = now() - interval '1 hour', created_at = now() - interval '2 hours' where group_id = $1", [group.groupId]);
  const buyer = await resolvedBuyer(servicePool!, 'past-cutoff');
  const result = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey);
  expectDenial(result, 'CUTOFF_REACHED', 'past cutoff');
});

test('missing platform policy fails closed', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  t.after(() => resetPolicy(servicePool!));
  await servicePool!.query('delete from platform_policy');
  const buyer = await resolvedBuyer(servicePool!, 'no-policy');
  const result = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey);
  expectDenial(result, 'POLICY_UNAVAILABLE', 'missing policy');
});

test('closed private intake fails closed', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  await servicePool!.query("update platform_policy set private_intake = false where id = 1");
  t.after(() => resetPolicy(servicePool!));
  const buyer = await resolvedBuyer(servicePool!, 'closed-intake');
  const result = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey);
  expectDenial(result, 'INTAKE_CLOSED', 'closed intake');
});

test('disabled account fails closed', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'disabled-account');
  await servicePool!.query('update users set disabled_at = now() where id = $1', [buyer.userId]);
  const result = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey);
  expectDenial(result, 'ACCOUNT_DISABLED', 'disabled account');
});

test('twelve concurrent same-buyer attempts produce one success and one contact', async (t) => {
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

test('competing buyers never oversubscribe capacity', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!, 10);
  const first = await resolvedBuyer(servicePool!, 'first-buyer');
  const second = await resolvedBuyer(servicePool!, 'second-buyer');
  const third = await resolvedBuyer(servicePool!, 'third-buyer');
  const results = await Promise.all([
    createDirectCommitment(servicePool!, first.principal, commitInput(group, first.userId, { quantity: 6, expectedTotalPiastres: 6 * 250_000 + 500 }), testKey),
    createDirectCommitment(servicePool!, second.principal, commitInput(group, second.userId, { quantity: 6, expectedTotalPiastres: 6 * 250_000 + 500 }), testKey),
    createDirectCommitment(servicePool!, third.principal, commitInput(group, third.userId, { quantity: 6, expectedTotalPiastres: 6 * 250_000 + 500 }), testKey),
  ]);
  assert.equal(results.filter((result) => result.ok).length, 1, 'exactly one success');
  const committed = await servicePool!.query<{ total: string }>(
    'select coalesce(sum(quantity), 0)::text as total from commitments where group_id = $1', [group.groupId]);
  assert.equal(Number(committed.rows[0].total), 6, 'confirmed units must never exceed capacity');
});

test('contact insertion failure rolls back the whole commitment atomically', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(servicePool!);
  const buyer = await resolvedBuyer(servicePool!, 'rollback');
  await servicePool!.query(`create function qa_b09_fail_contact() returns trigger as $$
    begin
      raise exception 'qa b09 injected contact failure';
    end;
  $$ language plpgsql`);
  await servicePool!.query('create trigger qa_b09_contact_fail before insert on commitment_contacts for each row execute function qa_b09_fail_contact()');
  try {
    const result = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey);
    expectDenial(result, 'DB_UNAVAILABLE', 'injected contact failure');
    const commitments = await servicePool!.query('select id from commitments where group_id = $1', [group.groupId]);
    assert.equal(commitments.rowCount, 0, 'no commitment row after rollback');
  } finally {
    await servicePool!.query('drop trigger if exists qa_b09_contact_fail on commitment_contacts');
    await servicePool!.query('drop function if exists qa_b09_fail_contact()');
  }
  const retry = await createDirectCommitment(servicePool!, buyer.principal, commitInput(group, buyer.userId, {}), testKey);
  assert.ok(retry.ok, 'retry after removing injected failure succeeds');
});

