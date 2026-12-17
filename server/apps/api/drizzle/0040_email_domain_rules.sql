CREATE TABLE "email_domain_rules" (
	"domain" text PRIMARY KEY NOT NULL,
	"action" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"updated_by" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
