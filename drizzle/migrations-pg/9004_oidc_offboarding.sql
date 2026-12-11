-- Fork: OpenID Connect identity binding and provider access checks (docs/sso-oidc.md, "Offboarding").
CREATE TABLE "oidc_identities" (
	"user_id" text PRIMARY KEY NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"bound_at" bigint NOT NULL,
	"last_sign_in_at" bigint,
	"last_checked_at" bigint,
	"last_ok_at" bigint,
	"check_due_at" bigint,
	"suspect_since" bigint,
	"suspect_count" bigint DEFAULT 0 NOT NULL,
	"suspect_ambiguous" boolean DEFAULT false NOT NULL,
	"indeterminate_at" bigint,
	"logout_at" bigint,
	"suspended_at" bigint,
	"suspended_reason" text,
	"disabled_by_offboarding" boolean DEFAULT false NOT NULL,
	"last_error" text,
	"lease_until" bigint
);
--> statement-breakpoint
CREATE TABLE "oidc_refresh_tokens" (
	"user_id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"obtained_at" bigint NOT NULL,
	"expires_at" bigint
);
--> statement-breakpoint
CREATE TABLE "oidc_sessions" (
	"session_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"sid" text,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oidc_logout_jtis" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "oidc_identities" ADD CONSTRAINT "oidc_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oidc_refresh_tokens" ADD CONSTRAINT "oidc_refresh_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oidc_sessions" ADD CONSTRAINT "oidc_sessions_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "oidc_sessions" ADD CONSTRAINT "oidc_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "oidc_identities_subject_idx" ON "oidc_identities" USING btree ("issuer","subject");
--> statement-breakpoint
CREATE INDEX "oidc_identities_state_idx" ON "oidc_identities" USING btree ("state");
--> statement-breakpoint
CREATE INDEX "oidc_sessions_sid_idx" ON "oidc_sessions" USING btree ("sid");
--> statement-breakpoint
CREATE INDEX "oidc_sessions_user_idx" ON "oidc_sessions" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "oidc_logout_jtis_expires_idx" ON "oidc_logout_jtis" USING btree ("expires_at");
