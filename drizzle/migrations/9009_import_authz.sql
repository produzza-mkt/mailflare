-- Fork (rc2): import credentials may be tied to client IPs, and imported items are keyed by owner, kind and source id (docs/import-api.md).
ALTER TABLE `import_credentials` ADD `allowed_ips` text;
--> statement-breakpoint
CREATE TABLE `import_items_new` (
	`source_key` text NOT NULL,
	`kind` text NOT NULL,
	`target_id` text NOT NULL,
	`user_id` text NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`credential_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `kind`, `source_key`)
);
--> statement-breakpoint
INSERT INTO `import_items_new` (`source_key`, `kind`, `target_id`, `user_id`, `bytes`, `credential_id`, `created_at`, `updated_at`) SELECT `source_key`, `kind`, `target_id`, coalesce(`user_id`, ''), `bytes`, `credential_id`, `created_at`, `updated_at` FROM `import_items`;
--> statement-breakpoint
DROP TABLE `import_items`;
--> statement-breakpoint
ALTER TABLE `import_items_new` RENAME TO `import_items`;
--> statement-breakpoint
CREATE INDEX `import_items_user_kind_idx` ON `import_items` (`user_id`,`kind`);
--> statement-breakpoint
CREATE INDEX `import_items_target_idx` ON `import_items` (`target_id`);
