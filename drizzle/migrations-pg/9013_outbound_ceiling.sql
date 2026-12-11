-- Fork: the sends of the last hour, counted by the outbound sending ceiling (docs/outbound-delivery.md).
CREATE TABLE "outbound_sends" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"recipients" bigint NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "outbound_sends" ADD CONSTRAINT "outbound_sends_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "outbound_sends_created_idx" ON "outbound_sends" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX "outbound_sends_user_idx" ON "outbound_sends" USING btree ("user_id","created_at");
