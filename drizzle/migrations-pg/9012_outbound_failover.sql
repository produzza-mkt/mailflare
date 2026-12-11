-- Fork: optional secondary sending provider per domain, and a circuit breaker per provider (docs/outbound-delivery.md).
CREATE TABLE "domain_sending_fallback" (
	"domain_id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"verified_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbound_breaker" (
	"provider" text PRIMARY KEY NOT NULL,
	"failures" bigint DEFAULT 0 NOT NULL,
	"opens" bigint DEFAULT 0 NOT NULL,
	"open_until" bigint,
	"probe_until" bigint,
	"last_error" text,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "domain_sending_fallback" ADD CONSTRAINT "domain_sending_fallback_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE cascade ON UPDATE no action;
