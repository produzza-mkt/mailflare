-- Fork: OpenID Connect identity binding and provider access checks (docs/sso-oidc.md, "Offboarding").
CREATE TABLE `oidc_identities` (
	`user_id` varchar(191) NOT NULL,
	`issuer` varchar(191) NOT NULL,
	`subject` varchar(191) NOT NULL,
	`state` varchar(191) NOT NULL DEFAULT 'active',
	`bound_at` bigint NOT NULL,
	`last_sign_in_at` bigint,
	`last_checked_at` bigint,
	`last_ok_at` bigint,
	`check_due_at` bigint,
	`suspect_since` bigint,
	`suspect_count` bigint NOT NULL DEFAULT 0,
	`suspect_ambiguous` boolean NOT NULL DEFAULT false,
	`indeterminate_at` bigint,
	`logout_at` bigint,
	`suspended_at` bigint,
	`suspended_reason` longtext,
	`disabled_by_offboarding` boolean NOT NULL DEFAULT false,
	`last_error` longtext,
	`lease_until` bigint,
	CONSTRAINT `oidc_identities_user_id` PRIMARY KEY(`user_id`),
	CONSTRAINT `oidc_identities_subject_idx` UNIQUE(`issuer`,`subject`)
);
--> statement-breakpoint
CREATE TABLE `oidc_refresh_tokens` (
	`user_id` varchar(191) NOT NULL,
	`token` longtext NOT NULL,
	`version` bigint NOT NULL DEFAULT 0,
	`obtained_at` bigint NOT NULL,
	`expires_at` bigint,
	CONSTRAINT `oidc_refresh_tokens_user_id` PRIMARY KEY(`user_id`)
);
--> statement-breakpoint
CREATE TABLE `oidc_sessions` (
	`session_id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`sid` varchar(191),
	`created_at` bigint NOT NULL,
	CONSTRAINT `oidc_sessions_session_id` PRIMARY KEY(`session_id`)
);
--> statement-breakpoint
CREATE TABLE `oidc_logout_jtis` (
	`id` varchar(191) NOT NULL,
	`expires_at` bigint NOT NULL,
	CONSTRAINT `oidc_logout_jtis_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `oidc_identities` ADD CONSTRAINT `oidc_identities_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `oidc_refresh_tokens` ADD CONSTRAINT `oidc_refresh_tokens_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `oidc_sessions` ADD CONSTRAINT `oidc_sessions_session_id_sessions_id_fk` FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE `oidc_sessions` ADD CONSTRAINT `oidc_sessions_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `oidc_identities_state_idx` ON `oidc_identities` (`state`);
--> statement-breakpoint
CREATE INDEX `oidc_sessions_sid_idx` ON `oidc_sessions` (`sid`);
--> statement-breakpoint
CREATE INDEX `oidc_sessions_user_idx` ON `oidc_sessions` (`user_id`);
--> statement-breakpoint
CREATE INDEX `oidc_logout_jtis_expires_idx` ON `oidc_logout_jtis` (`expires_at`);
