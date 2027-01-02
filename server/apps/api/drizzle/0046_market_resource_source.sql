CREATE TABLE "account_voices_fields" (
	"owner_id" text NOT NULL,
	"document_id" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb,
	"secret" boolean DEFAULT false NOT NULL,
	"revision" integer NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "account_voices_fields_pk" PRIMARY KEY("owner_id","document_id","key","revision")
);
--> statement-breakpoint
CREATE TABLE "account_voices" (
	"owner_id" text NOT NULL,
	"document_id" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp,
	"market_item_id" text,
	"market_event_id" text,
	CONSTRAINT "account_voices_pk" PRIMARY KEY("owner_id","document_id")
);
--> statement-breakpoint
ALTER TABLE "account_files" ADD COLUMN "market_item_id" text;--> statement-breakpoint
ALTER TABLE "account_files" ADD COLUMN "market_event_id" text;--> statement-breakpoint
ALTER TABLE "account_files" ADD COLUMN "market_version" integer;--> statement-breakpoint
ALTER TABLE "account_files" ADD COLUMN "market_latest_version" integer;--> statement-breakpoint
ALTER TABLE "account_files" ADD COLUMN "market_file_url" text;--> statement-breakpoint
ALTER TABLE "display_models" ADD COLUMN "market_item_id" text;--> statement-breakpoint
ALTER TABLE "display_models" ADD COLUMN "market_event_id" text;--> statement-breakpoint
ALTER TABLE "display_models" ADD COLUMN "market_version" integer;--> statement-breakpoint
ALTER TABLE "display_models" ADD COLUMN "market_latest_version" integer;--> statement-breakpoint
ALTER TABLE "display_models" ADD COLUMN "market_file_url" text;--> statement-breakpoint
ALTER TABLE "display_models" ADD COLUMN "market_cover_url" text;--> statement-breakpoint
ALTER TABLE "account_voices_fields" ADD CONSTRAINT "account_voices_fields_document_fk" FOREIGN KEY ("owner_id","document_id") REFERENCES "public"."account_voices"("owner_id","document_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_voices_market_item_idx" ON "account_voices" USING btree ("market_item_id","owner_id","document_id");--> statement-breakpoint
CREATE INDEX "account_files_market_item_idx" ON "account_files" USING btree ("market_item_id","owner_id","id");--> statement-breakpoint
CREATE INDEX "display_models_market_item_idx" ON "display_models" USING btree ("market_item_id","owner_id","id");