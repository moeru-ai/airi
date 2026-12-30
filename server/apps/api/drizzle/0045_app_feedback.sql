CREATE TABLE "app_feedback" (
	"owner_id" text NOT NULL,
	"request_id" uuid NOT NULL,
	"message" text NOT NULL,
	"app_version" text NOT NULL,
	"screenshot_key" text,
	"screenshot_sha256" text,
	"screenshot_size" integer,
	"screenshot_type" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"internal_note" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_feedback_owner_id_request_id_pk" PRIMARY KEY("owner_id","request_id")
);
--> statement-breakpoint
ALTER TABLE "app_feedback" ADD CONSTRAINT "app_feedback_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_feedback_created_idx" ON "app_feedback" USING btree ("created_at","owner_id","request_id");