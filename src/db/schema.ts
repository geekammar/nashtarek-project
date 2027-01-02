import { sql } from 'drizzle-orm';
import {
  pgTable, pgEnum, uuid, text, integer, bigint, boolean, timestamp,
  primaryKey, foreignKey, check, uniqueIndex, index, jsonb,
} from 'drizzle-orm/pg-core';

const time = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const money = (name: string) => bigint(name, { mode: 'number' });
// Static, trusted numeric SQL literal: migration DDL must not contain bound parameters.
const safeMax = sql.raw('9007199254740991');

export const visibility = pgEnum('group_visibility', ['private', 'public']);
export const groupStatus = pgEnum('group_status', [
  'DRAFT', 'PENDING_REVIEW', 'OPEN', 'READY', 'FULFILLING',
  'COMPLETED', 'FAILED', 'CANCELLED', 'SUSPENDED',
]);
export const buyerMode = pgEnum('buyer_verification_mode', ['guest', 'account', 'phone']);
export const organizerMode = pgEnum('organizer_verification_mode', ['account', 'phone']);
export const receiptMethod = pgEnum('receipt_method', ['pickup', 'delivery']);
export const commitmentStatus = pgEnum('commitment_status', [
  'CONFIRMED', 'RECONSENT_REQUIRED', 'WITHDRAWN', 'LOCKED', 'COMPLETED',
  'NO_SHOW', 'CANCELLED',
]);
export const waitlistStatus = pgEnum('waitlist_status', [
  'WAITING', 'OFFERED', 'ACCEPTED', 'EXPIRED', 'WITHDRAWN', 'CANCELLED',
]);

// Internal identifiers are independent of Firebase. No contact details or tokens here.
export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  createdAt: time('created_at').defaultNow().notNull(),
  disabledAt: time('disabled_at'),
});
export const identities = pgTable('identities', {
  provider: text('provider').notNull(),
  subject: text('subject').notNull(),
  userId: uuid('user_id').notNull().references(() => users.id),
  createdAt: time('created_at').defaultNow().notNull(),
}, t => [
  primaryKey({ columns: [t.provider, t.subject] }),
  index('identity_user_idx').on(t.userId),
  check('identity_subject_nonempty', sql`length(${t.subject}) > 0 and length(${t.provider}) > 0`),
]);

// Missing singleton is a deny-by-default state. Initialization is a separate migration.
export const platformPolicy = pgTable('platform_policy', {
  id: integer('id').primaryKey().default(1),
  version: integer('version').notNull().default(1),
  buyerMode: buyerMode('buyer_mode').notNull().default('account'),
  organizerMode: organizerMode('organizer_mode').notNull().default('account'),
  guestPilotEnabled: boolean('guest_pilot_enabled').notNull().default(false),
  privateIntake: boolean('private_intake').notNull().default(false),
  publicIntake: boolean('public_intake').notNull().default(false),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, t => [
  check('policy_singleton', sql`${t.id} = 1`),
  check('policy_version_positive', sql`${t.version} > 0`),
  check('policy_guest_guard', sql`${t.buyerMode} <> 'guest' or ${t.guestPilotEnabled}`),
]);

// Append-only at the service boundary. The founder identity is recorded as a
// namespaced fingerprint, never a token, email, phone or raw Firebase subject.
export const platformPolicyAudit = pgTable('platform_policy_audit', {
  toVersion: integer('to_version').primaryKey(),
  fromVersion: integer('from_version').notNull(),
  beforePolicy: jsonb('before_policy').notNull(),
  afterPolicy: jsonb('after_policy').notNull(),
  actorFingerprint: text('actor_fingerprint').notNull(),
  changedAt: time('changed_at').notNull().defaultNow(),
}, t => [
  check('policy_audit_version_step', sql`${t.fromVersion} > 0 and ${t.toVersion}::bigint = ${t.fromVersion}::bigint + 1`),
  check('policy_audit_actor_format', sql`${t.actorFingerprint} ~ '^[0-9a-f]{64}('groups', {
  id: uuid('id').defaultRandom().primaryKey(),
  organizerId: uuid('organizer_id').notNull().references(() => users.id),
  visibility: visibility('visibility').notNull(),
  status: groupStatus('status').notNull().default('DRAFT'),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [index('groups_organizer_idx').on(t.organizerId), index('groups_discovery_idx').on(t.visibility, t.status)]);

// All material buyer-facing terms live in a versioned row.
// Service must prohibit UPDATE/DELETE of published versions and enforce re-consent.
export const groupTerms = pgTable('group_terms', {
  groupId: uuid('group_id').notNull().references(() => groups.id),
  version: integer('version').notNull(),
  productName: text('product_name').notNull(),
  specifications: text('specifications').notNull(),
  minimumUnits: integer('minimum_units').notNull(),
  capacityUnits: integer('capacity_units').notNull(),
  cutoffAt: time('cutoff_at').notNull(),
  unitPricePiastres: money('unit_price_piastres').notNull(),
  pickupFeePiastres: money('pickup_fee_piastres'),
  deliveryFeePiastres: money('delivery_fee_piastres'),
  receiptDescription: text('receipt_description').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.groupId, t.version] }),
  check('terms_version_positive', sql`${t.version} > 0`),
  check('terms_capacity', sql`${t.minimumUnits} > 0 and ${t.capacityUnits} >= ${t.minimumUnits}`),
  check('terms_product_nonempty', sql`length(trim(${t.productName})) > 0 and length(trim(${t.specifications})) > 0`),
  check('terms_unit_price_range', sql`${t.unitPricePiastres} between 1 and ${safeMax}`),
  check('terms_receipt_options', sql`(${t.pickupFeePiastres} is not null or ${t.deliveryFeePiastres} is not null)
    and (${t.pickupFeePiastres} is null or ${t.pickupFeePiastres} between 0 and ${safeMax})
    and (${t.deliveryFeePiastres} is null or ${t.deliveryFeePiastres} between 0 and ${safeMax})`),
  check('terms_cutoff_after_creation', sql`${t.cutoffAt} > ${t.createdAt}`),
]);
// Separate pointer avoids a circular foreign-key dependency.
export const currentGroupTerms = pgTable('current_group_terms', {
  groupId: uuid('group_id').primaryKey().references(() => groups.id),
  version: integer('version').notNull(),
}, t => [
  foreignKey({ columns: [t.groupId, t.version], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
]);

// Store a cryptographic digest of a high-entropy private link, never the bearer link.
export const privateGroupLinks = pgTable('private_group_links', {
  id: uuid('id').defaultRandom().primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  tokenDigest: text('token_digest').notNull().unique(),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
}, t => [
  check('private_link_digest_format', sql`${t.tokenDigest} ~ '^[0-9a-f]{64}$'`),
  uniqueIndex('private_link_one_active').on(t.groupId).where(sql`${t.revokedAt} is null`),
]);

export const supplierConfirmations = pgTable('supplier_confirmations', {
  groupId: uuid('group_id').notNull(),
  termsVersion: integer('terms_version').notNull(),
  organizerId: uuid('organizer_id').notNull().references(() => users.id),
  available: boolean('available').notNull(),
  confirmedAt: time('confirmed_at').notNull(),
}, t => [
  primaryKey({ columns: [t.groupId, t.termsVersion] }),
  foreignKey({ columns: [t.groupId, t.termsVersion], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
]);

export const commitments = pgTable('commitments', {
  id: uuid('id').defaultRandom().primaryKey(),
  groupId: uuid('group_id').notNull(),
  termsVersion: integer('terms_version').notNull(),
  buyerId: uuid('buyer_id').notNull().references(() => users.id),
  policyVersion: integer('policy_version').notNull(),
  quantity: integer('quantity').notNull(),
  receiptMethod: receiptMethod('receipt_method').notNull(),
  unitPricePiastres: money('unit_price_piastres').notNull(),
  receiptFeePiastres: money('receipt_fee_piastres').notNull(),
  totalPiastres: money('total_piastres').notNull(),
  status: commitmentStatus('status').notNull().default('CONFIRMED'),
  confirmedAt: time('confirmed_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, t => [
  foreignKey({ columns: [t.groupId, t.termsVersion], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
  check('commitment_quantity_policy', sql`${t.quantity} > 0 and ${t.policyVersion} > 0`),
  check('commitment_quote', sql`${t.unitPricePiastres} between 1 and ${safeMax}
    and ${t.receiptFeePiastres} between 0 and ${safeMax}
    and ${t.totalPiastres} between 1 and ${safeMax}
    and ${t.totalPiastres}::numeric = ${t.unitPricePiastres}::numeric * ${t.quantity} + ${t.receiptFeePiastres}`),
  uniqueIndex('commitment_one_active_per_buyer').on(t.groupId, t.buyerId)
    .where(sql`${t.status} in ('CONFIRMED','RECONSENT_REQUIRED','LOCKED')`),
  index('commitment_group_version_status').on(t.groupId, t.termsVersion, t.status),
  index('commitment_buyer_idx').on(t.buyerId),
]);

// Encryption format, key management, retention and gated disclosure belong to a server-only adapter.
export const commitmentContacts = pgTable('commitment_contacts', {
  commitmentId: uuid('commitment_id').primaryKey().references(() => commitments.id),
  encryptedPayload: text('encrypted_payload').notNull(),
  keyVersion: integer('key_version').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [check('contact_ciphertext_required', sql`${t.keyVersion} > 0 and length(${t.encryptedPayload}) > 0`)]);

export const waitlistEntries = pgTable('waitlist_entries', {
  id: uuid('id').defaultRandom().primaryKey(),
  groupId: uuid('group_id').notNull(),
  termsVersion: integer('terms_version').notNull(),
  buyerId: uuid('buyer_id').notNull().references(() => users.id),
  desiredUnits: integer('desired_units').notNull(),
  offeredUnits: integer('offered_units'),
  offerExpiresAt: time('offer_expires_at'),
  status: waitlistStatus('status').notNull().default('WAITING'),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [
  foreignKey({ columns: [t.groupId, t.termsVersion], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
  check('waitlist_units', sql`${t.desiredUnits} > 0 and
    (${t.offeredUnits} is null or ${t.offeredUnits} between 1 and ${t.desiredUnits})`),
  check('waitlist_offer_pair', sql`(${t.offeredUnits} is null) = (${t.offerExpiresAt} is null)`),
  check('waitlist_active_offer', sql`${t.status} <> 'OFFERED' or ${t.offeredUnits} is not null`),
  uniqueIndex('waitlist_one_active_per_buyer').on(t.groupId, t.buyerId)
    .where(sql`${t.status} in ('WAITING','OFFERED')`),
  index('waitlist_group_queue').on(t.groupId, t.termsVersion, t.status, t.createdAt),
]);

// Public review is always tied to the exact material terms version.
export const publicGroupReviews = pgTable('public_group_reviews', {
  groupId: uuid('group_id').notNull(),
  termsVersion: integer('terms_version').notNull(),
  reviewerId: uuid('reviewer_id').notNull().references(() => users.id),
  approved: boolean('approved').notNull(),
  reviewedAt: time('reviewed_at').notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.groupId, t.termsVersion] }),
  foreignKey({ columns: [t.groupId, t.termsVersion], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
]);
`),
  check('policy_audit_snapshot_versions', sql`jsonb_typeof(${t.beforePolicy}) = 'object'
    and jsonb_typeof(${t.afterPolicy}) = 'object'
    and (${t.beforePolicy}->>'version') is not distinct from ${t.fromVersion}::text
    and (${t.afterPolicy}->>'version') is not distinct from ${t.toVersion}::text`),
]);

export const groups = pgTable('groups', {
  id: uuid('id').defaultRandom().primaryKey(),
  organizerId: uuid('organizer_id').notNull().references(() => users.id),
  visibility: visibility('visibility').notNull(),
  status: groupStatus('status').notNull().default('DRAFT'),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [index('groups_organizer_idx').on(t.organizerId), index('groups_discovery_idx').on(t.visibility, t.status)]);

// All material buyer-facing terms live in a versioned row.
// Service must prohibit UPDATE/DELETE of published versions and enforce re-consent.
export const groupTerms = pgTable('group_terms', {
  groupId: uuid('group_id').notNull().references(() => groups.id),
  version: integer('version').notNull(),
  productName: text('product_name').notNull(),
  specifications: text('specifications').notNull(),
  minimumUnits: integer('minimum_units').notNull(),
  capacityUnits: integer('capacity_units').notNull(),
  cutoffAt: time('cutoff_at').notNull(),
  unitPricePiastres: money('unit_price_piastres').notNull(),
  pickupFeePiastres: money('pickup_fee_piastres'),
  deliveryFeePiastres: money('delivery_fee_piastres'),
  receiptDescription: text('receipt_description').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.groupId, t.version] }),
  check('terms_version_positive', sql`${t.version} > 0`),
  check('terms_capacity', sql`${t.minimumUnits} > 0 and ${t.capacityUnits} >= ${t.minimumUnits}`),
  check('terms_product_nonempty', sql`length(trim(${t.productName})) > 0 and length(trim(${t.specifications})) > 0`),
  check('terms_unit_price_range', sql`${t.unitPricePiastres} between 1 and ${safeMax}`),
  check('terms_receipt_options', sql`(${t.pickupFeePiastres} is not null or ${t.deliveryFeePiastres} is not null)
    and (${t.pickupFeePiastres} is null or ${t.pickupFeePiastres} between 0 and ${safeMax})
    and (${t.deliveryFeePiastres} is null or ${t.deliveryFeePiastres} between 0 and ${safeMax})`),
  check('terms_cutoff_after_creation', sql`${t.cutoffAt} > ${t.createdAt}`),
]);
// Separate pointer avoids a circular foreign-key dependency.
export const currentGroupTerms = pgTable('current_group_terms', {
  groupId: uuid('group_id').primaryKey().references(() => groups.id),
  version: integer('version').notNull(),
}, t => [
  foreignKey({ columns: [t.groupId, t.version], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
]);

// Store a cryptographic digest of a high-entropy private link, never the bearer link.
export const privateGroupLinks = pgTable('private_group_links', {
  id: uuid('id').defaultRandom().primaryKey(),
  groupId: uuid('group_id').notNull().references(() => groups.id),
  tokenDigest: text('token_digest').notNull().unique(),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
}, t => [
  check('private_link_digest_format', sql`${t.tokenDigest} ~ '^[0-9a-f]{64}$'`),
  uniqueIndex('private_link_one_active').on(t.groupId).where(sql`${t.revokedAt} is null`),
]);

export const supplierConfirmations = pgTable('supplier_confirmations', {
  groupId: uuid('group_id').notNull(),
  termsVersion: integer('terms_version').notNull(),
  organizerId: uuid('organizer_id').notNull().references(() => users.id),
  available: boolean('available').notNull(),
  confirmedAt: time('confirmed_at').notNull(),
}, t => [
  primaryKey({ columns: [t.groupId, t.termsVersion] }),
  foreignKey({ columns: [t.groupId, t.termsVersion], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
]);

export const commitments = pgTable('commitments', {
  id: uuid('id').defaultRandom().primaryKey(),
  groupId: uuid('group_id').notNull(),
  termsVersion: integer('terms_version').notNull(),
  buyerId: uuid('buyer_id').notNull().references(() => users.id),
  policyVersion: integer('policy_version').notNull(),
  quantity: integer('quantity').notNull(),
  receiptMethod: receiptMethod('receipt_method').notNull(),
  unitPricePiastres: money('unit_price_piastres').notNull(),
  receiptFeePiastres: money('receipt_fee_piastres').notNull(),
  totalPiastres: money('total_piastres').notNull(),
  status: commitmentStatus('status').notNull().default('CONFIRMED'),
  confirmedAt: time('confirmed_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, t => [
  foreignKey({ columns: [t.groupId, t.termsVersion], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
  check('commitment_quantity_policy', sql`${t.quantity} > 0 and ${t.policyVersion} > 0`),
  check('commitment_quote', sql`${t.unitPricePiastres} between 1 and ${safeMax}
    and ${t.receiptFeePiastres} between 0 and ${safeMax}
    and ${t.totalPiastres} between 1 and ${safeMax}
    and ${t.totalPiastres}::numeric = ${t.unitPricePiastres}::numeric * ${t.quantity} + ${t.receiptFeePiastres}`),
  uniqueIndex('commitment_one_active_per_buyer').on(t.groupId, t.buyerId)
    .where(sql`${t.status} in ('CONFIRMED','RECONSENT_REQUIRED','LOCKED')`),
  index('commitment_group_version_status').on(t.groupId, t.termsVersion, t.status),
  index('commitment_buyer_idx').on(t.buyerId),
]);

// Encryption format, key management, retention and gated disclosure belong to a server-only adapter.
export const commitmentContacts = pgTable('commitment_contacts', {
  commitmentId: uuid('commitment_id').primaryKey().references(() => commitments.id),
  encryptedPayload: text('encrypted_payload').notNull(),
  keyVersion: integer('key_version').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [check('contact_ciphertext_required', sql`${t.keyVersion} > 0 and length(${t.encryptedPayload}) > 0`)]);

export const waitlistEntries = pgTable('waitlist_entries', {
  id: uuid('id').defaultRandom().primaryKey(),
  groupId: uuid('group_id').notNull(),
  termsVersion: integer('terms_version').notNull(),
  buyerId: uuid('buyer_id').notNull().references(() => users.id),
  desiredUnits: integer('desired_units').notNull(),
  offeredUnits: integer('offered_units'),
  offerExpiresAt: time('offer_expires_at'),
  status: waitlistStatus('status').notNull().default('WAITING'),
  createdAt: time('created_at').notNull().defaultNow(),
}, t => [
  foreignKey({ columns: [t.groupId, t.termsVersion], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
  check('waitlist_units', sql`${t.desiredUnits} > 0 and
    (${t.offeredUnits} is null or ${t.offeredUnits} between 1 and ${t.desiredUnits})`),
  check('waitlist_offer_pair', sql`(${t.offeredUnits} is null) = (${t.offerExpiresAt} is null)`),
  check('waitlist_active_offer', sql`${t.status} <> 'OFFERED' or ${t.offeredUnits} is not null`),
  uniqueIndex('waitlist_one_active_per_buyer').on(t.groupId, t.buyerId)
    .where(sql`${t.status} in ('WAITING','OFFERED')`),
  index('waitlist_group_queue').on(t.groupId, t.termsVersion, t.status, t.createdAt),
]);

// Public review is always tied to the exact material terms version.
export const publicGroupReviews = pgTable('public_group_reviews', {
  groupId: uuid('group_id').notNull(),
  termsVersion: integer('terms_version').notNull(),
  reviewerId: uuid('reviewer_id').notNull().references(() => users.id),
  approved: boolean('approved').notNull(),
  reviewedAt: time('reviewed_at').notNull().defaultNow(),
}, t => [
  primaryKey({ columns: [t.groupId, t.termsVersion] }),
  foreignKey({ columns: [t.groupId, t.termsVersion], foreignColumns: [groupTerms.groupId, groupTerms.version] }),
]);
