CREATE TABLE `oidc_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`state_hash` text NOT NULL,
	`purpose` text NOT NULL,
	`nonce_hash` text,
	`code_verifier` text,
	`user_id` text,
	`binding_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `oidc_attempts_state_hash_unique` ON `oidc_attempts` (`state_hash`);--> statement-breakpoint
CREATE INDEX `oidc_attempts_user_idx` ON `oidc_attempts` (`user_id`);--> statement-breakpoint
CREATE INDEX `oidc_attempts_expires_idx` ON `oidc_attempts` (`expires_at`);--> statement-breakpoint
CREATE TABLE `user_identities` (
	`id` text PRIMARY KEY NOT NULL,
	`issuer` text NOT NULL,
	`subject` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_login_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_identities_subject_idx` ON `user_identities` (`issuer`,`subject`);--> statement-breakpoint
CREATE UNIQUE INDEX `user_identities_user_issuer_idx` ON `user_identities` (`user_id`,`issuer`);
