import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { resolveVerifiedAccount, type AccountResult } from '../../src/server/auth/accounts.ts';
import { withWriteTransaction } from '../../src/server/db/transaction.ts';
import { createGroupDraft, type CreateDraftInput } from '../../src/server/groups/create-draft.ts';
import type { GroupVisibility } from '../../src/modules/platform-control/verification-policy.ts';
import {
  accountPrincipal, anonymousPrincipal, unverifiedPrincipal, uniqueProvider, uniqueSubject,
  draftInput, snapshotCounts, assertSameCounts, bootstrapDefaultPolicy, qaEndpointProblem,
} from './account-draft-qa-support.ts';

const drizzleDir = new URL('../../drizzle', import.meta.url).pathname;
const caseOptions = { timeout: 60_000 };

type DraftResult = Awaited<ReturnType<typeof createGroupDraft>>;

let servicePool: pg.Pool | undefined;
let controlPool: pg.Pool | undefined;
let control: pg.PoolClient | undefined;
let skipReason = '';

function db(): pg.PoolClient {
  assert.ok(control, 'database control client unavailable');
  return control;
}

function expectAccountOk(result: AccountResult, label: string): { userId: string; created: boolean } {
  if (!result.ok) assert.fail(`${label}: expected success, got ${result.reason}`);
  return { userId: result.userId, created: result.created };
}

function expectAccountDenial(result: AccountResult, reason: string, label: string): void {
  if (result.ok) assert.fail(`${label}: expected denial ${reason}, got success`);
  assert.equal(result.reason, reason, label);
}

function expectDraftOk(result: DraftResult, label: string): { groupId: string; termsVersion: number } {
  if (!result.ok) assert.fail(`${label}: expected draft success, got ${result.reason}`);
  return { groupId: result.groupId, termsVersion: result.termsVersion };
}

function expectDraftDenial(result: DraftResult, reason: string, label: string): void {
  if (result.ok) assert.fail(`${label}: expected denial ${reason}, got success`);
  assert.equal(result.reason, reason, label);
}

async function resolveAccount(principal: Parameters<typeof resolveVerifiedAccount>[1]): Promise<{ userId: string }> {
  return expectAccountOk(await resolveVerifiedAccount(servicePool!, principal), 'account resolution');
}

before(async () => {
  const raw = process.env.DB_QA_DATABASE_URL;
  skipReason = qaEndpointProblem(raw);
  if (skipReason) return;
  const migratorPool = new pg.Pool({
    connectionString: raw, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, query_timeout: 10_000,
  });
  try {
    await migrate(drizzle(migratorPool), { migrationsFolder: drizzleDir });
  } finally {
    await migratorPool.end();
  }
  servicePool = new pg.Pool({
    connectionString: raw, max: 8, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, query_timeout: 10_000,
  });
  controlPool = new pg.Pool({
    connectionString: raw, max: 1, connectionTimeoutMillis: 5_000, statement_timeout: 10_000, query_timeout: 10_000,
  });
  control = await controlPool.connect();
  await control.query('set statement_timeout = 10000');
  await bootstrapDefaultPolicy(control);
});

after(async () => {
  control?.release();
  await servicePool?.end();
  await controlPool?.end();
});

test('concurrent same-identity resolution creates exactly one account with no orphan users', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const provider = uniqueProvider();
  const subject = uniqueSubject('concurrent');
  const before = await snapshotCounts(db());
  const attempts = await Promise.all(
    Array.from({ length: 12 }, () => resolveVerifiedAccount(servicePool!, accountPrincipal(provider, subject))),
  );
  const resolved = attempts.map((attempt, index) => expectAccountOk(attempt, `concurrent attempt ${index}`));
  assert.equal(new Set(resolved.map((r) => r.userId)).size, 1, 'all concurrent resolutions must agree on one internal user id');
  assert.equal(resolved.filter((r) => r.created).length, 1, 'exactly one concurrent request may report created=true');
  const after = await snapshotCounts(db());
  assert.equal(after.users - before.users, 1, 'exactly one user row may be created');
  assert.equal(after.identities - before.identities, 1, 'exactly one identity row may be created');
  const identities = await db().query<{ user_id: string }>(
    'select user_id from identities where provider = $1 and subject = $2',
    [provider, subject],
  );
  assert.equal(identities.rows.length, 1, 'the (provider, subject) key must hold exactly one identity row');
  assert.equal(identities.rows[0].user_id, resolved[0].userId, 'the identity must point at the single agreed user');
});

test('repeated resolution of a resolved identity is stable', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('stable'));
  const first = expectAccountOk(await resolveVerifiedAccount(servicePool!, principal), 'first resolution');
  assert.equal(first.created, true, 'the first resolution must create the account');
  for (let i = 0; i < 4; i += 1) {
    const repeat = expectAccountOk(await resolveVerifiedAccount(servicePool!, principal), `repeat ${i}`);
    assert.equal(repeat.created, false, 'repeat resolutions must not report creation');
    assert.equal(repeat.userId, first.userId, 'repeat resolutions must return the same internal user id');
  }
});

test('opaque subjects stay exact and distinct across whitespace and project namespaces with no email linking', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const providerA = uniqueProvider();
  const providerB = uniqueProvider();
  const base = uniqueSubject('opaque');
  const variants = [
    { provider: providerA, subject: base, label: 'base subject' },
    { provider: providerA, subject: ` ${base}`, label: 'leading whitespace subject' },
    { provider: providerA, subject: `${base} `, label: 'trailing whitespace subject' },
    { provider: providerB, subject: base, label: 'other project namespace' },
  ];
  const userIds: string[] = [];
  for (const variant of variants) {
    const resolved = expectAccountOk(
      await resolveVerifiedAccount(servicePool!, accountPrincipal(variant.provider, variant.subject)),
      variant.label,
    );
    userIds.push(resolved.userId);
  }
  assert.equal(new Set(userIds).size, 4, 'whitespace-exact subjects and project namespaces must resolve to distinct users');
  const emailColumns = await db().query<{ column_name: string }>(
    `select column_name from information_schema.columns
     where table_schema = 'public' and table_name in ('users', 'identities') and column_name ilike '%email%'`,
  );
  assert.deepEqual(emailColumns.rows.map((row) => row.column_name), [], 'identity tables must not carry email columns to link by');
});

test('unverified and anonymous evidence are denied without any data writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const established = accountPrincipal(uniqueProvider(), uniqueSubject('verified'));
  await resolveAccount(established);
  const unverified = unverifiedPrincipal(established.provider, established.subject);
  const anonymous = anonymousPrincipal(uniqueProvider(), uniqueSubject('anonymous'));
  const before = await snapshotCounts(db());
  expectAccountDenial(await resolveVerifiedAccount(servicePool!, unverified), 'ACCOUNT_REQUIRED', 'unverified resolution');
  expectDraftDenial(await createGroupDraft(servicePool!, unverified, draftInput()), 'ACCOUNT_REQUIRED', 'unverified draft');
  expectAccountDenial(await resolveVerifiedAccount(servicePool!, anonymous), 'ACCOUNT_REQUIRED', 'anonymous resolution');
  expectDraftDenial(await createGroupDraft(servicePool!, anonymous, draftInput()), 'ACCOUNT_REQUIRED', 'anonymous draft');
  const after = await snapshotCounts(db());
  assertSameCounts(before, after, 'denied evidence must not write');
});

test('disabled accounts are denied without any data writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('disabled'));
  const account = await resolveAccount(principal);
  await db().query('update users set disabled_at = now() where id = $1', [account.userId]);
  const before = await snapshotCounts(db());
  expectAccountDenial(await resolveVerifiedAccount(servicePool!, principal), 'ACCOUNT_DISABLED', 'disabled resolution');
  expectDraftDenial(await createGroupDraft(servicePool!, principal, draftInput()), 'ACCOUNT_DISABLED', 'disabled draft');
  const after = await snapshotCounts(db());
  assertSameCounts(before, after, 'disabled accounts must not gain any writes');
});

test('invalid principals are rejected without any data writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const cases: Array<{ label: string; provider: string; subject: string }> = [
    { label: 'non-firebase provider', provider: 'google:not-firebase', subject: uniqueSubject('invalid') },
    { label: 'uppercase provider', provider: 'firebase:Project_A', subject: uniqueSubject('invalid') },
    { label: 'underscore provider', provider: 'firebase:has_underscore', subject: uniqueSubject('invalid') },
    { label: 'empty provider id', provider: 'firebase:', subject: uniqueSubject('invalid') },
    { label: 'hyphen-led provider id', provider: 'firebase:-abc', subject: uniqueSubject('invalid') },
    { label: 'empty subject', provider: uniqueProvider(), subject: '' },
    { label: 'null byte subject', provider: uniqueProvider(), subject: 'bad\0subject' },
    { label: 'oversized subject', provider: uniqueProvider(), subject: 'x'.repeat(129) },
  ];
  const before = await snapshotCounts(db());
  for (const testCase of cases) {
    const principal = accountPrincipal(testCase.provider, testCase.subject);
    expectAccountDenial(await resolveVerifiedAccount(servicePool!, principal), 'IDENTITY_INVALID', testCase.label);
    expectDraftDenial(await createGroupDraft(servicePool!, principal, draftInput()), 'ACCOUNT_REQUIRED', testCase.label);
  }
  const after = await snapshotCounts(db());
  assertSameCounts(before, after, 'invalid principals must not write');
});

test('a principal without an internal account cannot create a draft and writes nothing', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('ghost'));
  const before = await snapshotCounts(db());
  expectDraftDenial(await createGroupDraft(servicePool!, principal, draftInput()), 'ACCOUNT_REQUIRED', 'missing account draft');
  const after = await snapshotCounts(db());
  assertSameCounts(before, after, 'missing account must not write');
});

test('transaction helper commits successful work and rolls back when injected work throws', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const committedId = await withWriteTransaction(servicePool!, async (client) => {
    const inserted = await client.query<{ id: string }>('insert into users default values returning id');
    return inserted.rows[0].id;
  });
  const committed = await db().query('select 1 as found from users where id = $1', [committedId]);
  assert.equal(committed.rows.length, 1, 'committed transaction work must persist');
  const before = await snapshotCounts(db());
  let rolledBackId = '';
  const sentinel = new Error('injected-qa-failure');
  await assert.rejects(
    withWriteTransaction(servicePool!, async (client) => {
      const inserted = await client.query<{ id: string }>('insert into users default values returning id');
      rolledBackId = inserted.rows[0].id;
      throw sentinel;
    }),
    (error: unknown) => error === sentinel,
  );
  const rolledBack = await db().query('select 1 as found from users where id = $1', [rolledBackId]);
  assert.equal(rolledBack.rows.length, 0, 'work before the thrown error must be rolled back');
  const after = await snapshotCounts(db());
  assertSameCounts(before, after, 'thrown transaction work must leave no rows');
});

test('draft input validation rejects invalid quantity, capacity, money, fees, text and cutoff shape', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('inputs'));
  await resolveAccount(principal);
  const invalidCases: Array<{ label: string; overrides: Partial<CreateDraftInput> }> = [
    { label: 'zero minimum units', overrides: { minimumUnits: 0 } },
    { label: 'negative minimum units', overrides: { minimumUnits: -2 } },
    { label: 'fractional minimum units', overrides: { minimumUnits: 2.5 } },
    { label: 'minimum units above capacity', overrides: { minimumUnits: 41 } },
    { label: 'zero capacity', overrides: { capacityUnits: 0 } },
    { label: 'zero unit price', overrides: { unitPricePiastres: 0 } },
    { label: 'fractional unit price', overrides: { unitPricePiastres: 10.5 } },
    { label: 'negative pickup fee', overrides: { pickupFeePiastres: -1 } },
    { label: 'no receipt method', overrides: { pickupFeePiastres: null, deliveryFeePiastres: null } },
    { label: 'unknown visibility', overrides: { visibility: 'secret' as unknown as GroupVisibility } },
    { label: 'blank product name', overrides: { productName: '   ' } },
    { label: 'oversized product name', overrides: { productName: 'x'.repeat(121) } },
    { label: 'oversized specifications', overrides: { specifications: 'x'.repeat(501) } },
    { label: 'oversized receipt description', overrides: { receiptDescription: 'x'.repeat(301) } },
    { label: 'non-date cutoff', overrides: { cutoffAt: 'soon' as unknown as Date } },
    { label: 'not-a-number cutoff', overrides: { cutoffAt: new Date(Number.NaN) } },
  ];
  const before = await snapshotCounts(db());
  for (const testCase of invalidCases) {
    expectDraftDenial(
      await createGroupDraft(servicePool!, principal, draftInput(testCase.overrides)),
      'INVALID_INPUT', testCase.label,
    );
  }
  const after = await snapshotCounts(db());
  assertSameCounts(before, after, 'invalid drafts must not write');
});

test('missing platform policy denies draft creation without any data writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('nopolicy'));
  await resolveAccount(principal);
  await db().query('delete from platform_policy');
  try {
    const before = await snapshotCounts(db());
    expectDraftDenial(await createGroupDraft(servicePool!, principal, draftInput()), 'POLICY_UNAVAILABLE', 'missing policy draft');
    const after = await snapshotCounts(db());
    assertSameCounts(before, after, 'missing policy must not write');
  } finally {
    await bootstrapDefaultPolicy(db());
  }
});

test('phone organizer mode is denied until phone verification exists, without writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('phonemode'));
  await resolveAccount(principal);
  await db().query("update platform_policy set organizer_mode = 'phone' where id = 1");
  try {
    const before = await snapshotCounts(db());
    expectDraftDenial(await createGroupDraft(servicePool!, principal, draftInput()), 'PHONE_REQUIRED', 'phone mode draft');
    const after = await snapshotCounts(db());
    assertSameCounts(before, after, 'phone mode denial must not write');
  } finally {
    await bootstrapDefaultPolicy(db());
  }
});

test('a past cutoff is rejected using the database clock, without writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('pastcutoff'));
  await resolveAccount(principal);
  const before = await snapshotCounts(db());
  expectDraftDenial(
    await createGroupDraft(servicePool!, principal, draftInput({ cutoffAt: new Date(Date.now() - 60_000) })),
    'CUTOFF_INVALID', 'past cutoff draft',
  );
  const after = await snapshotCounts(db());
  assertSameCounts(before, after, 'past cutoff denial must not write');
});

test('default closed intake permits draft creation only, with owner, exact terms v1 and pointer', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('organizer'));
  const account = await resolveAccount(principal);
  const policy = await db().query<{ private_intake: boolean; public_intake: boolean; organizer_mode: string }>(
    'select private_intake, public_intake, organizer_mode from platform_policy where id = 1',
  );
  assert.equal(policy.rows[0].private_intake, false, 'default private intake must be closed');
  assert.equal(policy.rows[0].public_intake, false, 'default public intake must be closed');
  assert.equal(policy.rows[0].organizer_mode, 'account', 'default organizer mode must be account');
  const cutoff = new Date(Date.now() + 86_400_000);
  const privateInput = draftInput({
    productName: '  synthetic padded product  ',
    specifications: '  synthetic padded specifications  ',
    cutoffAt: cutoff,
    visibility: 'private',
    pickupFeePiastres: 1500,
    deliveryFeePiastres: null,
  });
  const privateDraft = expectDraftOk(
    await createGroupDraft(servicePool!, principal, privateInput), 'private draft',
  );
  assert.equal(privateDraft.termsVersion, 1, 'draft terms must be version 1');
  const publicInput = draftInput({
    productName: 'synthetic public product',
    cutoffAt: cutoff,
    visibility: 'public',
    pickupFeePiastres: null,
    deliveryFeePiastres: 2500,
  });
  const publicDraft = expectDraftOk(
    await createGroupDraft(servicePool!, principal, publicInput), 'public draft',
  );
  assert.equal(publicDraft.termsVersion, 1, 'public draft terms must be version 1');
  assert.notEqual(privateDraft.groupId, publicDraft.groupId, 'the two drafts must be distinct groups');
  for (const [created, input] of [[privateDraft, privateInput], [publicDraft, publicInput]] as const) {
    const group = await db().query<{ organizer_id: string; visibility: string; status: string }>(
      'select organizer_id, visibility, status from groups where id = $1',
      [created.groupId],
    );
    assert.equal(group.rows.length, 1, 'the draft group row must exist');
    assert.equal(group.rows[0].organizer_id, account.userId, 'the draft must be owned by the resolved internal user');
    assert.equal(group.rows[0].visibility, input.visibility, 'the draft visibility must match the request');
    assert.equal(group.rows[0].status, 'DRAFT', 'the group must persist in DRAFT status only');
    const terms = await db().query<{
      version: number; product_name: string; specifications: string; minimum_units: number; capacity_units: number;
      cutoff_at: Date; unit_price_piastres: string; pickup_fee_piastres: string | null;
      delivery_fee_piastres: string | null; receipt_description: string;
    }>('select * from group_terms where group_id = $1', [created.groupId]);
    assert.equal(terms.rows.length, 1, 'exactly one terms row must exist for the draft');
    const stored = terms.rows[0];
    assert.equal(stored.version, 1, 'stored terms version must be 1');
    assert.equal(stored.product_name, input.productName.trim(), 'stored product name must match the trimmed input');
    assert.equal(stored.specifications, input.specifications.trim(), 'stored specifications must match the trimmed input');
    assert.equal(stored.minimum_units, input.minimumUnits, 'stored minimum units must match the input');
    assert.equal(stored.capacity_units, input.capacityUnits, 'stored capacity must match the input');
    assert.equal(new Date(stored.cutoff_at).getTime(), input.cutoffAt.getTime(), 'stored cutoff must match the input');
    assert.equal(BigInt(stored.unit_price_piastres), BigInt(input.unitPricePiastres), 'stored unit price must match the input');
    assert.equal(stored.pickup_fee_piastres === null ? null : BigInt(stored.pickup_fee_piastres),
      input.pickupFeePiastres === null ? null : BigInt(input.pickupFeePiastres), 'stored pickup fee must match the input');
    assert.equal(stored.delivery_fee_piastres === null ? null : BigInt(stored.delivery_fee_piastres),
      input.deliveryFeePiastres === null ? null : BigInt(input.deliveryFeePiastres), 'stored delivery fee must match the input');
    assert.equal(stored.receipt_description, input.receiptDescription.trim(), 'stored receipt description must match the trimmed input');
    const pointer = await db().query<{ version: number }>(
      'select version from current_group_terms where group_id = $1',
      [created.groupId],
    );
    assert.deepEqual(pointer.rows.map((row) => row.version), [1], 'the current terms pointer must bind exactly version 1');
    for (const artifact of ['private_group_links', 'commitments', 'waitlist_entries', 'public_group_reviews', 'supplier_confirmations']) {
      const rows = await db().query<{ n: number }>(
        `select count(*)::int as n from ${artifact} where group_id = $1`,
        [created.groupId],
      );
      assert.equal(rows.rows[0].n, 0, `draft creation must not write ${artifact}`);
    }
  }
});

test('an injected lock failure during draft persistence rolls back all partial rows', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('rollback'));
  const account = await resolveAccount(principal);
  const holder = await servicePool!.connect();
  try {
    await holder.query('begin');
    await holder.query("set local lock_timeout = '10s'");
    await holder.query('lock table group_terms in share row exclusive mode');
    const before = await snapshotCounts(db());
    expectDraftDenial(
      await createGroupDraft(servicePool!, principal, draftInput()),
      'DB_UNAVAILABLE', 'draft blocked by injected lock',
    );
    const after = await snapshotCounts(db());
    assertSameCounts(before, after, 'the blocked draft must leave no rows behind');
    const organizerGroups = await db().query<{ n: number }>(
      'select count(*)::int as n from groups where organizer_id = $1',
      [account.userId],
    );
    assert.equal(organizerGroups.rows[0].n, 0, 'no group row may survive the failed draft transaction');
  } finally {
    await holder.query('rollback').catch(() => {});
    holder.release();
  }
});

test('an injected user-row lock failure denies resolution without writes', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  const principal = accountPrincipal(uniqueProvider(), uniqueSubject('lockfail'));
  const account = await resolveAccount(principal);
  const holder = await servicePool!.connect();
  try {
    await holder.query('begin');
    await holder.query("set local lock_timeout = '10s'");
    await holder.query('select id from users where id = $1 for update', [account.userId]);
    const before = await snapshotCounts(db());
    expectAccountDenial(
      await resolveVerifiedAccount(servicePool!, principal),
      'DB_UNAVAILABLE', 'resolution blocked by injected lock',
    );
    const after = await snapshotCounts(db());
    assertSameCounts(before, after, 'the blocked resolution must leave no rows behind');
  } finally {
    await holder.query('rollback').catch(() => {});
    holder.release();
  }
});
