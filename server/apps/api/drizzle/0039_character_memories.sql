CREATE TABLE "character_memories" (
	"owner_id" text NOT NULL,
	"document_id" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp,
	CONSTRAINT "character_memories_pk" PRIMARY KEY("owner_id","document_id")
);
--> statement-breakpoint
CREATE TABLE "character_memories_fields" (
	"owner_id" text NOT NULL,
	"document_id" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb,
	"revision" integer NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "character_memories_fields_pk" PRIMARY KEY("owner_id","document_id","key","revision")
);
--> statement-breakpoint
ALTER TABLE "character_memories_fields" ADD CONSTRAINT "character_memories_fields_document_fk" FOREIGN KEY ("owner_id","document_id") REFERENCES "public"."character_memories"("owner_id","document_id") ON DELETE cascade ON UPDATE no action;