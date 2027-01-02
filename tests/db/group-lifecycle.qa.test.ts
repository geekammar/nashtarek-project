import { randomBytes } from 'node:crypto';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { attestSupplierAvailability, closeGroupAtCutoff, withdrawCommitment, type CloseGroupResult } from '../../src/server/groups/lifecycle.ts';
import { publishGroupDraft, rotatePrivateGroupLink, type PublishDraftResult } from '../../src/server/groups/publish-draft.ts';
import { readVisibleGroup } from '../../src/server/groups/read-visible.ts';
import { createDirectCommitment, type DirectCommitmentResult } from '../../src/server/commitments/create-direct.ts';
import type { DirectCommitmentInput } from '../../src/server/commitments/create-direct.ts';
import type { ContactKey } from '../../src/server/commitments/contacts.ts';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import { anonymousPrincipal, unverifiedPrincipal } from './account-draft-qa-support.ts';
import {
  b09EndpointProblem, bumpTermsVersion, buyerPrincipal, capturePolicy, ensureBaselinePolicy,
  insertWaitlistEntry, openPrivateGroup, openPublicGroup, resolvedBuyer, restorePolicy, snapshotCounts,
  updatePolicy, type GroupFixture, type PolicySnapshot,
} from './direct-commitment-qa-support.ts';
import {
  dbClockPast, digestOf, draftGroup, expireCutoff, groupStatus, setGroupStatus,
  setCutoffFromDbClock, waitForBlockedGroupLock,
} from './group-publication-qa-support.ts';
import {
  backdateSupplierBeforeCutoff, clearLifecycleFailureTriggers, commitmentRow, commitmentStatusCounts,
  confirmedUnits, contactRow, currentCutoffExact, insertCommitmentFixture, lifecycleMutationFails,
  principalForUser, setCommitmentStatus, setMinimumUnits, setUserDisabled, supplierRow, unusedUuid, waitlistStatus,
} from './group-lifecycle-qa-support.ts';

const drizzleDir = new URL('../../drizzle', import.meta.url).pathname;
const caseOptions = { timeout: 60_000 };
const concurrencyOptions = { timeout: 120_000 };
const testKey: ContactKey = { key: randomBytes(32), version: 7 };
const buyerContact = { name: 'qa b12 buyer', phone: '+201000000001' } as const;

type WithdrawalResult = Awaited<ReturnType<typeof withdrawCommitment>>;
type AttestationResult = Awaited<ReturnType<typeof attestSupplierAvailability>>;
type CloseResult = CloseGroupResult;
type ServiceResult = { ok: boolean; reason?: string };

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

function pool(): pg.Pool {
  if (!servicePool) throw new Error(skipReason || 'service pool unavailable');
  return servicePool;
}

function expectWithdrawalOk(result: WithdrawalResult, label: string): Extract<WithdrawalResult, { ok: true }> {
  if (!result.ok) assert.fail(`${label}: expected success, got denial ${result.reason}`);
  return result;
}

function expectAttestationOk(result: AttestationResult, label: string): Extract<AttestationResult, { ok: true }> {
  if (!result.ok) assert.fail(`${label}: expected success, got denial ${result.reason}`);
  return result;
}

function expectCloseOk(result: CloseResult, label: string): Extract<CloseResult, { ok: true }> {
  if (!result.ok) assert.fail(`${label}: expected success, got denial ${result.reason}`);
  return result;
}

function expectPublishOk(result: PublishDraftResult, label: string): Extract<PublishDraftResult, { ok: true }> {
  if (!result.ok) assert.fail(`${label}: expected success, got denial ${result.reason}`);
  return result;
}

function expectDenial(result: ServiceResult, reason: string, label: string): void {
  if (result.ok) assert.fail(`${label}: expected denial ${reason}, got success`);
  assert.equal(result.reason, reason, label);
}

async function expectDenialWithoutWrites(run: () => Promise<ServiceResult>, reason: string, label: string): Promise<void> {
  const before = await snapshotCounts(pool());
  const result = await run();
  expectDenial(result, reason, label);
  const after = await snapshotCounts(pool());
  assert.deepEqual(after, before, `${label}: denial must not write`);
}

type OwnedPrivateGroup = {
  group: GroupFixture;
  organizer: { userId: string; principal: VerifiedPrincipal };
};

// One verified organizer and one OPEN private group produced by the actual
// createGroupDraft and publishGroupDraft services, with the real bearer token.
async function ownedOpenPrivateGroup(
  options: { capacityUnits?: number; minimumUnits?: number } = {},
): Promise<OwnedPrivateGroup> {
  const organizer = await resolvedBuyer(pool(), 'b12-organizer');
  const overrides: { capacityUnits?: number; minimumUnits?: number } = {};
  if (options.capacityUnits !== undefined) overrides.capacityUnits = options.capacityUnits;
  if (options.minimumUnits !== undefined) overrides.minimumUnits = options.minimumUnits;
  const draft = await draftGroup(pool(), organizer.principal, overrides);
  const published = await publishGroupDraft(pool(), organizer.principal, {
    groupId: draft.groupId, termsVersion: draft.termsVersion,
  });
  if (!published.ok || published.status !== 'OPEN') {
    throw new Error(`private group fixture unavailable: ${published.ok ? published.status : published.reason}`);
  }
  const group: GroupFixture = {
    groupId: draft.groupId,
    organizerId: draft.organizerId,
    token: published.privateLinkToken,
    tokenDigest: digestOf(published.privateLinkToken),
    termsVersion: draft.termsVersion,
    capacityUnits: draft.capacityUnits,
    unitPricePiastres: draft.unitPricePiastres,
    pickupFeePiastres: draft.pickupFeePiastres,
    deliveryFeePiastres: draft.deliveryFeePiastres,
  };
  return { group, organizer };
}

async function commitOk(principal: VerifiedPrincipal, input: DirectCommitmentInput): Promise<Extract<DirectCommitmentResult, { ok: true }>> {
  const result = await createDirectCommitment(pool(), principal, input, testKey);
  if (!result.ok) throw new Error(`commitment fixture unavailable: ${result.reason}`);
  return result;
}

// Quote computed from the fixture terms: the client sets quantity and method only.
function commitInput(group: GroupFixture, buyerId: string, quantity: number): DirectCommitmentInput {
  return {
    groupId: group.groupId,
    termsVersion: group.termsVersion,
    quantity,
    receiptMethod: 'pickup',
    expectedTotalPiastres: quantity * group.unitPricePiastres + (group.pickupFeePiastres ?? 0),
    privateLinkToken: group.token,
    contact: buyerContact,
  };
}

function withdraw(principal: VerifiedPrincipal, groupId: string, commitmentId: string): Promise<WithdrawalResult> {
  return withdrawCommitment(pool(), principal, { groupId, commitmentId });
}

function attest(principal: VerifiedPrincipal, groupId: string, termsVersion: number, available: boolean): Promise<AttestationResult> {
  return attestSupplierAvailability(pool(), principal, { groupId, termsVersion, available });
}

// Attests current-term availability for the fixture organizer and asserts the
// persisted evidence, so closure fixtures always start from verified state.
async function attestOk(organizer: { userId: string; principal: VerifiedPrincipal }, group: GroupFixture, available: boolean): Promise<void> {
  const result = expectAttestationOk(
    await attest(organizer.principal, group.groupId, group.termsVersion, available),
    'attestation fixture',
  );
  assert.equal(result.available, available);
  const row = await supplierRow(pool(), group.groupId, group.termsVersion);
  assert.ok(row, 'attestation fixture row missing');
  assert.equal(row.organizer_id, organizer.userId);
  assert.equal(row.available, available);
}

test('private publish, commit and withdrawal before cutoff restore capacity and retain the encrypted contact', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group } = await ownedOpenPrivateGroup({ capacityUnits: 6, minimumUnits: 2 });
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  const commitment = await commitOk(buyer.principal, commitInput(group, buyer.userId, 3));
  assert.equal(commitment.remainingUnits, 3);

  const beforeRead = await readVisibleGroup(pool(), { kind: 'private', token: group.token });
  assert.ok(beforeRead.ok && beforeRead.group.committedUnits === 3 && beforeRead.group.availableUnits === 3);

  const rowBefore = await commitmentRow(pool(), commitment.commitmentId);
  const contactBefore = await contactRow(pool(), commitment.commitmentId);
  assert.ok(rowBefore && contactBefore);

  const withdrawn = expectWithdrawalOk(
    await withdraw(buyer.principal, group.groupId, commitment.commitmentId),
    'withdrawal before cutoff',
  );
  assert.equal(withdrawn.status, 'WITHDRAWN');

  const rowAfter = await commitmentRow(pool(), commitment.commitmentId);
  assert.ok(rowAfter);
  assert.equal(rowAfter.status, 'WITHDRAWN', 'exact WITHDRAWN state');
  assert.equal(rowAfter.quantity, rowBefore.quantity);
  assert.equal(rowAfter.buyer_id, rowBefore.buyer_id);
  assert.equal(rowAfter.total_piastres, rowBefore.total_piastres);
  assert.equal(rowAfter.terms_version, rowBefore.terms_version);
  assert.ok(rowAfter.updated_at >= rowBefore.updated_at, 'withdrawal must stamp the row');
  assert.deepEqual(await contactRow(pool(), commitment.commitmentId), contactBefore, 'retained encrypted contact unchanged');

  const afterRead = await readVisibleGroup(pool(), { kind: 'private', token: group.token });
  assert.ok(afterRead.ok);
  assert.equal(afterRead.group.committedUnits, 0, 'confirmed quantity removed from progress');
  assert.equal(afterRead.group.availableUnits, 6, 'remaining capacity restored');
  assert.equal(afterRead.group.commitmentIntake, 'AVAILABLE');
  assert.equal(await groupStatus(pool(), group.groupId), 'OPEN');
  assert.equal(await supplierRow(pool(), group.groupId, group.termsVersion), null, 'no attestation artifacts on the happy path');
});

test('withdrawal works after link rotation, paused intake and a deleted policy row', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group, organizer } = await ownedOpenPrivateGroup({ capacityUnits: 4 });
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  const commitment = await commitOk(buyer.principal, commitInput(group, buyer.userId, 2));

  const rotated = await rotatePrivateGroupLink(pool(), organizer.principal, group.groupId);
  if (!rotated.ok) assert.fail('link rotation fixture unavailable');
  assert.notEqual(rotated.privateLinkToken, group.token, 'old bearer link revoked');

  await updatePolicy(pool(), { privateIntake: false });
  await pool().query('delete from platform_policy where id = 1');
  try {
    const withdrawn = expectWithdrawalOk(
      await withdraw(buyer.principal, group.groupId, commitment.commitmentId),
      'withdrawal without link, intake or policy',
    );
    assert.equal(withdrawn.status, 'WITHDRAWN');
    assert.equal((await commitmentRow(pool(), commitment.commitmentId))?.status, 'WITHDRAWN');
  } finally {
    await restorePolicy(pool(), originalPolicy!);
  }
  assert.ok(await capturePolicy(pool()), 'policy row restored');
});

test('WITHDRAWN retry is idempotent and terminal states are never overwritten', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group } = await ownedOpenPrivateGroup({ capacityUnits: 4 });
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  const commitment = await commitOk(buyer.principal, commitInput(group, buyer.userId, 2));
  expectWithdrawalOk(await withdraw(buyer.principal, group.groupId, commitment.commitmentId), 'first withdrawal');

  const rowBefore = await commitmentRow(pool(), commitment.commitmentId);
  const countsBefore = await snapshotCounts(pool());
  const retry = expectWithdrawalOk(
    await withdraw(buyer.principal, group.groupId, commitment.commitmentId),
    'idempotent retry',
  );
  assert.equal(retry.status, 'WITHDRAWN');
  assert.deepEqual(await snapshotCounts(pool()), countsBefore, 'retry must not create rows');
  assert.deepEqual(await commitmentRow(pool(), commitment.commitmentId), rowBefore, 'retry must not rewrite the WITHDRAWN row');

  for (const terminal of ['LOCKED', 'COMPLETED', 'CANCELLED', 'NO_SHOW'] as const) {
    await setCommitmentStatus(pool(), commitment.commitmentId, terminal);
    expectDenial(
      await withdraw(buyer.principal, group.groupId, commitment.commitmentId),
      'STATUS_CONFLICT', `withdrawal of ${terminal} commitment`,
    );
    assert.equal((await commitmentRow(pool(), commitment.commitmentId))?.status, terminal, `${terminal} state not overwritten`);
  }
  assert.equal(await confirmedUnits(pool(), group.groupId, group.termsVersion), 0);
});

test('re-commit after withdrawal keeps the original record and never promotes the waitlist', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group } = await ownedOpenPrivateGroup({ capacityUnits: 4, minimumUnits: 1 });
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  const waiter = await resolvedBuyer(pool(), 'b12-waiter');
  const original = await commitOk(buyer.principal, commitInput(group, buyer.userId, 2));
  const waitlistId = await insertWaitlistEntry(pool(), group, waiter.userId, { status: 'WAITING', desiredUnits: 2 });

  expectWithdrawalOk(await withdraw(buyer.principal, group.groupId, original.commitmentId), 'withdrawal');
  assert.equal(await waitlistStatus(pool(), waitlistId), 'WAITING', 'withdrawal must not promote the waitlist');

  const recommitted = await commitOk(buyer.principal, commitInput(group, buyer.userId, 2));
  assert.notEqual(recommitted.commitmentId, original.commitmentId, 're-commit creates a new commitment');
  assert.equal((await commitmentRow(pool(), original.commitmentId))?.status, 'WITHDRAWN', 'original record preserved');
  assert.equal(await confirmedUnits(pool(), group.groupId, group.termsVersion), 2, 'only the new commitment counts');
  assert.equal(await waitlistStatus(pool(), waitlistId), 'WAITING', 'still no automatic waitlist promotion');

  const other = await resolvedBuyer(pool(), 'b12-other');
  const full = await commitOk(other.principal, commitInput(group, other.userId, 2));
  assert.equal(full.remainingUnits, 0, 'capacity accounting exact after withdrawal and re-commit');
  assert.equal(await groupStatus(pool(), group.groupId), 'OPEN');
});

test('withdrawal denies malformed input, bad accounts, other buyers and hidden ownership with zero writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group, organizer } = await ownedOpenPrivateGroup({ capacityUnits: 6 });
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  const outsider = await resolvedBuyer(pool(), 'b12-outsider');
  const commitment = await commitOk(buyer.principal, commitInput(group, buyer.userId, 2));
  const otherGroup = await ownedOpenPrivateGroup({ capacityUnits: 6 });

  await expectDenialWithoutWrites(
    () => withdraw(buyer.principal, 'not-a-uuid', commitment.commitmentId),
    'INVALID_INPUT', 'malformed group id',
  );
  await expectDenialWithoutWrites(
    () => withdraw(buyer.principal, group.groupId, 'short-id'),
    'INVALID_INPUT', 'malformed commitment id',
  );
  await expectDenialWithoutWrites(
    () => withdraw(unverifiedPrincipal('firebase:qa-b12-unverified', 'unverified-subject'), group.groupId, commitment.commitmentId),
    'ACCOUNT_REQUIRED', 'unverified principal',
  );
  await expectDenialWithoutWrites(
    () => withdraw(anonymousPrincipal('firebase:qa-b12-anon', 'anon-subject'), group.groupId, commitment.commitmentId),
    'ACCOUNT_REQUIRED', 'anonymous principal',
  );
  await expectDenialWithoutWrites(
    () => withdraw(buyerPrincipal('b12-ghost'), group.groupId, commitment.commitmentId),
    'ACCOUNT_REQUIRED', 'valid principal without a resolved account',
  );
  await expectDenialWithoutWrites(
    () => withdraw(outsider.principal, group.groupId, commitment.commitmentId),
    'COMMITMENT_UNAVAILABLE', 'another buyer learns nothing',
  );
  await expectDenialWithoutWrites(
    () => withdraw(organizer.principal, group.groupId, commitment.commitmentId),
    'COMMITMENT_UNAVAILABLE', 'organizer is not the buyer',
  );
  await expectDenialWithoutWrites(
    () => withdraw(buyer.principal, group.groupId, unusedUuid()),
    'COMMITMENT_UNAVAILABLE', 'nonexistent commitment',
  );
  await expectDenialWithoutWrites(
    () => withdraw(buyer.principal, otherGroup.group.groupId, commitment.commitmentId),
    'COMMITMENT_UNAVAILABLE', 'cross-group mismatch',
  );

  const disabled = await resolvedBuyer(pool(), 'b12-disabled');
  const disabledCommitment = await commitOk(disabled.principal, commitInput(otherGroup.group, disabled.userId, 1));
  await setUserDisabled(pool(), disabled.userId, true);
  try {
    await expectDenialWithoutWrites(
      () => withdraw(disabled.principal, otherGroup.group.groupId, disabledCommitment.commitmentId),
      'ACCOUNT_DISABLED', 'disabled account',
    );
  } finally {
    await setUserDisabled(pool(), disabled.userId, false);
  }
});

test('withdrawal supports OPEN, PENDING_REVIEW and SUSPENDED with CONFIRMED and RECONSENT_REQUIRED, and denies other states', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');

  const { group: statusGroup } = await ownedOpenPrivateGroup({ capacityUnits: 4 });
  const statusCommitment = await commitOk(buyer.principal, commitInput(statusGroup, buyer.userId, 1));
  for (const deniedStatus of ['DRAFT', 'READY', 'FAILED', 'CANCELLED', 'COMPLETED', 'FULFILLING'] as const) {
    await setGroupStatus(pool(), statusGroup.groupId, deniedStatus);
    try {
      await expectDenialWithoutWrites(
        () => withdraw(buyer.principal, statusGroup.groupId, statusCommitment.commitmentId),
        'STATUS_CONFLICT', `withdrawal while group ${deniedStatus}`,
      );
    } finally {
      await setGroupStatus(pool(), statusGroup.groupId, 'OPEN');
    }
  }

  for (const allowedStatus of ['PENDING_REVIEW', 'SUSPENDED'] as const) {
    const { group } = await ownedOpenPrivateGroup({ capacityUnits: 4 });
    const commitment = await commitOk(buyer.principal, commitInput(group, buyer.userId, 1));
    await setGroupStatus(pool(), group.groupId, allowedStatus);
    const withdrawn = expectWithdrawalOk(
      await withdraw(buyer.principal, group.groupId, commitment.commitmentId),
      `withdrawal while group ${allowedStatus}`,
    );
    assert.equal(withdrawn.status, 'WITHDRAWN');
  }

  const { group: commitmentGroup } = await ownedOpenPrivateGroup({ capacityUnits: 4 });
  const commitment = await commitOk(buyer.principal, commitInput(commitmentGroup, buyer.userId, 1));
  for (const deniedStatus of ['LOCKED', 'COMPLETED', 'CANCELLED', 'NO_SHOW'] as const) {
    await setCommitmentStatus(pool(), commitment.commitmentId, deniedStatus);
    await expectDenialWithoutWrites(
      () => withdraw(buyer.principal, commitmentGroup.groupId, commitment.commitmentId),
      'STATUS_CONFLICT', `withdrawal of ${deniedStatus} commitment`,
    );
  }
  await setCommitmentStatus(pool(), commitment.commitmentId, 'RECONSENT_REQUIRED');
  const withdrawn = expectWithdrawalOk(
    await withdraw(buyer.principal, commitmentGroup.groupId, commitment.commitmentId),
    'RECONSENT_REQUIRED commitment withdrawable',
  );
  assert.equal(withdrawn.status, 'WITHDRAWN');
});

test('withdrawal enforces the exact persisted current-terms cutoff, including while waiting on the group lock', concurrencyOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');

  const { group: versionGroup } = await ownedOpenPrivateGroup({ capacityUnits: 4 });
  const versionCommitment = await commitOk(buyer.principal, commitInput(versionGroup, buyer.userId, 2));
  const bumped = await bumpTermsVersion(pool(), versionGroup);
  assert.equal(bumped.termsVersion, 2);
  await expireCutoff(pool(), versionGroup.groupId);
  await expectDenialWithoutWrites(
    () => withdraw(buyer.principal, versionGroup.groupId, versionCommitment.commitmentId),
    'CUTOFF_REACHED', 'old-version consent denied by the current terms cutoff',
  );

  const { group: lockGroup } = await ownedOpenPrivateGroup({ capacityUnits: 4 });
  const lockCommitment = await commitOk(buyer.principal, commitInput(lockGroup, buyer.userId, 2));
  const cutoff = await setCutoffFromDbClock(pool(), lockGroup.groupId, '3 seconds');
  assert.match(await currentCutoffExact(pool(), lockGroup.groupId), /\.\d{1,6}/, 'persisted cutoff carries microsecond precision');

  const client = await pool().connect();
  let result: WithdrawalResult | undefined;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [lockGroup.groupId]);
    const pending = withdraw(buyer.principal, lockGroup.groupId, lockCommitment.commitmentId);
    await waitForBlockedGroupLock(pool());
    await client.query(
      `update group_terms set created_at = clock_timestamp() - interval '2 hours',
         cutoff_at = clock_timestamp() - interval '1 hour'
       where group_id = $1 and version = (select version from current_group_terms where group_id = $1)`,
      [lockGroup.groupId],
    );
    await client.query('COMMIT');
    result = await pending;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    await dbClockPast(pool(), cutoff);
  }
  assert.ok(result, 'withdrawal resolved after the lock was released');
  expectDenial(result, 'CUTOFF_REACHED', 'withdrawal waiting across the cutoff');
  assert.equal((await commitmentRow(pool(), lockCommitment.commitmentId))?.status, 'CONFIRMED', 'no write after the deadline');
  assert.equal(await confirmedUnits(pool(), lockGroup.groupId, lockGroup.termsVersion), 2);
});

test('organizer attestation records true, false and true on current terms with the exact organizer id and a database timestamp', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group, organizer } = await ownedOpenPrivateGroup({ capacityUnits: 5 });
  await updatePolicy(pool(), { privateIntake: false });
  try {
    const first = expectAttestationOk(await attest(organizer.principal, group.groupId, group.termsVersion, true), 'attest true');
    assert.equal(first.termsVersion, group.termsVersion);
    let row = await supplierRow(pool(), group.groupId, group.termsVersion);
    assert.ok(row);
    assert.equal(row.organizer_id, organizer.userId, 'exact organizer id recorded');
    assert.equal(row.available, true);
    const freshness = await pool().query<{ fresh: boolean }>(
      `select (confirmed_at <= clock_timestamp() and confirmed_at > clock_timestamp() - interval '10 seconds') as fresh
       from supplier_confirmations where group_id = $1 and terms_version = $2`,
      [group.groupId, group.termsVersion],
    );
    assert.equal(freshness.rows[0].fresh, true, 'confirmed_at must be a database timestamp');

    const second = expectAttestationOk(await attest(organizer.principal, group.groupId, group.termsVersion, false), 'attest false');
    assert.equal(second.available, false);
    row = await supplierRow(pool(), group.groupId, group.termsVersion);
    assert.equal(row?.available, false, 'revision overwrites the same row');

    expectAttestationOk(await attest(organizer.principal, group.groupId, group.termsVersion, true), 'attest true again');
    assert.equal((await supplierRow(pool(), group.groupId, group.termsVersion))?.available, true);

    const artifacts = await pool().query(
      `select (select count(*)::int from public_group_reviews where group_id = $1) as reviews,
              (select count(*)::int from commitments where group_id = $1) as commitments,
              (select count(*)::int from waitlist_entries where group_id = $1) as waitlist`,
      [group.groupId],
    );
    assert.equal(artifacts.rows[0].reviews, 0, 'attestation must not create reviews');
    assert.equal(artifacts.rows[0].commitments, 0, 'attestation must not create commitments');
    assert.equal(artifacts.rows[0].waitlist, 0, 'attestation must not touch the waitlist');
    assert.equal(await groupStatus(pool(), group.groupId), 'OPEN', 'no premature closure or publication');
    assert.ok((await readVisibleGroup(pool(), { kind: 'private', token: group.token })).ok, 'private read unaffected by attestation');
  } finally {
    await updatePolicy(pool(), { privateIntake: true });
  }
});

test('attestation denial matrix leaves zero writes, including no late evidence after the cutoff', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group, organizer } = await ownedOpenPrivateGroup({ capacityUnits: 5 });
  const other = await resolvedBuyer(pool(), 'b12-other-organizer');
  const draftOnly = await draftGroup(pool(), organizer.principal, { capacityUnits: 5 });

  await expectDenialWithoutWrites(
    () => attest(organizer.principal, 'not-a-uuid', group.termsVersion, true),
    'INVALID_INPUT', 'malformed group id',
  );
  await expectDenialWithoutWrites(
    () => attest(organizer.principal, group.groupId, 0, true),
    'INVALID_INPUT', 'zero terms version',
  );
  await expectDenialWithoutWrites(
    () => attest(organizer.principal, group.groupId, 1.5, true),
    'INVALID_INPUT', 'fractional terms version',
  );
  await expectDenialWithoutWrites(
    () => attest(organizer.principal, group.groupId, group.termsVersion, 'yes' as unknown as boolean),
    'INVALID_INPUT', 'non-boolean availability',
  );
  await expectDenialWithoutWrites(
    () => attest(unverifiedPrincipal('firebase:qa-b12-unverified', 'unverified-subject'), group.groupId, group.termsVersion, true),
    'ACCOUNT_REQUIRED', 'unverified principal',
  );
  await expectDenialWithoutWrites(
    () => attest(anonymousPrincipal('firebase:qa-b12-anon', 'anon-subject'), group.groupId, group.termsVersion, true),
    'ACCOUNT_REQUIRED', 'anonymous principal',
  );
  await expectDenialWithoutWrites(
    () => attest(buyerPrincipal('b12-ghost'), group.groupId, group.termsVersion, true),
    'ACCOUNT_REQUIRED', 'unresolved account',
  );
  await expectDenialWithoutWrites(
    () => attest(other.principal, group.groupId, group.termsVersion, true),
    'GROUP_UNAVAILABLE', 'non-owner organizer',
  );
  await expectDenialWithoutWrites(
    () => attest(organizer.principal, unusedUuid(), 1, true),
    'GROUP_UNAVAILABLE', 'nonexistent group indistinguishable from non-owner',
  );
  await expectDenialWithoutWrites(
    () => attest(organizer.principal, draftOnly.groupId, draftOnly.termsVersion, true),
    'STATUS_CONFLICT', 'DRAFT group',
  );

  const disabled = await resolvedBuyer(pool(), 'b12-disabled-organizer');
  const disabledDraft = await draftGroup(pool(), disabled.principal, { capacityUnits: 5 });
  await setUserDisabled(pool(), disabled.userId, true);
  try {
    await expectDenialWithoutWrites(
      () => attest(disabled.principal, disabledDraft.groupId, disabledDraft.termsVersion, true),
      'ACCOUNT_DISABLED', 'disabled organizer',
    );
  } finally {
    await setUserDisabled(pool(), disabled.userId, false);
  }

  await pool().query('delete from platform_policy where id = 1');
  try {
    await expectDenialWithoutWrites(
      () => attest(organizer.principal, group.groupId, group.termsVersion, true),
      'POLICY_UNAVAILABLE', 'missing platform policy',
    );
  } finally {
    await restorePolicy(pool(), originalPolicy!);
  }

  await updatePolicy(pool(), { organizerMode: 'phone' });
  try {
    await expectDenialWithoutWrites(
      () => attest(organizer.principal, group.groupId, group.termsVersion, true),
      'PHONE_REQUIRED', 'organizer phone mode without trusted phone evidence',
    );
  } finally {
    await updatePolicy(pool(), { organizerMode: 'account' });
  }

  await expectDenialWithoutWrites(
    () => attest(organizer.principal, group.groupId, group.termsVersion + 1, true),
    'TERMS_CHANGED', 'stale terms version',
  );

  await setGroupStatus(pool(), group.groupId, 'READY');
  try {
    await expectDenialWithoutWrites(
      () => attest(organizer.principal, group.groupId, group.termsVersion, true),
      'STATUS_CONFLICT', 'READY group',
    );
  } finally {
    await setGroupStatus(pool(), group.groupId, 'OPEN');
  }

  const cutoffFixture = await ownedOpenPrivateGroup({ capacityUnits: 5 });
  await expireCutoff(pool(), cutoffFixture.group.groupId);
  await expectDenialWithoutWrites(
    () => attest(cutoffFixture.organizer.principal, cutoffFixture.group.groupId, cutoffFixture.group.termsVersion, true),
    'CUTOFF_REACHED', 'attestation after the cutoff',
  );
  assert.equal(
    await supplierRow(pool(), cutoffFixture.group.groupId, cutoffFixture.group.termsVersion),
    null, 'no late positive evidence persisted',
  );
});

test('public attestation false invalidates and true restores B09 and B11 access; a pending public attestation never opens the group', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPublicGroup(pool(), { review: 'current', supplier: 'current' });
  const organizer = { userId: group.organizerId, principal: await principalForUser(pool(), group.organizerId) };
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  const other = await resolvedBuyer(pool(), 'b12-other');

  const first = await commitOk(buyer.principal, commitInput(group, buyer.userId, 2));
  const read = await readVisibleGroup(pool(), { kind: 'public', groupId: group.groupId });
  assert.ok(read.ok && read.group.committedUnits === 2, 'approved public group readable before attestation');

  const flipped = expectAttestationOk(await attest(organizer.principal, group.groupId, group.termsVersion, false), 'public attest false');
  assert.equal(flipped.available, false);
  const deniedRead = await readVisibleGroup(pool(), { kind: 'public', groupId: group.groupId });
  assert.ok(!deniedRead.ok, 'false attestation invalidates public read');
  await expectDenialWithoutWrites(
    () => createDirectCommitment(pool(), other.principal, commitInput(group, other.userId, 1), testKey),
    'GROUP_UNAVAILABLE', 'false attestation invalidates public commit',
  );

  const restored = expectAttestationOk(await attest(organizer.principal, group.groupId, group.termsVersion, true), 'public attest true');
  assert.equal(restored.available, true);
  const restoredRead = await readVisibleGroup(pool(), { kind: 'public', groupId: group.groupId });
  assert.ok(restoredRead.ok && restoredRead.group.committedUnits === 2, 'true attestation restores public read');
  const secondCommit = await commitOk(other.principal, commitInput(group, other.userId, 1));
  assert.equal(secondCommit.remainingUnits, 7, 'commit restored while still eligible before cutoff');

  const pendingOrganizer = await resolvedBuyer(pool(), 'b12-pending-organizer');
  const pendingDraft = await draftGroup(pool(), pendingOrganizer.principal, { visibility: 'public', capacityUnits: 5 });
  const pending = expectPublishOk(
    await publishGroupDraft(pool(), pendingOrganizer.principal, {
      groupId: pendingDraft.groupId, termsVersion: pendingDraft.termsVersion, supplierAvailable: true,
    }),
    'public publication fixture',
  );
  assert.equal(pending.status, 'PENDING_REVIEW');
  expectAttestationOk(
    await attest(pendingOrganizer.principal, pendingDraft.groupId, pendingDraft.termsVersion, false),
    'pending public attestation updated',
  );
  assert.equal(await groupStatus(pool(), pendingDraft.groupId), 'PENDING_REVIEW', 'attestation never opens the group');
  assert.ok(!(await readVisibleGroup(pool(), { kind: 'public', groupId: pendingDraft.groupId })).ok, 'pending public group stays unreadable');
  const reviews = await pool().query('select count(*)::int as n from public_group_reviews where group_id = $1', [pendingDraft.groupId]);
  assert.equal(reviews.rows[0].n, 0, 'attestation must not approve the review');
});

test('closure never fires before the exact persisted cutoff even at full capacity with the supplier confirmed', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const group = await openPrivateGroup(pool(), { capacityUnits: 4 });
  await setMinimumUnits(pool(), group.groupId, 2);
  const organizer = { userId: group.organizerId, principal: await principalForUser(pool(), group.organizerId) };
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  await commitOk(buyer.principal, commitInput(group, buyer.userId, 4));
  await attestOk(organizer, group, true);

  assert.match(await currentCutoffExact(pool(), group.groupId), /\.\d{1,6}/, 'persisted cutoff carries microsecond precision');

  const before = await snapshotCounts(pool());
  expectDenial(await closeGroupAtCutoff(pool(), group.groupId), 'BEFORE_CUTOFF', 'early closure with full capacity, MOQ met and supplier confirmed');
  assert.deepEqual(await snapshotCounts(pool()), before, 'early closure must not write');
  assert.equal(await groupStatus(pool(), group.groupId), 'OPEN');
  assert.equal(await confirmedUnits(pool(), group.groupId, group.termsVersion), 4);
  assert.equal((await supplierRow(pool(), group.groupId, group.termsVersion))?.available, true, 'supplier evidence unchanged by the denial');
});

test('closure after the deadline locks exactly the current confirmed units and settles the waitlist without touching contacts or WITHDRAWN', concurrencyOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group, organizer } = await ownedOpenPrivateGroup({ capacityUnits: 10, minimumUnits: 4 });
  const buyerOne = await resolvedBuyer(pool(), 'b12-buyer-one');
  const buyerTwo = await resolvedBuyer(pool(), 'b12-buyer-two');
  const buyerThree = await resolvedBuyer(pool(), 'b12-buyer-three');
  const buyerFour = await resolvedBuyer(pool(), 'b12-buyer-four');
  const buyerFive = await resolvedBuyer(pool(), 'b12-buyer-five');

  const active = await bumpTermsVersion(pool(), group);
  const liveOne = await commitOk(buyerOne.principal, commitInput(active, buyerOne.userId, 3));
  const liveTwo = await commitOk(buyerTwo.principal, commitInput(active, buyerTwo.userId, 2));
  const contactOneBefore = await contactRow(pool(), liveOne.commitmentId);
  const contactTwoBefore = await contactRow(pool(), liveTwo.commitmentId);
  assert.ok(contactOneBefore && contactTwoBefore);

  const oldConfirmed = await insertCommitmentFixture(pool(), active, buyerThree.userId, { quantity: 1, status: 'CONFIRMED', termsVersion: 1 });
  const unconsented = await insertCommitmentFixture(pool(), active, buyerFour.userId, { quantity: 2, status: 'RECONSENT_REQUIRED' });
  const withdrawn = await insertCommitmentFixture(pool(), active, buyerFive.userId, { quantity: 3, status: 'WITHDRAWN' });
  const withdrawnBefore = await commitmentRow(pool(), withdrawn);
  assert.ok(withdrawnBefore);
  const waiting = await insertWaitlistEntry(pool(), active, buyerThree.userId, { status: 'WAITING', desiredUnits: 2 });
  const offered = await insertWaitlistEntry(pool(), active, buyerFour.userId, {
    status: 'OFFERED', desiredUnits: 2, offeredUnits: 2, offerExpiresAt: 'future',
  });

  await attestOk(organizer, active, true);
  assert.equal(await confirmedUnits(pool(), active.groupId, active.termsVersion), 5, 'holds and old versions never count');
  await expireCutoff(pool(), active.groupId);
  await backdateSupplierBeforeCutoff(pool(), active.groupId);

  const closed = expectCloseOk(await closeGroupAtCutoff(pool(), active.groupId), 'closure after deadline');
  assert.equal(closed.status, 'READY');
  assert.equal(closed.lockedUnits, 5, 'locked units are exactly the current confirmed quantity');
  assert.equal(await groupStatus(pool(), active.groupId), 'READY');

  const statusCounts = await commitmentStatusCounts(pool(), active.groupId);
  assert.equal(statusCounts.LOCKED, 2);
  assert.equal(statusCounts.CANCELLED, 2, 'old-version CONFIRMED and RECONSENT_REQUIRED cancelled');
  assert.equal(statusCounts.WITHDRAWN, 1, 'WITHDRAWN preserved');
  assert.equal((await commitmentRow(pool(), liveOne.commitmentId))?.status, 'LOCKED');
  assert.equal((await commitmentRow(pool(), liveTwo.commitmentId))?.status, 'LOCKED');
  assert.equal((await commitmentRow(pool(), oldConfirmed))?.status, 'CANCELLED', 'old-version CONFIRMED cancelled');
  assert.equal((await commitmentRow(pool(), unconsented))?.status, 'CANCELLED', 'RECONSENT_REQUIRED cancelled');
  assert.deepEqual(await commitmentRow(pool(), withdrawn), withdrawnBefore, 'WITHDRAWN row untouched by closure');
  assert.deepEqual(await contactRow(pool(), liveOne.commitmentId), contactOneBefore, 'locked contact unchanged');
  assert.deepEqual(await contactRow(pool(), liveTwo.commitmentId), contactTwoBefore, 'locked contact unchanged');
  assert.equal(await waitlistStatus(pool(), waiting), 'CANCELLED');
  assert.equal(await waitlistStatus(pool(), offered), 'EXPIRED');

  expectDenial(await closeGroupAtCutoff(pool(), active.groupId), 'STATUS_CONFLICT', 'repeat closure');
  assert.equal(await groupStatus(pool(), active.groupId), 'READY');
});

test('closure failure matrix: holds never satisfy the MOQ, repeat closure conflicts and non-OPEN groups never mutate', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group, organizer } = await ownedOpenPrivateGroup({ capacityUnits: 10, minimumUnits: 6 });
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  const holder = await resolvedBuyer(pool(), 'b12-holder');
  await commitOk(buyer.principal, commitInput(group, buyer.userId, 2));
  await insertWaitlistEntry(pool(), group, holder.userId, {
    status: 'OFFERED', desiredUnits: 8, offeredUnits: 8, offerExpiresAt: 'future',
  });
  await attestOk(organizer, group, true);
  await expireCutoff(pool(), group.groupId);
  await backdateSupplierBeforeCutoff(pool(), group.groupId);

  const failed = expectCloseOk(await closeGroupAtCutoff(pool(), group.groupId), 'closure below the MOQ');
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.failureReason, 'MINIMUM_NOT_REACHED', 'explicit failure reason');
  assert.equal(failed.lockedUnits, 0, 'zero locked units even though holds would suffice');
  assert.equal(await groupStatus(pool(), group.groupId), 'FAILED');
  const statusCounts = await commitmentStatusCounts(pool(), group.groupId);
  assert.equal(statusCounts.CONFIRMED ?? 0, 0, 'no active current commitments remain');
  assert.equal(statusCounts.CANCELLED, 1);

  const countsBefore = await snapshotCounts(pool());
  expectDenial(await closeGroupAtCutoff(pool(), group.groupId), 'STATUS_CONFLICT', 'repeat closure of a FAILED group');
  assert.deepEqual(await snapshotCounts(pool()), countsBefore, 'repeat closure must not mutate');

  expectDenial(await closeGroupAtCutoff(pool(), unusedUuid()), 'GROUP_UNAVAILABLE', 'missing group');
  expectDenial(await closeGroupAtCutoff(pool(), 'not-a-uuid'), 'INVALID_INPUT', 'malformed group id');

  const { group: suspended } = await ownedOpenPrivateGroup({ capacityUnits: 4 });
  const suspendedBuyer = await resolvedBuyer(pool(), 'b12-suspended-buyer');
  const suspendedCommitment = await commitOk(suspendedBuyer.principal, commitInput(suspended, suspendedBuyer.userId, 1));
  await setGroupStatus(pool(), suspended.groupId, 'SUSPENDED');
  const countsSuspended = await snapshotCounts(pool());
  expectDenial(await closeGroupAtCutoff(pool(), suspended.groupId), 'STATUS_CONFLICT', 'closure of a SUSPENDED group');
  assert.deepEqual(await snapshotCounts(pool()), countsSuspended, 'non-OPEN closure must not mutate');
  assert.equal(await groupStatus(pool(), suspended.groupId), 'SUSPENDED');
  assert.equal((await commitmentRow(pool(), suspendedCommitment.commitmentId))?.status, 'CONFIRMED');
});

test('closure supplier evidence matrix: missing, false, stale, wrong organizer, future and after-cutoff evidence all fail', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');

  const missing = await ownedOpenPrivateGroup({ capacityUnits: 4, minimumUnits: 1 });
  await commitOk(buyer.principal, commitInput(missing.group, buyer.userId, 2));
  await expireCutoff(pool(), missing.group.groupId);
  const missingResult = expectCloseOk(await closeGroupAtCutoff(pool(), missing.group.groupId), 'missing supplier evidence');
  assert.equal(missingResult.status, 'FAILED');
  assert.equal(missingResult.failureReason, 'SUPPLIER_NOT_CONFIRMED');

  const negative = await ownedOpenPrivateGroup({ capacityUnits: 4, minimumUnits: 1 });
  await commitOk(buyer.principal, commitInput(negative.group, buyer.userId, 2));
  await attestOk(negative.organizer, negative.group, false);
  await expireCutoff(pool(), negative.group.groupId);
  const negativeResult = expectCloseOk(await closeGroupAtCutoff(pool(), negative.group.groupId), 'negative supplier evidence');
  assert.equal(negativeResult.failureReason, 'SUPPLIER_NOT_CONFIRMED');

  for (const variant of ['wrongOrganizer', 'stale', 'future'] as const) {
    const group = await openPublicGroup(pool(), { review: 'current', supplier: variant });
    await insertCommitmentFixture(pool(), group, buyer.userId, { quantity: 2 });
    await expireCutoff(pool(), group.groupId);
    const result = expectCloseOk(await closeGroupAtCutoff(pool(), group.groupId), `${variant} supplier evidence`);
    assert.equal(result.status, 'FAILED', `${variant} supplier must fail closure`);
    assert.equal(result.failureReason, 'SUPPLIER_NOT_CONFIRMED', `${variant} supplier failure reason`);
    assert.equal(result.lockedUnits, 0);
  }

  const late = await ownedOpenPrivateGroup({ capacityUnits: 4, minimumUnits: 1 });
  await commitOk(buyer.principal, commitInput(late.group, buyer.userId, 2));
  await attestOk(late.organizer, late.group, true);
  await pool().query(
    `update supplier_confirmations s set confirmed_at = t.cutoff_at + interval '1 second'
     from group_terms t where s.group_id = $1 and t.group_id = s.group_id and t.version = s.terms_version`,
    [late.group.groupId],
  );
  await expireCutoff(pool(), late.group.groupId);
  const lateResult = expectCloseOk(await closeGroupAtCutoff(pool(), late.group.groupId), 'after-cutoff supplier evidence');
  assert.equal(lateResult.failureReason, 'SUPPLIER_NOT_CONFIRMED', 'evidence confirmed after the cutoff is invalid');
  assert.equal(await groupStatus(pool(), late.group.groupId), 'FAILED');
  assert.equal((await commitmentStatusCounts(pool(), late.group.groupId)).CONFIRMED ?? 0, 0);
});

test('public closure requires the current approved review; an approved public group closes READY', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');

  const approved = await openPublicGroup(pool(), { review: 'current', supplier: 'current' });
  await commitOk(buyer.principal, commitInput(approved, buyer.userId, 2));
  await expireCutoff(pool(), approved.groupId);
  await backdateSupplierBeforeCutoff(pool(), approved.groupId);
  const approvedResult = expectCloseOk(await closeGroupAtCutoff(pool(), approved.groupId), 'approved public closure');
  assert.equal(approvedResult.status, 'READY');
  assert.equal(approvedResult.lockedUnits, 2);
  assert.equal(await groupStatus(pool(), approved.groupId), 'READY');

  for (const review of ['missing', 'rejected', 'stale'] as const) {
    const group = await openPublicGroup(pool(), { review, supplier: 'current' });
    await insertCommitmentFixture(pool(), group, buyer.userId, { quantity: 2 });
    await expireCutoff(pool(), group.groupId);
    await backdateSupplierBeforeCutoff(pool(), group.groupId);
    const result = expectCloseOk(await closeGroupAtCutoff(pool(), group.groupId), `${review} review closure`);
    assert.equal(result.status, 'FAILED', `${review} review must fail closure`);
    assert.equal(result.failureReason, 'REVIEW_NOT_APPROVED', `${review} review failure reason`);
    assert.equal(result.lockedUnits, 0);
    assert.equal(await groupStatus(pool(), group.groupId), 'FAILED');
    assert.equal((await commitmentStatusCounts(pool(), group.groupId)).CONFIRMED ?? 0, 0);
  }
});

test('competing close calls after the deadline produce exactly one transition', concurrencyOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group, organizer } = await ownedOpenPrivateGroup({ capacityUnits: 6, minimumUnits: 2 });
  const buyerOne = await resolvedBuyer(pool(), 'b12-buyer-one');
  const buyerTwo = await resolvedBuyer(pool(), 'b12-buyer-two');
  await commitOk(buyerOne.principal, commitInput(group, buyerOne.userId, 2));
  await commitOk(buyerTwo.principal, commitInput(group, buyerTwo.userId, 2));
  await attestOk(organizer, group, true);
  await expireCutoff(pool(), group.groupId);
  await backdateSupplierBeforeCutoff(pool(), group.groupId);

  const attempts = await Promise.all(Array.from({ length: 6 }, () => closeGroupAtCutoff(pool(), group.groupId)));
  const successes = attempts.filter((attempt): attempt is Extract<CloseGroupResult, { ok: true }> => attempt.ok && attempt.status === 'READY');
  const conflicts = attempts.filter((attempt) => !attempt.ok && attempt.reason === 'STATUS_CONFLICT');
  assert.equal(successes.length, 1, 'exactly one close transition');
  assert.equal(conflicts.length, 5, 'all competing closes conflict');
  assert.equal(successes[0].lockedUnits, 4);
  assert.equal(await groupStatus(pool(), group.groupId), 'READY');
  const statusCounts = await commitmentStatusCounts(pool(), group.groupId);
  assert.equal(statusCounts.LOCKED, 2, 'commitments locked exactly once');
  assert.equal(statusCounts.CANCELLED ?? 0, 0);
});

test('concurrent repeated withdrawals are idempotent with exactly one capacity release', concurrencyOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group } = await ownedOpenPrivateGroup({ capacityUnits: 10, minimumUnits: 1 });
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  const commitment = await commitOk(buyer.principal, commitInput(group, buyer.userId, 3));

  const attempts = await Promise.all(Array.from({ length: 6 }, () => withdraw(buyer.principal, group.groupId, commitment.commitmentId)));
  for (const [index, attempt] of attempts.entries()) {
    assert.equal(expectWithdrawalOk(attempt, `concurrent withdrawal ${index}`).status, 'WITHDRAWN');
  }
  assert.equal(await confirmedUnits(pool(), group.groupId, group.termsVersion), 0, 'capacity released exactly once');
  const row = await commitmentRow(pool(), commitment.commitmentId);
  assert.equal(row?.status, 'WITHDRAWN');
  const countsAfter = await snapshotCounts(pool());
  assert.equal(expectWithdrawalOk(await withdraw(buyer.principal, group.groupId, commitment.commitmentId), 'late retry').status, 'WITHDRAWN');
  assert.deepEqual(await snapshotCounts(pool()), countsAfter, 'late retry creates no rows');
  assert.deepEqual(await commitmentRow(pool(), commitment.commitmentId), row, 'late retry rewrites nothing');

  const other = await resolvedBuyer(pool(), 'b12-other');
  assert.equal((await commitOk(other.principal, commitInput(group, other.userId, 10))).remainingUnits, 0, 'full capacity usable again');
});

test('a withdrawal waiting across the cutoff is denied, and a withdrawal racing a close leaves one consistent state', concurrencyOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');

  const solo = await ownedOpenPrivateGroup({ capacityUnits: 4, minimumUnits: 1 });
  const soloCommitment = await commitOk(buyer.principal, commitInput(solo.group, buyer.userId, 2));
  const soloCutoff = await setCutoffFromDbClock(pool(), solo.group.groupId, '3 seconds');
  const client = await pool().connect();
  let soloResult: WithdrawalResult | undefined;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [solo.group.groupId]);
    const pending = withdraw(buyer.principal, solo.group.groupId, soloCommitment.commitmentId);
    await waitForBlockedGroupLock(pool());
    await client.query(
      `update group_terms set created_at = clock_timestamp() - interval '2 hours',
         cutoff_at = clock_timestamp() - interval '1 hour'
       where group_id = $1 and version = (select version from current_group_terms where group_id = $1)`,
      [solo.group.groupId],
    );
    await client.query('COMMIT');
    soloResult = await pending;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
    await dbClockPast(pool(), soloCutoff);
  }
  assert.ok(soloResult, 'withdrawal resolved after the lock was released');
  expectDenial(soloResult, 'CUTOFF_REACHED', 'withdrawal waiting across the cutoff must deny');
  assert.equal((await commitmentRow(pool(), soloCommitment.commitmentId))?.status, 'CONFIRMED');

  const race = await ownedOpenPrivateGroup({ capacityUnits: 6, minimumUnits: 2 });
  const raceCommitment = await commitOk(buyer.principal, commitInput(race.group, buyer.userId, 4));
  await attestOk(race.organizer, race.group, true);
  const raceCutoff = await setCutoffFromDbClock(pool(), race.group.groupId, '3 seconds');
  const raceClient = await pool().connect();
  let raceWithdrawal: WithdrawalResult | undefined;
  let raceClosure: CloseGroupResult | undefined;
  try {
    await raceClient.query('BEGIN');
    await raceClient.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [race.group.groupId]);
    const pendingWithdraw = withdraw(buyer.principal, race.group.groupId, raceCommitment.commitmentId);
    const pendingClose = closeGroupAtCutoff(pool(), race.group.groupId);
    await waitForBlockedGroupLock(pool());
    await raceClient.query(
      `update group_terms set created_at = clock_timestamp() - interval '2 hours',
         cutoff_at = clock_timestamp() - interval '1 hour'
       where group_id = $1 and version = (select version from current_group_terms where group_id = $1)`,
      [race.group.groupId],
    );
    await raceClient.query(
      `update supplier_confirmations s set confirmed_at = clock_timestamp() - interval '2 hours'
       from group_terms t
       where s.group_id = $1 and t.group_id = s.group_id and t.version = s.terms_version`,
      [race.group.groupId],
    );
    await raceClient.query('COMMIT');
    [raceWithdrawal, raceClosure] = await Promise.all([pendingWithdraw, pendingClose]);
  } finally {
    await raceClient.query('ROLLBACK').catch(() => undefined);
    raceClient.release();
    await dbClockPast(pool(), raceCutoff);
  }
  assert.ok(raceWithdrawal, 'racing withdrawal resolved');
  assert.ok(!raceWithdrawal.ok, 'racing withdrawal across the cutoff must be denied');
  assert.ok(['CUTOFF_REACHED', 'STATUS_CONFLICT'].includes(raceWithdrawal.reason ?? ''), 'denied at the cutoff or by the closed state');
  assert.ok(raceClosure, 'racing close resolved');
  assert.ok(raceClosure.ok, 'racing close proceeds');
  assert.equal(raceClosure.status, 'READY');
  assert.equal(raceClosure.lockedUnits, 4);
  assert.equal(await groupStatus(pool(), race.group.groupId), 'READY');
  const raceCounts = await commitmentStatusCounts(pool(), race.group.groupId);
  assert.equal(raceCounts.LOCKED, 1, 'commitment ends LOCKED in the single consistent outcome');
  assert.equal(raceCounts.WITHDRAWN ?? 0, 0, 'no withdrawal happened across the cutoff');
});

test('a commit racing a closure before the cutoff counts correctly and late commits are rejected', concurrencyOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group } = await ownedOpenPrivateGroup({ capacityUnits: 6, minimumUnits: 1 });
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');
  const lateBuyer = await resolvedBuyer(pool(), 'b12-late-buyer');

  const client = await pool().connect();
  let raceCommit: DirectCommitmentResult | undefined;
  let raceClose: CloseGroupResult | undefined;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [group.groupId]);
    const pendingCommit = createDirectCommitment(pool(), buyer.principal, commitInput(group, buyer.userId, 2), testKey);
    const pendingClose = closeGroupAtCutoff(pool(), group.groupId);
    await waitForBlockedGroupLock(pool());
    await client.query('COMMIT');
    [raceCommit, raceClose] = await Promise.all([pendingCommit, pendingClose]);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
  assert.ok(raceCommit, 'racing commit resolved');
  assert.ok(raceCommit.ok, 'pre-cutoff commit accepted');
  assert.equal(raceCommit.remainingUnits, 4);
  assert.ok(raceClose, 'racing close resolved');
  expectDenial(raceClose, 'BEFORE_CUTOFF', 'closure before the cutoff denied');
  assert.equal(await groupStatus(pool(), group.groupId), 'OPEN');
  assert.equal(await confirmedUnits(pool(), group.groupId, group.termsVersion), 2, 'accepted pre-cutoff commit counted');

  const cutoff = await setCutoffFromDbClock(pool(), group.groupId, '2 seconds');
  await dbClockPast(pool(), cutoff);
  await expectDenialWithoutWrites(
    () => createDirectCommitment(pool(), lateBuyer.principal, commitInput(group, lateBuyer.userId, 1), testKey),
    'CUTOFF_REACHED', 'late commit after the deadline',
  );
  assert.equal(await confirmedUnits(pool(), group.groupId, group.termsVersion), 2);
});

test('an injected failure during closure rolls the whole transaction back and a clean retry succeeds', concurrencyOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { group, organizer } = await ownedOpenPrivateGroup({ capacityUnits: 6, minimumUnits: 2 });
  const buyerOne = await resolvedBuyer(pool(), 'b12-buyer-one');
  const buyerTwo = await resolvedBuyer(pool(), 'b12-buyer-two');
  const liveOne = await commitOk(buyerOne.principal, commitInput(group, buyerOne.userId, 2));
  const liveTwo = await commitOk(buyerTwo.principal, commitInput(group, buyerTwo.userId, 2));
  const waiting = await insertWaitlistEntry(pool(), group, buyerOne.userId, { status: 'WAITING', desiredUnits: 1 });
  await attestOk(organizer, group, true);
  await expireCutoff(pool(), group.groupId);
  await backdateSupplierBeforeCutoff(pool(), group.groupId);

  const liveOneBefore = await commitmentRow(pool(), liveOne.commitmentId);
  const countsBefore = await snapshotCounts(pool());
  assert.ok(liveOneBefore);

  await lifecycleMutationFails(pool(), 'commitmentUpdate', group.groupId);
  let failed: CloseGroupResult;
  try {
    failed = await closeGroupAtCutoff(pool(), group.groupId);
  } finally {
    await clearLifecycleFailureTriggers(pool(), group.groupId);
  }
  expectDenial(failed, 'DB_UNAVAILABLE', 'injected commitment update failure');
  assert.deepEqual(Object.keys(failed).sort(), ['ok', 'reason'], 'closure failure stays generic, no leaked details');
  assert.deepEqual(await snapshotCounts(pool()), countsBefore, 'closure rollback restores every count');
  assert.equal(await groupStatus(pool(), group.groupId), 'OPEN');
  assert.equal(await confirmedUnits(pool(), group.groupId, group.termsVersion), 4);
  assert.deepEqual(await commitmentRow(pool(), liveOne.commitmentId), liveOneBefore, 'no partial row mutation');

  await lifecycleMutationFails(pool(), 'waitlistUpdate', group.groupId);
  let failedWaitlist: CloseGroupResult;
  try {
    failedWaitlist = await closeGroupAtCutoff(pool(), group.groupId);
  } finally {
    await clearLifecycleFailureTriggers(pool(), group.groupId);
  }
  expectDenial(failedWaitlist, 'DB_UNAVAILABLE', 'injected waitlist update failure');
  assert.deepEqual(await snapshotCounts(pool()), countsBefore, 'waitlist failure rollback restores every count');
  assert.equal(await groupStatus(pool(), group.groupId), 'OPEN');
  assert.equal(await confirmedUnits(pool(), group.groupId, group.termsVersion), 4);

  const retried = expectCloseOk(await closeGroupAtCutoff(pool(), group.groupId), 'clean retry after rollback');
  assert.equal(retried.status, 'READY');
  assert.equal(retried.lockedUnits, 4);
  assert.equal(await groupStatus(pool(), group.groupId), 'READY');
  assert.equal((await commitmentStatusCounts(pool(), group.groupId)).LOCKED, 2);
  assert.equal(await waitlistStatus(pool(), waiting), 'CANCELLED', 'waitlist settled by the successful retry');
});

test('injected failures during withdrawal and attestation roll back completely and stay generic', concurrencyOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyer = await resolvedBuyer(pool(), 'b12-buyer');

  const { group } = await ownedOpenPrivateGroup({ capacityUnits: 4, minimumUnits: 1 });
  const commitment = await commitOk(buyer.principal, commitInput(group, buyer.userId, 2));
  const rowBefore = await commitmentRow(pool(), commitment.commitmentId);
  const contactBefore = await contactRow(pool(), commitment.commitmentId);
  const countsBefore = await snapshotCounts(pool());
  assert.ok(rowBefore && contactBefore);

  await lifecycleMutationFails(pool(), 'commitmentUpdate', group.groupId);
  let failedWithdrawal: WithdrawalResult;
  try {
    failedWithdrawal = await withdraw(buyer.principal, group.groupId, commitment.commitmentId);
  } finally {
    await clearLifecycleFailureTriggers(pool(), group.groupId);
  }
  expectDenial(failedWithdrawal, 'DB_UNAVAILABLE', 'injected withdrawal failure');
  assert.deepEqual(Object.keys(failedWithdrawal).sort(), ['ok', 'reason'], 'withdrawal failure stays generic, no leaked details');
  assert.deepEqual(await snapshotCounts(pool()), countsBefore, 'withdrawal rollback restores every count');
  assert.deepEqual(await commitmentRow(pool(), commitment.commitmentId), rowBefore, 'no partial row mutation');
  assert.deepEqual(await contactRow(pool(), commitment.commitmentId), contactBefore, 'contact untouched by the rollback');
  const retriedWithdrawal = expectWithdrawalOk(
    await withdraw(buyer.principal, group.groupId, commitment.commitmentId),
    'withdrawal retry after cleanup',
  );
  assert.equal(retriedWithdrawal.status, 'WITHDRAWN');

  const attestFixture = await ownedOpenPrivateGroup({ capacityUnits: 4, minimumUnits: 1 });
  const attestCounts = await snapshotCounts(pool());
  await lifecycleMutationFails(pool(), 'supplierWrite', attestFixture.group.groupId);
  let failedAttest: AttestationResult;
  try {
    failedAttest = await attest(attestFixture.organizer.principal, attestFixture.group.groupId, attestFixture.group.termsVersion, true);
  } finally {
    await clearLifecycleFailureTriggers(pool(), attestFixture.group.groupId);
  }
  expectDenial(failedAttest, 'DB_UNAVAILABLE', 'injected attestation failure');
  assert.deepEqual(Object.keys(failedAttest).sort(), ['ok', 'reason'], 'attestation failure stays generic, no leaked details');
  assert.deepEqual(await snapshotCounts(pool()), attestCounts, 'attestation rollback restores every count');
  assert.equal(await supplierRow(pool(), attestFixture.group.groupId, attestFixture.group.termsVersion), null, 'no partial attestation row');
  const retriedAttest = expectAttestationOk(
    await attest(attestFixture.organizer.principal, attestFixture.group.groupId, attestFixture.group.termsVersion, true),
    'attestation retry after cleanup',
  );
  assert.equal(retriedAttest.available, true);
});
