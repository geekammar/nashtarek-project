import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import type { AccountPage, AccountPageCursor } from '../../src/server/account/read-my-activity.ts';

// B13 account activity QA fixtures. Everything is fixture-scoped and synthetic:
// unique per-run digests, explicit exact DB timestamps and no cleanup beyond
// this suite's own rows. The ephemeral QA database is discarded after the run.

export const COMMITMENT_DTO_KEYS = [
  'commitmentId', 'groupId', 'groupStatus', 'visibility', 'status', 'termsVersion',
  'productName', 'quantity', 'receiptMethod', 'unitPricePiastres', 'receiptFeePiastres',
  'totalPiastres', 'confirmedAt', 'updatedAt', 'cutoffAt',
].sort();

export const ORGANIZER_DTO_KEYS = [
  'groupId', 'status', 'visibility', 'termsVersion', 'productName', 'minimumUnits',
  'capacityUnits', 'cutoffAt', 'createdAt', 'unitPricePiastres', 'pickupFeePiastres',
  'deliveryFeePiastres', 'committedUnits', 'lockedUnits', 'privateLinkActive',
].sort();

export function expectPageOk<T>(result: AccountPage<T>, label: string): { items: readonly T[]; nextCursor: AccountPageCursor | null } {
  if (!result.ok) assert.fail(`${label}: expected a page, got ${JSON.stringify(result)}`);
  assert.deepEqual(Object.keys(result).sort(), ['items', 'nextCursor', 'ok'], `${label}: page shape`);
  return result;
}

export function expectDenied(result: { ok: boolean; reason?: string }, reason: string, label: string): void {
  if (result.ok) assert.fail(`${label}: expected denial ${reason}, got success`);
  assert.equal(result.reason, reason, label);
  assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason'], `${label}: denial shape`);
}

// Pool stub that refuses every query. With valid input the services must fail
// closed with DB_UNAVAILABLE; with invalid input validation happens before the
// pool is touched, so the stub proves the pool was never called at all.
export function refusingPool(): Pool {
  return {
    query: async () => {
      throw new Error('qa injected pool failure');
    },
  } as unknown as Pool;
}

export type FixtureGroupOptions = Readonly<{
  visibility?: 'private' | 'public';
  productName?: string;
  minimumUnits?: number;
  capacityUnits?: number;
  unitPricePiastres?: number;
  pickupFeePiastres?: number | null;
  deliveryFeePiastres?: number | null;
}>;

// One OPEN group for a known fixture organizer id, with terms, current pointer
// and (private only) one active bearer link. No service calls: the organizer
// account is provided by the caller.
export async function fixtureGroup(pool: Pool, organizerId: string, options: FixtureGroupOptions = {}) {
  const visibility = options.visibility ?? 'private';
  const productName = options.productName ?? 'qa b13 synthetic product';
  const minimumUnits = options.minimumUnits ?? 1;
  const capacityUnits = options.capacityUnits ?? 10;
  const unitPricePiastres = options.unitPricePiastres ?? 250_000;
  const pickupFeePiastres = options.pickupFeePiastres ?? 500;
  const deliveryFeePiastres = options.deliveryFeePiastres === undefined ? 1_500 : options.deliveryFeePiastres;
  const token = randomBytes(32).toString('base64url');
  const tokenDigest = createHash('sha256').update(token).digest('hex');
  const created = await pool.query<{ id: string }>(
    `WITH g AS (
       INSERT INTO groups (organizer_id, visibility, status) VALUES ($1, $2, 'OPEN') RETURNING id
     ), t AS (
       INSERT INTO group_terms (group_id, version, product_name, specifications, minimum_units,
         capacity_units, cutoff_at, unit_price_piastres, pickup_fee_piastres, delivery_fee_piastres, receipt_description)
       SELECT g.id, 1, $3, 'qa b13 synthetic specifications', $4, $5, now() + interval '1 day', $6, $7, $8,
         'qa b13 synthetic receipt description'
       FROM g RETURNING group_id
     ), pointer AS (
       INSERT INTO current_group_terms (group_id, version) SELECT group_id, 1 FROM t RETURNING group_id
     ), link AS (
       INSERT INTO private_group_links (group_id, token_digest)
       SELECT group_id, $9 FROM t WHERE $9::text IS NOT NULL RETURNING group_id
     )
     SELECT group_id AS id FROM pointer`,
    [organizerId, visibility, productName, minimumUnits, capacityUnits, unitPricePiastres,
      pickupFeePiastres, deliveryFeePiastres, visibility === 'private' ? tokenDigest : null],
  );
  if (created.rowCount !== 1) throw new Error('fixture group unavailable');
  return {
    groupId: created.rows[0].id,
    organizerId,
    token: visibility === 'private' ? token : '',
    tokenDigest: visibility === 'private' ? tokenDigest : '',
    termsVersion: 1,
    capacityUnits,
    unitPricePiastres,
    pickupFeePiastres,
    deliveryFeePiastres,
  };
}

// Exact microsecond fixture timestamps; the suites compare the service output
// against these strings, so the cursor and DTO precision are provable.
export function microTimestamp(index: number): string {
  const micros = Math.trunc(index);
  if (!Number.isSafeInteger(micros) || micros < 0 || micros > 999_999) {
    throw new Error('fixture timestamp index must be a microsecond offset below one second');
  }
  return `2027-03-04T05:06:07.${String(micros).padStart(6, '0')}Z`;
}

export async function setCommitmentTimestamps(pool: Pool, commitmentId: string, at: string): Promise<void> {
  const res = await pool.query(
    'update commitments set confirmed_at = $2::timestamptz, updated_at = $2::timestamptz where id = $1',
    [commitmentId, at],
  );
  if (res.rowCount !== 1) throw new Error('commitment timestamp fixture unavailable');
}

export async function setGroupCreatedAt(pool: Pool, groupId: string, at: string): Promise<void> {
  const res = await pool.query('update groups set created_at = $2::timestamptz where id = $1', [groupId, at]);
  if (res.rowCount !== 1) throw new Error('group created_at fixture unavailable');
}

export async function setCommittedProductName(pool: Pool, groupId: string, version: number, productName: string): Promise<void> {
  const res = await pool.query('update group_terms set product_name = $3 where group_id = $1 and version = $2', [groupId, version, productName]);
  if (res.rowCount !== 1) throw new Error('terms rename fixture unavailable');
}

export async function revokeActiveLink(pool: Pool, groupId: string): Promise<void> {
  const res = await pool.query(
    'update private_group_links set revoked_at = now() where group_id = $1 and revoked_at is null',
    [groupId],
  );
  if ((res.rowCount ?? 0) < 1) throw new Error('active link fixture unavailable');
}

export async function removeCurrentTermsPointer(pool: Pool, groupId: string): Promise<void> {
  const res = await pool.query('delete from current_group_terms where group_id = $1', [groupId]);
  if (res.rowCount !== 1) throw new Error('terms pointer fixture unavailable');
}

// Deterministic page walk with a hard bound, so a broken cursor contract
// surfaces as an assertion instead of an endless loop.
export async function walkPages<T>(
  fetchPage: (request: { limit: number; cursor?: AccountPageCursor }) => Promise<AccountPage<T>>,
  limit: number,
  label: string,
): Promise<{ items: T[]; pages: number; cursors: Array<AccountPageCursor | null> }> {
  const items: T[] = [];
  const cursors: Array<AccountPageCursor | null> = [];
  let cursor: AccountPageCursor | undefined;
  for (let page = 0; page < 100; page += 1) {
    const result = expectPageOk(await fetchPage({ limit, cursor }), `${label} page ${page}`);
    items.push(...result.items);
    cursors.push(result.nextCursor);
    if (result.nextCursor === null) return { items, pages: page + 1, cursors };
    cursor = result.nextCursor;
  }
  assert.fail(`${label}: pagination did not terminate within 100 pages`);
}

export function assertNoLeak(value: unknown, secrets: readonly string[], label: string): void {
  const serialized = JSON.stringify(value) ?? '';
  for (const secret of secrets) {
    if (secret) assert.ok(!serialized.includes(secret), `${label}: leaked forbidden material`);
  }
}

export function assertSortedPage<T extends object>(
  items: readonly T[],
  stampKey: 'confirmedAt' | 'createdAt',
  idKey: 'commitmentId' | 'groupId',
  label: string,
): void {
  const stampOf = (item: T): string => String((item as unknown as Record<string, unknown>)[stampKey]);
  const idOf = (item: T): string => String((item as unknown as Record<string, unknown>)[idKey]);
  for (let index = 1; index < items.length; index += 1) {
    const stampOrder = stampOf(items[index - 1]).localeCompare(stampOf(items[index]));
    if (stampOrder < 0) assert.fail(`${label}: page order must descend by ${stampKey}`);
    if (stampOrder === 0 && idOf(items[index - 1]) <= idOf(items[index])) {
      assert.fail(`${label}: ties must descend by ${idKey}`);
    }
  }
}
