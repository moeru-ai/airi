CREATE TABLE "character_memory_erasures" (
	"owner_id" text NOT NULL,
	"key" text NOT NULL,
	CONSTRAINT "character_memory_erasures_pk" PRIMARY KEY("owner_id","key")
);
