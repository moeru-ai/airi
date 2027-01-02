CREATE TABLE "user_username_history" (
	"id" text PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"user_id" text NOT NULL,
	"held_until" timestamp NOT NULL,
	"created_at" timestamp NOT NULL,
	CONSTRAINT "user_username_history_username_unique" UNIQUE("username")
);
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "username" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "username_updated_at" timestamp;--> statement-breakpoint
ALTER TABLE "user_username_history" ADD CONSTRAINT "user_username_history_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "userUsernameHistory_userId_idx" ON "user_username_history" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_username_unique" UNIQUE("username");