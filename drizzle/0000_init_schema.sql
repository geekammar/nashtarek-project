CREATE TYPE "public"."buyer_verification_mode" AS ENUM('guest', 'account', 'phone');--> statement-breakpoint
CREATE TYPE "public"."commitment_status" AS ENUM('CONFIRMED', 'RECONSENT_REQUIRED', 'WITHDRAWN', 'LOCKED', 'COMPLETED', 'NO_SHOW', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."group_status" AS ENUM('DRAFT', 'PENDING_REVIEW', 'OPEN', 'READY', 'FULFILLING', 'COMPLETED', 'FAILED', 'CANCELLED', 'SUSPENDED');--> statement-breakpoint
CREATE TYPE "public"."organizer_verification_mode" AS ENUM('account', 'phone');--> statement-breakpoint
CREATE TYPE "public"."receipt_method" AS ENUM('pickup', 'delivery');--> statement-breakpoint
CREATE TYPE "public"."group_visibility" AS ENUM('private', 'public');--> statement-breakpoint
CREATE TYPE "public"."waitlist_status" AS ENUM('WAITING', 'OFFERED', 'ACCEPTED', 'EXPIRED', 'WITHDRAWN', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "commitment_contacts" (
	"commitment_id" uuid PRIMARY KEY NOT NULL,
	"encrypted_payload" text NOT NULL,
	"key_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contact_ciphertext_required" CHECK ("commitment_contacts"."key_version" > 0 and length("commitment_contacts"."encrypted_payload") > 0)
);
--> statement-breakpoint
CREATE TABLE "commitments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_id" uuid NOT NULL,
	"terms_version" integer NOT NULL,
	"buyer_id" uuid NOT NULL,
	"policy_version" integer NOT NULL,
	"quantity" integer NOT NULL,
	"receipt_method" "receipt_method" NOT NULL,
	"unit_price_piastres" bigint NOT NULL,
	"receipt_fee_piastres" bigint NOT NULL,
	"total_piastres" bigint NOT NULL,
	"status" "commitment_status" DEFAULT 'CONFIRMED' NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commitment_quantity_policy" CHECK ("commitments"."quantity" > 0 and "commitments"."policy_version" > 0),
	CONSTRAINT "commitment_quote" CHECK ("commitments"."unit_price_piastres" between 1 and 9007199254740991
    and "commitments"."receipt_fee_piastres" between 0 and 9007199254740991
    and "commitments"."total_piastres" between 1 and 9007199254740991
    and "commitments"."total_piastres"::numeric = "commitments"."unit_price_piastres"::numeric * "commitments"."quantity" + "commitments"."receipt_fee_piastres")
);
--> statement-breakpoint
CREATE TABLE "current_group_terms" (
	"group_id" uuid PRIMARY KEY NOT NULL,
	"version" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "group_terms" (
	"group_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"product_name" text NOT NULL,
	"specifications" text NOT NULL,
	"minimum_units" integer NOT NULL,
	"capacity_units" integer NOT NULL,
	"cutoff_at" timestamp with time zone NOT NULL,
	"unit_price_piastres" bigint NOT NULL,
	"pickup_fee_piastres" bigint,
	"delivery_fee_piastres" bigint,
	"receipt_description" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_terms_group_id_version_pk" PRIMARY KEY("group_id","version"),
	CONSTRAINT "terms_version_positive" CHECK ("group_terms"."version" > 0),
	CONSTRAINT "terms_capacity" CHECK ("group_terms"."minimum_units" > 0 and "group_terms"."capacity_units" >= "group_terms"."minimum_units"),
	CONSTRAINT "terms_product_nonempty" CHECK (length(trim("group_terms"."product_name")) > 0 and length(trim("group_terms"."specifications")) > 0),
	CONSTRAINT "terms_unit_price_range" CHECK ("group_terms"."unit_price_piastres" between 1 and 9007199254740991),
	CONSTRAINT "terms_receipt_options" CHECK (("group_terms"."pickup_fee_piastres" is not null or "group_terms"."delivery_fee_piastres" is not null)
    and ("group_terms"."pickup_fee_piastres" is null or "group_terms"."pickup_fee_piastres" between 0 and 9007199254740991)
    and ("group_terms"."delivery_fee_piastres" is null or "group_terms"."delivery_fee_piastres" between 0 and 9007199254740991)),
	CONSTRAINT "terms_cutoff_after_creation" CHECK ("group_terms"."cutoff_at" > "group_terms"."created_at")
);
--> statement-breakpoint
CREATE TABLE "groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organizer_id" uuid NOT NULL,
	"visibility" "group_visibility" NOT NULL,
	"status" "group_status" DEFAULT 'DRAFT' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "identities" (
	"provider" text NOT NULL,
	"subject" text NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "identities_provider_subject_pk" PRIMARY KEY("provider","subject"),
	CONSTRAINT "identity_subject_nonempty" CHECK (length("identities"."subject") > 0 and length("identities"."provider") > 0)
);
--> statement-breakpoint
CREATE TABLE "platform_policy" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"buyer_mode" "buyer_verification_mode" DEFAULT 'account' NOT NULL,
	"organizer_mode" "organizer_verification_mode" DEFAULT 'account' NOT NULL,
	"guest_pilot_enabled" boolean DEFAULT false NOT NULL,
	"private_intake" boolean DEFAULT false NOT NULL,
	"public_intake" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policy_singleton" CHECK ("platform_policy"."id" = 1),
	CONSTRAINT "policy_version_positive" CHECK ("platform_policy"."version" > 0),
	CONSTRAINT "policy_guest_guard" CHECK ("platform_policy"."buyer_mode" <> 'guest' or "platform_policy"."guest_pilot_enabled")
);
--> statement-breakpoint
CREATE TABLE "private_group_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_id" uuid NOT NULL,
	"token_digest" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "private_group_links_token_digest_unique" UNIQUE("token_digest"),
	CONSTRAINT "private_link_digest_format" CHECK ("private_group_links"."token_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "public_group_reviews" (
	"group_id" uuid NOT NULL,
	"terms_version" integer NOT NULL,
	"reviewer_id" uuid NOT NULL,
	"approved" boolean NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "public_group_reviews_group_id_terms_version_pk" PRIMARY KEY("group_id","terms_version")
);
--> statement-breakpoint
CREATE TABLE "supplier_confirmations" (
	"group_id" uuid NOT NULL,
	"terms_version" integer NOT NULL,
	"organizer_id" uuid NOT NULL,
	"available" boolean NOT NULL,
	"confirmed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "supplier_confirmations_group_id_terms_version_pk" PRIMARY KEY("group_id","terms_version")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "waitlist_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_id" uuid NOT NULL,
	"terms_version" integer NOT NULL,
	"buyer_id" uuid NOT NULL,
	"desired_units" integer NOT NULL,
	"offered_units" integer,
	"offer_expires_at" timestamp with time zone,
	"status" "waitlist_status" DEFAULT 'WAITING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "waitlist_units" CHECK ("waitlist_entries"."desired_units" > 0 and
    ("waitlist_entries"."offered_units" is null or "waitlist_entries"."offered_units" between 1 and "waitlist_entries"."desired_units")),
	CONSTRAINT "waitlist_offer_pair" CHECK (("waitlist_entries"."offered_units" is null) = ("waitlist_entries"."offer_expires_at" is null)),
	CONSTRAINT "waitlist_active_offer" CHECK ("waitlist_entries"."status" <> 'OFFERED' or "waitlist_entries"."offered_units" is not null)
);
--> statement-breakpoint
ALTER TABLE "commitment_contacts" ADD CONSTRAINT "commitment_contacts_commitment_id_commitments_id_fk" FOREIGN KEY ("commitment_id") REFERENCES "public"."commitments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commitments" ADD CONSTRAINT "commitments_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commitments" ADD CONSTRAINT "commitments_group_id_terms_version_group_terms_group_id_version_fk" FOREIGN KEY ("group_id","terms_version") REFERENCES "public"."group_terms"("group_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "current_group_terms" ADD CONSTRAINT "current_group_terms_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "current_group_terms" ADD CONSTRAINT "current_group_terms_group_id_version_group_terms_group_id_version_fk" FOREIGN KEY ("group_id","version") REFERENCES "public"."group_terms"("group_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_terms" ADD CONSTRAINT "group_terms_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_organizer_id_users_id_fk" FOREIGN KEY ("organizer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identities" ADD CONSTRAINT "identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_group_links" ADD CONSTRAINT "private_group_links_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "public_group_reviews" ADD CONSTRAINT "public_group_reviews_reviewer_id_users_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "public_group_reviews" ADD CONSTRAINT "public_group_reviews_group_id_terms_version_group_terms_group_id_version_fk" FOREIGN KEY ("group_id","terms_version") REFERENCES "public"."group_terms"("group_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_confirmations" ADD CONSTRAINT "supplier_confirmations_organizer_id_users_id_fk" FOREIGN KEY ("organizer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "supplier_confirmations" ADD CONSTRAINT "supplier_confirmations_group_id_terms_version_group_terms_group_id_version_fk" FOREIGN KEY ("group_id","terms_version") REFERENCES "public"."group_terms"("group_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_buyer_id_users_id_fk" FOREIGN KEY ("buyer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_group_id_terms_version_group_terms_group_id_version_fk" FOREIGN KEY ("group_id","terms_version") REFERENCES "public"."group_terms"("group_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "commitment_one_active_per_buyer" ON "commitments" USING btree ("group_id","buyer_id") WHERE "commitments"."status" in ('CONFIRMED','RECONSENT_REQUIRED','LOCKED');--> statement-breakpoint
CREATE INDEX "commitment_group_version_status" ON "commitments" USING btree ("group_id","terms_version","status");--> statement-breakpoint
CREATE INDEX "commitment_buyer_idx" ON "commitments" USING btree ("buyer_id");--> statement-breakpoint
CREATE INDEX "groups_organizer_idx" ON "groups" USING btree ("organizer_id");--> statement-breakpoint
CREATE INDEX "groups_discovery_idx" ON "groups" USING btree ("visibility","status");--> statement-breakpoint
CREATE INDEX "identity_user_idx" ON "identities" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "private_link_one_active" ON "private_group_links" USING btree ("group_id") WHERE "private_group_links"."revoked_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "waitlist_one_active_per_buyer" ON "waitlist_entries" USING btree ("group_id","buyer_id") WHERE "waitlist_entries"."status" in ('WAITING','OFFERED');--> statement-breakpoint
CREATE INDEX "waitlist_group_queue" ON "waitlist_entries" USING btree ("group_id","terms_version","status","created_at");