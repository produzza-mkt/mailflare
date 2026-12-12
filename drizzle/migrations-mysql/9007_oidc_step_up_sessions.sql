-- Fork: provider session ids retired by a step-up, and provider sign-ins waiting for the account's own second step (docs/sso-oidc.md, "Step-up and back-channel logout").
CREATE TABLE `oidc_retired_sids` (
	`id` varchar(191) NOT NULL,
	`sid` varchar(191) NOT NULL,
	`session_id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`expires_at` bigint NOT NULL,
	CONSTRAINT `oidc_retired_sids_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `oidc_pending_logins` (
	`challenge_hash` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`sid` varchar(191),
	`issuer` varchar(191),
	`subject` varchar(191),
	`refresh_token` longtext,
	`refresh_expires_at` bigint,
	`expires_at` bigint NOT NULL,
	CONSTRAINT `oidc_pending_logins_challenge_hash` PRIMARY KEY(`challenge_hash`)
);
--> statement-breakpoint
ALTER TABLE `oidc_retired_sids` ADD CONSTRAINT `oidc_retired_sids_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `oidc_retired_sids` ADD CONSTRAINT `oidc_retired_sids_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `oidc_pending_logins` ADD CONSTRAINT `oidc_pending_logins_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `oidc_retired_sids_sid_idx` ON `oidc_retired_sids` (`sid`);
--> statement-breakpoint
CREATE INDEX `oidc_retired_sids_expires_idx` ON `oidc_retired_sids` (`expires_at`);
--> statement-breakpoint
CREATE INDEX `oidc_pending_logins_expires_idx` ON `oidc_pending_logins` (`expires_at`);
