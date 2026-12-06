ALTER TABLE "user" ADD COLUMN "account_type" text DEFAULT 'user' NOT NULL;
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "metadata" jsonb;
--> statement-breakpoint
CREATE INDEX "user_account_type_idx" ON "user" USING btree ("account_type");
