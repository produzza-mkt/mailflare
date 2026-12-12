-- Fork: provider session ids retired by a step-up, and provider sign-ins waiting for the account's own second step (docs/sso-oidc.md, "Step-up and back-channel logout").
CREATE TABLE "oidc_retired_sids" (
	"id" text PRIMARY KEY NOT NULL,
	"sid" text NOT NULL,
	"session_id" text NOT NULL,
	"user_id" text NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oidc_pending_logins" (
	"challenge_hash" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"sid" text,
	"issuer" text,
	"subject" text,
	"refresh_token" text,
	"refresh_expires_at" bigint,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "oidc_retired_sids" ADD CONSTRAINT "oidc_retired_sids_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oidc_retired_sids" ADD CONSTRAINT "oidc_retired_sids_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oidc_pending_logins" ADD CONSTRAINT "oidc_pending_logins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "oidc_retired_sids_sid_idx" ON "oidc_retired_sids" USING btree ("sid");
--> statement-breakpoint
CREATE INDEX "oidc_retired_sids_expires_idx" ON "oidc_retired_sids" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX "oidc_pending_logins_expires_idx" ON "oidc_pending_logins" USING btree ("expires_at");
