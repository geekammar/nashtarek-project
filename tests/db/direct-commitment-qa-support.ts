import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { resolveVerifiedAccount } from '../../src/server/auth/accounts.ts';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import type { DirectCommitmentInput } from '../../src/server/commitments/create-direct.ts';
import { qaEndpointProblem } from './account-draft-qa-support.ts';

const runSeed = `${Date.now().toString(36)}${process.pid.toString(36)}`;
let fixtureSeq = 0;

// Same guarded QA endpoint contract as the earlier suites, with the B09 corrections:
// only the disposable QA endpoint is accepted, and URLs carrying query strings,
// fragments or non-postgres schemes (possible pg override parameters) fail closed
// before any connection attempt. A missing variable remains the only legitimate
// ordinary-CI skip; an invalid value throws before any client is created.
const postgresSchemes = new Set(['postgres:', 'postgresql:']);

export function b09EndpointProblem(raw: string | undefined): string {
  if (!raw) return qaEndpointProblem(raw);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('DB_QA_DATABASE_URL is not a valid URL; refusing to connect');
  }
  if (!postgresSchemes.has(parsed.protocol)) {
    throw new Error(`DB_QA_DATABASE_URL must use the postgres scheme, received ${parsed.protocol}`);
  }
  if (parsed.search) throw new Error('DB_QA_DATABASE_URL must not carry query parameters (pg override parameters are forbidden)');
  if (parsed.hash) throw new Error('DB_QA_DATABASE_URL must not carry a fragment');
  return qaEndpointProblem(raw);
}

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
  deliveryFeePiastres: number | null;
};

export type PrivateGroupOptions = Readonly<{
  capacityUnits?: number;
  deliveryFeePiastres?: number | null;
}>;

// One organizer account plus one OPEN private group with one active bearer link.
// Approval rows are public-group concerns and are deliberately absent here.
export async function openPrivateGroup(pool: Pool, options: PrivateGroupOptions = {}): Promise<GroupFixture> {
  const organizer = await resolveVerifiedAccount(pool, buyerPrincipal('organizer'));
  if (!organizer.ok) throw new Error(`fixture organizer unavailable: ${organizer.reason}`);
  const capacityUnits = options.capacityUnits ?? QA_TERMS.capacityUnits;
  const deliveryFeePiastres = options.deliveryFeePiastres === undefined ? QA_TERMS.deliveryFeePiastres : options.deliveryFeePiastres;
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
         $2, now() + interval '1 day', $3, $4, $5, 'qa synthetic receipt description'
       FROM g RETURNING group_id
     ), pointer AS (
       INSERT INTO current_group_terms (group_id, version)
       SELECT group_id, 1 FROM t RETURNING group_id
     ), link AS (
       INSERT INTO private_group_links (group_id, token_digest)
       SELECT group_id, $6 FROM t RETURNING group_id
     )
     SELECT group_id AS id FROM link`,
    [organizer.userId, capacityUnits, QA_TERMS.unitPricePiastres, QA_TERMS.pickupFeePiastres, deliveryFeePiastres, tokenDigest],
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
    deliveryFeePiastres,
  };
}

export type PublicGroupOptions = Readonly<{
  capacityUnits?: number;
  review?: 'current' | 'rejected' | 'stale' | 'missing';
  supplier?: 'current' | 'unavailable' | 'stale' | 'wrongOrganizer' | 'future' | 'missing';
}>;

// One OPEN public group whose current terms version and approval evidence are
// configured independently, so each approval gate can be exercised in isolation.
export async function openPublicGroup(pool: Pool, options: PublicGroupOptions = {}): Promise<GroupFixture> {
  const organizer = await resolveVerifiedAccount(pool, buyerPrincipal('organizer'));
  if (!organizer.ok) throw new Error(`fixture organizer unavailable: ${organizer.reason}`);
  const review = options.review ?? 'current';
  const supplier = options.supplier ?? 'current';
  const termsVersion = review === 'stale' || supplier === 'stale' ? 2 : 1;
  const capacityUnits = options.capacityUnits ?? QA_TERMS.capacityUnits;
  const created = await pool.query<{ id: string }>(
    `insert into groups (organizer_id, visibility, status) values ($1, 'public', 'OPEN') returning id`,
    [organizer.userId],
  );
  if (created.rowCount !== 1) throw new Error('public group fixture unavailable');
  const groupId = created.rows[0].id;
  for (const version of termsVersion === 2 ? [1, 2] : [1]) {
    await pool.query(
      `insert into group_terms (group_id, version, product_name, specifications, minimum_units,
         capacity_units, cutoff_at, unit_price_piastres, pickup_fee_piastres, delivery_fee_piastres, receipt_description)
       values ($1, $2, 'qa synthetic product', 'qa synthetic specifications', 1,
         $3, now() + interval '1 day', $4, $5, $6, 'qa synthetic receipt description')`,
      [groupId, version, capacityUnits, QA_TERMS.unitPricePiastres, QA_TERMS.pickupFeePiastres, QA_TERMS.deliveryFeePiastres],
    );
  }
  await pool.query('insert into current_group_terms (group_id, version) values ($1, $2)', [groupId, termsVersion]);
  const reviewVersion = review === 'stale' ? 1 : termsVersion;
  if (review !== 'missing') {
    await pool.query(
      'insert into public_group_reviews (group_id, terms_version, reviewer_id, approved) values ($1, $2, $3, $4)',
      [groupId, reviewVersion, organizer.userId, review === 'current'],
    );
  }
  const supplierVersion = supplier === 'stale' ? 1 : termsVersion;
  if (supplier !== 'missing') {
    let supplierOrganizerId = organizer.userId;
    if (supplier === 'wrongOrganizer') {
      const other = await resolveVerifiedAccount(pool, buyerPrincipal('other-organizer'));
      if (!other.ok) throw new Error(`fixture other organizer unavailable: ${other.reason}`);
      supplierOrganizerId = other.userId;
    }
    const confirmedAt = supplier === 'future' ? "now() + interval '1 hour'" : 'now()';
    await pool.query(
      `insert into supplier_confirmations (group_id, terms_version, organizer_id, available, confirmed_at)
       values ($1, $2, $3, $4, ${confirmedAt})`,
      [groupId, supplierVersion, supplierOrganizerId, supplier !== 'unavailable'],
    );
  }
  return {
    groupId,
    organizerId: organizer.userId,
    token: '',
    tokenDigest: '',
    termsVersion,
    capacityUnits,
    unitPricePiastres: QA_TERMS.unitPricePiastres,
    pickupFeePiastres: QA_TERMS.pickupFeePiastres,
    deliveryFeePiastres: QA_TERMS.deliveryFeePiastres,
  };
}

// Adds a new terms version with identical commercial terms and moves the current pointer to it.
export async function bumpTermsVersion(pool: Pool, group: GroupFixture): Promise<GroupFixture> {
  const nextVersion = group.termsVersion + 1;
  await pool.query(
    `insert into group_terms (group_id, version, product_name, specifications, minimum_units,
       capacity_units, cutoff_at, unit_price_piastres, pickup_fee_piastres, delivery_fee_piastres, receipt_description)
     select group_id, $2, product_name, specifications, minimum_units, capacity_units, cutoff_at,
       unit_price_piastres, pickup_fee_piastres, delivery_fee_piastres, receipt_description
     from group_terms where group_id = $1 and version = $3`,
    [group.groupId, nextVersion, group.termsVersion],
  );
  await pool.query('update current_group_terms set version = $2 where group_id = $1', [group.groupId, nextVersion]);
  return { ...group, termsVersion: nextVersion };
}

export type WaitlistFixture = Readonly<{
  status: 'WAITING' | 'OFFERED';
  desiredUnits: number;
  offeredUnits?: number;
  offerExpiresAt?: 'future' | 'past';
}>;

export async function insertWaitlistEntry(pool: Pool, group: GroupFixture, buyerId: string, entry: WaitlistFixture): Promise<string> {
  if (entry.status === 'OFFERED' && (entry.offeredUnits === undefined || !entry.offerExpiresAt)) {
    throw new Error('OFFERED waitlist fixtures need offered_units and offer_expires_at');
  }
  const offerExpiresSql = entry.offerExpiresAt === 'future' ? "now() + interval '1 hour'"
    : entry.offerExpiresAt === 'past' ? "now() - interval '1 hour'" : 'null';
  const created = await pool.query<{ id: string }>(
    `insert into waitlist_entries (group_id, terms_version, buyer_id, desired_units, offered_units, offer_expires_at, status)
     values ($1, $2, $3, $4, $5, ${offerExpiresSql}, $6) returning id`,
    [group.groupId, group.termsVersion, buyerId, entry.desiredUnits, entry.status === 'OFFERED' ? entry.offeredUnits : null, entry.status],
  );
  if (created.rowCount !== 1) throw new Error('waitlist fixture unavailable');
  return created.rows[0].id;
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

export type PolicySnapshot = {
  version: number;
  buyerMode: string;
  organizerMode: string;
  guestPilotEnabled: boolean;
  privateIntake: boolean;
  publicIntake: boolean;
};

export async function capturePolicy(pool: Pool): Promise<PolicySnapshot | null> {
  const res = await pool.query<PolicySnapshot>(
    `select version, buyer_mode as "buyerMode", organizer_mode as "organizerMode",
       guest_pilot_enabled as "guestPilotEnabled", private_intake as "privateIntake", public_intake as "publicIntake"
     from platform_policy where id = 1`,
  );
  return res.rows[0] ?? null;
}

// Establishes the suite's known-open singleton policy (earlier QA suites in the same
// job close intake) and returns the resulting row as the restore snapshot for the
// whole run. Restores themselves always write back a captured row snapshot.
export async function ensureBaselinePolicy(pool: Pool): Promise<PolicySnapshot> {
  await pool.query(
    `insert into platform_policy (id, version, buyer_mode, organizer_mode, guest_pilot_enabled, private_intake, public_intake)
     values (1, 1, 'account', 'account', false, true, true)
     on conflict (id) do update set version = 1, buyer_mode = 'account', organizer_mode = 'account',
       guest_pilot_enabled = false, private_intake = true, public_intake = true, updated_at = now()`,
  );
  const snapshot = await capturePolicy(pool);
  if (!snapshot) throw new Error('platform policy row unavailable');
  return snapshot;
}

export async function updatePolicy(pool: Pool, changes: Partial<PolicySnapshot>): Promise<void> {
  await pool.query(
    `update platform_policy set
       version = coalesce($1, version), buyer_mode = coalesce($2, buyer_mode), organizer_mode = coalesce($3, organizer_mode),
       guest_pilot_enabled = coalesce($4, guest_pilot_enabled), private_intake = coalesce($5, private_intake),
       public_intake = coalesce($6, public_intake), updated_at = now()
     where id = 1`,
    [changes.version ?? null, changes.buyerMode ?? null, changes.organizerMode ?? null,
      changes.guestPilotEnabled ?? null, changes.privateIntake ?? null, changes.publicIntake ?? null],
  );
}

// Restores the captured original policy row (upsert, so a deleted row returns too).
export async function restorePolicy(pool: Pool, snapshot: PolicySnapshot): Promise<void> {
  await pool.query(
    `insert into platform_policy (id, version, buyer_mode, organizer_mode, guest_pilot_enabled, private_intake, public_intake)
     values (1, $1, $2, $3, $4, $5, $6)
     on conflict (id) do update set version = excluded.version, buyer_mode = excluded.buyer_mode,
       organizer_mode = excluded.organizer_mode, guest_pilot_enabled = excluded.guest_pilot_enabled,
       private_intake = excluded.private_intake, public_intake = excluded.public_intake, updated_at = now()`,
    [snapshot.version, snapshot.buyerMode, snapshot.organizerMode, snapshot.guestPilotEnabled, snapshot.privateIntake, snapshot.publicIntake],
  );
}

function contactFailureTag(groupId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(groupId)) throw new Error('fixture group id required for the isolated trigger');
  return groupId.replaceAll('-', '').slice(0, 16);
}

// Scoped, uniquely named trigger that fails contact insertion only for commitments
// belonging to the given fixture group. The group id is embedded as a validated SQL
// literal because pg parameters cannot be referenced inside a PL/pgSQL dollar-quoted body.
export async function contactInsertionFails(pool: Pool, groupId: string): Promise<void> {
  const tag = contactFailureTag(groupId);
  const functionName = `qa_b09_fail_contact_${tag}`;
  const triggerName = `qa_b09_contact_fail_${tag}`;
  const client = await pool.connect();
  try {
    await client.query(`drop trigger if exists ${triggerName} on commitment_contacts`);
    await client.query(`drop function if exists ${functionName}()`);
    await client.query(
      `create function ${functionName}() returns trigger as $qa_b09_trigger$
         begin
           if exists (select 1 from commitments c where c.id = new.commitment_id and c.group_id = '${groupId}') then
             raise exception 'qa b09 injected contact failure';
           end if;
           return new;
         end;
       $qa_b09_trigger$ language plpgsql`,
    );
    await client.query(`create trigger ${triggerName} before insert on commitment_contacts for each row execute function ${functionName}()`);
  } finally {
    client.release();
  }
}

export async function removeContactFailureTrigger(pool: Pool, groupId: string): Promise<void> {
  const tag = contactFailureTag(groupId);
  const client = await pool.connect();
  try {
    await client.query(`drop trigger if exists qa_b09_contact_fail_${tag} on commitment_contacts`);
    await client.query(`drop function if exists qa_b09_fail_contact_${tag}()`);
  } finally {
    client.release();
  }
}
