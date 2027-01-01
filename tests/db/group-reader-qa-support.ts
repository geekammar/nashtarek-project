import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { VisibleGroup } from '../../src/server/groups/read-visible.ts';

// The exact anonymous projection contract: no token, digest, organizer or buyer
// identity, contact, policy version or review internals may appear as a key.
export const READER_DTO_KEYS = [
  'availableUnits',
  'capacityUnits',
  'commitmentIntake',
  'committedUnits',
  'cutoffAt',
  'deliveryFeePiastres',
  'groupId',
  'minimumUnits',
  'pickupFeePiastres',
  'productName',
  'receiptDescription',
  'specifications',
  'termsVersion',
  'unitPricePiastres',
  'visibility',
];

export function assertReaderDto(group: VisibleGroup, label: string): void {
  assert.deepEqual(Object.keys(group).sort(), READER_DTO_KEYS, `${label}: exact anonymous DTO keys`);
  for (const key of READER_DTO_KEYS) {
    const value: unknown = (group as Record<string, unknown>)[key];
    const primitive = value === null || ['string', 'number', 'boolean'].includes(typeof value);
    assert.ok(primitive, `${label}: DTO field ${key} must be a primitive or null`);
  }
  assert.equal(typeof group.groupId, 'string');
  assert.ok(!Number.isNaN(Date.parse(group.cutoffAt)), `${label}: cutoffAt must be an ISO timestamp`);
  assert.ok(
    ['AVAILABLE', 'FULL', 'CLOSED', 'DEADLINE_PASSED'].includes(group.commitmentIntake),
    `${label}: commitmentIntake must use the documented enum`,
  );
}

export function assertNoLeak(payload: unknown, secrets: readonly string[], label: string): void {
  const text = JSON.stringify(payload) ?? '';
  for (const secret of secrets) {
    if (secret.length > 0) {
      assert.ok(!text.includes(secret), `${label}: secret material leaked into result`);
    }
  }
}

export function countDiff<K extends string>(before: Record<K, number>, after: Record<K, number>): Record<K, number> {
  const diff = {} as Record<K, number>;
  for (const table of Object.keys(before) as K[]) {
    diff[table] = after[table] - before[table];
  }
  return diff;
}

export async function insertCommitmentFixture(
  pool: Pool,
  group: { groupId: string; termsVersion: number; unitPricePiastres: number },
  buyerId: string,
  options: { quantity: number; status?: string; termsVersion?: number },
): Promise<void> {
  const version = options.termsVersion ?? group.termsVersion;
  const status = options.status ?? 'CONFIRMED';
  const res = await pool.query(
    `insert into commitments
       (group_id, terms_version, buyer_id, policy_version, quantity, receipt_method,
        unit_price_piastres, receipt_fee_piastres, total_piastres, status)
     values ($1, $2, $3, 1, $4, 'pickup', $5, 0, $5::bigint * $4::integer, $6::commitment_status)`,
    [group.groupId, version, buyerId, options.quantity, group.unitPricePiastres, status],
  );
  if (res.rowCount !== 1) throw new Error('commitment fixture unavailable');
}

export async function addLinkToPublicGroup(pool: Pool, groupId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('hex');
  const res = await pool.query('insert into private_group_links (group_id, token_digest) values ($1, $2)', [groupId, digest]);
  if (res.rowCount !== 1) throw new Error('public group link fixture unavailable');
  return token;
}

export type ActiveLinkState = Readonly<{
  digest: string | null;
  revokedAt: Date | null;
  links: number;
}>;

export async function activeLinkState(pool: Pool, groupId: string): Promise<ActiveLinkState> {
  const res = await pool.query<{
    digest: string | null;
    revoked_at: Date | null;
    links: string;
  }>(
    `select
       (select token_digest from private_group_links
         where group_id = $1 and revoked_at is null
         order by created_at desc limit 1) as digest,
       (select l2.revoked_at from private_group_links l2
         where l2.token_digest = (select token_digest from private_group_links
           where group_id = $1 and revoked_at is null order by created_at desc limit 1)) as revoked_at,
       (select count(*) from private_group_links where group_id = $1)::text as links`,
    [groupId],
  );
  const row = res.rows[0];
  return { digest: row.digest ?? null, revokedAt: row.revoked_at ?? null, links: Number(row.links) };
}

// A private OPEN group whose unit price is the largest the schema allows, so that
// pricing the full capacity overflows MAX_SAFE_INTEGER and must fail closed.
export async function maximumPricePrivateGroup(pool: Pool, organizerId: string): Promise<{ groupId: string; token: string; termsVersion: number }> {
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('hex');
  const created = await pool.query<{ id: string }>(
    `with g as (
       insert into groups (organizer_id, visibility, status) values ($1, 'private', 'OPEN') returning id
     ), t as (
       insert into group_terms
         (group_id, version, product_name, specifications, minimum_units, capacity_units, cutoff_at,
          unit_price_piastres, pickup_fee_piastres, delivery_fee_piastres, receipt_description)
       select g.id, 1, 'qa b11 maximum price product', 'qa b11 synthetic specifications', 1, 10,
              now() + interval '1 day', 9007199254740991, 0, null, 'qa b11 synthetic receipt'
       from g returning group_id
     ), pointer as (
       insert into current_group_terms (group_id, version) select group_id, 1 from t returning group_id
     ), link as (
       insert into private_group_links (group_id, token_digest) select group_id, $2 from t returning group_id
     )
     select group_id as id from link`,
    [organizerId, digest],
  );
  if (created.rowCount !== 1) throw new Error('maximum price fixture unavailable');
  return { groupId: created.rows[0].id, token, termsVersion: 1 };
}
