-- Fork (rc2): import credentials may be tied to client IPs, and imported items are keyed by owner, kind and source id (docs/import-api.md).
ALTER TABLE "import_credentials" ADD COLUMN "allowed_ips" text;
--> statement-breakpoint
UPDATE "import_items" SET "user_id" = '' WHERE "user_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "import_items" ALTER COLUMN "user_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "import_items" DROP CONSTRAINT "import_items_pkey";
--> statement-breakpoint
ALTER TABLE "import_items" ADD CONSTRAINT "import_items_user_id_kind_source_key_pk" PRIMARY KEY("user_id","kind","source_key");
