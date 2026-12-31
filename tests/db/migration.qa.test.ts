import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

const drizzleDir = new URL('../../drizzle', import.meta.url).pathname;

type PgError = { code?: string; constraint?: string; message?: string };

const expectedTables = [
  'users', 'identities', 'platform_policy', 'groups', 'group_terms',
  'current_group_terms', 'private_group_links', 'supplier_confirmations',
  'commitments', 'commitment_contacts', 'waitlist_entries', 'public_group_reviews',
];

const qaEndpoint = {
  hostname: '127.0.0.1',
  port: '5432',
  database: 'nashtarek_db_qa',
  user: 'qa_runner',
  password: 'local_service_only',
};

const caseOptions = { timeout: 60_000 };

let pool: pg.Pool | undefined;
let client: pg.PoolClient | undefined;
let applyError: PgError | undefined;
let skipReason = '';

function db(): pg.PoolClient {
  assert.ok(client, 'database client unavailable');
  return client;
}

const pgName = (name: string) => (name.length <= 63 ? name : name.slice(0, 63));

async function runMigrator(): Promise<void> {
  const raw = process.env.DB_QA_DATABASE_URL;
  assert.ok(raw, 'DB_QA_DATABASE_URL must be set when the DB QA suite executes');
  const migratorPool = new pg.Pool({ connectionString: raw, max: 1 });
  try {
    await migrate(drizzle(migratorPool), { migrationsFolder: drizzleDir });
  } finally {
    await migratorPool.end();
  }
}

async function inStatementSavepoint(run: () => Promise<unknown>): Promise<PgError | undefined> {
  let caught: PgError | undefined;
  await db().query('savepoint stmt_guard');
  try {
    await run();
  } catch (error) {
    caught = error as PgError;
  } finally {
    await db().query('rollback to savepoint stmt_guard');
    await db().query('release savepoint stmt_guard');
  }
  return caught;
}

async function expectViolation(
  run: () => Promise<unknown>,
  code: string,
  constraint?: string,
): Promise<void> {
  const caught = await inStatementSavepoint(run);
  assert.ok(caught, 'expected the statement to violate a constraint, but it succeeded');
  assert.equal(
    caught.code,
    code,
    `expected SQLSTATE ${code}, got ${caught.code ?? '?'}: ${caught.message ?? ''}`,
  );
  if (constraint) {
    assert.equal(caught.constraint, pgName(constraint), `expected constraint ${pgName(constraint)}`);
  }
}

async function expectUniqueViolation(run: () => Promise<unknown>, name: string): Promise<void> {
  await expectViolation(run, '23505', name);
}

async function inCaseFixture(run: () => Promise<void>): Promise<void> {
  await db().query('savepoint qa_case');
  try {
    await run();
  } finally {
    await db().query('rollback to savepoint qa_case');
    await db().query('release savepoint qa_case');
  }
}

async function insertUser(): Promise<string> {
  const res = await db().query<{ id: string }>('insert into users default values returning id');
  return res.rows[0].id;
}

async function insertGroup(organizerId: string): Promise<string> {
  const res = await db().query<{ id: string }>(
    "insert into groups (organizer_id, visibility) values ($1, 'private') returning id",
    [organizerId],
  );
  return res.rows[0].id;
}

type TermsInput = {
  version?: number;
  minimumUnits?: number;
  capacityUnits?: number;
  unitPrice?: number;
  pickupFee?: number | null;
  deliveryFee?: number | null;
  productName?: string;
};

async function insertTerms(groupId: string, input: TermsInput = {}): Promise<number> {
  const version = input.version ?? 1;
  const minimum = input.minimumUnits ?? 10;
  const capacity = input.capacityUnits ?? 100;
  const unitPrice = input.unitPrice ?? 2500;
  const pickup = input.pickupFee === undefined ? 0 : input.pickupFee;
  const delivery = input.deliveryFee ?? null;
  const productName = input.productName ?? 'synthetic-qa-product';
  const res = await db().query<{ version: number }>(
    `insert into group_terms
      (group_id, version, product_name, specifications, minimum_units, capacity_units,
       cutoff_at, unit_price_piastres, pickup_fee_piastres, delivery_fee_piastres, receipt_description)
     values ($1, $2, $3, 'synthetic-qa-specs', $4, $5, now() + interval '7 days', $6, $7, $8, 'synthetic-qa-receipt')
     returning version`,
    [groupId, version, productName, minimum, capacity, unitPrice, pickup, delivery],
  );
  return res.rows[0].version;
}

type CommitmentInput = {
  quantity?: number;
  unitPrice?: number;
  receiptFee?: number;
  total?: number;
  status?: string;
};

async function insertCommitment(
  groupId: string,
  termsVersion: number,
  buyerId: string,
  input: CommitmentInput = {},
): Promise<string> {
  const quantity = input.quantity ?? 2;
  const unitPrice = input.unitPrice ?? 2500;
  const receiptFee = input.receiptFee ?? 0;
  const total = input.total ?? unitPrice * quantity + receiptFee;
  const status = input.status ?? 'CONFIRMED';
  const res = await db().query<{ id: string }>(
    `insert into commitments
      (group_id, terms_version, buyer_id, policy_version, quantity, receipt_method,
       unit_price_piastres, receipt_fee_piastres, total_piastres, status)
     values ($1, $2, $3, 1, $4, 'pickup', $5, $6, $7, $8)
     returning id`,
    [groupId, termsVersion, buyerId, quantity, unitPrice, receiptFee, total, status],
  );
  return res.rows[0].id;
}

async function insertWaitlist(
  groupId: string,
  termsVersion: number,
  buyerId: string,
  input: { desired?: number; offered?: number | null; withExpiry?: boolean; status?: string } = {},
): Promise<void> {
  const desired = input.desired ?? 2;
  const offered = input.offered ?? null;
  const withExpiry = input.withExpiry ?? (offered !== null && offered !== undefined);
  const status = input.status ?? 'WAITING';
  await db().query(
    `insert into waitlist_entries (group_id, terms_version, buyer_id, desired_units, offered_units, offer_expires_at, status)
     values ($1, $2, $3, $4, $5, case when $6 then now() + interval '2 days' else null end, $7)`,
    [groupId, termsVersion, buyerId, desired, offered, withExpiry, status],
  );
}

async function insertLink(groupId: string, digest: string, revoked: boolean): Promise<void> {
  await db().query(
    'insert into private_group_links (group_id, token_digest, revoked_at) values ($1, $2, case when $3 then now() else null end)',
    [groupId, digest, revoked],
  );
}

async function insertReview(groupId: string, termsVersion: number, reviewerId: string): Promise<void> {
  await db().query(
    'insert into public_group_reviews (group_id, terms_version, reviewer_id, approved) values ($1, $2, $3, true)',
    [groupId, termsVersion, reviewerId],
  );
}

async function insertSupplierConfirmation(
  groupId: string,
  termsVersion: number,
  organizerId: string,
): Promise<void> {
  await db().query(
    'insert into supplier_confirmations (group_id, terms_version, organizer_id, available, confirmed_at) values ($1, $2, $3, true, now())',
    [groupId, termsVersion, organizerId],
  );
}

async function appliedCount(): Promise<number> {
  let total = 0;
  for (const qualified of ['drizzle.__drizzle_migrations', 'public.__drizzle_migrations']) {
    const exists = await db().query<{ oid: string | null }>('select to_regclass($1)::text as oid', [qualified]);
    if (exists.rows[0].oid) {
      const res = await db().query<{ n: number }>(`select count(*)::int as n from ${qualified}`);
      total += res.rows[0].n;
    }
  }
  return total;
}

before(async () => {
  const explicit = process.env.DB_QA_DATABASE_URL;
  if (!explicit) {
    skipReason = 'DB_QA_DATABASE_URL not set; DB integration QA runs only in the db-qa workflow with the disposable PostgreSQL service';
    return;
  }
  const parsed = new URL(explicit);
  const problems: string[] = [];
  if (parsed.hostname !== qaEndpoint.hostname) problems.push(`host must be ${qaEndpoint.hostname}, received ${parsed.hostname}`);
  if (parsed.port !== qaEndpoint.port) problems.push(`port must be ${qaEndpoint.port}, received ${parsed.port}`);
  if (parsed.pathname !== `/${qaEndpoint.database}`) problems.push(`database must be ${qaEndpoint.database}`);
  if (parsed.username !== qaEndpoint.user) problems.push(`user must be ${qaEndpoint.user}, received ${parsed.username}`);
  if (parsed.password !== qaEndpoint.password) problems.push('credential mismatch for the disposable QA service');
  if (problems.length > 0) {
    throw new Error(`DB_QA_DATABASE_URL does not point at the disposable QA service: ${problems.join('; ')}`);
  }
  pool = new pg.Pool({ connectionString: explicit, max: 1 });
  try {
    await runMigrator();
  } catch (error) {
    applyError = error as PgError;
  }
  client = await pool.connect();
  await client.query('set statement_timeout = 10000');
  await client.query('begin');
});

after(async () => {
  if (client) {
    await client.query('rollback').catch(() => {});
    client.release();
  }
  await pool?.end();
});

test('migration applies cleanly to a fresh database', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) {
    assert.fail(`migration apply failed: SQLSTATE ${applyError.code ?? '?'}: ${applyError.message ?? 'unknown error'}`);
  }
  for (const table of expectedTables) {
    const res = await db().query<{ oid: string | null }>('select to_regclass($1)::text as oid', [`public.${table}`]);
    assert.ok(res.rows[0].oid, `table ${table} missing after migration`);
  }
});

test('second migrator run is a no-op', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  const beforeCount = await appliedCount();
  assert.equal(beforeCount, 1, 'expected exactly one recorded migration');
  await runMigrator();
  assert.equal(await appliedCount(), beforeCount);
});

test('platform policy is a singleton and defaults to closed', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    const created = await db().query<Record<string, unknown>>('insert into platform_policy default values returning *');
    const row = created.rows[0];
    assert.equal(row.id, 1);
    assert.equal(row.version, 1);
    assert.equal(row.buyer_mode, 'account');
    assert.equal(row.organizer_mode, 'account');
    assert.equal(row.guest_pilot_enabled, false);
    assert.equal(row.private_intake, false);
    assert.equal(row.public_intake, false);
    await expectViolation(
      () => db().query('insert into platform_policy (id) values ($1)', [2]),
      '23514', 'policy_singleton',
    );
  });
});

test('guest buyer mode is guarded by the pilot flag', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    await expectViolation(
      () => db().query("insert into platform_policy (id, buyer_mode, guest_pilot_enabled) values (1, 'guest', false)"),
      '23514', 'policy_guest_guard',
    );
    const ok = await db().query<{ id: number }>(
      "insert into platform_policy (id, buyer_mode, guest_pilot_enabled) values (1, 'guest', true) returning id",
    );
    assert.equal(ok.rows[0].id, 1);
  });
});

test('composite foreign keys isolate group and terms version', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    const organizer = await insertUser();
    const buyer = await insertUser();
    const groupWithTerms = await insertGroup(organizer);
    const otherGroup = await insertGroup(organizer);
    await insertTerms(groupWithTerms, { version: 1 });
    await expectViolation(
      () => insertCommitment(groupWithTerms, 2, buyer),
      '23503', 'commitments_group_id_terms_version_group_terms_group_id_version_fk',
    );
    await expectViolation(
      () => insertCommitment(otherGroup, 1, buyer),
      '23503', 'commitments_group_id_terms_version_group_terms_group_id_version_fk',
    );
    await expectViolation(
      () => insertWaitlist(groupWithTerms, 2, buyer),
      '23503', 'waitlist_entries_group_id_terms_version_group_terms_group_id_version_fk',
    );
    await expectViolation(
      () => insertWaitlist(otherGroup, 1, buyer),
      '23503', 'waitlist_entries_group_id_terms_version_group_terms_group_id_version_fk',
    );
    await expectViolation(
      () => insertSupplierConfirmation(groupWithTerms, 2, organizer),
      '23503', 'supplier_confirmations_group_id_terms_version_group_terms_group_id_version_fk',
    );
    await expectViolation(
      () => insertReview(groupWithTerms, 2, organizer),
      '23503', 'public_group_reviews_group_id_terms_version_group_terms_group_id_version_fk',
    );
    await expectViolation(
      () => db().query('insert into current_group_terms (group_id, version) values ($1, 2)', [groupWithTerms]),
      '23503', 'current_group_terms_group_id_version_group_terms_group_id_version_fk',
    );
    await insertCommitment(groupWithTerms, 1, buyer);
  });
});

test('group terms reject invalid capacity, price, receipt options, and blank product', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    const organizer = await insertUser();
    const group = await insertGroup(organizer);
    await expectViolation(() => insertTerms(group, { minimumUnits: 0 }), '23514', 'terms_capacity');
    await expectViolation(() => insertTerms(group, { capacityUnits: 5 }), '23514', 'terms_capacity');
    await expectViolation(() => insertTerms(group, { unitPrice: 0 }), '23514', 'terms_unit_price_range');
    await expectViolation(() => insertTerms(group, { pickupFee: -1 }), '23514', 'terms_receipt_options');
    await expectViolation(() => insertTerms(group, { pickupFee: null, deliveryFee: null }), '23514', 'terms_receipt_options');
    await expectViolation(() => insertTerms(group, { productName: '   ' }), '23514', 'terms_product_nonempty');
    await insertTerms(group, { pickupFee: 0, deliveryFee: null });
    await insertTerms(group, { version: 2, pickupFee: null, deliveryFee: 500 });
  });
});

test('commitment rejects invalid quantity, quote components, and mismatched totals', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    const organizer = await insertUser();
    const buyer = await insertUser();
    const group = await insertGroup(organizer);
    await insertTerms(group, { version: 1 });
    await expectViolation(() => insertCommitment(group, 1, buyer, { quantity: 0 }), '23514', 'commitment_quantity_policy');
    await expectViolation(() => insertCommitment(group, 1, buyer, { unitPrice: 0 }), '23514', 'commitment_quote');
    await expectViolation(() => insertCommitment(group, 1, buyer, { receiptFee: -1 }), '23514', 'commitment_quote');
    await expectViolation(() => insertCommitment(group, 1, buyer, { total: 9999 }), '23514', 'commitment_quote');
    await insertCommitment(group, 1, buyer, { unitPrice: 2500, receiptFee: 50, quantity: 3, total: 7550 });
  });
});

test('only one active commitment per buyer per group', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    const organizer = await insertUser();
    const buyer = await insertUser();
    const group = await insertGroup(organizer);
    await insertTerms(group, { version: 1 });
    await insertCommitment(group, 1, buyer, { quantity: 1 });
    await expectUniqueViolation(
      () => insertCommitment(group, 1, buyer, { quantity: 2 }), 'commitment_one_active_per_buyer',
    );
    await insertCommitment(group, 1, buyer, { quantity: 1, status: 'WITHDRAWN' });
  });
});

test('only one active waitlist entry per buyer per group', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    const organizer = await insertUser();
    const buyer = await insertUser();
    const group = await insertGroup(organizer);
    await insertTerms(group, { version: 1 });
    await insertWaitlist(group, 1, buyer, { desired: 2 });
    await expectUniqueViolation(
      () => insertWaitlist(group, 1, buyer, { desired: 1 }), 'waitlist_one_active_per_buyer',
    );
    await insertWaitlist(group, 1, buyer, { desired: 1, status: 'CANCELLED' });
  });
});

test('waitlist enforces units bounds and offer pairing', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    const organizer = await insertUser();
    const buyer = await insertUser();
    const group = await insertGroup(organizer);
    await insertTerms(group, { version: 1 });
    await expectViolation(() => insertWaitlist(group, 1, buyer, { desired: 0 }), '23514', 'waitlist_units');
    await expectViolation(() => insertWaitlist(group, 1, buyer, { desired: 2, offered: 3 }), '23514', 'waitlist_units');
    await expectViolation(
      () => insertWaitlist(group, 1, buyer, { desired: 2, offered: 1, withExpiry: false }),
      '23514', 'waitlist_offer_pair',
    );
    await expectViolation(
      () => insertWaitlist(group, 1, buyer, { desired: 2, offered: null, status: 'OFFERED' }),
      '23514', 'waitlist_active_offer',
    );
    await insertWaitlist(group, 1, buyer, { desired: 2, offered: 1, withExpiry: true });
  });
});

test('private links reject invalid digests, allow one active link, and rotate after revoke', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    const organizer = await insertUser();
    const group = await insertGroup(organizer);
    const digest = 'a'.repeat(64);
    const otherDigest = 'b'.repeat(64);
    await expectViolation(() => insertLink(group, 'not-a-digest', false), '23514', 'private_link_digest_format');
    await expectViolation(() => insertLink(group, 'A'.repeat(64), false), '23514', 'private_link_digest_format');
    await insertLink(group, digest, false);
    await expectUniqueViolation(() => insertLink(group, otherDigest, false), 'private_link_one_active');
    await db().query('update private_group_links set revoked_at = now() where group_id = $1', [group]);
    await insertLink(group, otherDigest, false);
  });
});

test('public review and supplier evidence bind to the exact terms version', caseOptions, async (t) => {
  if (skipReason) return t.skip(skipReason);
  if (applyError) return t.skip('initial migration apply failed');
  await inCaseFixture(async () => {
    const organizer = await insertUser();
    const reviewer = await insertUser();
    const group = await insertGroup(organizer);
    const otherGroup = await insertGroup(organizer);
    await insertTerms(group, { version: 1 });
    await expectViolation(
      () => insertReview(group, 2, reviewer),
      '23503', 'public_group_reviews_group_id_terms_version_group_terms_group_id_version_fk',
    );
    await expectViolation(
      () => insertReview(otherGroup, 1, reviewer),
      '23503', 'public_group_reviews_group_id_terms_version_group_terms_group_id_version_fk',
    );
    await insertReview(group, 1, reviewer);
    await expectViolation(
      () => insertSupplierConfirmation(group, 2, organizer),
      '23503', 'supplier_confirmations_group_id_terms_version_group_terms_group_id_version_fk',
    );
    await insertSupplierConfirmation(group, 1, organizer);
  });
});
