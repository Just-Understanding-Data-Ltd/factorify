
CREATE TABLE "agents" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"protocol" text NOT NULL,
	"accountEmail" text NOT NULL,
	"hostSlug" text NOT NULL,
	"defaultModel" text NOT NULL,
	"fallbackSlugsJson" text NOT NULL,
	"status" text NOT NULL,
	"fiveHourRemainingPct" bigint NOT NULL,
	"weeklyRemainingPct" bigint NOT NULL,
	"reserveFloorPct" bigint NOT NULL,
	"resetsAt" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "annotations" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"runId" text NOT NULL,
	"rubricId" text NOT NULL,
	"artifactSha256" text NOT NULL,
	"verdict" text NOT NULL,
	"annotatorEmail" text NOT NULL,
	"criteriaOverridesJson" text NOT NULL,
	"notes" text NOT NULL,
	"timestampSec" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bandit_arms" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"factoryId" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"armVectorJson" text NOT NULL,
	"trials" bigint NOT NULL,
	"successes" bigint NOT NULL,
	"rewardSumMilli" bigint NOT NULL,
	"rewardSqSumMilli" bigint NOT NULL,
	"totalCostMillicents" bigint NOT NULL,
	"externalMetricsJson" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "eval_results" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"runId" text NOT NULL,
	"rubricId" text NOT NULL,
	"rubricVersion" text NOT NULL,
	"stageId" text NOT NULL,
	"artifactSha256" text NOT NULL,
	"judgeModel" text NOT NULL,
	"overallScore" bigint NOT NULL,
	"passed" boolean NOT NULL,
	"blockerCount" bigint NOT NULL,
	"criteriaScoresJson" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factories" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"outputType" text NOT NULL,
	"status" text NOT NULL,
	"stagesJson" text NOT NULL,
	"armSpaceJson" text NOT NULL,
	"banditPolicyJson" text NOT NULL,
	"defaultRubricIdsJson" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "factory_runs" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"slug" text NOT NULL,
	"factoryId" text NOT NULL,
	"queueId" text NOT NULL,
	"armId" text NOT NULL,
	"status" text NOT NULL,
	"currentStage" text NOT NULL,
	"outputType" text NOT NULL,
	"artifactUri" text NOT NULL,
	"artifactSha256" text NOT NULL,
	"manifestJson" text NOT NULL,
	"stageStateJson" text NOT NULL,
	"score0to100" bigint NOT NULL,
	"costMillicents" bigint NOT NULL,
	"durationMs" bigint NOT NULL,
	"errorMessage" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hosts" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"sshTarget" text NOT NULL,
	"status" text NOT NULL,
	"capabilitiesJson" text NOT NULL,
	"gpuCores" bigint NOT NULL,
	"ramGb" bigint NOT NULL,
	"diskFreeGb" bigint NOT NULL,
	"maxHeavySlots" bigint NOT NULL,
	"maxRenderSlots" bigint NOT NULL,
	"currentCwnd" bigint NOT NULL,
	"lastHeartbeatAt" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "queues" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"priorityPolicy" text NOT NULL,
	"minConcurrency" bigint NOT NULL,
	"maxConcurrency" bigint NOT NULL,
	"currentCwnd" bigint NOT NULL,
	"ssthresh" bigint NOT NULL,
	"rttMinMs" bigint NOT NULL,
	"rttEwmaMs" bigint NOT NULL,
	"lastSignal" text NOT NULL,
	"configJson" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rubrics" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"sha256" text NOT NULL,
	"appliesToOutputTypesJson" text NOT NULL,
	"passThreshold" bigint NOT NULL,
	"samples" bigint NOT NULL,
	"criteriaJson" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "spend" (
	"id" text PRIMARY KEY,
	"tenant_id" text NOT NULL,
	"created_at" bigint NOT NULL,
	"runId" text NOT NULL,
	"queueId" text NOT NULL,
	"factoryId" text NOT NULL,
	"stageId" text NOT NULL,
	"armId" text NOT NULL,
	"providerId" text NOT NULL,
	"costKind" text NOT NULL,
	"model" text NOT NULL,
	"units" bigint NOT NULL,
	"unit" text NOT NULL,
	"costMillicents" bigint NOT NULL,
	"cached" boolean NOT NULL,
	"note" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "email_campaigns" ADD COLUMN "cancelled_at" bigint;--> statement-breakpoint
CREATE INDEX "agents_tenant" ON "agents" ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "annotations_tenant" ON "annotations" ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "bandit_arms_tenant" ON "bandit_arms" ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "eval_results_tenant" ON "eval_results" ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "factories_tenant" ON "factories" ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "factory_runs_tenant" ON "factory_runs" ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "hosts_tenant" ON "hosts" ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "queues_tenant" ON "queues" ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "rubrics_tenant" ON "rubrics" ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "spend_tenant" ON "spend" ("tenant_id","created_at");
-- Lock each tenant account before checking financial limits. Transactions use SERIALIZABLE.
CREATE OR REPLACE FUNCTION credit_ledger_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE account credit_accounts%ROWTYPE;
BEGIN
  SELECT * INTO account FROM credit_accounts WHERE tenant_id = NEW.tenant_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM credit_ledger WHERE tenant_id = NEW.tenant_id AND reference = NEW.reference) THEN RETURN NULL; END IF;
  IF NEW.amount < 0 AND NEW.kind <> 'refund' AND account.frozen THEN RAISE EXCEPTION 'account frozen'; END IF;
  IF account.balance + NEW.amount < 0 THEN RAISE EXCEPTION 'insufficient credits'; END IF;
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS ledger_guard ON credit_ledger;
CREATE TRIGGER ledger_guard BEFORE INSERT ON credit_ledger FOR EACH ROW EXECUTE FUNCTION credit_ledger_guard();
CREATE OR REPLACE FUNCTION credit_ledger_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN UPDATE credit_accounts SET balance = balance + NEW.amount WHERE tenant_id = NEW.tenant_id; RETURN NEW; END; $$;
DROP TRIGGER IF EXISTS ledger_balance ON credit_ledger;
CREATE TRIGGER ledger_balance AFTER INSERT ON credit_ledger FOR EACH ROW EXECUTE FUNCTION credit_ledger_balance();
CREATE OR REPLACE FUNCTION credit_reservation_cap() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE account credit_accounts%ROWTYPE; month_start bigint;
BEGIN
  SELECT * INTO account FROM credit_accounts WHERE tenant_id = NEW.tenant_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM credit_reservations WHERE id = NEW.id AND tenant_id = NEW.tenant_id) THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM credit_ledger WHERE tenant_id = NEW.tenant_id AND reference = 'reserve:' || NEW.id AND amount = -NEW.amount) THEN RAISE EXCEPTION 'reservation requires ledger debit'; END IF;
  month_start := (extract(epoch FROM date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') * 1000)::bigint;
  IF account.spend_cap IS NOT NULL AND
    COALESCE((SELECT SUM(amount) FROM usage_records WHERE tenant_id = NEW.tenant_id AND created_at >= month_start), 0) +
    COALESCE((SELECT SUM(amount) FROM credit_reservations WHERE tenant_id = NEW.tenant_id AND state = 'held'), 0) + NEW.amount > account.spend_cap
    THEN RAISE EXCEPTION 'spend cap exceeded'; END IF;
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS reservation_cap ON credit_reservations;
CREATE TRIGGER reservation_cap BEFORE INSERT ON credit_reservations FOR EACH ROW EXECUTE FUNCTION credit_reservation_cap();
CREATE OR REPLACE FUNCTION credit_usage_cap() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE account credit_accounts%ROWTYPE; held_amount bigint; month_start bigint;
BEGIN
  SELECT * INTO account FROM credit_accounts WHERE tenant_id = NEW.tenant_id FOR UPDATE;
  SELECT amount INTO held_amount FROM credit_reservations WHERE tenant_id = NEW.tenant_id AND id = NEW.reservation_id AND state = 'held';
  IF held_amount IS NOT NULL AND NEW.amount <= held_amount THEN
    RETURN NEW;
  END IF;
  month_start := (extract(epoch FROM date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') * 1000)::bigint;
  IF account.spend_cap IS NOT NULL AND
    COALESCE((SELECT SUM(amount) FROM usage_records WHERE tenant_id = NEW.tenant_id AND created_at >= month_start), 0) +
    COALESCE((SELECT SUM(amount) FROM credit_reservations WHERE tenant_id = NEW.tenant_id AND state = 'held' AND id <> NEW.reservation_id), 0) + NEW.amount > account.spend_cap
    THEN RAISE EXCEPTION 'spend cap exceeded'; END IF;
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS usage_cap ON usage_records;
CREATE TRIGGER usage_cap BEFORE INSERT ON usage_records FOR EACH ROW EXECUTE FUNCTION credit_usage_cap();
CREATE OR REPLACE FUNCTION immutable_credit_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable financial history'; END; $$;
DROP TRIGGER IF EXISTS ledger_no_update ON credit_ledger;
CREATE TRIGGER ledger_no_update BEFORE UPDATE OR DELETE ON credit_ledger FOR EACH ROW EXECUTE FUNCTION immutable_credit_record();
DROP TRIGGER IF EXISTS usage_no_update ON usage_records;
CREATE TRIGGER usage_no_update BEFORE UPDATE OR DELETE ON usage_records FOR EACH ROW EXECUTE FUNCTION immutable_credit_record();
DROP TRIGGER IF EXISTS reversals_no_update ON credit_reversals;
CREATE TRIGGER reversals_no_update BEFORE UPDATE OR DELETE ON credit_reversals FOR EACH ROW EXECUTE FUNCTION immutable_credit_record();

CREATE OR REPLACE FUNCTION metered_funding_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM budget_fundings WHERE tenant_id=NEW.tenant_id AND reservation_id=NEW.reservation_id) THEN RETURN NULL; END IF;
 IF NEW.amount<=0 OR NOT EXISTS(SELECT 1 FROM credit_reservations WHERE tenant_id=NEW.tenant_id AND id=NEW.reservation_id AND amount=NEW.amount AND state='held') THEN RAISE EXCEPTION 'funding requires a matching credit hold'; END IF;
 RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS funding_guard ON budget_fundings;
CREATE TRIGGER funding_guard BEFORE INSERT ON budget_fundings FOR EACH ROW EXECUTE FUNCTION metered_funding_guard();
CREATE OR REPLACE FUNCTION metered_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable metered audit'; END; $$;
DROP TRIGGER IF EXISTS funding_no_update ON budget_fundings;
CREATE TRIGGER funding_no_update BEFORE UPDATE OR DELETE ON budget_fundings FOR EACH ROW EXECUTE FUNCTION metered_immutable();
DROP TRIGGER IF EXISTS metered_action_no_delete ON metered_actions;
CREATE TRIGGER metered_action_no_delete BEFORE DELETE ON metered_actions FOR EACH ROW EXECUTE FUNCTION metered_immutable();
DROP TRIGGER IF EXISTS metered_action_final ON metered_actions;
CREATE TRIGGER metered_action_final BEFORE UPDATE ON metered_actions FOR EACH ROW WHEN(OLD.state='recorded') EXECUTE FUNCTION metered_immutable();
DROP TRIGGER IF EXISTS budget_policy_final ON job_budgets;
CREATE TRIGGER budget_policy_final BEFORE UPDATE ON job_budgets FOR EACH ROW WHEN(OLD.policy IS DISTINCT FROM NEW.policy OR OLD.deadline_at IS DISTINCT FROM NEW.deadline_at) EXECUTE FUNCTION metered_immutable();
DROP TRIGGER IF EXISTS budget_request_final ON budget_requests;
CREATE TRIGGER budget_request_final BEFORE UPDATE ON budget_requests FOR EACH ROW WHEN(OLD.status!='pending') EXECUTE FUNCTION metered_immutable();
DROP TRIGGER IF EXISTS budget_request_no_delete ON budget_requests;
CREATE TRIGGER budget_request_no_delete BEFORE DELETE ON budget_requests FOR EACH ROW EXECUTE FUNCTION metered_immutable();

-- Notifications are wakeups. Durable rows and per-consumer receipts are authoritative.
CREATE OR REPLACE FUNCTION tx_outbox_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify(CASE WHEN TG_TABLE_SCHEMA = 'public' THEN 'outbox_new_event' ELSE 'outbox_' || md5(TG_TABLE_SCHEMA) END, '');
  RETURN NULL;
END; $$;
DROP TRIGGER IF EXISTS tx_outbox_insert_notify ON domain_events;
CREATE TRIGGER tx_outbox_insert_notify AFTER INSERT ON domain_events
FOR EACH STATEMENT EXECUTE FUNCTION tx_outbox_notify();
