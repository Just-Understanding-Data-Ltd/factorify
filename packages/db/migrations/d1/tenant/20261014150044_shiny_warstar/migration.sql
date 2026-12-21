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
CREATE TABLE `native_jobs` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`target` text NOT NULL,
	`kind` text NOT NULL,
	`input` text NOT NULL,
	`status` text NOT NULL,
	`credits` integer NOT NULL,
	`deadline_at` integer NOT NULL,
	`result` text,
	`created_at` integer NOT NULL,
	`completed_at` integer
);
--> statement-breakpoint
CREATE TABLE `event_deliveries` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`event_id` text NOT NULL,
	`consumer` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`lease_until` integer,
	`claim_token` text,
	`next_attempt_at` integer DEFAULT 0 NOT NULL,
	`accepted_at` integer
);
--> statement-breakpoint
CREATE INDEX `native_jobs_tenant_idx` ON `native_jobs` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `event_deliveries_pending_idx` ON `event_deliveries` (`consumer`,`status`,`next_attempt_at`,`lease_until`);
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
