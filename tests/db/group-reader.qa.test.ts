import { randomBytes, randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readVisibleGroup } from '../../src/server/groups/read-visible.ts';
import type { GroupLocator, GroupReadResult } from '../../src/server/groups/read-visible.ts';
import { publishGroupDraft, rotatePrivateGroupLink } from '../../src/server/groups/publish-draft.ts';
import type { PublishDraftResult } from '../../src/server/groups/publish-draft.ts';
import { createDirectCommitment } from '../../src/server/commitments/create-direct.ts';
import type { DirectCommitmentInput } from '../../src/server/commitments/create-direct.ts';
import type { ContactKey } from '../../src/server/commitments/contacts.ts';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import { anonymousPrincipal, unverifiedPrincipal, uniqueProvider, uniqueSubject } from './account-draft-qa-support.ts';
import {
  b09EndpointProblem,
  buyerPrincipal,
  bumpTermsVersion,
  capturePolicy,
  ensureBaselinePolicy,
  insertWaitlistEntry,
  openPrivateGroup,
  openPublicGroup,
  restorePolicy,
  resolvedBuyer,
  snapshotCounts,
  updatePolicy,
  type PolicySnapshot,
} from './direct-commitment-qa-support.ts';
import {
  activeDigest,
  assertNoPlaintextTokens,
  digestOf,
  draftGroup,
  expireCutoff,
  groupStatus,
  linkRowCount,
  setGroupStatus,
} from './group-publication-qa-support.ts';
import {
  READER_DTO_KEYS,
  activeLinkState,
  addLinkToPublicGroup,
  assertNoLeak,
  assertReaderDto,
  countDiff,
  insertCommitmentFixture,
  maximumPricePrivateGroup,
} from './group-reader-qa-support.ts';

const drizzleDir = new URL('../../drizzle', import.meta.url).pathname;
const caseOptions = { timeout: 60_000 };
const concurrencyOptions = { timeout: 120_000 };
const testKey: ContactKey = { key: randomBytes(32), version: 11 };

type ReadResult = GroupReadResult;
type PublishResult = PublishDraftResult;
type CommitResult = Awaited<ReturnType<typeof createDirectCommitment>>;
type PublicGroupOptions = Parameters<typeof openPublicGroup>[1];
type DraftOverrides = Parameters<typeof draftGroup>[2];
type VisibleGroupShape = Extract<ReadResult, { ok: true }>['group'];

let servicePool: pg.Pool | undefined;
let skipReason = '';
let preExistingPolicy: PolicySnapshot | null | undefined;

function expectOk<T extends { ok: boolean }>(result: T, label: string): Extract<T, { ok: true }> {
  if (!result.ok) assert.fail(`${label}: expected success, got ${JSON.stringify(result)}`);
  return result as Extract<T, { ok: true }>;
}

function expectDenial(result: { ok: boolean }, reason: string, label: string): void {
  if (result.ok) assert.fail(`${label}: expected denial ${reason}, got success`);
  assert.equal((result as { reason?: string }).reason, reason, label);
}

function expectUnavailable(result: ReadResult, label: string): void {
  if (result.ok) assert.fail(`${label}: expected GROUP_UNAVAILABLE, got group data`);
  assert.equal(result.reason, 'GROUP_UNAVAILABLE', label);
  assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason'], `${label}: denial shape`);
}

function expectOkShape(result: ReadResult, label: string): VisibleGroupShape {
  if (!result.ok) assert.fail(`${label}: expected a visible group, got ${result.reason}`);
  assert.deepEqual(Object.keys(result).sort(), ['group', 'ok'], `${label}: success shape`);
  return result.group;
}

function readerInput(locator: unknown): GroupLocator {
  return locator as GroupLocator;
}

function commitInput(
  group: { groupId: string; termsVersion: number; unitPricePiastres: number; pickupFeePiastres: number; token: string },
  quantity: number,
  overrides: Partial<DirectCommitmentInput> = {},
): DirectCommitmentInput {
  return {
    groupId: group.groupId,
    termsVersion: group.termsVersion,
    quantity,
    receiptMethod: 'pickup',
    expectedTotalPiastres: group.unitPricePiastres * quantity + group.pickupFeePiastres,
    privateLinkToken: group.token,
    contact: { name: 'qa b11 buyer', phone: '+201000000001' },
    ...overrides,
  };
}

async function commitOk(
  pool: pg.Pool,
  principal: VerifiedPrincipal,
  group: Parameters<typeof commitInput>[0],
  quantity: number,
): Promise<Extract<CommitResult, { ok: true }>> {
  const result = await createDirectCommitment(pool, principal, commitInput(group, quantity), testKey);
  return expectOk(result, 'actual B09 commitment');
}

async function publishPrivateOpen(
  pool: pg.Pool,
  principal: VerifiedPrincipal,
  groupId: string,
  termsVersion: number,
): Promise<Extract<PublishResult, { status: 'OPEN' }>> {
  const result = await publishGroupDraft(pool, principal, { groupId, termsVersion });
  if (!result.ok) assert.fail(`publish should open the private draft, got ${result.reason}`);
  if (result.status !== 'OPEN') assert.fail(`expected OPEN publication, got ${result.status}`);
  return result;
}

async function publishedPrivateGroup(pool: pg.Pool, prefix: string, overrides: DraftOverrides = {}) {
  const owner = await resolvedBuyer(pool, `${prefix}-owner`);
  const draft = await draftGroup(pool, owner.principal, overrides);
  const published = await publishPrivateOpen(pool, owner.principal, draft.groupId, draft.termsVersion);
  return { owner, draft, token: published.privateLinkToken };
}

async function cutoffIso(pool: pg.Pool, groupId: string, termsVersion: number): Promise<string> {
  const row = await pool.query<{ cutoff_at: Date }>(
    'select cutoff_at from group_terms where group_id = $1 and version = $2',
    [groupId, termsVersion],
  );
  assert.equal(row.rowCount, 1, 'terms row unavailable');
  return row.rows[0].cutoff_at.toISOString();
}

before(async () => {
  skipReason = b09EndpointProblem(process.env.DB_QA_DATABASE_URL);
  if (skipReason) return;
  const migratorPool = new pg.Pool({
    connectionString: process.env.DB_QA_DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    query_timeout: 15_000,
  });
  try {
    await migrate(drizzle(migratorPool), { migrationsFolder: drizzleDir });
  } finally {
    await migratorPool.end();
  }
  servicePool = new pg.Pool({
    connectionString: process.env.DB_QA_DATABASE_URL,
    max: 8,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000,
    query_timeout: 15_000,
  });
  preExistingPolicy = await capturePolicy(servicePool);
  await ensureBaselinePolicy(servicePool);
});

after(async () => {
  if (servicePool && preExistingPolicy !== undefined) {
    if (preExistingPolicy === null) {
      await servicePool.query('delete from platform_policy where id = 1');
    } else {
      await restorePolicy(servicePool, preExistingPolicy);
    }
  }
  await servicePool?.end();
});

test('full private flow: publish, anonymous read DTO, actual B09 purchase, reread shows current terms and progress', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const { draft, token } = await publishedPrivateGroup(pool, 'b11-flow', { capacityUnits: 10 });

  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(token, 'base64url').length, 32);

  const countsBeforeReads = await snapshotCounts(pool);
  const firstGroup = expectOkShape(await readPrivate(pool, token), 'first anonymous read');
  assertReaderDto(firstGroup, 'first anonymous read');
  assert.deepEqual(Object.keys(firstGroup).sort(), READER_DTO_KEYS);
  assert.equal(firstGroup.groupId, draft.groupId);
  assert.equal(firstGroup.visibility, 'private');
  assert.equal(firstGroup.termsVersion, draft.termsVersion);
  assert.equal(firstGroup.productName, 'qa b10 synthetic product');
  assert.equal(firstGroup.specifications, 'qa b10 synthetic specifications');
  assert.equal(firstGroup.minimumUnits, 1);
  assert.equal(firstGroup.capacityUnits, 10);
  assert.equal(firstGroup.unitPricePiastres, draft.unitPricePiastres);
  assert.equal(firstGroup.pickupFeePiastres, draft.pickupFeePiastres);
  assert.equal(firstGroup.deliveryFeePiastres, draft.deliveryFeePiastres);
  assert.equal(firstGroup.receiptDescription, 'qa b10 synthetic receipt description');
  assert.equal(firstGroup.cutoffAt, await cutoffIso(pool, draft.groupId, draft.termsVersion));
  assert.equal(firstGroup.committedUnits, 0);
  assert.equal(firstGroup.availableUnits, 10);
  assert.equal(firstGroup.commitmentIntake, 'AVAILABLE');
  assertNoLeak(firstGroup, [token], 'first anonymous read');

  const buyer = await resolvedBuyer(pool, 'b11-flow-buyer');
  const commit = await commitOk(pool, buyer.principal, { ...draft, token }, 2);
  assert.equal(commit.quote.termsVersion, draft.termsVersion);
  assert.equal(commit.quote.totalPiastres, 2 * draft.unitPricePiastres + draft.pickupFeePiastres);

  const rereadGroup = expectOkShape(await readPrivate(pool, token), 'reread after purchase');
  assertReaderDto(rereadGroup, 'reread after purchase');
  assert.equal(rereadGroup.termsVersion, draft.termsVersion);
  assert.equal(rereadGroup.committedUnits, 2);
  assert.equal(rereadGroup.availableUnits, 8);
  assert.equal(rereadGroup.commitmentIntake, 'AVAILABLE');
  assert.equal(rereadGroup.cutoffAt, firstGroup.cutoffAt);
  assert.equal(rereadGroup.productName, firstGroup.productName);
  assert.equal(rereadGroup.unitPricePiastres, firstGroup.unitPricePiastres);
  assertNoLeak(rereadGroup, [token, commit.commitmentId], 'reread after purchase');

  const countsAfter = await snapshotCounts(pool);
  const diff = countDiff(countsBeforeReads, countsAfter);
  assert.deepEqual(diff, {
    users: 1,
    identities: 1,
    groups: 0,
    group_terms: 0,
    current_group_terms: 0,
    private_group_links: 0,
    commitments: 1,
    commitment_contacts: 1,
    public_group_reviews: 0,
    supplier_confirmations: 0,
    waitlist_entries: 0,
  });
});

test('anonymous reads never write and never leak token material', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const fixture = await openPrivateGroup(pool, { capacityUnits: 6 });
  const before = await snapshotCounts(pool);

  const valid = await readPrivate(pool, fixture.token);
  const unknownToken = await readPrivate(pool, randomBytes(32).toString('base64url'));
  const nonCanonical = await readPrivate(pool, `${'A'.repeat(42)}B`);
  const publicOnPrivate = await readPublicCall(pool, fixture.groupId);
  const unknownPublic = await readPublicCall(pool, randomUUID());

  expectOkShape(valid, 'valid token read');
  expectUnavailable(unknownToken, 'unknown token');
  expectUnavailable(nonCanonical, 'non-canonical token');
  expectUnavailable(publicOnPrivate, 'private group via public locator');
  expectUnavailable(unknownPublic, 'unknown public id');

  assert.deepEqual(await snapshotCounts(pool), before, 'anonymous reads must not write');
  assertNoLeak([valid, unknownToken, nonCanonical, publicOnPrivate, unknownPublic], [fixture.token, fixture.tokenDigest], 'read results');
});

function readPrivate(pool: pg.Pool, token: string): Promise<ReadResult> {
  return readVisibleGroup(pool, { kind: 'private', token });
}

function readPublicCall(pool: pg.Pool, groupId: string): Promise<ReadResult> {
  return readVisibleGroup(pool, { kind: 'public', groupId });
}

test('malformed and unknown locators fail closed uniformly', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const cases: ReadonlyArray<[string, unknown]> = [
    ['unknown canonical token', { kind: 'private', token: randomBytes(32).toString('base64url') }],
    ['too short token', { kind: 'private', token: 'abc' }],
    ['42-char token', { kind: 'private', token: 'A'.repeat(42) }],
    ['44-char token', { kind: 'private', token: 'A'.repeat(44) }],
    ['illegal alphabet token', { kind: 'private', token: `${'A'.repeat(21)}+${'A'.repeat(21)}` }],
    ['padded token', { kind: 'private', token: `${randomBytes(32).toString('base64url').slice(0, 42)}=` }],
    ['non-canonical token', { kind: 'private', token: `${'A'.repeat(42)}B` }],
    ['empty token', { kind: 'private', token: '' }],
    ['numeric token', { kind: 'private', token: 123 }],
    ['null token', { kind: 'private', token: null }],
    ['missing kind', { token: randomBytes(32).toString('base64url') }],
    ['unknown kind', { kind: 'Private', token: randomBytes(32).toString('base64url') }],
    ['null locator', null],
    ['undefined locator', undefined],
    ['malformed public uuid', { kind: 'public', groupId: 'not-a-uuid' }],
    ['empty public uuid', { kind: 'public', groupId: '' }],
    ['numeric public id', { kind: 'public', groupId: 42 }],
    ['nonexistent public uuid', { kind: 'public', groupId: randomUUID() }],
  ];
  for (const [label, locator] of cases) {
    expectUnavailable(await readVisibleGroup(pool, readerInput(locator)), label);
  }
});

test('locator mixups deny: private via public locator, public via token, wrong public id', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const privateGroup = await openPrivateGroup(pool, { capacityUnits: 4 });
  const approvedPublic = await openPublicGroup(pool);

  expectUnavailable(await readPublicCall(pool, privateGroup.groupId), 'private group via public locator');

  const publicToken = await addLinkToPublicGroup(pool, approvedPublic.groupId);
  expectUnavailable(await readPrivate(pool, publicToken), 'public group via private token');

  const publicGroup = expectOkShape(await readPublicCall(pool, approvedPublic.groupId), 'public group with correct locator');
  assert.equal(publicGroup.visibility, 'public');
  assert.equal(publicGroup.availableUnits, approvedPublic.capacityUnits);

  const before = await snapshotCounts(pool);
  expectUnavailable(await readPublicCall(pool, randomUUID()), 'wrong public id');
  assert.deepEqual(await snapshotCounts(pool), before, 'denied reads must not write');
  await assertNoPlaintextTokens(pool, [publicToken]);
});

test('non-OPEN groups stay unreadable with an active token', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const fixture = await openPrivateGroup(pool);
  for (const status of ['DRAFT', 'PENDING_REVIEW', 'SUSPENDED', 'COMPLETED', 'FAILED', 'CANCELLED']) {
    await setGroupStatus(pool, fixture.groupId, status);
    expectUnavailable(await readPrivate(pool, fixture.token), `status ${status}`);
  }
  assert.equal(await activeDigest(pool, fixture.groupId), fixture.tokenDigest);
});

test('public PENDING_REVIEW invisible; synthetic approval fixture with matching evidence becomes readable', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b11-public-owner');
  const draft = await draftGroup(pool, owner.principal, { visibility: 'public', capacityUnits: 6 });

  const submitted = await publishGroupDraft(pool, owner.principal, {
    groupId: draft.groupId,
    termsVersion: draft.termsVersion,
    supplierAvailable: true,
  });
  if (!submitted.ok) assert.fail(`public submission should succeed, got ${submitted.reason}`);
  assert.equal(submitted.status, 'PENDING_REVIEW');
  assert.equal('privateLinkToken' in submitted, false);
  assert.equal(await groupStatus(pool, draft.groupId), 'PENDING_REVIEW');

  const supplierRow = await pool.query<{ available: boolean; organizer_id: string; terms_version: number }>(
    'select available, organizer_id, terms_version from supplier_confirmations where group_id = $1',
    [draft.groupId],
  );
  assert.equal(supplierRow.rowCount, 1);
  assert.equal(supplierRow.rows[0].available, true);
  assert.equal(supplierRow.rows[0].organizer_id, draft.organizerId);
  assert.equal(supplierRow.rows[0].terms_version, draft.termsVersion);

  expectUnavailable(await readPublicCall(pool, draft.groupId), 'pending review must be invisible');

  const founder = await resolvedBuyer(pool, 'b11-founder-fixture');
  await pool.query(
    'insert into public_group_reviews (group_id, terms_version, reviewer_id, approved) values ($1, $2, $3, true)',
    [draft.groupId, draft.termsVersion, founder.userId],
  );
  await setGroupStatus(pool, draft.groupId, 'OPEN');

  const visible = expectOkShape(await readPublicCall(pool, draft.groupId), 'approved public group');
  assert.equal(visible.visibility, 'public');
  assert.equal(visible.capacityUnits, 6);
  assert.equal(visible.committedUnits, 0);
  assert.equal(visible.availableUnits, 6);
  assert.equal(visible.commitmentIntake, 'AVAILABLE');
});

test('public approval and evidence matrix denies uniformly with no writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const cases: ReadonlyArray<[string, PublicGroupOptions]> = [
    ['missing review', { review: 'missing' }],
    ['rejected review', { review: 'rejected' }],
    ['stale review', { review: 'stale' }],
    ['unavailable supplier', { supplier: 'unavailable' }],
    ['stale supplier confirmation', { supplier: 'stale' }],
    ['wrong organizer supplier', { supplier: 'wrongOrganizer' }],
    ['future supplier confirmation', { supplier: 'future' }],
    ['missing supplier confirmation', { supplier: 'missing' }],
  ];
  for (const [label, options] of cases) {
    const fixture = await openPublicGroup(pool, options);
    const before = await snapshotCounts(pool);
    expectUnavailable(await readPublicCall(pool, fixture.groupId), label);
    assert.deepEqual(await snapshotCounts(pool), before, `${label}: denied read must not write`);
  }

  const missingPointer = await openPublicGroup(pool);
  await pool.query('delete from current_group_terms where group_id = $1', [missingPointer.groupId]);
  expectUnavailable(await readPublicCall(pool, missingPointer.groupId), 'missing terms pointer');
});

test('aggregates: only current CONFIRMED commitments and unexpired current-version holds count, exactly', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const extra = await resolvedBuyer(pool, 'b11-agg-extra');

  const groupA = await openPrivateGroup(pool, { capacityUnits: 10 });
  const buyerA = await resolvedBuyer(pool, 'b11-agg-buyer');
  await commitOk(pool, buyerA.principal, groupA, 2);
  await insertCommitmentFixture(pool, groupA, extra.userId, { quantity: 3, status: 'WITHDRAWN' });
  const holderA = await resolvedBuyer(pool, 'b11-agg-holder-a');
  await insertWaitlistEntry(pool, groupA, holderA.userId, { status: 'OFFERED', desiredUnits: 3, offeredUnits: 3, offerExpiresAt: 'future' });
  const expiredHolder = await resolvedBuyer(pool, 'b11-agg-expired');
  await insertWaitlistEntry(pool, groupA, expiredHolder.userId, { status: 'OFFERED', desiredUnits: 4, offeredUnits: 4, offerExpiresAt: 'past' });
  const waitingBuyer = await resolvedBuyer(pool, 'b11-agg-waiting');
  await insertWaitlistEntry(pool, groupA, waitingBuyer.userId, { status: 'WAITING', desiredUnits: 5 });

  const readA = expectOkShape(await readPrivate(pool, groupA.token), 'aggregates group A');
  assert.equal(readA.committedUnits, 2);
  assert.equal(readA.availableUnits, 5);
  assert.equal(readA.commitmentIntake, 'AVAILABLE');

  const groupB = await openPrivateGroup(pool, { capacityUnits: 8 });
  const bumped = await bumpTermsVersion(pool, groupB);
  const oldBuyer = await resolvedBuyer(pool, 'b11-agg-old');
  await insertCommitmentFixture(pool, groupB, oldBuyer.userId, { quantity: 5, termsVersion: 1 });
  const oldHolder = await resolvedBuyer(pool, 'b11-agg-old-holder');
  await insertWaitlistEntry(pool, groupB, oldHolder.userId, { status: 'OFFERED', desiredUnits: 4, offeredUnits: 4, offerExpiresAt: 'future' });
  const currentBuyer = await resolvedBuyer(pool, 'b11-agg-current');
  await commitOk(pool, currentBuyer.principal, bumped, 2);
  const currentHolder = await resolvedBuyer(pool, 'b11-agg-current-holder');
  await insertWaitlistEntry(pool, bumped, currentHolder.userId, { status: 'OFFERED', desiredUnits: 2, offeredUnits: 2, offerExpiresAt: 'future' });

  const readB = expectOkShape(await readPrivate(pool, bumped.token), 'aggregates group B');
  assert.equal(readB.termsVersion, 2);
  assert.equal(readB.committedUnits, 2);
  assert.equal(readB.availableUnits, 4);
  assert.equal(readB.commitmentIntake, 'AVAILABLE');
});

test('intake status precedence: FULL, CLOSED with intake off and without policy, DEADLINE_PASSED, view always works', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const fixture = await openPrivateGroup(pool, { capacityUnits: 2 });
  const buyerOne = await resolvedBuyer(pool, 'b11-full-one');
  const buyerTwo = await resolvedBuyer(pool, 'b11-full-two');
  await commitOk(pool, buyerOne.principal, fixture, 1);
  await commitOk(pool, buyerTwo.principal, fixture, 1);

  const full = expectOkShape(await readPrivate(pool, fixture.token), 'full group');
  assert.equal(full.commitmentIntake, 'FULL');
  assert.equal(full.committedUnits, 2);
  assert.equal(full.availableUnits, 0);

  try {
    await updatePolicy(pool, { privateIntake: false });
    const closed = expectOkShape(await readPrivate(pool, fixture.token), 'intake off');
    assert.equal(closed.commitmentIntake, 'CLOSED');
    assert.equal(closed.committedUnits, 2);

    const policySnapshot = await capturePolicy(pool);
    if (!policySnapshot) throw new Error('policy snapshot unavailable before deletion');
    await pool.query('delete from platform_policy where id = 1');
    const withoutPolicy = expectOkShape(await readPrivate(pool, fixture.token), 'missing policy');
    assert.equal(withoutPolicy.commitmentIntake, 'CLOSED');
    await restorePolicy(pool, policySnapshot);

    await expireCutoff(pool, fixture.groupId);
    const past = expectOkShape(await readPrivate(pool, fixture.token), 'past cutoff');
    assert.equal(past.commitmentIntake, 'DEADLINE_PASSED');
    assert.equal(past.committedUnits, 2);
    assert.equal(past.availableUnits, 0);

    await updatePolicy(pool, { privateIntake: false });
    const precedence = expectOkShape(await readPrivate(pool, fixture.token), 'deadline over closed');
    assert.equal(precedence.commitmentIntake, 'DEADLINE_PASSED');
  } finally {
    await updatePolicy(pool, { privateIntake: true, organizerMode: 'account' });
  }

  assert.equal(await groupStatus(pool, fixture.groupId), 'OPEN');
});

test('inconsistent aggregates and unsafe amounts fail closed; DB failure stays generic', { timeout: 90_000 }, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const fixtureBuyer = await resolvedBuyer(pool, 'b11-integrity');

  const overCommitted = await openPrivateGroup(pool, { capacityUnits: 10 });
  await insertCommitmentFixture(pool, overCommitted, fixtureBuyer.userId, { quantity: 11 });
  expectUnavailable(await readPrivate(pool, overCommitted.token), 'committed beyond capacity');

  const overHeld = await openPrivateGroup(pool, { capacityUnits: 10 });
  await insertCommitmentFixture(pool, overHeld, fixtureBuyer.userId, { quantity: 2 });
  const overHolder = await resolvedBuyer(pool, 'b11-integrity-holder');
  await insertWaitlistEntry(pool, overHeld, overHolder.userId, { status: 'OFFERED', desiredUnits: 9, offeredUnits: 9, offerExpiresAt: 'future' });
  expectUnavailable(await readPrivate(pool, overHeld.token), 'held beyond remaining capacity');

  const unsafe = await maximumPricePrivateGroup(pool, fixtureBuyer.userId);
  expectUnavailable(await readPrivate(pool, unsafe.token), 'unsafe maximum quote');

  const deadPool = new pg.Pool({
    host: '127.0.0.1',
    port: 1,
    database: 'none',
    user: 'none',
    max: 1,
    connectionTimeoutMillis: 3_000,
    statement_timeout: 5_000,
    query_timeout: 5_000,
  });
  try {
    const result = await readVisibleGroup(deadPool, { kind: 'public', groupId: randomUUID() });
    if (!result.ok) {
      assert.equal(result.reason, 'DB_UNAVAILABLE');
      assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason']);
    } else {
      assert.fail('broken database must not return a group');
    }
  } finally {
    await deadPool.end();
  }
});

test('concurrent commitments and reads stay coherent, reads never write, final counts exact', concurrencyOptions, async (t) => {
  if (skipMode(skipReason, t)) return;
  const pool = servicePool!;
  const fixture = await openPrivateGroup(pool, { capacityUnits: 12 });
  const buyers: Array<Awaited<ReturnType<typeof resolvedBuyer>>> = [];
  for (let index = 0; index < 8; index += 1) {
    buyers.push(await resolvedBuyer(pool, `b11-race-${index}`));
  }

  const commits = buyers.map((buyer) => createDirectCommitment(pool, buyer.principal, commitInput(fixture, 1), testKey));
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const res = await pool.query<{ n: number }>('select count(*)::int as n from commitments where group_id = $1', [fixture.groupId]);
    if (res.rows[0].n >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const readPromises = Array.from({ length: 6 }, () => readPrivate(pool, fixture.token));
  const settledCommits = await Promise.allSettled(commits);
  const settledReads = await Promise.allSettled(readPromises);
  for (const outcome of [...settledCommits, ...settledReads]) {
    assert.equal(outcome.status, 'fulfilled', 'no operation may crash under concurrency');
  }

  const commitResults = settledCommits.map((outcome) => (outcome as PromiseFulfilledResult<CommitResult>).value);
  assert.equal(commitResults.filter((result) => result.ok).length, buyers.length, 'every buyer commits within capacity');

  const snapshots = settledReads.map((outcome, index) => {
    const group = expectOkShape((outcome as PromiseFulfilledResult<ReadResult>).value, `concurrent read ${index}`);
    assertReaderDto(group, `concurrent read ${index}`);
    assert.equal(group.committedUnits + group.availableUnits, fixture.capacityUnits, `snapshot ${index} coherent`);
    assert.ok(group.committedUnits >= 0 && group.committedUnits <= buyers.length, `snapshot ${index} committed in range`);
    assertNoLeak(group, [fixture.token], `snapshot ${index}`);
    return group;
  });
  assert.equal(snapshots.length, 6);

  const afterCommits = await snapshotCounts(pool);
  await Promise.all([
    readPrivate(pool, fixture.token),
    readPublicCall(pool, fixture.groupId),
    readPrivate(pool, randomBytes(32).toString('base64url')),
  ]);
  assert.deepEqual(await snapshotCounts(pool), afterCommits, 'reads after commits must not write');

  const final = expectOkShape(await readPrivate(pool, fixture.token), 'final state');
  assert.equal(final.committedUnits, buyers.length);
  assert.equal(final.availableUnits, fixture.capacityUnits - buyers.length);
  assert.equal(final.commitmentIntake, 'AVAILABLE');
});

function skipMode(reason: string, t: import('node:test').TestContext): boolean {
  if (reason) {
    t.skip(reason);
    return true;
  }
  return false;
}

test('B10 addendum: publish denies unresolved, unverified and anonymous principals with zero writes', caseOptions, async (t) => {
  if (skipMode(skipReason, t)) return;
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b11-addendum-owner');
  const draft = await draftGroup(pool, owner.principal);

  const before = await snapshotCounts(pool);
  expectDenial(
    await publishGroupDraft(pool, buyerPrincipal('b11-addendum-unresolved'), { groupId: draft.groupId, termsVersion: draft.termsVersion }),
    'ACCOUNT_REQUIRED',
    'unresolved principal publish',
  );
  expectDenial(
    await publishGroupDraft(pool, unverifiedPrincipal(uniqueProvider(), uniqueSubject('b11-unverified')), { groupId: draft.groupId, termsVersion: draft.termsVersion }),
    'ACCOUNT_REQUIRED',
    'unverified principal publish',
  );
  expectDenial(
    await publishGroupDraft(pool, anonymousPrincipal(uniqueProvider(), uniqueSubject('b11-anon')), { groupId: draft.groupId, termsVersion: draft.termsVersion }),
    'ACCOUNT_REQUIRED',
    'anonymous principal publish',
  );
  assert.deepEqual(await snapshotCounts(pool), before, 'denied publications must not write');
  assert.equal(await groupStatus(pool, draft.groupId), 'DRAFT');
});

test('B10 addendum: rotation identity and ownership denials leave links, group and commitments untouched', caseOptions, async (t) => {
  if (skipMode(skipReason, t)) return;
  const pool = servicePool!;
  const { owner, draft, token } = await publishedPrivateGroup(pool, 'b11-rot-id', { capacityUnits: 8 });
  const buyer = await resolvedBuyer(pool, 'b11-rot-id-buyer');
  await commitOk(pool, buyer.principal, { ...draft, token }, 1);

  const publicDraft = await draftGroup(pool, owner.principal, { visibility: 'public' });
  const other = await resolvedBuyer(pool, 'b11-rot-other');
  const before = await snapshotCounts(pool);
  const beforeState = await activeLinkState(pool, draft.groupId);
  assert.ok(beforeState.digest);
  assert.equal(beforeState.revokedAt, null);

  expectDenial(await rotatePrivateGroupLink(pool, other.principal, draft.groupId), 'GROUP_UNAVAILABLE', 'non-owner rotation');
  expectDenial(await rotatePrivateGroupLink(pool, owner.principal, randomUUID()), 'GROUP_UNAVAILABLE', 'nonexistent group rotation');
  expectDenial(await rotatePrivateGroupLink(pool, owner.principal, publicDraft.groupId), 'GROUP_UNAVAILABLE', 'public group rotation');
  expectDenial(
    await rotatePrivateGroupLink(pool, unverifiedPrincipal(uniqueProvider(), uniqueSubject('rot-unverified')), draft.groupId),
    'ACCOUNT_REQUIRED',
    'unverified principal rotation',
  );
  expectDenial(await rotatePrivateGroupLink(pool, buyerPrincipal('b11-rot-unresolved'), draft.groupId), 'ACCOUNT_REQUIRED', 'unresolved principal rotation');

  try {
    await pool.query('update users set disabled_at = now() where id = $1', [owner.userId]);
    expectDenial(await rotatePrivateGroupLink(pool, owner.principal, draft.groupId), 'ACCOUNT_DISABLED', 'disabled owner rotation');
  } finally {
    await pool.query('update users set disabled_at = null where id = $1', [owner.userId]);
  }

  expectDenial(await rotatePrivateGroupLink(pool, owner.principal, 'not-a-uuid'), 'INVALID_INPUT', 'invalid group id');

  assert.deepEqual(await snapshotCounts(pool), before, 'denied rotations must not write');
  const afterState = await activeLinkState(pool, draft.groupId);
  assert.equal(afterState.digest, beforeState.digest);
  assert.equal(afterState.revokedAt, null);
  assert.equal(afterState.links, beforeState.links);
  assert.equal(await groupStatus(pool, draft.groupId), 'OPEN');
  const reread = expectOkShape(await readPrivate(pool, token), 'token still valid after denials');
  assert.equal(reread.committedUnits, 1);
});

test('B10 addendum: rotation denies on policy, phone, status and cutoff without state change', caseOptions, async (t) => {
  if (skipMode(skipReason, t)) return;
  const pool = servicePool!;
  const { owner, draft, token } = await publishedPrivateGroup(pool, 'b11-rot-state', { capacityUnits: 6 });
  const beforeDigest = await activeDigest(pool, draft.groupId);
  const beforeLinks = await linkRowCount(pool, draft.groupId);
  assert.ok(beforeDigest);

  try {
    const policySnapshot = await capturePolicy(pool);
    if (!policySnapshot) throw new Error('policy snapshot unavailable');
    await pool.query('delete from platform_policy where id = 1');
    expectDenial(await rotatePrivateGroupLink(pool, owner.principal, draft.groupId), 'POLICY_UNAVAILABLE', 'missing policy rotation');
    await restorePolicy(pool, policySnapshot);

    await updatePolicy(pool, { organizerMode: 'phone' });
    expectDenial(await rotatePrivateGroupLink(pool, owner.principal, draft.groupId), 'PHONE_REQUIRED', 'phone-required rotation');
  } finally {
    await updatePolicy(pool, { organizerMode: 'account' });
  }

  for (const status of ['DRAFT', 'PENDING_REVIEW', 'SUSPENDED', 'COMPLETED']) {
    await setGroupStatus(pool, draft.groupId, status);
    expectDenial(await rotatePrivateGroupLink(pool, owner.principal, draft.groupId), 'STATUS_CONFLICT', `rotation at ${status}`);
  }
  await setGroupStatus(pool, draft.groupId, 'OPEN');

  await expireCutoff(pool, draft.groupId);
  expectDenial(await rotatePrivateGroupLink(pool, owner.principal, draft.groupId), 'CUTOFF_REACHED', 'rotation after cutoff');

  assert.equal(await activeDigest(pool, draft.groupId), beforeDigest);
  assert.equal(await linkRowCount(pool, draft.groupId), beforeLinks);
  assert.equal(await groupStatus(pool, draft.groupId), 'OPEN');
  expectOkShape(await readPrivate(pool, token), 'token still valid after state denials');
});

test('B10 addendum: owner rotation works with paused intake; only latest token works, no leakage', caseOptions, async (t) => {
  if (skipMode(skipReason, t)) return;
  const pool = servicePool!;
  const { draft, token: oldToken } = await publishedPrivateGroup(pool, 'b11-rot-ok', { capacityUnits: 8 });
  const buyer = await resolvedBuyer(pool, 'b11-rot-ok-buyer');
  await commitOk(pool, buyer.principal, { ...draft, token: oldToken }, 1);
  const before = await snapshotCounts(pool);
  const oldDigest = digestOf(oldToken);

  let rotatedToken = '';
  await updatePolicy(pool, { privateIntake: false });
  try {
    const rotation = expectOk(await rotatePrivateGroupLink(pool, draft.organizerPrincipal, draft.groupId), 'owner rotation');
    rotatedToken = rotation.privateLinkToken;
  } finally {
    await updatePolicy(pool, { privateIntake: true });
  }
  const newToken = rotatedToken;
  assert.notEqual(newToken, oldToken);
  assert.match(newToken, /^[A-Za-z0-9_-]{43}$/);

  assert.equal(await activeDigest(pool, draft.groupId), digestOf(newToken));
  assert.equal(await linkRowCount(pool, draft.groupId), 2);
  const revokedOld = await pool.query<{ revoked_at: Date | null }>(
    'select revoked_at from private_group_links where token_digest = $1',
    [oldDigest],
  );
  assert.equal(revokedOld.rowCount, 1);
  assert.ok(revokedOld.rows[0].revoked_at !== null, 'old link must carry a revocation timestamp');

  expectUnavailable(await readPrivate(pool, oldToken), 'old token after rotation');
  const fresh = expectOkShape(await readPrivate(pool, newToken), 'fresh token read');
  assert.equal(fresh.committedUnits, 1);
  assert.equal(fresh.availableUnits, 7);

  const after = await snapshotCounts(pool);
  const diff = countDiff(before, after);
  assert.deepEqual(diff, {
    users: 0,
    identities: 0,
    groups: 0,
    group_terms: 0,
    current_group_terms: 0,
    private_group_links: 1,
    commitments: 0,
    commitment_contacts: 0,
    public_group_reviews: 0,
    supplier_confirmations: 0,
    waitlist_entries: 0,
  });
  await assertNoPlaintextTokens(pool, [oldToken, newToken]);
  assert.equal(await groupStatus(pool, draft.groupId), 'OPEN');
});
