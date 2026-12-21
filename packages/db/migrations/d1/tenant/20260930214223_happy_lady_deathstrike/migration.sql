CREATE TABLE `audit_log` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`action` text NOT NULL,
	`resource_id` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `notifications` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`user_id` text NOT NULL,
	`title` text NOT NULL,
	`read_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `credit_accounts` (
	`tenant_id` text PRIMARY KEY,
	`balance` integer DEFAULT 0 NOT NULL,
	`frozen` integer DEFAULT false NOT NULL,
	`spend_cap` integer,
	`created_at` integer NOT NULL,
	CONSTRAINT "credit_balance_nonnegative" CHECK("balance" >= 0)
);
--> statement-breakpoint
CREATE TABLE `credit_ledger` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`reference` text NOT NULL,
	`amount` integer NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_credit_ledger_tenant_id_credit_accounts_tenant_id_fk` FOREIGN KEY (`tenant_id`) REFERENCES `credit_accounts`(`tenant_id`)
);
--> statement-breakpoint
CREATE TABLE `credit_reservations` (
	`id` text NOT NULL,
	`tenant_id` text NOT NULL,
	`amount` integer NOT NULL,
	`operation` text NOT NULL,
	`state` text DEFAULT 'held' NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `credit_reservations_pk` PRIMARY KEY(`tenant_id`, `id`),
	CONSTRAINT `fk_credit_reservations_tenant_id_credit_accounts_tenant_id_fk` FOREIGN KEY (`tenant_id`) REFERENCES `credit_accounts`(`tenant_id`),
	CONSTRAINT "reservation_amount_positive" CHECK("amount" > 0)
);
--> statement-breakpoint
CREATE TABLE `usage_records` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`reservation_id` text NOT NULL,
	`operation` text NOT NULL,
	`amount` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "usage_amount_nonnegative" CHECK("amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE `email_campaigns` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`trigger` text NOT NULL,
	`steps` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `email_preferences` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`recipient` text NOT NULL,
	`unsubscribed_at` integer,
	`token` text NOT NULL UNIQUE
);
--> statement-breakpoint
CREATE TABLE `email_sends` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`recipient` text NOT NULL,
	`subject` text NOT NULL,
	`body` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`provider_id` text,
	`created_at` integer NOT NULL,
	`sent_at` integer
);
--> statement-breakpoint
CREATE TABLE `email_enrollments` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`campaign_id` text NOT NULL,
	`recipient` text NOT NULL,
	`step` integer DEFAULT 0 NOT NULL,
	`next_step_at` integer NOT NULL,
	`completed_at` integer
);
--> statement-breakpoint
CREATE TABLE `feature_requests` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`user_id` text NOT NULL,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT "feature_status_valid" CHECK("status" in ('planned','in_progress','done','open')),
	CONSTRAINT "feature_title_valid" CHECK(length(trim("title")) between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE `feature_votes` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`feature_id` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `domain_events` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`type` text NOT NULL,
	`payload` text NOT NULL,
	`created_at` integer NOT NULL,
	`published_at` integer
);
--> statement-breakpoint
CREATE INDEX `audit_tenant_idx` ON `audit_log` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `notifications_tenant_user_idx` ON `notifications` (`tenant_id`,`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_tenant_reference_idx` ON `credit_ledger` (`tenant_id`,`reference`);--> statement-breakpoint
CREATE INDEX `ledger_tenant_time_idx` ON `credit_ledger` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `reservation_tenant_expiry_idx` ON `credit_reservations` (`tenant_id`,`state`,`expires_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `usage_tenant_reservation_idx` ON `usage_records` (`tenant_id`,`reservation_id`);--> statement-breakpoint
CREATE INDEX `usage_tenant_time_idx` ON `usage_records` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `campaign_tenant_trigger_idx` ON `email_campaigns` (`tenant_id`,`trigger`);--> statement-breakpoint
CREATE UNIQUE INDEX `preference_tenant_email_idx` ON `email_preferences` (`tenant_id`,`recipient`);--> statement-breakpoint
CREATE INDEX `email_tenant_status_idx` ON `email_sends` (`tenant_id`,`status`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `enrollment_unique_idx` ON `email_enrollments` (`tenant_id`,`campaign_id`,`recipient`);--> statement-breakpoint
CREATE INDEX `enrollment_due_idx` ON `email_enrollments` (`tenant_id`,`completed_at`,`next_step_at`);--> statement-breakpoint
CREATE INDEX `features_tenant_idx` ON `feature_requests` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `features_tenant_id_idx` ON `feature_requests` (`tenant_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `feature_vote_unique` ON `feature_votes` (`tenant_id`,`feature_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `outbox_pending_idx` ON `domain_events` (`published_at`,`created_at`);--> statement-breakpoint
CREATE INDEX `outbox_tenant_idx` ON `domain_events` (`tenant_id`);
-- Financial invariants run in the same D1 transaction as business writes.
CREATE TRIGGER ledger_guard BEFORE INSERT ON credit_ledger
WHEN NOT EXISTS (SELECT 1 FROM credit_ledger WHERE tenant_id = NEW.tenant_id AND reference = NEW.reference)
BEGIN
  SELECT CASE WHEN NEW.amount < 0 AND (SELECT frozen FROM credit_accounts WHERE tenant_id = NEW.tenant_id) = 1 THEN RAISE(ABORT, 'account frozen') END;
  SELECT CASE WHEN (SELECT balance FROM credit_accounts WHERE tenant_id = NEW.tenant_id) + NEW.amount < 0 THEN RAISE(ABORT, 'insufficient credits') END;
END;
CREATE TRIGGER ledger_balance AFTER INSERT ON credit_ledger BEGIN
  UPDATE credit_accounts SET balance = balance + NEW.amount WHERE tenant_id = NEW.tenant_id;
END;
CREATE TRIGGER reservation_cap BEFORE INSERT ON credit_reservations
WHEN NOT EXISTS (SELECT 1 FROM credit_reservations WHERE id = NEW.id AND tenant_id = NEW.tenant_id)
BEGIN
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM credit_ledger WHERE tenant_id = NEW.tenant_id AND reference = 'reserve:' || NEW.id AND amount = -NEW.amount) THEN RAISE(ABORT, 'reservation requires ledger debit') END;
  SELECT CASE WHEN (SELECT spend_cap FROM credit_accounts WHERE tenant_id = NEW.tenant_id) IS NOT NULL AND
    COALESCE((SELECT SUM(amount) FROM usage_records WHERE tenant_id = NEW.tenant_id AND created_at >= (CAST(strftime('%s', 'now', 'start of month') AS INTEGER) * 1000)), 0) +
    COALESCE((SELECT SUM(amount) FROM credit_reservations WHERE tenant_id = NEW.tenant_id AND state = 'held'), 0) + NEW.amount >
    (SELECT spend_cap FROM credit_accounts WHERE tenant_id = NEW.tenant_id)
  THEN RAISE(ABORT, 'spend cap exceeded') END;
END;
CREATE TRIGGER usage_cap BEFORE INSERT ON usage_records BEGIN
  SELECT CASE WHEN (SELECT spend_cap FROM credit_accounts WHERE tenant_id = NEW.tenant_id) IS NOT NULL AND
    COALESCE((SELECT SUM(amount) FROM usage_records WHERE tenant_id = NEW.tenant_id AND created_at >= (CAST(strftime('%s', 'now', 'start of month') AS INTEGER) * 1000)), 0) +
    COALESCE((SELECT SUM(amount) FROM credit_reservations WHERE tenant_id = NEW.tenant_id AND state = 'held' AND id != NEW.reservation_id), 0) + NEW.amount >
    (SELECT spend_cap FROM credit_accounts WHERE tenant_id = NEW.tenant_id)
  THEN RAISE(ABORT, 'spend cap exceeded') END;
END;
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON credit_ledger BEGIN SELECT RAISE(ABORT, 'immutable ledger'); END;
CREATE TRIGGER ledger_no_delete BEFORE DELETE ON credit_ledger BEGIN SELECT RAISE(ABORT, 'immutable ledger'); END;
CREATE TRIGGER usage_no_update BEFORE UPDATE ON usage_records BEGIN SELECT RAISE(ABORT, 'immutable usage'); END;
CREATE TRIGGER usage_no_delete BEFORE DELETE ON usage_records BEGIN SELECT RAISE(ABORT, 'immutable usage'); END;
