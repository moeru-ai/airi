CREATE TABLE "character_memory_merges" (
	"owner_id" text NOT NULL,
	"key" text NOT NULL,
	"group_key" text NOT NULL,
	CONSTRAINT "character_memory_merges_pk" PRIMARY KEY("owner_id","key")
);
--> statement-breakpoint
CREATE INDEX "character_memory_merges_group_idx" ON "character_memory_merges" USING btree ("owner_id","group_key");
--> statement-breakpoint
CREATE TABLE "character_memory_pauses" (
	"owner_id" text NOT NULL,
	"key" text NOT NULL,
	CONSTRAINT "character_memory_pauses_pk" PRIMARY KEY("owner_id","key")
);
