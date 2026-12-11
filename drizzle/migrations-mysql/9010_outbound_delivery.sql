-- Fork: outbound delivery state beside outbound_jobs: retry schedule, lease, last outcome (docs/outbound-delivery.md).
CREATE TABLE `outbound_delivery` (
	`job_id` varchar(191) NOT NULL,
	`message_id` varchar(191),
	`state` varchar(191) NOT NULL DEFAULT 'pending',
	`attempts` bigint NOT NULL DEFAULT 0,
	`first_attempt_at` bigint,
	`next_attempt_at` bigint,
	`deadline_at` bigint,
	`lease_owner` varchar(191),
	`lease_expires_at` bigint,
	`call_started_at` bigint,
	`ambiguous_since` bigint,
	`ambiguous_provider` varchar(64),
	`last_outcome` varchar(64),
	`last_error` longtext,
	`provider` varchar(64),
	`rfc_message_id` longtext,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `outbound_delivery_job_id` PRIMARY KEY(`job_id`)
);
--> statement-breakpoint
ALTER TABLE `outbound_delivery` ADD CONSTRAINT `outbound_delivery_job_id_outbound_jobs_id_fk` FOREIGN KEY (`job_id`) REFERENCES `outbound_jobs`(`id`) ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX `outbound_delivery_due_idx` ON `outbound_delivery` (`state`,`next_attempt_at`);
--> statement-breakpoint
CREATE INDEX `outbound_delivery_lease_idx` ON `outbound_delivery` (`state`,`lease_expires_at`);
