DROP TRIGGER IF EXISTS member_last_admin_delete;
DROP TRIGGER IF EXISTS member_last_admin_update;
DROP TRIGGER IF EXISTS member_owner_delete;
DROP TRIGGER IF EXISTS member_owner_update;
CREATE TABLE `billing_disputes` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `billing_preferences` (
	`tenant_id` text PRIMARY KEY,
	`enabled` integer DEFAULT false NOT NULL,
	`threshold` integer DEFAULT 200 NOT NULL,
	`monthly_limit_cents` integer DEFAULT 10000 NOT NULL,
	`last_attempt_at` integer DEFAULT 0 NOT NULL,
	`pending_payment_intent_id` text,
	`status` text DEFAULT 'idle' NOT NULL,
	`client_secret` text
);
--> statement-breakpoint
CREATE TABLE `credit_purchases` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`payment_intent_id` text NOT NULL UNIQUE,
	`credits` integer NOT NULL,
	`amount_cents` integer NOT NULL,
	`refunded_cents` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);

CREATE TRIGGER member_last_admin_delete BEFORE DELETE ON member
WHEN EXISTS (SELECT 1 FROM organization WHERE id = OLD.organization_id)
AND OLD.role IN ('owner','admin')
AND NOT EXISTS (SELECT 1 FROM member WHERE organization_id = OLD.organization_id AND id != OLD.id AND role IN ('owner','admin'))
BEGIN SELECT RAISE(ABORT, 'The last administrator cannot be removed'); END;
CREATE TRIGGER member_last_admin_update BEFORE UPDATE OF role ON member
WHEN OLD.role IN ('owner','admin') AND NEW.role NOT IN ('owner','admin')
AND NOT EXISTS (SELECT 1 FROM member WHERE organization_id = OLD.organization_id AND id != OLD.id AND role IN ('owner','admin'))
BEGIN SELECT RAISE(ABORT, 'The last administrator cannot be demoted'); END;
CREATE TRIGGER member_owner_delete BEFORE DELETE ON member
WHEN EXISTS (SELECT 1 FROM organization WHERE id = OLD.organization_id)
AND OLD.role = 'owner'
AND NOT EXISTS (SELECT 1 FROM member WHERE organization_id = OLD.organization_id AND id != OLD.id AND role = 'owner')
BEGIN SELECT RAISE(ABORT, 'Transfer ownership before removing an owner'); END;
CREATE TRIGGER member_owner_update BEFORE UPDATE OF role ON member
WHEN OLD.role = 'owner' AND NEW.role != 'owner'
AND NOT EXISTS (SELECT 1 FROM member WHERE organization_id = OLD.organization_id AND id != OLD.id AND role = 'owner')
BEGIN SELECT RAISE(ABORT, 'Transfer ownership before demoting an owner'); END;
CREATE UNIQUE INDEX IF NOT EXISTS organization_member_once ON member(organization_id, user_id);
