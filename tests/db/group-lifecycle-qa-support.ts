import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import type { GroupFixture } from './direct-commitment-qa-support.ts';

// B12 lifecycle QA fixtures. Everything here is fixture-scoped and synthetic:
// unique triggers keyed by group id, exact text timestamps, and no cleanup
// beyond dropping this suite's own trigger and function names.

export type CommitmentRow = Readonly<{
  id: string;
  status: string;
  terms_version: number;
  buyer_id: string;
  quantity: number;
  policy_version: number;
  total_piastres: string;
  confirmed_at: string;
  updated_at: string;
}>;

export async function commitmentRow(pool: Pool, commitmentId: string): Promise<CommitmentRow | null> {
  const res = await pool.query<CommitmentRow>(
    `select id::text, status::text, terms_version, buyer_id::text, quantity, policy_version,
       total_piastres::text, confirmed_at::text, updated_at::text
     from commitments where id = $1`,
    [commitmentId],
  );
  return res.rows[0] ?? null;
}

export type ContactRow = Readonly<{
  encrypted_payload: string;
  key_version: number;
  created_at: string;
}>;

export async function contactRow(pool: Pool, commitmentId: string): Promise<ContactRow | null> {
  const res = await pool.query<ContactRow>(
    `select encrypted_payload, key_version, created_at::text
     from commitment_contacts where commitment_id = $1`,
    [commitmentId],
  );
  return res.rows[0] ?? null;
}

export type SupplierRow = Readonly<{
  organizer_id: string;
  available: boolean;
  confirmed_at: string;
}>;

export async function supplierRow(pool: Pool, groupId: string, termsVersion: number): Promise<SupplierRow | null> {
  const res = await pool.query<SupplierRow>(
    `select organizer_id::text, available, confirmed_at::text
     from supplier_confirmations where group_id = $1 and terms_version = $2`,
    [groupId, termsVersion],
  );
  return res.rows[0] ?? null;
}

export async function waitlistStatus(pool: Pool, waitlistId: string): Promise<string | null> {
  const res = await pool.query<{ status: string }>('select status::text as status from waitlist_entries where id = $1', [waitlistId]);
  return res.rows[0]?.status ?? null;
}

export async function confirmedUnits(pool: Pool, groupId: string, termsVersion: number): Promise<number> {
  const res = await pool.query<{ units: string }>(
    `select coalesce(sum(quantity), 0)::text as units from commitments
     where group_id = $1 and terms_version = $2 and status = 'CONFIRMED'`,
    [groupId, termsVersion],
  );
  return Number(res.rows[0]?.units ?? 0);
}

export async function commitmentStatusCounts(pool: Pool, groupId: string): Promise<Record<string, number>> {
  const res = await pool.query<{ status: string; n: string }>(
    'select status::text as status, count(*)::text as n from commitments where group_id = $1 group by status',
    [groupId],
  );
  const counts: Record<string, number> = {};
  for (const row of res.rows) counts[row.status] = Number(row.n);
  return counts;
}

// The exact persisted cutoff text, used to prove microsecond precision and that
// services compare against the persisted timestamp rather than a JS Date.
export async function currentCutoffExact(pool: Pool, groupId: string): Promise<string> {
  const res = await pool.query<{ cutoff_exact: string }>(
    `select t.cutoff_at::text as cutoff_exact from current_group_terms c
     join group_terms t on t.group_id = c.group_id and t.version = c.version
     where c.group_id = $1`,
    [groupId],
  );
  const exact = res.rows[0]?.cutoff_exact;
  if (!exact) throw new Error('current terms cutoff unavailable');
  return exact;
}

const trustedCutoffExpressions = new Set([
  "clock_timestamp() + interval '1 day'",
  "clock_timestamp() - interval '1 hour'",
]);

export async function setCutoffExact(pool: Pool, groupId: string, trustedSql: string): Promise<void> {
  if (!trustedCutoffExpressions.has(trustedSql)) throw new Error('cutoff fixture must be a trusted SQL time expression');
  const res = await pool.query(
    `update group_terms set cutoff_at = ${trustedSql}
     where group_id = $1 and version = (select version from current_group_terms where group_id = $1)`,
    [groupId],
  );
  if (res.rowCount !== 1) throw new Error('cutoff fixture unavailable');
}

export async function setMinimumUnits(pool: Pool, groupId: string, minimumUnits: number): Promise<void> {
  const res = await pool.query(
    `update group_terms set minimum_units = $2
     where group_id = $1 and version = (select version from current_group_terms where group_id = $1)`,
    [groupId, minimumUnits],
  );
  if (res.rowCount !== 1) throw new Error('minimum units fixture unavailable');
}

export async function setUserDisabled(pool: Pool, userId: string, disabled: boolean): Promise<void> {
  const res = await pool.query('update users set disabled_at = $2 where id = $1', [userId, disabled ? new Date() : null]);
  if (res.rowCount !== 1) throw new Error('user fixture unavailable');
}

export async function setCommitmentStatus(pool: Pool, commitmentId: string, status: string): Promise<void> {
  const res = await pool.query('update commitments set status = $2::commitment_status where id = $1', [commitmentId, status]);
  if (res.rowCount !== 1) throw new Error('commitment status fixture unavailable');
}

export async function insertCommitmentFixture(
  pool: Pool,
  group: GroupFixture,
  buyerId: string,
  options: { quantity: number; status?: string; termsVersion?: number },
): Promise<string> {
  const version = options.termsVersion ?? group.termsVersion;
  const status = options.status ?? 'CONFIRMED';
  const res = await pool.query<{ id: string }>(
    `insert into commitments
       (group_id, terms_version, buyer_id, policy_version, quantity, receipt_method,
        unit_price_piastres, receipt_fee_piastres, total_piastres, status)
     values ($1, $2, $3, 1, $4, 'pickup', $5, 0, $5::bigint * $4::integer, $6::commitment_status)
     returning id`,
    [group.groupId, version, buyerId, options.quantity, group.unitPricePiastres, status],
  );
  if (res.rowCount !== 1) throw new Error('commitment fixture unavailable');
  return res.rows[0].id;
}

export function assertGenericDenial(result: { ok: false; reason: string }, allowedReasons: readonly string[], label: string): void {
  assert.ok(!result.ok, `${label}: expected a denial`);
  assert.ok(allowedReasons.includes(result.reason), `${label}: unexpected denial reason ${result.reason}`);
  assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason'], `${label}: denial must stay generic, no leaked details`);
}

function lifecycleTriggerTag(groupId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId)) {
    throw new Error('fixture group id required for the isolated trigger');
  }
  return groupId.replaceAll('-', '').slice(0, 16);
}

export type LifecycleFailureTarget = 'commitmentUpdate' | 'waitlistUpdate' | 'supplierWrite';

const failureTargets: Record<LifecycleFailureTarget, { table: string; eventType: string; guard: (groupId: string) => string }> = {
  commitmentUpdate: {
    table: 'commitments',
    eventType: 'update',
    guard: (groupId) => `exists (select 1 from commitments c where c.id = new.id and c.group_id = '${groupId}')`,
  },
  waitlistUpdate: {
    table: 'waitlist_entries',
    eventType: 'update',
    guard: (groupId) => `new.group_id = '${groupId}'`,
  },
  supplierWrite: {
    table: 'supplier_confirmations',
    eventType: 'insert or update',
    guard: (groupId) => `new.group_id = '${groupId}'`,
  },
};

// Fixture-scoped, uniquely named trigger that fails the target mutation only for
// rows of the given fixture group. The group id is embedded as a validated SQL
// literal because pg parameters cannot be referenced inside a PL/pgSQL body.
export async function lifecycleMutationFails(pool: Pool, target: LifecycleFailureTarget, groupId: string): Promise<void> {
  const tag = lifecycleTriggerTag(groupId);
  const functionName = `qa_b12_fail_${target}_${tag}`;
  const triggerName = `qa_b12_${target}_fail_${tag}`;
  const spec = failureTargets[target];
  const client = await pool.connect();
  try {
    await clearLifecycleFailureTriggers(pool, groupId);
    await client.query(
      `create function ${functionName}() returns trigger as $qa_b12_trigger$
         begin
           if ${spec.guard(groupId)} then
             raise exception 'qa b12 injected mutation failure';
           end if;
           return coalesce(new, old);
         end;
       $qa_b12_trigger$ language plpgsql`,
    );
    await client.query(`create trigger ${triggerName} before ${spec.eventType} on ${spec.table} for each row execute function ${functionName}()`);
  } finally {
    client.release();
  }
}

export async function clearLifecycleFailureTriggers(pool: Pool, groupId: string): Promise<void> {
  const tag = lifecycleTriggerTag(groupId);
  const client = await pool.connect();
  try {
    for (const target of Object.keys(failureTargets) as LifecycleFailureTarget[]) {
      await client.query(`drop trigger if exists qa_b12_${target}_fail_${tag} on ${failureTargets[target].table}`);
      await client.query(`drop function if exists qa_b12_fail_${target}_${tag}()`);
    }
  } finally {
    client.release();
  }
}

// Closure requires supplier evidence recorded before the cutoff; fixtures that
// expire the cutoff backdate the attestation row so it predates the deadline.
export async function backdateSupplierBeforeCutoff(pool: Pool, groupId: string): Promise<void> {
  const res = await pool.query(
    `update supplier_confirmations s set confirmed_at = clock_timestamp() - interval '2 hours'
     from group_terms t
     where s.group_id = $1 and t.group_id = s.group_id and t.version = s.terms_version`,
    [groupId],
  );
  if ((res.rowCount ?? 0) !== 1) throw new Error('supplier backdate fixture unavailable');
}

export function unusedUuid(): string {
  return randomUUID();
}

// Reconstructs the synthetic principal of a fixture account created through the
// actual resolveVerifiedAccount service, so owner-only services can be called.
export async function principalForUser(pool: Pool, userId: string): Promise<VerifiedPrincipal> {
  const res = await pool.query<{ provider: string; subject: string }>(
    'select provider, subject from identities where user_id = $1 order by created_at, provider limit 1',
    [userId],
  );
  if (res.rowCount !== 1) throw new Error('fixture identity unavailable');
  return {
    provider: res.rows[0].provider,
    subject: res.rows[0].subject,
    evidence: { kind: 'account', verifiedEmail: true, verifiedPhone: false },
  };
}
