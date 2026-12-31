import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { CreateDraftInput } from '../../src/server/groups/create-draft.ts';
import { createGroupDraft } from '../../src/server/groups/create-draft.ts';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import { buyerPrincipal } from './direct-commitment-qa-support.ts';

export const B10_TERMS = {
  productName: 'qa b10 synthetic product',
  specifications: 'qa b10 synthetic specifications',
  minimumUnits: 1,
  capacityUnits: 10,
  unitPricePiastres: 250_000,
  pickupFeePiastres: 500,
  deliveryFeePiastres: 1_500,
  receiptDescription: 'qa b10 synthetic receipt description',
};

export type DraftFixture = Readonly<{
  groupId: string;
  organizerId: string;
  organizerPrincipal: VerifiedPrincipal;
  termsVersion: number;
  capacityUnits: number;
  unitPricePiastres: number;
  pickupFeePiastres: number;
  deliveryFeePiastres: number | null;
}>;

// One verified organizer plus one DRAFT group created through the actual
// createGroupDraft service, so every published fixture starts from real service state.
export async function draftGroup(pool: Pool, principal: VerifiedPrincipal, overrides: Partial<CreateDraftInput> = {}): Promise<DraftFixture> {
  const input: CreateDraftInput = {
    productName: B10_TERMS.productName,
    specifications: B10_TERMS.specifications,
    minimumUnits: B10_TERMS.minimumUnits,
    capacityUnits: B10_TERMS.capacityUnits,
    cutoffAt: new Date(Date.now() + 86_400_000),
    unitPricePiastres: B10_TERMS.unitPricePiastres,
    pickupFeePiastres: B10_TERMS.pickupFeePiastres,
    deliveryFeePiastres: B10_TERMS.deliveryFeePiastres,
    receiptDescription: B10_TERMS.receiptDescription,
    visibility: 'private',
    ...overrides,
  };
  const created = await createGroupDraft(pool, principal, input);
  if (!created.ok) throw new Error(`draft fixture unavailable: ${created.reason}`);
  const organizer = await pool.query<{ organizer_id: string }>('select organizer_id from groups where id = $1', [created.groupId]);
  if (organizer.rowCount !== 1) throw new Error('draft fixture organizer row unavailable');
  return {
    groupId: created.groupId,
    organizerId: organizer.rows[0].organizer_id,
    organizerPrincipal: principal,
    termsVersion: created.termsVersion,
    capacityUnits: input.capacityUnits,
    unitPricePiastres: input.unitPricePiastres,
    pickupFeePiastres: input.pickupFeePiastres ?? 0,
    deliveryFeePiastres: input.deliveryFeePiastres,
  };
}

export function digestOf(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function activeDigest(pool: Pool, groupId: string): Promise<string | null> {
  const res = await pool.query<{ token_digest: string }>(
    'select token_digest from private_group_links where group_id = $1 and revoked_at is null',
    [groupId],
  );
  return res.rows[0]?.token_digest ?? null;
}

export async function linkRowCount(pool: Pool, groupId: string): Promise<number> {
  const res = await pool.query<{ n: string }>('select count(*)::text as n from private_group_links where group_id = $1', [groupId]);
  return Number(res.rows[0]?.n ?? 0);
}

export async function groupStatus(pool: Pool, groupId: string): Promise<string | null> {
  const res = await pool.query<{ status: string }>('select status::text as status from groups where id = $1', [groupId]);
  return res.rows[0]?.status ?? null;
}

// The plaintext token must never be stored: digests are hex, links carry digests only,
// and fixture text columns must not echo the token either.
export async function assertNoPlaintextTokens(pool: Pool, tokens: readonly string[]): Promise<void> {
  for (const token of tokens) {
    const res = await pool.query<{ hits: string }>(
      `select (
         (select count(*) from private_group_links where token_digest = $1)
         + (select count(*) from group_terms where product_name like '%' || $1 || '%'
              or specifications like '%' || $1 || '%' or receipt_description like '%' || $1 || '%')
         + (select count(*) from commitment_contacts where encrypted_payload like '%' || $1 || '%')
       )::text as hits`,
      [token],
    );
    if (Number(res.rows[0]?.hits ?? 0) !== 0) throw new Error('plaintext bearer token found in persisted rows');
  }
}

export async function setGroupStatus(pool: Pool, groupId: string, status: string): Promise<void> {
  const res = await pool.query('update groups set status = $2::group_status where id = $1', [groupId, status]);
  if (res.rowCount !== 1) throw new Error('group status fixture unavailable');
}

// The cutoff is always moved relative to the database decision clock, never the test clock.
export async function setCutoffFromDbClock(pool: Pool, groupId: string, interval: string): Promise<Date> {
  const res = await pool.query<{ cutoff_at: Date }>(
    `update group_terms set cutoff_at = clock_timestamp() + $2::interval
     where group_id = $1 and version = (select version from current_group_terms where group_id = $1)
     returning cutoff_at`,
    [groupId, interval],
  );
  if (res.rowCount !== 1) throw new Error('cutoff fixture unavailable');
  return res.rows[0].cutoff_at;
}

export async function expireCutoff(pool: Pool, groupId: string): Promise<Date> {
  const res = await pool.query<{ cutoff_at: Date }>(
    `update group_terms set created_at = clock_timestamp() - interval '2 hours',
       cutoff_at = clock_timestamp() - interval '1 hour'
     where group_id = $1 and version = (select version from current_group_terms where group_id = $1)
     returning cutoff_at`,
    [groupId],
  );
  if (res.rowCount !== 1) throw new Error('cutoff fixture unavailable');
  return res.rows[0].cutoff_at;
}

// Bounded observation of a publish/rotation transaction waiting on the group row lock,
// matching the B09 lock-order suites: the waiter's SELECT ... FOR UPDATE must be visible.
export async function waitForBlockedGroupLock(pool: Pool, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await pool.query(
      `select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid
       where not l.granted and a.wait_event_type = 'Lock' and a.query ilike '%from groups%for update%'`,
    );
    if ((res.rowCount ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('group row lock waiter was not observed before release');
}

// Waits until the database clock itself passes the given cutoff, bounded.
export async function dbClockPast(pool: Pool, when: Date, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await pool.query<{ past: boolean }>('select clock_timestamp() > $1::timestamptz as past', [when]);
    if (res.rows[0].past) return;
    if (Date.now() > deadline) throw new Error('database clock did not pass the cutoff before the release deadline');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function fixtureTag(groupId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(groupId)) throw new Error('fixture group id required for the isolated trigger');
  return groupId.replaceAll('-', '').slice(0, 16);
}

export type FailureTable = 'private_group_links' | 'supplier_confirmations';

// Fixture-scoped, uniquely named trigger that fails insertion only for rows of the
// given fixture group. The group id is embedded as a validated SQL literal because
// pg parameters cannot be referenced inside a PL/pgSQL dollar-quoted body.
export async function insertionFailsFor(pool: Pool, table: FailureTable, groupId: string): Promise<void> {
  const tag = fixtureTag(groupId);
  const functionName = `qa_b10_fail_${tag}`;
  const triggerName = `qa_b10_${table}_fail_${tag}`;
  const client = await pool.connect();
  try {
    await clearInsertionFailureTrigger(pool, table, groupId);
    await client.query(
      `create function ${functionName}() returns trigger as $qa_b10_trigger$
         begin
           if new.group_id = '${groupId}' then
             raise exception 'qa b10 injected insertion failure';
           end if;
           return new;
         end;
       $qa_b10_trigger$ language plpgsql`,
    );
    await client.query(`create trigger ${triggerName} before insert on ${table} for each row execute function ${functionName}()`);
  } finally {
    client.release();
  }
}

export async function clearInsertionFailureTrigger(pool: Pool, table: FailureTable, groupId: string): Promise<void> {
  const tag = fixtureTag(groupId);
  const client = await pool.connect();
  try {
    await client.query(`drop trigger if exists qa_b10_${table}_fail_${tag} on ${table}`);
    await client.query(`drop function if exists qa_b10_fail_${tag}()`);
  } finally {
    client.release();
  }
}
