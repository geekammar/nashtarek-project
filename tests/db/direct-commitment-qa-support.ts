import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { resolveVerifiedAccount } from '../../src/server/auth/accounts.ts';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import type { DirectCommitmentInput } from '../../src/server/commitments/create-direct.ts';

const runSeed = `${Date.now().toString(36)}${process.pid.toString(36)}`;
let fixtureSeq = 0;

export function buyerPrincipal(prefix: string): VerifiedPrincipal {
  fixtureSeq += 1;
  const subject = `qa-b09-${prefix}-${runSeed}-${fixtureSeq}`;
  return {
    provider: `firebase:${subject}`,
    subject,
    evidence: { kind: 'account', verifiedEmail: true, verifiedPhone: false },
  };
}

export const QA_TERMS = {
  version: 1,
  minimumUnits: 1,
  capacityUnits: 10,
  unitPricePiastres: 250_000,
  pickupFeePiastres: 500,
  deliveryFeePiastres: 1_500,
  receiptDescription: 'qa synthetic receipt description',
};

export type GroupFixture = {
  groupId: string;
  organizerId: string;
  token: string;
  tokenDigest: string;
  termsVersion: number;
  capacityUnits: number;
  unitPricePiastres: number;
  pickupFeePiastres: number;
  deliveryFeePiastres: number;
};

// One organizer account plus one OPEN private group with one active bearer link,
// current-version review approval and supplier confirmation.
export async function openPrivateGroup(pool: Pool, capacityUnits = QA_TERMS.capacityUnits): Promise<GroupFixture> {
  const organizer = await resolveVerifiedAccount(pool, buyerPrincipal('organizer'));
  if (!organizer.ok) throw new Error(`fixture organizer unavailable: ${organizer.reason}`);
  const token = randomBytes(32).toString('base64url');
  const tokenDigest = createHash('sha256').update(token).digest('hex');
  const created = await pool.query<{ id: string }>(
    `WITH g AS (
       INSERT INTO groups (organizer_id, visibility, status)
       VALUES ($1, 'private', 'OPEN') RETURNING id
     ), t AS (
       INSERT INTO group_terms (group_id, version, product_name, specifications, minimum_units,
         capacity_units, cutoff_at, unit_price_piastres, pickup_fee_piastres, delivery_fee_piastres, receipt_description)
       SELECT g.id, 1, 'qa synthetic product', 'qa synthetic specifications', 1,
         $2, now() + interval '1 day', 250000, 500, 1500, 'qa synthetic receipt description'
       FROM g RETURNING group_id
     ), pointer AS (
       INSERT INTO current_group_terms (group_id, version)
       SELECT group_id, 1 FROM t RETURNING group_id
     ), link AS (
       INSERT INTO private_group_links (group_id, token_digest)
       SELECT group_id, $3 FROM t RETURNING group_id
     ), review AS (
       INSERT INTO public_group_reviews (group_id, terms_version, reviewer_id, approved)
       SELECT group_id, 1, $1, true FROM t RETURNING group_id
     ), supplier AS (
       INSERT INTO supplier_confirmations (group_id, terms_version, organizer_id, available, confirmed_at)
       SELECT group_id, 1, $1, true, now() FROM review RETURNING group_id
     )
     SELECT group_id AS id FROM link`,
    [organizer.userId, capacityUnits, tokenDigest],
  );
  if (created.rowCount !== 1) throw new Error('private group fixture unavailable');
  return {
    groupId: created.rows[0].id,
    organizerId: organizer.userId,
    token,
    tokenDigest,
    termsVersion: 1,
    capacityUnits,
    unitPricePiastres: QA_TERMS.unitPricePiastres,
    pickupFeePiastres: QA_TERMS.pickupFeePiastres,
    deliveryFeePiastres: QA_TERMS.deliveryFeePiastres,
  };
}

export async function openPublicGroup(pool: Pool, capacityUnits = QA_TERMS.capacityUnits): Promise<GroupFixture> {
  const organizer = await resolveVerifiedAccount(pool, buyerPrincipal('organizer'));
  if (!organizer.ok) throw new Error(`fixture organizer unavailable: ${organizer.reason}`);
  const created = await pool.query<{ id: string }>(
    `WITH g AS (
       INSERT INTO groups (organizer_id, visibility, status)
       VALUES ($1, 'public', 'OPEN') RETURNING id
     ), t AS (
       INSERT INTO group_terms (group_id, version, product_name, specifications, minimum_units,
         capacity_units, cutoff_at, unit_price_piastres, pickup_fee_piastres, delivery_fee_piastres, receipt_description)
       SELECT g.id, 1, 'qa synthetic product', 'qa synthetic specifications', 1,
         $2, now() + interval '1 day', 250000, 500, 1500, 'qa synthetic receipt description'
       FROM g RETURNING group_id
     ), pointer AS (
       INSERT INTO current_group_terms (group_id, version)
       SELECT group_id, 1 FROM t RETURNING group_id
     ), review AS (
       INSERT INTO public_group_reviews (group_id, terms_version, reviewer_id, approved)
       SELECT group_id, 1, true FROM t RETURNING group_id
     ), supplier AS (
       INSERT INTO supplier_confirmations (group_id, terms_version, organizer_id, available, confirmed_at)
       SELECT group_id, 1, $1, true, now() FROM review RETURNING group_id
     )
     SELECT group_id AS id FROM supplier`,
    [organizer.userId, capacityUnits],
  );
  if (created.rowCount !== 1) throw new Error('public group fixture unavailable');
  return {
    groupId: created.rows[0].id,
    organizerId: organizer.userId,
    token: '',
    tokenDigest: '',
    termsVersion: 1,
    capacityUnits,
    unitPricePiastres: QA_TERMS.unitPricePiastres,
    pickupFeePiastres: QA_TERMS.pickupFeePiastres,
    deliveryFeePiastres: QA_TERMS.deliveryFeePiastres,
  };
}

export async function resolvedBuyer(pool: Pool, prefix: string): Promise<{ userId: string; principal: VerifiedPrincipal }> {
  const principal = buyerPrincipal(prefix);
  const resolved = await resolveVerifiedAccount(pool, principal);
  if (!resolved.ok) throw new Error(`fixture buyer unavailable: ${resolved.reason}`);
  return { userId: resolved.userId, principal };
}

export function commitInput(group: GroupFixture, buyerId: string, overrides: Partial<DirectCommitmentInput> = {}): DirectCommitmentInput {
  return {
    groupId: group.groupId,
    termsVersion: group.termsVersion,
    quantity: 2,
    receiptMethod: 'pickup',
    expectedTotalPiastres: 2 * 250_000 + 500,
    privateLinkToken: group.token,
    contact: { name: 'qa buyer', phone: '+201000000001' },
    ...overrides,
  };
}

const watchedTables = [
  'users', 'identities', 'groups', 'group_terms', 'current_group_terms',
  'private_group_links', 'commitments', 'commitment_contacts',
  'public_group_reviews', 'supplier_confirmations', 'waitlist_entries',
] as const;

export type TableCounts = Record<(typeof watchedTables)[number], number>;

export async function snapshotCounts(pool: Pool): Promise<TableCounts> {
  const client = await pool.connect();
  try {
    const counts = {} as TableCounts;
    for (const table of watchedTables) {
      const res = await client.query(`select count(*)::int as n from ${table}`);
      counts[table] = res.rows[0].n;
    }
    return counts;
  } finally {
    client.release();
  }
}

export async function contactInsertionFails(pool: Pool, groupId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(
      `create function qa_b09_fail_contact() returns trigger as $$
         begin
           if exists (select 1 from commitments c where c.id = new.commitment_id and c.group_id = $1) then
             raise exception 'qa b09 injected contact failure';
           end if;
           return new;
         end;
       $$ language plpgsql`,
      [groupId],
    );
    await client.query(
      'create trigger qa_b09_contact_fail before insert on commitment_contacts for each row execute function qa_b09_fail_contact()',
    );
  } finally {
    client.release();
  }
}

export async function removeContactFailureTrigger(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('drop trigger if exists qa_b09_contact_fail on commitment_contacts');
    await client.query('drop function if exists qa_b09_fail_contact()');
  } finally {
    client.release();
  }
}

export async function resetPolicy(pool: Pool): Promise<TableCounts> {
  await pool.query(
    `insert into platform_policy (id, version, buyer_mode, organizer_mode, guest_pilot_enabled, private_intake, public_intake)
     values (1, 1, 'account', 'account', false, true, true)
     on conflict (id) do update set version = 1, buyer_mode = 'account', organizer_mode = 'account',
       guest_pilot_enabled = false, private_intake = true, public_intake = true`,
  );
  return snapshotCounts(pool);
}
