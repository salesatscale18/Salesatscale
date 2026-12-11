CREATE TABLE "trace_texts" (
	"account_id" uuid NOT NULL,
	"hash" text NOT NULL,
	"kind" text NOT NULL,
	"body" text NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trace_texts_account_id_hash_pk" PRIMARY KEY("account_id","hash")
);
--> statement-breakpoint
CREATE TABLE "turn_records" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"voice_session_id" uuid,
	"is_test" boolean NOT NULL,
	"channel" text NOT NULL,
	"kind" text NOT NULL,
	"agent_version_id" uuid,
	"playbook_hash" text NOT NULL,
	"stable_hash" text NOT NULL,
	"prompt_code" text NOT NULL,
	"step_id" text,
	"step_variant" text,
	"objection_play" text,
	"record" jsonb NOT NULL,
	"heavy" jsonb,
	"heavy_keep_days" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "seller_accounts" ADD COLUMN "trace_keep_days" integer;--> statement-breakpoint
ALTER TABLE "trace_texts" ADD CONSTRAINT "trace_texts_account_id_seller_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."seller_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_records" ADD CONSTRAINT "turn_records_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_records" ADD CONSTRAINT "turn_records_account_id_seller_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."seller_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_records" ADD CONSTRAINT "turn_records_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_records" ADD CONSTRAINT "turn_records_voice_session_id_voice_sessions_id_fk" FOREIGN KEY ("voice_session_id") REFERENCES "public"."voice_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_records" ADD CONSTRAINT "turn_records_agent_version_id_agent_versions_id_fk" FOREIGN KEY ("agent_version_id") REFERENCES "public"."agent_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "turn_records_account_created_idx" ON "turn_records" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "turn_records_conversation_created_idx" ON "turn_records" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "turn_records_account_version_created_idx" ON "turn_records" USING btree ("account_id","agent_version_id","created_at");--> statement-breakpoint
CREATE INDEX "turn_records_account_stable_idx" ON "turn_records" USING btree ("account_id","stable_hash");--> statement-breakpoint
CREATE INDEX "turn_records_voice_session_idx" ON "turn_records" USING btree ("voice_session_id");--> statement-breakpoint
CREATE INDEX "turn_records_agent_version_idx" ON "turn_records" USING btree ("agent_version_id");