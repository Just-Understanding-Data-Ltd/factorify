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
CREATE TABLE `annotations` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`runId` text NOT NULL,
	`rubricId` text NOT NULL,
	`artifactSha256` text NOT NULL,
	`verdict` text NOT NULL,
	`annotatorEmail` text NOT NULL,
	`criteriaOverridesJson` text NOT NULL,
	`notes` text NOT NULL,
	`timestampSec` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `bandit_arms` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`factoryId` text NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`status` text NOT NULL,
	`armVectorJson` text NOT NULL,
	`trials` integer NOT NULL,
	`successes` integer NOT NULL,
	`rewardSumMilli` integer NOT NULL,
	`rewardSqSumMilli` integer NOT NULL,
	`totalCostMillicents` integer NOT NULL,
	`externalMetricsJson` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `eval_results` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`runId` text NOT NULL,
	`rubricId` text NOT NULL,
	`rubricVersion` text NOT NULL,
	`stageId` text NOT NULL,
	`artifactSha256` text NOT NULL,
	`judgeModel` text NOT NULL,
	`overallScore` integer NOT NULL,
	`passed` integer NOT NULL,
	`blockerCount` integer NOT NULL,
	`criteriaScoresJson` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `factories` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`version` text NOT NULL,
	`outputType` text NOT NULL,
	`status` text NOT NULL,
	`stagesJson` text NOT NULL,
	`armSpaceJson` text NOT NULL,
	`banditPolicyJson` text NOT NULL,
	`defaultRubricIdsJson` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `factory_runs` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`slug` text NOT NULL,
	`factoryId` text NOT NULL,
	`queueId` text NOT NULL,
	`armId` text NOT NULL,
	`status` text NOT NULL,
	`currentStage` text NOT NULL,
	`outputType` text NOT NULL,
	`artifactUri` text NOT NULL,
	`artifactSha256` text NOT NULL,
	`manifestJson` text NOT NULL,
	`stageStateJson` text NOT NULL,
	`score0to100` integer NOT NULL,
	`costMillicents` integer NOT NULL,
	`durationMs` integer NOT NULL,
	`errorMessage` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `hosts` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`sshTarget` text NOT NULL,
	`status` text NOT NULL,
	`capabilitiesJson` text NOT NULL,
	`gpuCores` integer NOT NULL,
	`ramGb` integer NOT NULL,
	`diskFreeGb` integer NOT NULL,
	`maxHeavySlots` integer NOT NULL,
	`maxRenderSlots` integer NOT NULL,
	`currentCwnd` integer NOT NULL,
	`lastHeartbeatAt` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `queues` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`priorityPolicy` text NOT NULL,
	`minConcurrency` integer NOT NULL,
	`maxConcurrency` integer NOT NULL,
	`currentCwnd` integer NOT NULL,
	`ssthresh` integer NOT NULL,
	`rttMinMs` integer NOT NULL,
	`rttEwmaMs` integer NOT NULL,
	`lastSignal` text NOT NULL,
	`configJson` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `rubrics` (
	`id` text PRIMARY KEY,
	`tenant_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`version` text NOT NULL,
	`sha256` text NOT NULL,
	`appliesToOutputTypesJson` text NOT NULL,
	`passThreshold` integer NOT NULL,
	`samples` integer NOT NULL,
	`criteriaJson` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `annotations_tenant` ON `annotations` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `bandit_arms_tenant` ON `bandit_arms` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `eval_results_tenant` ON `eval_results` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `factories_tenant` ON `factories` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `factory_runs_tenant` ON `factory_runs` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `hosts_tenant` ON `hosts` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `queues_tenant` ON `queues` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `rubrics_tenant` ON `rubrics` (`tenant_id`,`created_at`);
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
CREATE TRIGGER usage_cap BEFORE INSERT ON usage_records
WHEN NOT EXISTS (
  SELECT 1 FROM credit_reservations
  WHERE tenant_id = NEW.tenant_id AND id = NEW.reservation_id AND state = 'held' AND NEW.amount <= amount
)
BEGIN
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
