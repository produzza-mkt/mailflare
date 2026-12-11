-- Fork: the sends of the last hour, counted by the outbound sending ceiling (docs/outbound-delivery.md).
CREATE TABLE `outbound_sends` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`recipients` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `outbound_sends_created_idx` ON `outbound_sends` (`created_at`);
--> statement-breakpoint
CREATE INDEX `outbound_sends_user_idx` ON `outbound_sends` (`user_id`,`created_at`);
