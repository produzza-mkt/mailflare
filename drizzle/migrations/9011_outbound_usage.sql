-- Fork: outbound usage counters, provider quotas and quota alerts per provider (docs/outbound-delivery.md).
CREATE TABLE `outbound_usage` (
	`id` text PRIMARY KEY NOT NULL,
	`period` text NOT NULL,
	`provider` text NOT NULL,
	`messages` integer DEFAULT 0 NOT NULL,
	`recipients` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `outbound_quota` (
	`provider` text PRIMARY KEY NOT NULL,
	`daily_limit` integer,
	`daily_used` integer,
	`monthly_limit` integer,
	`monthly_used` integer,
	`exhausted_until` integer,
	`source` text,
	`observed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `outbound_alerts` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`scope` text NOT NULL,
	`period` text NOT NULL,
	`threshold` integer NOT NULL,
	`detail` text NOT NULL,
	`created_at` integer NOT NULL,
	`acknowledged_at` integer
);
--> statement-breakpoint
CREATE INDEX `outbound_alerts_open_idx` ON `outbound_alerts` (`acknowledged_at`,`created_at`);
