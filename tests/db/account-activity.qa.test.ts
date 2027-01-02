import { randomBytes, randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { listMyCommitments, listMyOrganizedGroups } from '../../src/server/account/read-my-activity.ts';
import type { AccountPageCursor, AccountPageRequest } from '../../src/server/account/read-my-activity.ts';
import { createDirectCommitment } from '../../src/server/commitments/create-direct.ts';
import { withdrawCommitment, attestSupplierAvailability, closeGroupAtCutoff } from '../../src/server/groups/lifecycle.ts';
import { publishGroupDraft, rotatePrivateGroupLink } from '../../src/server/groups/publish-draft.ts';
import type { ContactKey } from '../../src/server/commitments/contacts.ts';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import { anonymousPrincipal, unverifiedPrincipal, uniqueProvider, uniqueSubject } from './account-draft-qa-support.ts';
import {
  b09EndpointProblem, buyerPrincipal, bumpTermsVersion, capturePolicy, ensureBaselinePolicy, openPrivateGroup,
  openPublicGroup, resolvedBuyer, restorePolicy, snapshotCounts, updatePolicy, type GroupFixture, type PolicySnapshot,
} from './direct-commitment-qa-support.ts';
import {
  dbClockPast, draftGroup, groupStatus, setCutoffFromDbClock, waitForBlockedGroupLock,
} from './group-publication-qa-support.ts';
import { commitmentRow, insertCommitmentFixture, setUserDisabled, supplierRow } from './group-lifecycle-qa-support.ts';
import {
  COMMITMENT_DTO_KEYS, ORGANIZER_DTO_KEYS, assertNoLeak, assertSortedPage, expectDenied, expectPageOk,
  fixtureGroup, microTimestamp, refusingPool, revokeActiveLink, removeCurrentTermsPointer,
  setCommitmentTimestamps, setCommittedProductName, setGroupCreatedAt, walkPages,
} from './account-activity-qa-support.ts';

const drizzleDir = new URL('../../drizzle', import.meta.url).pathname;
const caseOptions = { timeout: 60_000 };
const concurrencyOptions = { timeout: 120_000 };
const testKey: ContactKey = { key: randomBytes(32), version: 13 };
const buyerContact = { name: 'qa b13 buyer', phone: '+201000000001' } as const;

type CommitResult = Awaited<ReturnType<typeof createDirectCommitment>>;

let servicePool: pg.Pool | undefined;
let skipReason = '';
let preExistingPolicy: PolicySnapshot | null | undefined;

function pool(): pg.Pool {
  if (!servicePool) throw new Error('service pool unavailable');
  return servicePool;
}

function expectOk<T extends { ok: boolean }>(result: T, label: string): Extract<T, { ok: true }> {
  if (!result.ok) assert.fail(`${label}: expected success, got ${JSON.stringify(result)}`);
  return result as Extract<T, { ok: true }>;
}

function commitInput(group: GroupFixture, quantity: number): Parameters<typeof createDirectCommitment>[2] {
  return {
    groupId: group.groupId,
    termsVersion: group.termsVersion,
    quantity,
    receiptMethod: 'pickup',
    expectedTotalPiastres: group.unitPricePiastres * quantity + group.pickupFeePiastres,
    privateLinkToken: group.token,
    contact: buyerContact,
  };
}

async function commitOk(principal: VerifiedPrincipal, group: GroupFixture, quantity: number) {
  const result = await createDirectCommitment(pool(), principal, commitInput(group, quantity), testKey);
  return expectOk(result, 'actual B09 commitment fixture');
}

const commitments = (principal: VerifiedPrincipal, request: AccountPageRequest = {}) =>
  listMyCommitments(pool(), principal, request);
const organized = (principal: VerifiedPrincipal, request: AccountPageRequest = {}) =>
  listMyOrganizedGroups(pool(), principal, request);

function denialReason(result: { ok: boolean; reason?: string }): string {
  assert.equal(result.ok, false, 'expected a denial');
  return (result as { reason: string }).reason;
}

const exactStamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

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

test('B13: a verified buyer sees only their own commitments across users, groups, states and dual roles', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyerA = await resolvedBuyer(pool(), 'b13-iso-a');
  const buyerB = await resolvedBuyer(pool(), 'b13-iso-b');
  const privateA = await openPrivateGroup(pool(), { capacityUnits: 10 });
  const privateC = await openPrivateGroup(pool(), { capacityUnits: 10 });
  const publicB = await openPublicGroup(pool(), { capacityUnits: 10 });
  const dualGroup = await fixtureGroup(pool(), buyerA.userId, { capacityUnits: 10 });

  const aPrivate = await commitOk(buyerA.principal, privateA, 2);
  const aWithdrawn = await insertCommitmentFixture(pool(), privateC, buyerA.userId, { quantity: 1, status: 'WITHDRAWN' });
  const bInA = await commitOk(buyerB.principal, privateA, 3);
  const bLocked = await insertCommitmentFixture(pool(), publicB, buyerB.userId, { quantity: 1, status: 'LOCKED' });
  const bInDual = await insertCommitmentFixture(pool(), dualGroup, buyerB.userId, { quantity: 2 });
  const bystander = await resolvedBuyer(pool(), 'b13-iso-none');

  const before = await snapshotCounts(pool());
  const pageA = expectPageOk(await commitments(buyerA.principal, { limit: 50 }), 'buyer A page');
  assert.deepEqual(
    pageA.items.map((item) => item.commitmentId).sort(),
    [aPrivate.commitmentId, aWithdrawn].sort(),
    'buyer A must see exactly their own commitments, withdrawn included and nothing else',
  );
  for (const item of pageA.items) {
    assert.ok([privateA.groupId, privateC.groupId].includes(String(item.groupId)), 'buyer A rows stay inside their own groups');
    assert.equal(item.status, item.commitmentId === aPrivate.commitmentId ? 'CONFIRMED' : 'WITHDRAWN');
  }

  const pageB = expectPageOk(await commitments(buyerB.principal, { limit: 50 }), 'buyer B page');
  assert.deepEqual(
    pageB.items.map((item) => item.commitmentId).sort(),
    [bInA.commitmentId, bLocked, bInDual].sort(),
    'buyer B must see exactly their own commitments',
  );

  // Isolation must hold regardless of the pagination cursor carried in the request.
  const firstOfA = expectPageOk(await commitments(buyerA.principal, { limit: 1 }), 'buyer A first page');
  assert.equal(firstOfA.items.length, 1);
  assert.ok(firstOfA.nextCursor, 'sentinel cursor expected while rows remain');
  const restOfA = expectPageOk(await commitments(buyerA.principal, { limit: 50, cursor: firstOfA.nextCursor! }), 'buyer A rest');
  assert.deepEqual(
    [...firstOfA.items, ...restOfA.items].map((item) => item.commitmentId).sort(),
    [aPrivate.commitmentId, aWithdrawn].sort(),
    'cursor continuation must not change ownership isolation',
  );

  const emptyCommitments = expectPageOk(await commitments(bystander.principal, {}), 'unrelated commitments');
  const emptyOrganized = expectPageOk(await organized(bystander.principal, {}), 'unrelated organized');
  assert.deepEqual(emptyCommitments.items, []);
  assert.equal(emptyCommitments.nextCursor, null);
  assert.deepEqual(emptyOrganized.items, []);
  assert.equal(emptyOrganized.nextCursor, null);

  assert.deepEqual(await snapshotCounts(pool()), before, 'account reads must not write');
  await assertNoLeak([pageA, pageB, firstOfA, restOfA],
    [buyerA.userId, buyerB.userId, privateA.token, privateA.tokenDigest, buyerContact.phone], 'isolation pages');
});

test('B13: an organizer sees only their own groups across visibilities and dual roles', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const organizerA = await resolvedBuyer(pool(), 'b13-org-a');
  const organizerB = await resolvedBuyer(pool(), 'b13-org-b');
  const ownPrivate = await fixtureGroup(pool(), organizerA.userId);
  const ownPublic = await fixtureGroup(pool(), organizerA.userId, { visibility: 'public' });
  const foreign = await fixtureGroup(pool(), organizerB.userId);
  await insertCommitmentFixture(pool(), foreign, organizerA.userId, { quantity: 1 });

  const before = await snapshotCounts(pool());
  const pageA = expectPageOk(await organized(organizerA.principal, { limit: 50 }), 'organizer A page');
  assert.deepEqual(pageA.items.map((item) => item.groupId).sort(), [ownPrivate.groupId, ownPublic.groupId].sort());
  const byId = new Map(pageA.items.map((item) => [item.groupId, item]));
  assert.equal(byId.get(ownPrivate.groupId)?.visibility, 'private');
  assert.equal(byId.get(ownPrivate.groupId)?.privateLinkActive, true);
  assert.equal(byId.get(ownPublic.groupId)?.visibility, 'public');
  assert.equal(byId.get(ownPublic.groupId)?.privateLinkActive, false, 'public groups never claim an active private link');

  const pageB = expectPageOk(await organized(organizerB.principal, { limit: 50 }), 'organizer B page');
  assert.deepEqual(pageB.items.map((item) => item.groupId), [foreign.groupId]);
  assert.deepEqual(await snapshotCounts(pool()), before, 'organized reads must not write');
});

test('B13: unresolved, unverified, anonymous and disabled accounts are denied even with existing records, creating nothing', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const account = await resolvedBuyer(pool(), 'b13-denied');
  const group = await fixtureGroup(pool(), account.userId);
  const ownCommitment = await insertCommitmentFixture(pool(), group, account.userId, { quantity: 1 });

  const before = await snapshotCounts(pool());
  const ghost = buyerPrincipal('b13-denied-ghost');
  assert.equal(denialReason(await commitments(ghost, {})), 'ACCOUNT_REQUIRED', 'unresolved commitments');
  assert.equal(denialReason(await organized(ghost, {})), 'ACCOUNT_REQUIRED', 'unresolved organized');
  const unverified = unverifiedPrincipal(uniqueProvider(), uniqueSubject('b13-unverified'));
  assert.equal(denialReason(await commitments(unverified, {})), 'ACCOUNT_REQUIRED', 'unverified commitments');
  const anon = anonymousPrincipal(uniqueProvider(), uniqueSubject('b13-anon'));
  assert.equal(denialReason(await commitments(anon, {})), 'ACCOUNT_REQUIRED', 'anonymous commitments');
  assert.equal(denialReason(await organized(anon, {})), 'ACCOUNT_REQUIRED', 'anonymous organized');
  const foreignProvider: VerifiedPrincipal = { provider: 'google', subject: uniqueSubject('b13-foreign'), evidence: { kind: 'account', verifiedEmail: true, verifiedPhone: false } };
  assert.equal(denialReason(await commitments(foreignProvider, {})), 'ACCOUNT_REQUIRED', 'non-firebase provider');

  try {
    await setUserDisabled(pool(), account.userId, true);
    assert.equal(denialReason(await commitments(account.principal, {})), 'ACCOUNT_DISABLED', 'disabled commitments');
    assert.equal(denialReason(await organized(account.principal, {})), 'ACCOUNT_DISABLED', 'disabled organized');
  } finally {
    await setUserDisabled(pool(), account.userId, false);
  }
  const restored = expectPageOk(await commitments(account.principal, { limit: 50 }), 're-enabled commitments');
  assert.deepEqual(restored.items.map((item) => item.commitmentId), [ownCommitment]);

  const after = await snapshotCounts(pool());
  assert.equal(after.users, before.users, 'denied reads must never create an account');
  assert.deepEqual(after, before, 'denied reads must not write anything');
});

test('B13: an empty legitimate account reads exactly [] with a null cursor; policy state never gates history', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const empty = await resolvedBuyer(pool(), 'b13-empty');
  const emptyCommitments = expectPageOk(await commitments(empty.principal, {}), 'empty commitments');
  const emptyOrganized = expectPageOk(await organized(empty.principal, {}), 'empty organized');
  assert.deepEqual(emptyCommitments.items, []);
  assert.equal(emptyCommitments.nextCursor, null);
  assert.deepEqual(emptyOrganized.items, []);
  assert.equal(emptyOrganized.nextCursor, null);

  const buyer = await resolvedBuyer(pool(), 'b13-policy-buyer');
  const group = await openPrivateGroup(pool(), { capacityUnits: 5 });
  await commitOk(buyer.principal, group, 1);
  const baseline = await snapshotCounts(pool());
  const policySnapshot = await capturePolicy(pool());
  if (!policySnapshot) throw new Error('policy snapshot unavailable before deletion');
  try {
    await updatePolicy(pool(), { privateIntake: false, publicIntake: false });
    const paused = expectPageOk(await commitments(buyer.principal, {}), 'paused intake history');
    assert.equal(paused.items.length, 1, 'intake pause must not gate reading existing history');

    await pool().query('delete from platform_policy where id = 1');
    const withoutPolicy = expectPageOk(await commitments(buyer.principal, {}), 'missing policy history');
    assert.equal(withoutPolicy.items.length, 1, 'missing policy must not gate reading existing history');
    const organizedWithoutPolicy = expectPageOk(await organized(buyer.principal, {}), 'missing policy organized');
    assert.deepEqual(organizedWithoutPolicy.items, []);
  } finally {
    await restorePolicy(pool(), policySnapshot);
  }
  assert.deepEqual(await snapshotCounts(pool()), baseline, 'history reads must not write under any policy state');
});

test('B13: buyer history spans the full lifecycle, keeping WITHDRAWN and LOCKED with exact committed terms', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const owner = await resolvedBuyer(pool(), 'b13-life-owner');
  const buyer = await resolvedBuyer(pool(), 'b13-life-buyer');
  const group = await fixtureGroup(pool(), owner.userId, { capacityUnits: 10 });
  const attest = expectOk(await attestSupplierAvailability(pool(), owner.principal, { groupId: group.groupId, termsVersion: group.termsVersion, available: true }), 'attest');
  assert.equal(attest.available, true);

  const first = await commitOk(buyer.principal, group, 2);
  const withdrawn = expectOk(await withdrawCommitment(pool(), buyer.principal, { groupId: group.groupId, commitmentId: first.commitmentId }), 'withdrawal');
  assert.equal(withdrawn.status, 'WITHDRAWN');
  const second = await commitOk(buyer.principal, group, 1);

  const cutoff = await setCutoffFromDbClock(pool(), group.groupId, '1 second');
  await dbClockPast(pool(), cutoff);
  const closed = expectOk(await closeGroupAtCutoff(pool(), group.groupId), 'close');
  assert.equal(closed.status, 'READY');
  assert.equal(closed.lockedUnits, 1);

  const page = expectPageOk(await commitments(buyer.principal, {}), 'buyer history');
  assert.equal(page.items.length, 2, 'exactly the withdrawn and locked commitments');
  assert.equal(page.nextCursor, null);
  const [locked, historical] = page.items;
  assert.equal(locked.commitmentId, second.commitmentId);
  assert.equal(locked.status, 'LOCKED');
  assert.equal(locked.groupStatus, 'READY');
  assert.equal(locked.quantity, 1);
  assert.equal(locked.termsVersion, group.termsVersion);
  assert.equal(locked.totalPiastres, second.quote.totalPiastres);
  assert.equal(locked.unitPricePiastres, group.unitPricePiastres);
  assert.equal(locked.receiptFeePiastres, group.pickupFeePiastres);
  assert.equal(locked.receiptMethod, 'pickup');
  assert.equal(locked.visibility, 'private');
  assert.equal(historical.commitmentId, first.commitmentId);
  assert.equal(historical.status, 'WITHDRAWN');
  assert.equal(historical.groupStatus, 'READY');
  assert.equal(historical.quantity, 2);
  assert.equal(historical.totalPiastres, first.quote.totalPiastres, 'withdrawn quote stays pinned');
  assert.equal(locked.cutoffAt, historical.cutoffAt, 'both rows quote the committed terms cutoff');
  for (const item of [locked, historical]) {
    assert.match(String(item.confirmedAt), exactStamp, 'exact six-digit UTC confirmed timestamp');
    assert.match(String(item.updatedAt), exactStamp, 'exact six-digit UTC updated timestamp');
    assert.match(String(item.cutoffAt), exactStamp, 'exact six-digit UTC cutoff');
    assert.ok(Date.parse(String(item.updatedAt)) >= Date.parse(String(item.confirmedAt)));
  }
  assert.equal((await commitmentRow(pool(), first.commitmentId))?.status, 'WITHDRAWN', 'database row keeps the withdrawal');
  await assertNoLeak(page, [owner.userId, group.token, group.tokenDigest, buyerContact.phone], 'buyer history');
});

test('B13: organizer history spans DRAFT, PENDING_REVIEW, OPEN, READY and FAILED through actual transitions', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const organizer = await resolvedBuyer(pool(), 'b13-hist-org');
  const buyer = await resolvedBuyer(pool(), 'b13-hist-buyer');

  const draft = await draftGroup(pool(), organizer.principal, { productName: 'qa b13 draft product' });
  const publicDraft = await draftGroup(pool(), organizer.principal, { visibility: 'public' });
  const submitted = await publishGroupDraft(pool(), organizer.principal, {
    groupId: publicDraft.groupId, termsVersion: publicDraft.termsVersion, supplierAvailable: true,
  });
  if (!submitted.ok) assert.fail(`public submission should succeed, got ${submitted.reason}`);
  assert.equal(submitted.status, 'PENDING_REVIEW');
  const openGroup = await fixtureGroup(pool(), organizer.userId, { productName: 'qa b13 open product' });

  const readyGroup = await fixtureGroup(pool(), organizer.userId, { productName: 'qa b13 ready product', capacityUnits: 5 });
  expectOk(await attestSupplierAvailability(pool(), organizer.principal, { groupId: readyGroup.groupId, termsVersion: 1, available: true }), 'ready attest');
  await commitOk(buyer.principal, readyGroup, 1);
  const readyCutoff = await setCutoffFromDbClock(pool(), readyGroup.groupId, '1 second');
  await dbClockPast(pool(), readyCutoff);
  assert.equal(expectOk(await closeGroupAtCutoff(pool(), readyGroup.groupId), 'ready close').status, 'READY');

  const failedGroup = await fixtureGroup(pool(), organizer.userId, { productName: 'qa b13 failed product' });
  const failedCutoff = await setCutoffFromDbClock(pool(), failedGroup.groupId, '1 second');
  await dbClockPast(pool(), failedCutoff);
  const failed = expectOk(await closeGroupAtCutoff(pool(), failedGroup.groupId), 'failed close');
  assert.equal(failed.status, 'FAILED');

  const page = expectPageOk(await organized(organizer.principal, { limit: 50 }), 'organizer history');
  assert.equal(page.items.length, 5, 'all five owned groups in every live state');
  assert.equal(page.nextCursor, null);
  const statusByGroup = new Map(page.items.map((item) => [item.groupId, item.status]));
  assert.deepEqual(
    [...statusByGroup.values()].sort(),
    ['DRAFT', 'FAILED', 'OPEN', 'PENDING_REVIEW', 'READY'].sort(),
    'actual lifecycle transitions, no labelled fixtures needed',
  );
  assert.equal(statusByGroup.get(draft.groupId), 'DRAFT');
  assert.equal(statusByGroup.get(publicDraft.groupId), 'PENDING_REVIEW');
  assert.equal(statusByGroup.get(openGroup.groupId), 'OPEN');
  assert.equal(statusByGroup.get(readyGroup.groupId), 'READY');
  assert.equal(statusByGroup.get(failedGroup.groupId), 'FAILED');
  for (const item of page.items) {
    assert.equal(item.termsVersion, 1);
    assert.equal(item.visibility, item.groupId === publicDraft.groupId ? 'public' : 'private');
  }
  await assertNoLeak(page, [buyer.userId, readyGroup.token, buyerContact.phone], 'organizer history');
});

test('B13: committed terms stay pinned after a synthetic terms bump while the organizer reads current terms', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const owner = await resolvedBuyer(pool(), 'b13-pin-org');
  const buyer = await resolvedBuyer(pool(), 'b13-pin-buyer');
  const buyerTwo = await resolvedBuyer(pool(), 'b13-pin-buyer-two');
  const group = await fixtureGroup(pool(), owner.userId, {
    productName: 'qa b13 committed product', capacityUnits: 10, minimumUnits: 1,
  });
  const first = await commitOk(buyer.principal, group, 2);

  const beforeOrganizer = expectPageOk(await organized(owner.principal, { limit: 50 }), 'organizer before bump');
  const beforeItem = beforeOrganizer.items.find((item) => item.groupId === group.groupId);
  if (!beforeItem) assert.fail('owned group missing before the bump');
  assert.equal(beforeItem.termsVersion, 1);
  assert.equal(beforeItem.committedUnits, 2);
  assert.equal(beforeItem.lockedUnits, 0);
  const beforeBuyer = expectPageOk(await commitments(buyer.principal, { limit: 50 }), 'buyer before bump');
  const beforeRow = beforeBuyer.items.find((item) => item.commitmentId === first.commitmentId);
  if (!beforeRow) assert.fail('committed row missing before the bump');

  const bumped = await bumpTermsVersion(pool(), group);
  await setCommittedProductName(pool(), group.groupId, 2, 'qa b13 current product');
  const second = await commitOk(buyerTwo.principal, bumped, 3);
  expectOk(await attestSupplierAvailability(pool(), owner.principal, {
    groupId: group.groupId, termsVersion: bumped.termsVersion, available: true,
  }), 'attest on current terms');

  const afterBuyer = expectPageOk(await commitments(buyer.principal, { limit: 50 }), 'buyer after bump');
  const pinned = afterBuyer.items.find((item) => item.commitmentId === first.commitmentId);
  if (!pinned) assert.fail('historical row must survive the terms bump');
  assert.equal(pinned.termsVersion, 1, 'historical row keeps the committed version');
  assert.equal(pinned.productName, 'qa b13 committed product', 'historical quote product stays pinned');
  assert.equal(pinned.cutoffAt, beforeRow.cutoffAt, 'historical quote cutoff stays pinned');
  assert.equal(pinned.unitPricePiastres, group.unitPricePiastres, 'no repricing of the committed unit price');
  assert.equal(pinned.totalPiastres, first.quote.totalPiastres);
  assert.equal(pinned.status, 'CONFIRMED');

  const afterOrganizer = expectPageOk(await organized(owner.principal, { limit: 50 }), 'organizer after bump');
  const currentItem = afterOrganizer.items.find((item) => item.groupId === group.groupId);
  if (!currentItem) assert.fail('owned group missing after the bump');
  assert.equal(currentItem.termsVersion, 2, 'organizer list uses the current terms pointer');
  assert.equal(currentItem.productName, 'qa b13 current product');
  assert.equal(currentItem.minimumUnits, 1);
  assert.equal(currentItem.committedUnits, 3, 'only the current-version commitment counts as confirmed');
  assert.equal(currentItem.lockedUnits, 0);

  const cutoff = await setCutoffFromDbClock(pool(), group.groupId, '1 second');
  await dbClockPast(pool(), cutoff);
  const closed = expectOk(await closeGroupAtCutoff(pool(), group.groupId), 'close after bump');
  assert.equal(closed.status, 'READY');
  assert.equal(closed.lockedUnits, 3);

  const finalOrganizer = expectPageOk(await organized(owner.principal, { limit: 50 }), 'organizer after close');
  const finalItem = finalOrganizer.items.find((item) => item.groupId === group.groupId);
  if (!finalItem) assert.fail('owned group missing after close');
  assert.equal(finalItem.committedUnits, 0, 'confirmed sum drops to zero at closing');
  assert.equal(finalItem.lockedUnits, 3, 'locked sum becomes three');
  assert.equal(finalItem.termsVersion, 2);

  const finalBuyer = expectPageOk(await commitments(buyer.principal, { limit: 50 }), 'buyer after close');
  const finalBuyerTwo = expectPageOk(await commitments(buyerTwo.principal, { limit: 50 }), 'buyer two after close');
  const finalPinned = finalBuyer.items.find((item) => item.commitmentId === first.commitmentId);
  const locked = finalBuyerTwo.items.find((item) => item.commitmentId === second.commitmentId);
  if (!finalPinned || !locked) assert.fail('both historical rows must survive closing');
  assert.equal(finalPinned.status, 'CANCELLED', 'closing cancels the old-version commitment without repricing it');
  assert.equal(finalPinned.termsVersion, 1);
  assert.equal(finalPinned.productName, 'qa b13 committed product');
  assert.equal(finalPinned.cutoffAt, beforeRow.cutoffAt);
  assert.equal(finalPinned.totalPiastres, first.quote.totalPiastres);
  assert.equal(locked.status, 'LOCKED');
  assert.equal(locked.termsVersion, 2);
  assert.equal(locked.totalPiastres, second.quote.totalPiastres);
});

test('B13: the commitment DTO exposes exactly the allowlisted keys with no identity, contact or key material', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const organizer = await resolvedBuyer(pool(), 'b13-dto-org');
  const buyer = await resolvedBuyer(pool(), 'b13-dto-buyer');
  const other = await resolvedBuyer(pool(), 'b13-dto-other');
  const group = await fixtureGroup(pool(), organizer.userId, { capacityUnits: 10 });
  const own = await commitOk(buyer.principal, group, 2);
  const foreign = await insertCommitmentFixture(pool(), group, other.userId, { quantity: 1 });
  const contactRow = await pool().query<{ encrypted_payload: string }>(
    'select encrypted_payload from commitment_contacts where commitment_id = $1', [own.commitmentId]);
  assert.equal(contactRow.rowCount, 1, 'contact fixture unavailable');

  const page = expectPageOk(await commitments(buyer.principal, { limit: 50 }), 'dto page');
  assert.deepEqual(page.items.map((item) => item.commitmentId), [own.commitmentId],
    'the buyer page carries exactly their own commitment, never the foreign one');
  const otherPage = expectPageOk(await commitments(other.principal, { limit: 50 }), 'other dto page');
  assert.deepEqual(otherPage.items.map((item) => item.commitmentId), [foreign]);
  assert.equal((await commitmentRow(pool(), foreign))?.buyer_id, other.userId, 'foreign fixture is the other account row');
  for (const item of page.items) {
    assert.deepEqual(Object.keys(item).sort(), COMMITMENT_DTO_KEYS, 'exact allowlisted DTO keys');
    assert.equal('buyerId' in item, false, 'no buyer id field');
    assert.equal('organizerId' in item, false, 'no organizer id field');
    for (const key of ['unitPricePiastres', 'receiptFeePiastres', 'totalPiastres', 'quantity', 'termsVersion']) {
      assert.equal(typeof (item as unknown as Record<string, unknown>)[key], 'number', `${key} must be a number`);
    }
  }
  await assertNoLeak([page, otherPage, own.quote],
    [organizer.userId, buyer.userId, other.userId, group.token, group.tokenDigest,
      buyer.principal.provider, buyer.principal.subject, buyerContact.phone, buyerContact.name,
      contactRow.rows[0].encrypted_payload.slice(0, 24)], 'commitment DTO');
});

test('B13: the organizer DTO exposes exact keys, link-activity flags only, and omits the missing terms pointer', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const owner = await resolvedBuyer(pool(), 'b13-org-dto');
  const buyer = await resolvedBuyer(pool(), 'b13-org-dto-buyer');
  const privateGroup = await fixtureGroup(pool(), owner.userId, { capacityUnits: 5 });
  const publicGroup = await fixtureGroup(pool(), owner.userId, { visibility: 'public' });
  await insertCommitmentFixture(pool(), privateGroup, buyer.userId, { quantity: 2 });

  const first = expectPageOk(await organized(owner.principal, { limit: 50 }), 'first organizer page');
  assert.equal(first.items.length, 2);
  for (const item of first.items) {
    assert.deepEqual(Object.keys(item).sort(), ORGANIZER_DTO_KEYS, 'exact allowlisted DTO keys');
    assert.equal('organizerId' in item, false, 'no organizer id field');
    assert.equal('buyerIds' in item, false, 'no buyer details');
  }

  const rotated = expectOk(await rotatePrivateGroupLink(pool(), owner.principal, privateGroup.groupId), 'rotation');
  assert.notEqual(rotated.privateLinkToken, privateGroup.token);
  const afterRotation = expectPageOk(await organized(owner.principal, { limit: 50 }), 'after rotation');
  const rotatedItem = afterRotation.items.find((item) => item.groupId === privateGroup.groupId);
  assert.equal(rotatedItem?.privateLinkActive, true, 'rotation keeps the link-activity boolean, never the token');
  await assertNoLeak([first, afterRotation],
    [privateGroup.token, rotated.privateLinkToken, privateGroup.tokenDigest, buyer.userId, buyerContact.phone], 'organizer DTO');

  await revokeActiveLink(pool(), privateGroup.groupId);
  const revokedPage = expectPageOk(await organized(owner.principal, { limit: 50 }), 'revoked-only page');
  assert.equal(revokedPage.items.find((item) => item.groupId === privateGroup.groupId)?.privateLinkActive, false,
    'a revoked-only link set must report false');

  await removeCurrentTermsPointer(pool(), publicGroup.groupId);
  const withoutPointer = expectPageOk(await organized(owner.principal, { limit: 50 }), 'missing pointer page');
  assert.deepEqual(withoutPointer.items.map((item) => item.groupId), [privateGroup.groupId],
    'groups without a current terms pointer are omitted from the owner list as documented');
  const buyerPage = expectPageOk(await commitments(buyer.principal, { limit: 50 }), 'buyer page without pointer');
  assert.equal(buyerPage.items.length, 1, 'committed history does not depend on the current terms pointer');
});

test('B13: commitment pagination honors the default 20, the 1 and 50 bounds, the sentinel and a stable keyset order', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyer = await resolvedBuyer(pool(), 'b13-page-buyer');
  const group = await openPrivateGroup(pool(), { capacityUnits: 50 });
  const rows: Array<{ id: string; at: string }> = [];
  for (let index = 1; index <= 19; index += 1) {
    const id = await insertCommitmentFixture(pool(), group, buyer.userId, { quantity: 1, status: 'WITHDRAWN' });
    await setCommitmentTimestamps(pool(), id, microTimestamp(index));
    rows.push({ id, at: microTimestamp(index) });
  }
  for (let index = 0; index < 2; index += 1) {
    const id = await insertCommitmentFixture(pool(), group, buyer.userId, { quantity: 1, status: 'WITHDRAWN' });
    await setCommitmentTimestamps(pool(), id, microTimestamp(500));
    rows.push({ id, at: microTimestamp(500) });
  }
  const expectedOrder = [...rows].sort((left, right) =>
    left.at === right.at ? (left.id < right.id ? 1 : -1) : (left.at < right.at ? 1 : -1));

  const defaults = expectPageOk(await commitments(buyer.principal, {}), 'default page');
  assert.equal(defaults.items.length, 20, 'default limit is exactly 20');
  assert.ok(defaults.nextCursor, 'sentinel cursor while one row remains');
  assert.equal(String(defaults.items[0].confirmedAt), microTimestamp(500));
  assert.equal(defaults.nextCursor?.createdAt, String(defaults.items[19].confirmedAt), 'cursor carries the exact page boundary timestamp');
  assert.equal(defaults.nextCursor?.id, String(defaults.items[19].commitmentId), 'cursor carries the exact page boundary id');
  assert.match(defaults.nextCursor?.createdAt ?? '', exactStamp, 'cursor timestamp is exact UTC with six fractional digits');

  const single = expectPageOk(await commitments(buyer.principal, { limit: 1 }), 'limit 1');
  assert.equal(single.items.length, 1);
  const everything = expectPageOk(await commitments(buyer.principal, { limit: 50 }), 'limit 50');
  assert.equal(everything.items.length, 21, 'limit 50 returns the whole account');
  assert.equal(everything.nextCursor, null, 'exhausted page ends with a null cursor');

  const walk = await walkPages(
    (request) => commitments(buyer.principal, request),
    10, 'buyer pagination walk',
  );
  assert.equal(walk.pages, 3, '21 rows at limit 10 walk in three pages');
  assert.deepEqual(walk.items.map((item) => item.commitmentId), expectedOrder.map((row) => row.id),
    'fixed data must come back exactly once in stable descending (timestamp, id) order');
  assert.equal(walk.cursors[walk.cursors.length - 1], null, 'walk ends at a null cursor');
  assertSortedPage(walk.items, 'confirmedAt', 'commitmentId', 'buyer walk');
  const tiePair = expectedOrder.slice(0, 2);
  assert.equal(tiePair[0].at, tiePair[1].at, 'the tie pair shares a timestamp');
  assert.ok(tiePair[0].id > tiePair[1].id, 'ties resolve by descending id');
});

test('B13: organized pagination mirrors the same contract with microsecond group stamps', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const organizer = await resolvedBuyer(pool(), 'b13-page-org');
  const rows: Array<{ id: string; at: string }> = [];
  for (let index = 1; index <= 19; index += 1) {
    const group = await fixtureGroup(pool(), organizer.userId, { visibility: 'public' });
    await setGroupCreatedAt(pool(), group.groupId, microTimestamp(index));
    rows.push({ id: group.groupId, at: microTimestamp(index) });
  }
  for (let index = 0; index < 2; index += 1) {
    const group = await fixtureGroup(pool(), organizer.userId, { visibility: 'public' });
    await setGroupCreatedAt(pool(), group.groupId, microTimestamp(500));
    rows.push({ id: group.groupId, at: microTimestamp(500) });
  }
  const expectedOrder = [...rows].sort((left, right) =>
    left.at === right.at ? (left.id < right.id ? 1 : -1) : (left.at < right.at ? 1 : -1));

  const defaults = expectPageOk(await organized(organizer.principal, {}), 'default organized page');
  assert.equal(defaults.items.length, 20, 'default limit is exactly 20');
  assert.ok(defaults.nextCursor, 'sentinel cursor while one group remains');
  assert.equal(defaults.nextCursor?.createdAt, String(defaults.items[19].createdAt));
  assert.equal(defaults.nextCursor?.id, String(defaults.items[19].groupId));
  assert.match(defaults.nextCursor?.createdAt ?? '', exactStamp);

  const single = expectPageOk(await organized(organizer.principal, { limit: 1 }), 'organized limit 1');
  assert.equal(single.items.length, 1);
  const everything = expectPageOk(await organized(organizer.principal, { limit: 50 }), 'organized limit 50');
  assert.equal(everything.items.length, 21);
  assert.equal(everything.nextCursor, null);

  const walk = await walkPages(
    (request) => organized(organizer.principal, request),
    5, 'organizer pagination walk',
  );
  assert.deepEqual(walk.items.map((item) => item.groupId), expectedOrder.map((row) => row.id),
    'fixed groups must come back exactly once in stable descending (createdAt, id) order');
  assertSortedPage(walk.items, 'createdAt', 'groupId', 'organizer walk');
});

test('B13: cross-account and forged cursors never bypass ownership; malformed input is denied without touching the pool', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyerA = await resolvedBuyer(pool(), 'b13-spoof-a');
  const buyerB = await resolvedBuyer(pool(), 'b13-spoof-b');
  const group = await openPrivateGroup(pool(), { capacityUnits: 20 });
  const a1 = await insertCommitmentFixture(pool(), group, buyerA.userId, { quantity: 1 });
  const b1 = await insertCommitmentFixture(pool(), group, buyerB.userId, { quantity: 1 });
  const a2 = await insertCommitmentFixture(pool(), group, buyerA.userId, { quantity: 1, status: 'WITHDRAWN' });
  const b2 = await insertCommitmentFixture(pool(), group, buyerB.userId, { quantity: 1, status: 'WITHDRAWN' });
  await setCommitmentTimestamps(pool(), a1, microTimestamp(100));
  await setCommitmentTimestamps(pool(), b1, microTimestamp(200));
  await setCommitmentTimestamps(pool(), a2, microTimestamp(300));
  await setCommitmentTimestamps(pool(), b2, microTimestamp(400));

  const firstOfA = expectPageOk(await commitments(buyerA.principal, { limit: 1 }), 'A first page');
  assert.deepEqual(firstOfA.items.map((item) => item.commitmentId), [a2]);
  const forgedCursor = firstOfA.nextCursor!;
  const pageOfBWithACursor = expectPageOk(
    await commitments(buyerB.principal, { limit: 50, cursor: forgedCursor }),
    'B page with A cursor',
  );
  assert.deepEqual(pageOfBWithACursor.items.map((item) => item.commitmentId), [b1],
    'a foreign cursor stays a position, never an authorization change');

  const forgedLater = expectPageOk(await commitments(buyerA.principal, {
    limit: 50, cursor: { createdAt: '2027-03-04T05:06:08.000000Z', id: randomUUID() },
  }), 'forged later cursor');
  assert.deepEqual(forgedLater.items.map((item) => item.commitmentId), [a2, a1],
    'a forged later cursor returns only the caller rows older than it, in the stable order');
  const forgedEarlier = expectPageOk(await commitments(buyerA.principal, {
    limit: 50, cursor: { createdAt: '2027-03-04T05:06:06.000000Z', id: randomUUID() },
  }), 'forged earlier cursor');
  assert.deepEqual(forgedEarlier.items, []);
  assert.equal(forgedEarlier.nextCursor, null);

  const before = await snapshotCounts(pool());
  const malformedCursors: ReadonlyArray<[string, AccountPageCursor]> = [
    ['five fractional digits', { createdAt: '2027-03-04T05:06:07.00000Z', id: a1 }],
    ['seven fractional digits', { createdAt: '2027-03-04T05:06:07.0000000Z', id: a1 }],
    ['missing Z', { createdAt: '2027-03-04T05:06:07.000000', id: a1 }],
    ['space separated', { createdAt: '2027-03-04 05:06:07.000000Z', id: a1 }],
    ['malformed id', { createdAt: microTimestamp(1), id: 'not-a-uuid' }],
    ['numeric id', { createdAt: microTimestamp(1), id: 42 as unknown as string }],
    ['empty object', {} as AccountPageCursor],
  ];
  for (const [label, cursor] of malformedCursors) {
    assert.equal(denialReason(await commitments(buyerA.principal, { limit: 50, cursor })), 'INVALID_INPUT', `malformed cursor ${label}`);
    assert.equal(denialReason(await organized(buyerA.principal, { limit: 50, cursor })), 'INVALID_INPUT', `organized malformed cursor ${label}`);
  }
  const badLimits: ReadonlyArray<[string, unknown]> = [
    ['zero', 0], ['over max', 51], ['fractional', 1.5], ['negative', -1], ['numeric string', '20'], ['NaN', Number.NaN],
  ];
  for (const [label, limit] of badLimits) {
    assert.equal(denialReason(await commitments(buyerA.principal, { limit: limit as number })), 'INVALID_INPUT', `bad limit ${label}`);
    assert.equal(denialReason(await organized(buyerA.principal, { limit: limit as number })), 'INVALID_INPUT', `organized bad limit ${label}`);
  }

  const refusing = refusingPool();
  assert.equal(denialReason(await listMyCommitments(refusing, buyerA.principal, { limit: 0 })), 'INVALID_INPUT',
    'obviously invalid limit must be rejected before the pool is queried');
  assert.equal(denialReason(await listMyOrganizedGroups(refusing, buyerA.principal, {
    limit: 50, cursor: { createdAt: 'nope', id: a1 },
  })), 'INVALID_INPUT', 'obviously invalid cursor must be rejected before the pool is queried');
  assert.equal(denialReason(await listMyCommitments(refusing, buyerPrincipal('b13-ghost-stub'), {})), 'DB_UNAVAILABLE',
    'a well-formed unresolved principal is a database determination, so the pool is consulted and the failure stays generic');
  assert.deepEqual(await snapshotCounts(pool()), before, 'denied and malformed reads must not write');
});

test('B13: database failure stays a generic DB_UNAVAILABLE with no detail and no endpoint contact', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const buyer = await resolvedBuyer(pool(), 'b13-db-fail');
  const refusing = refusingPool();

  const failedCommitments = await listMyCommitments(refusing, buyer.principal, {});
  assert.equal(failedCommitments.ok, false);
  if (!failedCommitments.ok) {
    assert.equal(failedCommitments.reason, 'DB_UNAVAILABLE');
    assert.deepEqual(Object.keys(failedCommitments).sort(), ['ok', 'reason'], 'failure stays exactly generic');
  }
  const failedOrganized = await listMyOrganizedGroups(refusing, buyer.principal, {});
  assert.equal(failedOrganized.ok, false);
  if (!failedOrganized.ok) {
    assert.equal(failedOrganized.reason, 'DB_UNAVAILABLE');
    assert.deepEqual(Object.keys(failedOrganized).sort(), ['ok', 'reason']);
  }
  const serialized = JSON.stringify([failedCommitments, failedOrganized]);
  assert.ok(!serialized.includes('injected'), 'the underlying error must not leak into the result');
  assert.ok(!serialized.includes('postgres://'), 'no connection material in the result');
});

test('B13: max-safe piastre amounts, zero pickup fee and null delivery fee are stored and returned exactly', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const owner = await resolvedBuyer(pool(), 'b13-numeric-org');
  const buyer = await resolvedBuyer(pool(), 'b13-numeric-buyer');
  const maxSafe = 9_007_199_254_740_991;
  const group = await fixtureGroup(pool(), owner.userId, {
    unitPricePiastres: maxSafe, pickupFeePiastres: 0, deliveryFeePiastres: null, capacityUnits: 5,
    productName: 'qa b13 max safe product',
  });
  const commitmentId = await insertCommitmentFixture(pool(), group, buyer.userId, { quantity: 1 });

  const buyerPage = expectPageOk(await commitments(buyer.principal, { limit: 50 }), 'max safe buyer page');
  const item = buyerPage.items.find((row) => row.commitmentId === commitmentId);
  if (!item) assert.fail('max safe commitment missing from history');
  assert.equal(item.unitPricePiastres, maxSafe, 'unit price survives the round trip exactly');
  assert.equal(item.receiptFeePiastres, 0, 'zero receipt fee stays zero');
  assert.equal(item.totalPiastres, maxSafe, 'stored total equals the max safe amount');
  assert.equal(Number.isSafeInteger(item.totalPiastres), true);
  assert.equal(typeof item.totalPiastres, 'number');

  const organizerPage = expectPageOk(await organized(owner.principal, { limit: 50 }), 'max safe organizer page');
  const owned = organizerPage.items.find((row) => row.groupId === group.groupId);
  if (!owned) assert.fail('owned group missing');
  assert.equal(owned.unitPricePiastres, maxSafe);
  assert.equal(owned.pickupFeePiastres, 0, 'zero pickup fee stays zero');
  assert.equal('deliveryFeePiastres' in owned, true);
  assert.equal(owned.deliveryFeePiastres, null, 'nullable delivery fee stays null');
  assert.equal(owned.committedUnits, 1);

  const normalGroup = await fixtureGroup(pool(), owner.userId, { capacityUnits: 5 });
  const serviced = await commitOk(buyer.principal, normalGroup, 3);
  const servicedPage = expectPageOk(await commitments(buyer.principal, { limit: 50 }), 'serviced page');
  const servicedItem = servicedPage.items.find((row) => row.commitmentId === serviced.commitmentId);
  assert.equal(servicedItem?.receiptFeePiastres, 500, 'service-computed receipt fee stored exactly');
  assert.equal(servicedItem?.totalPiastres, 750_500, 'stored total is exact, not recomputed');
});

test('B13: aggregates count only current-version CONFIRMED and LOCKED rows while history keeps every row readable', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const owner = await resolvedBuyer(pool(), 'b13-agg-org');
  const buyerOne = await resolvedBuyer(pool(), 'b13-agg-one');
  const buyerTwo = await resolvedBuyer(pool(), 'b13-agg-two');
  const buyerThree = await resolvedBuyer(pool(), 'b13-agg-three');
  const group = await fixtureGroup(pool(), owner.userId, { capacityUnits: 20 });
  const bumped = await bumpTermsVersion(pool(), group);

  const oldVersion = await insertCommitmentFixture(pool(), group, buyerThree.userId, { quantity: 2, termsVersion: 1 });
  await insertCommitmentFixture(pool(), bumped, buyerTwo.userId, { quantity: 3, status: 'CONFIRMED' });
  await insertCommitmentFixture(pool(), bumped, buyerOne.userId, { quantity: 4, status: 'WITHDRAWN' });
  await insertCommitmentFixture(pool(), bumped, buyerOne.userId, { quantity: 5, status: 'LOCKED' });
  await insertCommitmentFixture(pool(), bumped, buyerOne.userId, { quantity: 1, status: 'CANCELLED' });

  const page = expectPageOk(await organized(owner.principal, { limit: 50 }), 'aggregate page');
  const owned = page.items.find((item) => item.groupId === group.groupId);
  if (!owned) assert.fail('owned group missing');
  assert.equal(owned.termsVersion, 2);
  assert.equal(owned.committedUnits, 3, 'only current-version confirmed units count');
  assert.equal(owned.lockedUnits, 5, 'only current-version locked units count');

  const buyerPage = expectPageOk(await commitments(buyerThree.principal, { limit: 50 }), 'buyer three page');
  const oldRow = buyerPage.items.find((item) => item.commitmentId === oldVersion);
  if (!oldRow) assert.fail('old-version row must stay readable');
  assert.equal(oldRow.termsVersion, 1, 'old-version row content is unchanged, not just counted out');
  assert.equal(oldRow.quantity, 2);
  assert.equal(oldRow.status, 'CONFIRMED');
  assert.deepEqual(buyerPage.items.map((item) => item.status), ['CONFIRMED'], 'the old-version buyer sees exactly their one row');
  await assertNoLeak([page, buyerPage], [buyerTwo.userId, buyerOne.userId, group.token], 'aggregate pages');
});

test('B13 B12 addendum: an organizer attestation held on the group row lock is re-evaluated after the cutoff', concurrencyOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const organizer = await resolvedBuyer(pool(), 'b13-attest-lock');
  const group = await fixtureGroup(pool(), organizer.userId, { capacityUnits: 5 });
  const cutoff = await setCutoffFromDbClock(pool(), group.groupId, '1 second');

  const client = await pool().connect();
  let pending: Promise<Awaited<ReturnType<typeof attestSupplierAvailability>>> | undefined;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [group.groupId]);
    pending = attestSupplierAvailability(pool(), organizer.principal, {
      groupId: group.groupId, termsVersion: group.termsVersion, available: true,
    });
    await waitForBlockedGroupLock(pool());
    await dbClockPast(pool(), cutoff);
    await client.query('COMMIT');
    const releasedAt = Date.now();
    const result = await pending!;
    assert.ok(Date.now() - releasedAt < 5_000, 'the attestation must resolve promptly once the lock is released');
    expectDenied(result, 'CUTOFF_REACHED', 'attestation waiting across the cutoff');
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
  assert.equal(await supplierRow(pool(), group.groupId, group.termsVersion), null, 'no supplier row after the deadline');
  assert.equal(await groupStatus(pool(), group.groupId), 'OPEN', 'group status unchanged by the denied attestation');
});

test('B13 B12 spot-check: non-owner withdrawal, early closure and double closure keep their boundaries', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const owner = await resolvedBuyer(pool(), 'b13-b12-owner');
  const buyerA = await resolvedBuyer(pool(), 'b13-b12-buyer-a');
  const buyerB = await resolvedBuyer(pool(), 'b13-b12-buyer-b');
  const group = await fixtureGroup(pool(), owner.userId, { capacityUnits: 5 });
  expectOk(await attestSupplierAvailability(pool(), owner.principal, { groupId: group.groupId, termsVersion: 1, available: true }), 'attest');
  const commitment = await commitOk(buyerA.principal, group, 2);

  const before = await snapshotCounts(pool());
  expectDenied(
    await withdrawCommitment(pool(), buyerB.principal, { groupId: group.groupId, commitmentId: commitment.commitmentId }),
    'COMMITMENT_UNAVAILABLE', 'non-owner withdrawal',
  );
  assert.equal((await commitmentRow(pool(), commitment.commitmentId))?.status, 'CONFIRMED', 'foreign withdrawal must not touch the row');
  assert.equal(denialReason(await closeGroupAtCutoff(pool(), group.groupId)), 'BEFORE_CUTOFF', 'closure before the cutoff');
  assert.equal(await groupStatus(pool(), group.groupId), 'OPEN');
  assert.deepEqual(await snapshotCounts(pool()), before, 'denied lifecycle calls must not write');

  const cutoff = await setCutoffFromDbClock(pool(), group.groupId, '1 second');
  await dbClockPast(pool(), cutoff);
  const closed = expectOk(await closeGroupAtCutoff(pool(), group.groupId), 'close at cutoff');
  assert.equal(closed.status, 'READY');
  assert.equal(denialReason(await closeGroupAtCutoff(pool(), group.groupId)), 'STATUS_CONFLICT', 'second closure is a conflict');
  assert.equal(await groupStatus(pool(), group.groupId), 'READY');
  assert.equal((await commitmentRow(pool(), commitment.commitmentId))?.status, 'LOCKED', 'locked commitment preserved');
  const supplier = await supplierRow(pool(), group.groupId, group.termsVersion);
  assert.ok(supplier, 'supplier attestation row exists');
  assert.equal(supplier?.available, true);
  assert.equal(denialReason(await attestSupplierAvailability(pool(), owner.principal, {
    groupId: group.groupId, termsVersion: group.termsVersion, available: false,
  })), 'STATUS_CONFLICT', 'attestation after closure is a conflict');
  assert.equal((await supplierRow(pool(), group.groupId, group.termsVersion))?.available, true);
});
