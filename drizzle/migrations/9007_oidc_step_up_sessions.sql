-- Fork: provider session ids retired by a step-up, and provider sign-ins waiting for the account's own second step (docs/sso-oidc.md, "Step-up and back-channel logout").
CREATE TABLE `oidc_retired_sids` (
	`id` text PRIMARY KEY NOT NULL,
	`sid` text NOT NULL,
	`session_id` text NOT NULL,
	`user_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `oidc_retired_sids_sid_idx` ON `oidc_retired_sids` (`sid`);
--> statement-breakpoint
CREATE INDEX `oidc_retired_sids_expires_idx` ON `oidc_retired_sids` (`expires_at`);
--> statement-breakpoint
CREATE TABLE `oidc_pending_logins` (
	`challenge_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`sid` text,
	`issuer` text,
	`subject` text,
	`refresh_token` text,
	`refresh_expires_at` integer,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `oidc_pending_logins_expires_idx` ON `oidc_pending_logins` (`expires_at`);
