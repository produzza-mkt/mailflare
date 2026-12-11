-- Fork: the sends of the last hour, counted by the outbound sending ceiling (docs/outbound-delivery.md).
CREATE TABLE `outbound_sends` (
	`id` varchar(191) NOT NULL,
	`user_id` varchar(191) NOT NULL,
	`recipients` bigint NOT NULL,
	`created_at` bigint NOT NULL,
	CONSTRAINT `outbound_sends_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `outbound_sends` ADD CONSTRAINT `outbound_sends_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `outbound_sends_created_idx` ON `outbound_sends` (`created_at`);
--> statement-breakpoint
CREATE INDEX `outbound_sends_user_idx` ON `outbound_sends` (`user_id`,`created_at`);
