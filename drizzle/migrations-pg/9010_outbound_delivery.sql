-- Fork: outbound delivery state beside outbound_jobs: retry schedule, lease, last outcome (docs/outbound-delivery.md).
CREATE TABLE "outbound_delivery" (
	"job_id" text PRIMARY KEY NOT NULL,
	"message_id" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" bigint DEFAULT 0 NOT NULL,
	"first_attempt_at" bigint,
	"next_attempt_at" bigint,
	"deadline_at" bigint,
	"lease_owner" text,
	"lease_expires_at" bigint,
	"call_started_at" bigint,
	"ambiguous_since" bigint,
	"ambiguous_provider" text,
	"last_outcome" text,
	"last_error" text,
	"provider" text,
	"rfc_message_id" text,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "outbound_delivery" ADD CONSTRAINT "outbound_delivery_job_id_outbound_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."outbound_jobs"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "outbound_delivery_due_idx" ON "outbound_delivery" USING btree ("state","next_attempt_at");
--> statement-breakpoint
CREATE INDEX "outbound_delivery_lease_idx" ON "outbound_delivery" USING btree ("state","lease_expires_at");
