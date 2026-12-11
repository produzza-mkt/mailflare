-- Fork: optional secondary sending provider per domain, and a circuit breaker per provider (docs/outbound-delivery.md).
CREATE TABLE `domain_sending_fallback` (
	`domain_id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`verified_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`domain_id`) REFERENCES `domains`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `outbound_breaker` (
	`provider` text PRIMARY KEY NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`opens` integer DEFAULT 0 NOT NULL,
	`open_until` integer,
	`probe_until` integer,
	`last_error` text,
	`updated_at` integer NOT NULL
);
