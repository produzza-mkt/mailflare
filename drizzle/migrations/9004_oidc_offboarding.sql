-- Fork: OpenID Connect identity binding and provider access checks (docs/sso-oidc.md, "Offboarding").
CREATE TABLE `oidc_identities` (
	`user_id` text PRIMARY KEY NOT NULL,
	`issuer` text NOT NULL,
	`subject` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`bound_at` integer NOT NULL,
	`last_sign_in_at` integer,
	`last_checked_at` integer,
	`last_ok_at` integer,
	`check_due_at` integer,
	`suspect_since` integer,
	`suspect_count` integer DEFAULT 0 NOT NULL,
	`suspect_ambiguous` integer DEFAULT false NOT NULL,
	`indeterminate_at` integer,
	`logout_at` integer,
	`suspended_at` integer,
	`suspended_reason` text,
	`disabled_by_offboarding` integer DEFAULT false NOT NULL,
	`last_error` text,
	`lease_until` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oidc_identities_subject_idx` ON `oidc_identities` (`issuer`,`subject`);
--> statement-breakpoint
CREATE INDEX `oidc_identities_state_idx` ON `oidc_identities` (`state`);
--> statement-breakpoint
CREATE TABLE `oidc_refresh_tokens` (
	`user_id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`obtained_at` integer NOT NULL,
	`expires_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `oidc_sessions` (
	`session_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`sid` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `oidc_sessions_sid_idx` ON `oidc_sessions` (`sid`);
--> statement-breakpoint
CREATE INDEX `oidc_sessions_user_idx` ON `oidc_sessions` (`user_id`);
--> statement-breakpoint
CREATE TABLE `oidc_logout_jtis` (
	`id` text PRIMARY KEY NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `oidc_logout_jtis_expires_idx` ON `oidc_logout_jtis` (`expires_at`);
