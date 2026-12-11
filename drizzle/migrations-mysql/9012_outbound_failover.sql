-- Fork: optional secondary sending provider per domain, and a circuit breaker per provider (docs/outbound-delivery.md).
CREATE TABLE `domain_sending_fallback` (
	`domain_id` varchar(191) NOT NULL,
	`provider` varchar(64) NOT NULL,
	`verified_at` bigint NOT NULL,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `domain_sending_fallback_domain_id` PRIMARY KEY(`domain_id`)
);
--> statement-breakpoint
CREATE TABLE `outbound_breaker` (
	`provider` varchar(64) NOT NULL,
	`failures` bigint NOT NULL DEFAULT 0,
	`opens` bigint NOT NULL DEFAULT 0,
	`open_until` bigint,
	`probe_until` bigint,
	`last_error` longtext,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `outbound_breaker_provider` PRIMARY KEY(`provider`)
);
--> statement-breakpoint
ALTER TABLE `domain_sending_fallback` ADD CONSTRAINT `domain_sending_fallback_domain_id_domains_id_fk` FOREIGN KEY (`domain_id`) REFERENCES `domains`(`id`) ON DELETE cascade ON UPDATE no action;
