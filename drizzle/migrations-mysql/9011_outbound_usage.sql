-- Fork: outbound usage counters, provider quotas and quota alerts per provider (docs/outbound-delivery.md).
CREATE TABLE `outbound_usage` (
	`id` varchar(191) NOT NULL,
	`period` varchar(32) NOT NULL,
	`provider` varchar(64) NOT NULL,
	`messages` bigint NOT NULL DEFAULT 0,
	`recipients` bigint NOT NULL DEFAULT 0,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `outbound_usage_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `outbound_quota` (
	`provider` varchar(64) NOT NULL,
	`daily_limit` bigint,
	`daily_used` bigint,
	`monthly_limit` bigint,
	`monthly_used` bigint,
	`exhausted_until` bigint,
	`source` varchar(64),
	`observed_at` bigint NOT NULL,
	CONSTRAINT `outbound_quota_provider` PRIMARY KEY(`provider`)
);
--> statement-breakpoint
CREATE TABLE `outbound_alerts` (
	`id` varchar(191) NOT NULL,
	`provider` varchar(64) NOT NULL,
	`scope` varchar(32) NOT NULL,
	`period` varchar(32) NOT NULL,
	`threshold` bigint NOT NULL,
	`detail` longtext NOT NULL,
	`created_at` bigint NOT NULL,
	`acknowledged_at` bigint,
	CONSTRAINT `outbound_alerts_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `outbound_alerts_open_idx` ON `outbound_alerts` (`acknowledged_at`,`created_at`);
