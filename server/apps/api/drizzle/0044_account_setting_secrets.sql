ALTER TABLE "account_recipes_fields" ADD COLUMN "secret" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "account_settings_fields" ADD COLUMN "secret" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "account_tool_cards_fields" ADD COLUMN "secret" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "character_cards_fields" ADD COLUMN "secret" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "character_memories_fields" ADD COLUMN "secret" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_provider_configs" ADD COLUMN "migrated_at" timestamp;--> statement-breakpoint
-- Provider connections moved into the `providers` setting document. The feed no longer reads this category.
DELETE FROM "account_changes" WHERE "category" = 'provider';
