CREATE TABLE "account_changes" (
	"owner_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"category" text NOT NULL,
	"entity_id" text NOT NULL,
	"parent_id" text,
	CONSTRAINT "account_changes_owner_id_seq_pk" PRIMARY KEY("owner_id","seq")
);
--> statement-breakpoint
CREATE TABLE "account_sync_cursors" (
	"owner_id" text PRIMARY KEY NOT NULL,
	"cursor" bigint DEFAULT 0 NOT NULL,
	"backfilled_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "chat_members" ADD COLUMN "backfill_after_seq" integer;--> statement-breakpoint
ALTER TABLE "chat_members" ADD COLUMN "backfill_up_to_seq" integer;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "pinned_at" timestamp;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "archived_at" timestamp;--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "metadata" jsonb;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "extra" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "account_changes_owner_category_entity_idx" ON "account_changes" USING btree ("owner_id","category","entity_id");