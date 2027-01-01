ALTER TABLE "character_cards" ADD COLUMN "market_item_id" text;--> statement-breakpoint
ALTER TABLE "character_cards" ADD COLUMN "market_event_id" text;--> statement-breakpoint
CREATE INDEX "character_cards_market_item_idx" ON "character_cards" USING btree ("market_item_id","owner_id","document_id");