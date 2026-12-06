CREATE TABLE "flow_test_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"agent_version_id" uuid NOT NULL,
	"started_by_user_id" uuid,
	"status" text DEFAULT 'queued' NOT NULL,
	"input_hash" text NOT NULL,
	"suite" jsonb NOT NULL,
	"progress" jsonb NOT NULL,
	"findings" jsonb,
	"estimate_micros" bigint DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"error" text,
	"cancel_requested_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
DROP INDEX "quotes_account_number_uq";--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "is_test" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "flow_test_runs" ADD CONSTRAINT "flow_test_runs_account_id_seller_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."seller_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flow_test_runs" ADD CONSTRAINT "flow_test_runs_agent_version_id_agent_versions_id_fk" FOREIGN KEY ("agent_version_id") REFERENCES "public"."agent_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flow_test_runs" ADD CONSTRAINT "flow_test_runs_started_by_user_id_users_id_fk" FOREIGN KEY ("started_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "flow_test_runs_account_created_idx" ON "flow_test_runs" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "flow_test_runs_version_created_idx" ON "flow_test_runs" USING btree ("agent_version_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "quotes_account_number_uq" ON "quotes" USING btree ("account_id","is_test","number");