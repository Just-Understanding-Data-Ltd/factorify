DROP TRIGGER IF EXISTS ledger_guard;
DROP TRIGGER IF EXISTS ledger_balance;
DROP TRIGGER IF EXISTS reservation_cap;
DROP TRIGGER IF EXISTS usage_cap;
DROP TRIGGER IF EXISTS ledger_no_update;
DROP TRIGGER IF EXISTS ledger_no_delete;
DROP TRIGGER IF EXISTS usage_no_update;
DROP TRIGGER IF EXISTS usage_no_delete;
DROP TRIGGER IF EXISTS reversals_no_update;
DROP TRIGGER IF EXISTS reversals_no_delete;
DROP TRIGGER IF EXISTS funding_guard;
DROP TRIGGER IF EXISTS funding_no_update;
DROP TRIGGER IF EXISTS funding_no_delete;
DROP TRIGGER IF EXISTS metered_action_no_delete;
DROP TRIGGER IF EXISTS metered_action_final;
DROP TRIGGER IF EXISTS budget_policy_final;
DROP TRIGGER IF EXISTS budget_request_final;
DROP TRIGGER IF EXISTS budget_request_no_delete;
CREATE TABLE `budget_fundings` (
	`tenant_id` text NOT NULL,
	`reservation_id` text NOT NULL,
	`job_id` text NOT NULL,
	`amount` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `budget_fundings_pk` PRIMARY KEY(`tenant_id`, `reservation_id`)
);
--> statement-breakpoint
CREATE TABLE `budget_requests` (
	`tenant_id` text NOT NULL,
	`id` text NOT NULL,
	`job_id` text NOT NULL,
	`expected_revision` integer NOT NULL,
	`requested_budget_credits` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`approved_budget_credits` integer,
	`decided_by` text,
	`created_at` integer NOT NULL,
	`decided_at` integer,
	CONSTRAINT `budget_requests_pk` PRIMARY KEY(`tenant_id`, `id`)
);
--> statement-breakpoint
CREATE TABLE `job_budgets` (
	`tenant_id` text NOT NULL,
	`job_id` text NOT NULL,
	`limit_credits` integer NOT NULL,
	`spent_credits` integer DEFAULT 0 NOT NULL,
	`allocated_credits` integer DEFAULT 0 NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`policy` text NOT NULL,
	`deadline_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `job_budgets_pk` PRIMARY KEY(`tenant_id`, `job_id`),
	CONSTRAINT "budget_bounds" CHECK("limit_credits" > 0 AND "spent_credits" >= 0 AND "allocated_credits" >= 0 AND "spent_credits" + "allocated_credits" <= "limit_credits")
);
--> statement-breakpoint
CREATE TABLE `metered_actions` (
	`tenant_id` text NOT NULL,
	`job_id` text NOT NULL,
	`action_id` text NOT NULL,
	`operation` text NOT NULL,
	`max_credits` integer NOT NULL,
	`state` text NOT NULL,
	`claim_token` text NOT NULL,
	`actual_credits` integer,
	`reconciled_by` text,
	`provider_reference` text,
	`provider_cost_usd` text,
	`result` text,
	`created_at` integer NOT NULL,
	`completed_at` integer,
	CONSTRAINT `metered_actions_pk` PRIMARY KEY(`tenant_id`, `job_id`, `action_id`),
	CONSTRAINT "action_bounds" CHECK("max_credits" > 0 AND ("actual_credits" IS NULL OR ("actual_credits" >= 0 AND "actual_credits" <= "max_credits")))
);
--> statement-breakpoint
ALTER TABLE `native_jobs` ADD `billing_mode` text DEFAULT 'fixed' NOT NULL;--> statement-breakpoint
ALTER TABLE `native_jobs` ADD `pricing_policy_id` text;--> statement-breakpoint
ALTER TABLE `native_jobs` ADD `checkpoint` text;--> statement-breakpoint
ALTER TABLE `domain_events` ADD `trace_context` text;--> statement-breakpoint
CREATE INDEX `funding_job_idx` ON `budget_fundings` (`tenant_id`,`job_id`);--> statement-breakpoint
CREATE INDEX `budget_request_job_idx` ON `budget_requests` (`tenant_id`,`job_id`,`created_at`);
-- Financial invariants run in the same D1 transaction as business writes.
CREATE TRIGGER ledger_guard BEFORE INSERT ON credit_ledger
WHEN NOT EXISTS (SELECT 1 FROM credit_ledger WHERE tenant_id = NEW.tenant_id AND reference = NEW.reference)
BEGIN
  SELECT CASE WHEN NEW.amount < 0 AND NEW.kind != 'refund' AND (SELECT frozen FROM credit_accounts WHERE tenant_id = NEW.tenant_id) = 1 THEN RAISE(ABORT, 'account frozen') END;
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

CREATE TRIGGER reversals_no_update BEFORE UPDATE ON credit_reversals BEGIN SELECT RAISE(ABORT, 'immutable reversal'); END;
CREATE TRIGGER reversals_no_delete BEFORE DELETE ON credit_reversals BEGIN SELECT RAISE(ABORT, 'immutable reversal'); END;

CREATE TRIGGER funding_guard BEFORE INSERT ON budget_fundings
WHEN NOT EXISTS(SELECT 1 FROM budget_fundings WHERE tenant_id=NEW.tenant_id AND reservation_id=NEW.reservation_id)
BEGIN
 SELECT CASE WHEN NEW.amount<=0 OR NOT EXISTS(SELECT 1 FROM credit_reservations WHERE tenant_id=NEW.tenant_id AND id=NEW.reservation_id AND amount=NEW.amount AND state='held') THEN RAISE(ABORT,'funding requires a matching credit hold') END;
END;
CREATE TRIGGER funding_no_update BEFORE UPDATE ON budget_fundings BEGIN SELECT RAISE(ABORT,'immutable budget funding'); END;
CREATE TRIGGER funding_no_delete BEFORE DELETE ON budget_fundings BEGIN SELECT RAISE(ABORT,'immutable budget funding'); END;
CREATE TRIGGER metered_action_no_delete BEFORE DELETE ON metered_actions BEGIN SELECT RAISE(ABORT,'immutable metered audit'); END;
CREATE TRIGGER metered_action_final BEFORE UPDATE ON metered_actions WHEN OLD.state='recorded' BEGIN SELECT RAISE(ABORT,'immutable recorded usage'); END;
CREATE TRIGGER budget_policy_final BEFORE UPDATE ON job_budgets WHEN OLD.policy!=NEW.policy OR OLD.deadline_at!=NEW.deadline_at BEGIN SELECT RAISE(ABORT,'immutable job pricing'); END;
CREATE TRIGGER budget_request_final BEFORE UPDATE ON budget_requests WHEN OLD.status!='pending' BEGIN SELECT RAISE(ABORT,'immutable budget decision'); END;
CREATE TRIGGER budget_request_no_delete BEFORE DELETE ON budget_requests BEGIN SELECT RAISE(ABORT,'immutable budget decision'); END;
