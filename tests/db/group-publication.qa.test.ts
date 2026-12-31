import { randomBytes, randomUUID } from 'node:crypto';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { publishGroupDraft, rotatePrivateGroupLink } from '../../src/server/groups/publish-draft.ts';
import type { PublishDraftResult } from '../../src/server/groups/publish-draft.ts';
import { createDirectCommitment } from '../../src/server/commitments/create-direct.ts';
import type { DirectCommitmentResult } from '../../src/server/commitments/create-direct.ts';
import type { ContactKey } from '../../src/server/commitments/contacts.ts';
import { unverifiedPrincipal } from './account-draft-qa-support.ts';
import {
  b09EndpointProblem, capturePolicy, ensureBaselinePolicy, restorePolicy, resolvedBuyer,
  snapshotCounts, updatePolicy, type PolicySnapshot,
} from './direct-commitment-qa-support.ts';
import {
  assertNoPlaintextTokens, activeDigest, clearInsertionFailureTrigger, dbClockPast, digestOf, draftGroup,
  expireCutoff, groupStatus, insertionFailsFor, linkRowCount, setCutoffFromDbClock, setGroupStatus,
  waitForBlockedGroupLock,
} from './group-publication-qa-support.ts';

const drizzleDir = new URL('../../drizzle', import.meta.url).pathname;
const caseOptions = { timeout: 60_000 };
const testKey: ContactKey = { key: randomBytes(32), version: 7 };
const buyerContact = { name: 'qa b10 buyer', phone: '+201000000001' } as const;

type PublishFailure = Extract<PublishDraftResult, { ok: false }>;
type PublishOpen = Extract<PublishDraftResult, { ok: true; status: 'OPEN' }>;
type PublishPending = Extract<PublishDraftResult, { ok: true; status: 'PENDING_REVIEW' }>;
type AnyDenial = { ok: true } | { ok: false; reason: string };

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

function expectDenial(result: AnyDenial, reason: string, label: string): void {
  if (result.ok) assert.fail(`${label}: expected denial ${reason}, got success`);
  assert.equal(result.reason, reason, label);
}

async function expectDenialWithoutWrites(
  run: () => Promise<AnyDenial>, reason: string, label: string,
): Promise<void> {
  const before = await snapshotCounts(servicePool!);
  const result = await run();
  expectDenial(result, reason, label);
  const after = await snapshotCounts(servicePool!);
  assert.deepEqual(after, before, `${label}: denial must not write`);
}

function publish(pool: pg.Pool, principal: Parameters<typeof publishGroupDraft>[1], groupId: string, termsVersion: number, supplierAvailable?: boolean): Promise<PublishDraftResult> {
  return publishGroupDraft(pool, principal, supplierAvailable === undefined ? { groupId, termsVersion } : { groupId, termsVersion, supplierAvailable });
}

function commitInput(groupId: string, termsVersion: number, token: string, overrides: Record<string, unknown> = {}) {
  return {
    groupId,
    termsVersion,
    quantity: 2,
    receiptMethod: 'pickup' as const,
    expectedTotalPiastres: 2 * 250_000 + 500,
    privateLinkToken: token,
    contact: buyerContact,
    ...overrides,
  };
}

async function commitOk(
  pool: pg.Pool, principal: Parameters<typeof createDirectCommitment>[1],
  groupId: string, termsVersion: number, token: string,
): Promise<Extract<DirectCommitmentResult, { ok: true }>> {
  const result = await createDirectCommitment(pool, principal, commitInput(groupId, termsVersion, token), testKey);
  assert.ok(result.ok, `expected buyer commitment to succeed, got ${(result as { reason?: string }).reason}`);
  return result;
}

async function groupArtifactCounts(pool: pg.Pool, groupId: string): Promise<{ links: number; confirmations: number; reviews: number; commitments: number }> {
  const res = await pool.query<{
    links: number; confirmations: number; reviews: number; commitments: number;
  }>(
    `select
       (select count(*)::int from private_group_links where group_id = $1) as links,
       (select count(*)::int from supplier_confirmations where group_id = $1) as confirmations,
       (select count(*)::int from public_group_reviews where group_id = $1) as reviews,
       (select count(*)::int from commitments where group_id = $1) as commitments`,
    [groupId],
  );
  return res.rows[0];
}

test('private intake off denies publication with INTAKE_CLOSED and changes nothing', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-intake-owner');
  const group = await draftGroup(pool, owner.principal);
  await updatePolicy(pool, { privateIntake: false });
  try {
    const before = await snapshotCounts(pool);
    const result = await publish(pool, owner.principal, group.groupId, group.termsVersion);
    expectDenial(result, 'INTAKE_CLOSED', 'private publish while intake off');
    assert.deepEqual(await snapshotCounts(pool), before, 'intake-closed denial must not write');
    assert.equal(await groupStatus(pool, group.groupId), 'DRAFT');
    assert.equal(await linkRowCount(pool, group.groupId), 0);
  } finally {
    await updatePolicy(pool, { privateIntake: true });
  }
});

test('publishing the same draft at the exact current version opens it with one digest-only link', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-open-owner');
  const group = await draftGroup(pool, owner.principal);
  const result = await publish(pool, owner.principal, group.groupId, group.termsVersion);
  assert.ok(result.ok, `expected publish success, got ${(result as { reason?: string }).reason}`);
  assert.equal(result.status, 'OPEN');
  assert.equal(result.groupId, group.groupId);
  assert.equal(result.termsVersion, group.termsVersion);
  const token = result.privateLinkToken;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/, 'canonical 43-character base64url token');
  const decoded = Buffer.from(token, 'base64url');
  assert.equal(decoded.length, 32, 'token decodes to 256 bits');
  assert.equal(decoded.toString('base64url'), token, 'token encoding is canonical');
  assert.equal(await activeDigest(pool, group.groupId), digestOf(token), 'sha256 of token matches the stored digest');
  assert.equal(await linkRowCount(pool, group.groupId), 1, 'exactly one active link row');
  await assertNoPlaintextTokens(pool, [token]);
  assert.equal(await groupStatus(pool, group.groupId), 'OPEN');
  const artifacts = await groupArtifactCounts(pool, group.groupId);
  assert.deepEqual(artifacts, { links: 1, confirmations: 0, reviews: 0, commitments: 0 }, 'no review, commitment or supplier artifacts');
});

test('a buyer commits through B09 with the returned token and a wrong token is denied', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-commit-owner');
  const group = await draftGroup(pool, owner.principal);
  const published = await publish(pool, owner.principal, group.groupId, group.termsVersion);
  assert.ok(published.ok && published.status === 'OPEN');
  const buyer = await resolvedBuyer(pool, 'b10-commit-buyer');
  const before = await snapshotCounts(pool);
  const ok = await commitOk(pool, buyer.principal, group.groupId, group.termsVersion, published.privateLinkToken);
  const midCounts = await snapshotCounts(pool);
  const diff: Record<string, number> = {};
  for (const [table, count] of Object.entries(midCounts)) diff[table] = count - (before as Record<string, number>)[table];
  assert.deepEqual(diff, { commitments: 1, commitment_contacts: 1, users: 0, identities: 0, groups: 0, group_terms: 0, current_group_terms: 0, private_group_links: 0, public_group_reviews: 0, supplier_confirmations: 0, waitlist_entries: 0 }, 'only the commitment and its contact are written');
  const stored = await pool.query('select quantity, total_piastres, status::text as status from commitments where id = $1', [ok.commitmentId]);
  assert.equal(stored.rowCount, 1);
  assert.equal(stored.rows[0].quantity, 2);
  assert.equal(Number(stored.rows[0].total_piastres), 2 * 250_000 + 500);
  assert.equal(stored.rows[0].status, 'CONFIRMED');
  const stranger = await resolvedBuyer(pool, 'b10-wrong-token-buyer');
  const wrongToken = randomBytes(32).toString('base64url');
  const beforeDenial = await snapshotCounts(pool);
  const denied = await createDirectCommitment(pool, stranger.principal, commitInput(group.groupId, group.termsVersion, wrongToken), testKey);
  expectDenial(denied, 'GROUP_UNAVAILABLE', 'wrong bearer token');
  assert.deepEqual(await snapshotCounts(pool), beforeDenial, 'wrong-token denial must not write');
});

test('denial matrix for accounts, ownership, groups, versions, policy and status writes nothing', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-matrix-owner');
  const group = await draftGroup(pool, owner.principal);
  const outsider = await resolvedBuyer(pool, 'b10-matrix-outsider');

  await expectDenialWithoutWrites(
    () => publish(pool, owner.principal, randomUUID(), group.termsVersion),
    'GROUP_UNAVAILABLE', 'nonexistent group',
  );
  const nonowner = await publish(pool, outsider.principal, group.groupId, group.termsVersion);
  expectDenial(nonowner, 'GROUP_UNAVAILABLE', 'nonowner publish');
  const nonexistent = await publish(pool, owner.principal, randomUUID(), group.termsVersion);
  expectDenial(nonexistent, 'GROUP_UNAVAILABLE', 'nonexistent group');
  assert.ok(!nonowner.ok && !nonexistent.ok);
  assert.equal(nonowner.reason, nonexistent.reason, 'nonowners must not learn group details');
  await expectDenialWithoutWrites(
    () => publish(pool, unverifiedPrincipal(outsider.principal.provider, outsider.principal.subject), group.groupId, group.termsVersion),
    'ACCOUNT_REQUIRED', 'unverified principal',
  );
  await expectDenialWithoutWrites(
    () => publish(pool, owner.principal, 'not-a-uuid', group.termsVersion),
    'INVALID_INPUT', 'invalid group id',
  );
  await expectDenialWithoutWrites(
    () => publish(pool, owner.principal, group.groupId, 0),
    'INVALID_INPUT', 'invalid terms version',
  );
  await expectDenialWithoutWrites(
    () => publishGroupDraft(pool, owner.principal, { groupId: group.groupId, termsVersion: group.termsVersion, supplierAvailable: 'yes' as unknown as boolean }),
    'INVALID_INPUT', 'invalid supplierAvailable type',
  );
  await expectDenialWithoutWrites(
    () => publish(pool, owner.principal, group.groupId, group.termsVersion + 1),
    'TERMS_CHANGED', 'stale terms version',
  );

  const capturedPolicy = await capturePolicy(pool);
  await pool.query('delete from platform_policy where id = 1');
  try {
    await expectDenialWithoutWrites(
      () => publish(pool, owner.principal, group.groupId, group.termsVersion),
      'POLICY_UNAVAILABLE', 'missing policy',
    );
  } finally {
    if (capturedPolicy) await restorePolicy(pool, capturedPolicy);
  }

  await updatePolicy(pool, { organizerMode: 'phone' });
  try {
    await expectDenialWithoutWrites(
      () => publish(pool, owner.principal, group.groupId, group.termsVersion),
      'PHONE_REQUIRED', 'organizer phone mode without trusted phone evidence',
    );
  } finally {
    await updatePolicy(pool, { organizerMode: 'account' });
  }

  const disabledOwner = await resolvedBuyer(pool, 'b10-matrix-disabled');
  const disabledGroup = await draftGroup(pool, disabledOwner.principal);
  await pool.query('update users set disabled_at = now() where id = $1', [disabledOwner.userId]);
  try {
    await expectDenialWithoutWrites(
      () => publish(pool, disabledOwner.principal, disabledGroup.groupId, disabledGroup.termsVersion),
      'ACCOUNT_DISABLED', 'disabled account',
    );
  } finally {
    await pool.query('update users set disabled_at = null where id = $1', [disabledOwner.userId]);
  }

  await setGroupStatus(pool, group.groupId, 'PENDING_REVIEW');
  try {
    await expectDenialWithoutWrites(
      () => publish(pool, owner.principal, group.groupId, group.termsVersion),
      'STATUS_CONFLICT', 'non-DRAFT status',
    );
  } finally {
    await setGroupStatus(pool, group.groupId, 'DRAFT');
  }

  await expireCutoff(pool, group.groupId);
  try {
    await expectDenialWithoutWrites(
      () => publish(pool, owner.principal, group.groupId, group.termsVersion),
      'CUTOFF_REACHED', 'cutoff expired',
    );
  } finally {
    await setCutoffFromDbClock(pool, group.groupId, '1 day');
  }
});

test('unsafe max-capacity quotes are rejected AMOUNT_OUT_OF_RANGE while the safe boundary succeeds', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-amount-owner');
  const unsafe = await draftGroup(pool, owner.principal, { unitPricePiastres: 1_000_000_000_000_000, capacityUnits: 10 });
  await expectDenialWithoutWrites(
    () => publish(pool, owner.principal, unsafe.groupId, unsafe.termsVersion),
    'AMOUNT_OUT_OF_RANGE', 'unit price safe alone but capacity maximum overflows',
  );
  assert.equal(await groupStatus(pool, unsafe.groupId), 'DRAFT', 'rejected quote must not move the draft');
  assert.equal(await linkRowCount(pool, unsafe.groupId), 0);

  const safeUnitPrice = Math.floor(Number.MAX_SAFE_INTEGER / 10);
  const safe = await draftGroup(pool, owner.principal, {
    unitPricePiastres: safeUnitPrice, capacityUnits: 10, pickupFeePiastres: 0, deliveryFeePiastres: null,
  });
  const ok = await publish(pool, owner.principal, safe.groupId, safe.termsVersion);
  assert.ok(ok.ok && ok.status === 'OPEN', `expected boundary publish success, got ${(ok as { reason?: string }).reason}`);
  assert.equal(await activeDigest(pool, safe.groupId), digestOf(ok.privateLinkToken));
});

test('public drafts require supplier attestation and never open without founder review', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-public-owner');
  const group = await draftGroup(pool, owner.principal, { visibility: 'public' });
  await updatePolicy(pool, { publicIntake: false });
  try {
    await expectDenialWithoutWrites(
      () => publish(pool, owner.principal, group.groupId, group.termsVersion),
      'SUPPLIER_REQUIRED', 'supplierAvailable missing',
    );
    await expectDenialWithoutWrites(
      () => publish(pool, owner.principal, group.groupId, group.termsVersion, false),
      'SUPPLIER_REQUIRED', 'supplierAvailable false',
    );
    const dbBefore = await pool.query<{ now: Date }>('select clock_timestamp() as now');
    const result = await publish(pool, owner.principal, group.groupId, group.termsVersion, true);
    assert.ok(result.ok, `expected public publish success, got ${(result as { reason?: string }).reason}`);
    assert.equal(result.status, 'PENDING_REVIEW', 'public intake off still queues review');
    const dbAfter = await pool.query<{ now: Date }>('select clock_timestamp() as now');
    const confirmations = await pool.query<{ organizer_id: string; terms_version: number; available: boolean; confirmed_at: Date }>(
      'select organizer_id, terms_version, available, confirmed_at from supplier_confirmations where group_id = $1', [group.groupId],
    );
    assert.equal(confirmations.rowCount, 1, 'exactly one same-version supplier confirmation');
    assert.equal(confirmations.rows[0].organizer_id, owner.userId, 'confirmation records the real organizer');
    assert.equal(confirmations.rows[0].terms_version, group.termsVersion);
    assert.equal(confirmations.rows[0].available, true);
    assert.ok(confirmations.rows[0].confirmed_at >= dbBefore.rows[0].now, 'confirmation timestamp comes from the database clock');
    assert.ok(confirmations.rows[0].confirmed_at <= dbAfter.rows[0].now);
    assert.equal(await groupStatus(pool, group.groupId), 'PENDING_REVIEW');
    const artifacts = await groupArtifactCounts(pool, group.groupId);
    assert.deepEqual(artifacts, { links: 0, confirmations: 1, reviews: 0, commitments: 0 }, 'no link, review or commitment for public submission');
  } finally {
    await updatePolicy(pool, { publicIntake: true });
  }

  const second = await draftGroup(pool, owner.principal, { visibility: 'public' });
  const opened = await publish(pool, owner.principal, second.groupId, second.termsVersion, true);
  assert.ok(opened.ok && opened.status === 'PENDING_REVIEW', 'public intake on still does not open without founder review');
  assert.equal(await linkRowCount(pool, second.groupId), 0);
  const buyer = await resolvedBuyer(pool, 'b10-public-buyer');
  const denied = await createDirectCommitment(
    pool, buyer.principal,
    commitInput(second.groupId, second.termsVersion, randomBytes(32).toString('base64url')),
    testKey,
  );
  expectDenial(denied, 'GROUP_UNAVAILABLE', 'B09 direct commitment on pending public group even with a token');
  const artifacts = await groupArtifactCounts(pool, second.groupId);
  assert.deepEqual(artifacts, { links: 0, confirmations: 1, reviews: 0, commitments: 0 }, 'denied public commitment writes nothing');
});

test('concurrent duplicate publication of one private draft admits exactly one winner', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-race-owner');
  const group = await draftGroup(pool, owner.principal);
  const attempts = await Promise.all(Array.from({ length: 8 }, () => publish(pool, owner.principal, group.groupId, group.termsVersion)));
  const open = attempts.filter((a): a is PublishOpen => a.ok && a.status === 'OPEN');
  const denied = attempts.filter((a): a is PublishFailure => !a.ok);
  assert.equal(open.length, 1, 'exactly one publication succeeds');
  assert.equal(denied.length, 7, 'remaining attempts are denied');
  for (const d of denied) assert.equal(d.reason, 'STATUS_CONFLICT', 'duplicate publication is a status conflict');
  assert.equal(await activeDigest(pool, group.groupId), digestOf(open[0].privateLinkToken));
  assert.equal(await linkRowCount(pool, group.groupId), 1, 'exactly one active digest');
  assert.equal(await groupStatus(pool, group.groupId), 'OPEN');
  await assertNoPlaintextTokens(pool, [open[0].privateLinkToken]);
});

test('concurrent public submissions create exactly one pending transition and one attestation', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-public-race-owner');
  const group = await draftGroup(pool, owner.principal, { visibility: 'public' });
  const attempts = await Promise.all(Array.from({ length: 8 }, () => publish(pool, owner.principal, group.groupId, group.termsVersion, true)));
  const pending = attempts.filter((a): a is PublishPending => a.ok && a.status === 'PENDING_REVIEW');
  const denied = attempts.filter((a): a is PublishFailure => !a.ok);
  assert.equal(pending.length, 1, 'exactly one pending transition');
  assert.equal(denied.length, 7);
  for (const d of denied) assert.equal(d.reason, 'STATUS_CONFLICT');
  const confirmations = await pool.query<{ n: string }>('select count(*)::text as n from supplier_confirmations where group_id = $1', [group.groupId]);
  assert.equal(confirmations.rows[0].n, '1', 'no duplicate attestation');
  assert.equal(await groupStatus(pool, group.groupId), 'PENDING_REVIEW');
  assert.equal(await linkRowCount(pool, group.groupId), 0);
});

test('owner rotation with intake paused revokes the old digest and B09 accepts only the fresh token', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-rotate-owner');
  const group = await draftGroup(pool, owner.principal);
  const first = await publish(pool, owner.principal, group.groupId, group.termsVersion);
  assert.ok(first.ok && first.status === 'OPEN');
  const tokenBefore = first.privateLinkToken;
  const buyer1 = await resolvedBuyer(pool, 'b10-rotate-buyer1');
  const committed = await commitOk(pool, buyer1.principal, group.groupId, group.termsVersion, tokenBefore);
  const commitmentBefore = await pool.query('select group_id, terms_version, buyer_id, quantity, receipt_method::text as method, total_piastres, status::text as status from commitments where id = $1', [committed.commitmentId]);

  await updatePolicy(pool, { privateIntake: false });
  try {
    const rotated = await rotatePrivateGroupLink(pool, owner.principal, group.groupId);
    assert.ok(rotated.ok, `expected rotation with paused intake to succeed, got ${(rotated as { reason?: string }).reason}`);
    const tokenAfter = rotated.privateLinkToken;
    assert.notEqual(tokenAfter, tokenBefore);
    assert.equal(await activeDigest(pool, group.groupId), digestOf(tokenAfter), 'fresh digest is the only active one');
    const revokedOld = await pool.query('select 1 from private_group_links where group_id = $1 and token_digest = $2 and revoked_at is not null', [group.groupId, digestOf(tokenBefore)]);
    assert.equal(revokedOld.rowCount, 1, 'old digest is revoked');
    await assertNoPlaintextTokens(pool, [tokenBefore, tokenAfter]);
    const buyer2 = await resolvedBuyer(pool, 'b10-rotate-buyer2');
    const oldDenied = await createDirectCommitment(pool, buyer2.principal, commitInput(group.groupId, group.termsVersion, tokenBefore), testKey);
    expectDenial(oldDenied, 'GROUP_UNAVAILABLE', 'old token denied by actual B09 while intake paused');
    await updatePolicy(pool, { privateIntake: true });
    await commitOk(pool, buyer2.principal, group.groupId, group.termsVersion, tokenAfter);
    const commitmentAfter = await pool.query('select group_id, terms_version, buyer_id, quantity, receipt_method::text as method, total_piastres, status::text as status from commitments where id = $1', [committed.commitmentId]);
    assert.deepEqual(commitmentAfter.rows, commitmentBefore.rows, 'rotation must not change existing commitments');
  } finally {
    await updatePolicy(pool, { privateIntake: true });
  }
});

test('concurrent rotations serialize to exactly one active digest and only the latest token works', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-race-rotate-owner');
  const group = await draftGroup(pool, owner.principal);
  const first = await publish(pool, owner.principal, group.groupId, group.termsVersion);
  assert.ok(first.ok && first.status === 'OPEN');
  const tokens = [first.privateLinkToken];
  const rotations = await Promise.all(Array.from({ length: 6 }, () => rotatePrivateGroupLink(pool, owner.principal, group.groupId)));
  for (const r of rotations) {
    assert.ok(r.ok, `expected serialized rotation to succeed, got ${(r as { reason?: string }).reason}`);
    tokens.push(r.privateLinkToken);
  }
  const active = await activeDigest(pool, group.groupId);
  assert.ok(active, 'exactly one active digest after concurrent rotations');
  const winner = tokens.find((token) => digestOf(token) === active);
  assert.ok(winner, 'the active digest must match one returned token without assuming arrival order');
  for (const token of tokens) {
    if (token === winner) continue;
    const revokedPrior: pg.QueryResult = await pool.query('select 1 from private_group_links where token_digest = $1 and revoked_at is not null', [digestOf(token)]);
    assert.equal(revokedPrior.rowCount, 1, 'every prior returned token is revoked');
  }
  assert.equal(await linkRowCount(pool, group.groupId), tokens.length);
  await assertNoPlaintextTokens(pool, tokens);
  const buyer = await resolvedBuyer(pool, 'b10-race-rotate-buyer');
  const stale = tokens[0] === winner ? tokens[1] : tokens[0];
  const oldDenied = await createDirectCommitment(pool, buyer.principal, commitInput(group.groupId, group.termsVersion, stale), testKey);
  expectDenial(oldDenied, 'GROUP_UNAVAILABLE', 'a prior token is denied by actual B09');
  await commitOk(pool, buyer.principal, group.groupId, group.termsVersion, winner);
});

test('failed link and supplier insertions roll back atomically and a clean retry succeeds', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const privateOwner = await resolvedBuyer(pool, 'b10-rollback-private');
  const privateGroup = await draftGroup(pool, privateOwner.principal);
  await insertionFailsFor(pool, 'private_group_links', privateGroup.groupId);
  try {
    const before = await snapshotCounts(pool);
    const denied = await publish(pool, privateOwner.principal, privateGroup.groupId, privateGroup.termsVersion);
    expectDenial(denied, 'DB_UNAVAILABLE', 'private link insertion failure');
    assert.equal(await groupStatus(pool, privateGroup.groupId), 'DRAFT', 'status unchanged after rollback');
    assert.equal(await linkRowCount(pool, privateGroup.groupId), 0, 'no orphan link');
    assert.deepEqual(await snapshotCounts(pool), before, 'failed publication leaves no writes');
  } finally {
    await clearInsertionFailureTrigger(pool, 'private_group_links', privateGroup.groupId);
  }
  const retry = await publish(pool, privateOwner.principal, privateGroup.groupId, privateGroup.termsVersion);
  assert.ok(retry.ok && retry.status === 'OPEN', 'clean retry after rollback succeeds');
  assert.equal(await activeDigest(pool, privateGroup.groupId), digestOf(retry.privateLinkToken));

  const publicOwner = await resolvedBuyer(pool, 'b10-rollback-public');
  const publicGroup = await draftGroup(pool, publicOwner.principal, { visibility: 'public' });
  await insertionFailsFor(pool, 'supplier_confirmations', publicGroup.groupId);
  try {
    const before = await snapshotCounts(pool);
    const denied = await publish(pool, publicOwner.principal, publicGroup.groupId, publicGroup.termsVersion, true);
    expectDenial(denied, 'DB_UNAVAILABLE', 'supplier confirmation insertion failure');
    assert.equal(await groupStatus(pool, publicGroup.groupId), 'DRAFT', 'status unchanged after rollback');
    const artifacts = await groupArtifactCounts(pool, publicGroup.groupId);
    assert.deepEqual(artifacts, { links: 0, confirmations: 0, reviews: 0, commitments: 0 }, 'no orphan attestation');
    assert.deepEqual(await snapshotCounts(pool), before, 'failed public submission leaves no writes');
  } finally {
    await clearInsertionFailureTrigger(pool, 'supplier_confirmations', publicGroup.groupId);
  }
  const publicRetry = await publish(pool, publicOwner.principal, publicGroup.groupId, publicGroup.termsVersion, true);
  assert.ok(publicRetry.ok && publicRetry.status === 'PENDING_REVIEW', 'clean retry after rollback succeeds');
  const artifacts = await groupArtifactCounts(pool, publicGroup.groupId);
  assert.deepEqual(artifacts, { links: 0, confirmations: 1, reviews: 0, commitments: 0 });
});

test('rotation insertion failure keeps the original link active and usable, then a clean retry works', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-rotate-fail-owner');
  const group = await draftGroup(pool, owner.principal);
  const first = await publish(pool, owner.principal, group.groupId, group.termsVersion);
  assert.ok(first.ok && first.status === 'OPEN');
  const originalToken = first.privateLinkToken;
  await insertionFailsFor(pool, 'private_group_links', group.groupId);
  try {
    const denied = await rotatePrivateGroupLink(pool, owner.principal, group.groupId);
    expectDenial(denied, 'DB_UNAVAILABLE', 'rotation insertion failure');
    assert.equal(await activeDigest(pool, group.groupId), digestOf(originalToken), 'original link stays active');
    const buyer = await resolvedBuyer(pool, 'b10-rotate-fail-buyer');
    await commitOk(pool, buyer.principal, group.groupId, group.termsVersion, originalToken);
  } finally {
    await clearInsertionFailureTrigger(pool, 'private_group_links', group.groupId);
  }
  const retry = await rotatePrivateGroupLink(pool, owner.principal, group.groupId);
  assert.ok(retry.ok, `expected clean rotation retry to succeed, got ${(retry as { reason?: string }).reason}`);
  assert.equal(await activeDigest(pool, group.groupId), digestOf(retry.privateLinkToken));
    const revokedOld = await pool.query('select 1 from private_group_links where token_digest = $1 and revoked_at is not null', [digestOf(originalToken)]);
    assert.equal(revokedOld.rowCount, 1, 'original digest revoked by the clean retry');
});

test('publish waiting on the group row lock past the strict database cutoff is CUTOFF_REACHED with no side effects', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const owner = await resolvedBuyer(pool, 'b10-cutoff-owner');
  const group = await draftGroup(pool, owner.principal);
  const cutoff = await setCutoffFromDbClock(pool, group.groupId, '2 seconds');
  const before = await snapshotCounts(pool);
  const external = await pool.connect();
  let result: PublishDraftResult;
  try {
    await external.query('begin');
    await external.query('select id from groups where id = $1 for update', [group.groupId]);
    const pending = publish(pool, owner.principal, group.groupId, group.termsVersion);
    try {
      await waitForBlockedGroupLock(pool);
      await dbClockPast(pool, cutoff);
    } finally {
      await external.query('rollback').catch(() => undefined);
    }
    result = await pending;
  } finally {
    external.release();
  }
  expectDenial(result, 'CUTOFF_REACHED', 'strict database cutoff while waiting on the group row lock');
  assert.equal(await groupStatus(pool, group.groupId), 'DRAFT', 'no status change');
  assert.equal(await linkRowCount(pool, group.groupId), 0, 'no link written');
  assert.deepEqual(await snapshotCounts(pool), before, 'late publication leaves no writes');
});

test('publish just inside the cutoff succeeds and late rotation is denied with the original link intact', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const pool = servicePool!;
  const boundaryOwner = await resolvedBuyer(pool, 'b10-boundary-owner');
  const boundaryGroup = await draftGroup(pool, boundaryOwner.principal, { cutoffAt: new Date(Date.now() + 3_000) });
  const inside = await publish(pool, boundaryOwner.principal, boundaryGroup.groupId, boundaryGroup.termsVersion);
  assert.ok(inside.ok && inside.status === 'OPEN', 'publication before the database cutoff succeeds');

  const owner = await resolvedBuyer(pool, 'b10-late-rotate-owner');
  const group = await draftGroup(pool, owner.principal);
  const first = await publish(pool, owner.principal, group.groupId, group.termsVersion);
  assert.ok(first.ok && first.status === 'OPEN');
  await expireCutoff(pool, group.groupId);
  const late = await rotatePrivateGroupLink(pool, owner.principal, group.groupId);
  expectDenial(late, 'CUTOFF_REACHED', 'rotation after cutoff');
  assert.equal(await groupStatus(pool, group.groupId), 'OPEN', 'late rotation does not close the group');
  assert.equal(await activeDigest(pool, group.groupId), digestOf(first.privateLinkToken), 'original link remains the active one');
  assert.equal(await linkRowCount(pool, group.groupId), 1, 'no extra link row');
  await assertNoPlaintextTokens(pool, [first.privateLinkToken]);
});
