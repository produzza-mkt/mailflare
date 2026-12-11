-- Fork: outbound usage counters, provider quotas and quota alerts per provider (docs/outbound-delivery.md).
CREATE TABLE "outbound_usage" (
	"id" text PRIMARY KEY NOT NULL,
	"period" text NOT NULL,
	"provider" text NOT NULL,
	"messages" bigint DEFAULT 0 NOT NULL,
	"recipients" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbound_quota" (
	"provider" text PRIMARY KEY NOT NULL,
	"daily_limit" bigint,
	"daily_used" bigint,
	"monthly_limit" bigint,
	"monthly_used" bigint,
	"exhausted_until" bigint,
	"source" text,
	"observed_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbound_alerts" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"scope" text NOT NULL,
	"period" text NOT NULL,
	"threshold" bigint NOT NULL,
	"detail" text NOT NULL,
	"created_at" bigint NOT NULL,
	"acknowledged_at" bigint
);
--> statement-breakpoint
CREATE INDEX "outbound_alerts_open_idx" ON "outbound_alerts" USING btree ("acknowledged_at","created_at");
