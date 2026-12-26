ALTER TABLE "display_models" ADD COLUMN "preview_object_key" text;--> statement-breakpoint
ALTER TABLE "display_models" ADD COLUMN "preview_sha256" text;--> statement-breakpoint
ALTER TABLE "display_models" ADD COLUMN "preview_byte_size" integer;--> statement-breakpoint
ALTER TABLE "display_models" ADD COLUMN "preview_thumbnail" jsonb;