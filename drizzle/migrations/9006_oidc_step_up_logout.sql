-- Fork: a step-up at the provider re-authenticates (prompt=login), so the provider ends the old session and sends a back-channel logout for its `sid` (docs/sso-oidc.md, "Step-up and back-channel logout").
ALTER TABLE `oidc_sessions` ADD `step_up_until` integer;
--> statement-breakpoint
ALTER TABLE `oidc_sessions` ADD `logout_deferred_at` integer;
