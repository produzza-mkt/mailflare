CREATE TABLE `oidc_attempts` (
	`id` varchar(191) NOT NULL,
	`state_hash` varchar(191) NOT NULL,
	`purpose` varchar(64) NOT NULL,
	`nonce_hash` longtext,
	`code_verifier` longtext,
	`user_id` varchar(191),
	`binding_hash` longtext NOT NULL,
	`expires_at` bigint NOT NULL,
	`used_at` bigint,
	`created_at` bigint NOT NULL,
	CONSTRAINT `oidc_attempts_id` PRIMARY KEY(`id`),
	CONSTRAINT `oidc_attempts_state_hash_unique` UNIQUE(`state_hash`)
);
--> statement-breakpoint
CREATE TABLE `user_identities` (
	`id` varchar(191) NOT NULL,
	`issuer` varchar(191) NOT NULL,
	`subject` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`created_at` bigint NOT NULL,
	`last_login_at` bigint,
	CONSTRAINT `user_identities_id` PRIMARY KEY(`id`),
	CONSTRAINT `user_identities_subject_idx` UNIQUE(`issuer`,`subject`),
	CONSTRAINT `user_identities_user_issuer_idx` UNIQUE(`user_id`,`issuer`)
);
--> statement-breakpoint
CREATE INDEX `oidc_attempts_user_idx` ON `oidc_attempts` (`user_id`);--> statement-breakpoint
CREATE INDEX `oidc_attempts_expires_idx` ON `oidc_attempts` (`expires_at`);--> statement-breakpoint
ALTER TABLE `oidc_attempts` ADD CONSTRAINT `oidc_attempts_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_identities` ADD CONSTRAINT `user_identities_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
