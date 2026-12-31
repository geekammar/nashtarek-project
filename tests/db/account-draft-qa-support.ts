import assert from 'node:assert/strict';
import type { PoolClient } from 'pg';
import type { VerifiedPrincipal } from '../../src/server/auth/principal.ts';
import type { CreateDraftInput } from '../../src/server/groups/create-draft.ts';

export const qaEndpoint = {
  hostname: '127.0.0.1',
  port: '5432',
  database: 'nashtarek_db_qa',
  user: 'qa_runner',
  password: 'local_service_only',
};

export function qaEndpointProblem(raw: string | undefined): string {
  if (!raw) {
    return 'DB_QA_DATABASE_URL not set; persistence service QA runs only in the db-qa workflow with the disposable PostgreSQL service';
  }
  const parsed = new URL(raw);
  const problems: string[] = [];
  if (parsed.hostname !== qaEndpoint.hostname) problems.push(`host must be ${qaEndpoint.hostname}, received ${parsed.hostname}`);
  if (parsed.port !== qaEndpoint.port) problems.push(`port must be ${qaEndpoint.port}, received ${parsed.port}`);
  if (parsed.pathname !== `/${qaEndpoint.database}`) problems.push(`database must be ${qaEndpoint.database}`);
  if (parsed.username !== qaEndpoint.user) problems.push(`user must be ${qaEndpoint.user}, received ${parsed.username}`);
  if (parsed.password !== qaEndpoint.password) problems.push('credential mismatch for the disposable QA service');
  if (problems.length > 0) {
    throw new Error(`DB_QA_DATABASE_URL does not point at the disposable QA service: ${problems.join('; ')}`);
  }
  return '';
}

export function accountPrincipal(provider: string, subject: string): VerifiedPrincipal {
  return { provider, subject, evidence: { kind: 'account', verifiedEmail: true, verifiedPhone: false } };
}

export function unverifiedPrincipal(provider: string, subject: string): VerifiedPrincipal {
  return { provider, subject, evidence: { kind: 'account', verifiedEmail: false, verifiedPhone: false } };
}

export function anonymousPrincipal(provider: string, subject: string): VerifiedPrincipal {
  return { provider, subject, evidence: { kind: 'anonymous' } };
}

const runSeed = `${Date.now().toString(36)}${process.pid.toString(36)}`;
let fixtureSeq = 0;

export function uniqueProvider(): string {
  fixtureSeq += 1;
  return `firebase:qa-b08-${runSeed}-${fixtureSeq.toString(36)}`;
}

export function uniqueSubject(prefix: string): string {
  fixtureSeq += 1;
  return `${prefix}-${runSeed}-${fixtureSeq.toString(36)}`;
}

const watchedTables = [
  'users', 'identities', 'groups', 'group_terms', 'current_group_terms',
  'private_group_links', 'commitments', 'waitlist_entries',
  'public_group_reviews', 'supplier_confirmations',
] as const;

export type TableCounts = Record<(typeof watchedTables)[number], number>;

export async function snapshotCounts(client: PoolClient): Promise<TableCounts> {
  const counts = {} as TableCounts;
  for (const table of watchedTables) {
    const res = await client.query<{ n: number }>(`select count(*)::int as n from ${table}`);
    counts[table] = res.rows[0].n;
  }
  return counts;
}

export function assertSameCounts(before: TableCounts, after: TableCounts, label: string): void {
  for (const table of watchedTables) {
    assert.equal(after[table], before[table], `${label}: ${table} row count changed`);
  }
}

export async function bootstrapDefaultPolicy(client: PoolClient): Promise<void> {
  await client.query('insert into platform_policy default values on conflict (id) do nothing');
  await client.query(
    `update platform_policy set organizer_mode = 'account', buyer_mode = 'account', guest_pilot_enabled = false,
       private_intake = false, public_intake = false, version = 1
     where id = 1 and (organizer_mode <> 'account' or buyer_mode <> 'account' or guest_pilot_enabled
       or private_intake or public_intake or version <> 1)`,
  );
}

export function draftInput(overrides: Partial<CreateDraftInput> = {}): CreateDraftInput {
  return {
    productName: 'synthetic draft product',
    specifications: 'synthetic draft specifications for qa',
    minimumUnits: 5,
    capacityUnits: 40,
    cutoffAt: new Date(Date.now() + 86_400_000),
    unitPricePiastres: 250_000,
    pickupFeePiastres: 0,
    deliveryFeePiastres: null,
    receiptDescription: 'synthetic receipt description',
    visibility: 'private',
    ...overrides,
  };
}
