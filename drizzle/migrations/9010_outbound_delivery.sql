-- Fork: outbound delivery state beside outbound_jobs: retry schedule, lease, last outcome (docs/outbound-delivery.md).
CREATE TABLE `outbound_delivery` (
	`job_id` text PRIMARY KEY NOT NULL,
	`message_id` text,
	`state` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`first_attempt_at` integer,
	`next_attempt_at` integer,
	`deadline_at` integer,
	`lease_owner` text,
	`lease_expires_at` integer,
	`call_started_at` integer,
	`ambiguous_since` integer,
	`ambiguous_provider` text,
	`last_outcome` text,
	`last_error` text,
	`provider` text,
	`rfc_message_id` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `outbound_jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `outbound_delivery_due_idx` ON `outbound_delivery` (`state`,`next_attempt_at`);
--> statement-breakpoint
CREATE INDEX `outbound_delivery_lease_idx` ON `outbound_delivery` (`state`,`lease_expires_at`);
