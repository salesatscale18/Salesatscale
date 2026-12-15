CREATE TYPE "public"."source_flag_reason" AS ENUM('source_changed', 'source_deleted');--> statement-breakpoint
CREATE TYPE "public"."source_flag_resolution" AS ENUM('kept', 'removed', 'edited', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."source_flag_target" AS ENUM('fact', 'suggestion');--> statement-breakpoint
CREATE TABLE "source_flags" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"target_type" "source_flag_target" NOT NULL,
	"target_id" uuid NOT NULL,
	"reason" "source_flag_reason" NOT NULL,
	"source_id" uuid,
	"source_title" text,
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by_user_id" uuid,
	"resolution" "source_flag_resolution"
);
--> statement-breakpoint
ALTER TABLE "knowledge_facts" ADD COLUMN "source_quote" text;--> statement-breakpoint
ALTER TABLE "source_flags" ADD CONSTRAINT "source_flags_account_id_seller_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."seller_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_flags" ADD CONSTRAINT "source_flags_resolved_by_user_id_users_id_fk" FOREIGN KEY ("resolved_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "source_flags_account_resolved_idx" ON "source_flags" USING btree ("account_id","resolved_at");--> statement-breakpoint
CREATE INDEX "source_flags_account_target_idx" ON "source_flags" USING btree ("account_id","target_type","target_id");--> statement-breakpoint
CREATE UNIQUE INDEX "source_flags_one_open_uq" ON "source_flags" USING btree ("account_id","target_type","target_id") WHERE "source_flags"."resolved_at" is null;