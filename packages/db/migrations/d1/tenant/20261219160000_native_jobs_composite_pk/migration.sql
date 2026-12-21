CREATE TABLE `__new_native_jobs` (
	`id` text NOT NULL,
	`tenant_id` text NOT NULL,
	`target` text NOT NULL,
	`kind` text NOT NULL,
	`input` text NOT NULL,
	`status` text NOT NULL,
	`credits` integer NOT NULL,
	`billing_mode` text DEFAULT 'fixed' NOT NULL,
	`pricing_policy_id` text,
	`checkpoint` text,
	`deadline_at` integer NOT NULL,
	`result` text,
	`created_at` integer NOT NULL,
	`completed_at` integer,
	CONSTRAINT `native_jobs_pk` PRIMARY KEY(`tenant_id`, `id`)
);
--> statement-breakpoint
INSERT INTO `__new_native_jobs`("id", "tenant_id", "target", "kind", "input", "status", "credits", "billing_mode", "pricing_policy_id", "checkpoint", "deadline_at", "result", "created_at", "completed_at") SELECT "id", "tenant_id", "target", "kind", "input", "status", "credits", "billing_mode", "pricing_policy_id", "checkpoint", "deadline_at", "result", "created_at", "completed_at" FROM `native_jobs`;
--> statement-breakpoint
DROP TABLE `native_jobs`;
--> statement-breakpoint
ALTER TABLE `__new_native_jobs` RENAME TO `native_jobs`;
--> statement-breakpoint
CREATE INDEX `native_jobs_tenant_idx` ON `native_jobs` (`tenant_id`,`created_at`);
