CREATE TABLE "user_membership" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"source" text NOT NULL,
	"source_ref" text NOT NULL,
	"tier" text NOT NULL,
	"status" text NOT NULL,
	"quota" bigint NOT NULL,
	"period_start" timestamp NOT NULL,
	"expires_at" timestamp NOT NULL,
	"will_renew" boolean DEFAULT false NOT NULL,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"stripe_customer_id" text,
	"stripe_price_id" text,
	"metadata" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp,
	CONSTRAINT "user_membership_quota_positive" CHECK ("user_membership"."quota" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "user_membership_user_source_ref_uidx" ON "user_membership" USING btree ("user_id","source","source_ref") WHERE deleted_at IS NULL;--> statement-breakpoint
CREATE INDEX "user_membership_user_id_idx" ON "user_membership" USING btree ("user_id");