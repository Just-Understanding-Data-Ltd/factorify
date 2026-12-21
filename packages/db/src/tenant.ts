import { tenantTables as spend } from "@tx-agent-kit/spend/schema";
import { tenantTables as agents } from "@tx-agent-kit/agents/schema";
import { tenantTables as bandit_arms } from "@tx-agent-kit/bandit-arms/schema";
import { tenantTables as annotations } from "@tx-agent-kit/annotations/schema";
import { tenantTables as eval_results } from "@tx-agent-kit/eval-results/schema";
import { tenantTables as rubrics } from "@tx-agent-kit/rubrics/schema";
import { tenantTables as factory_runs } from "@tx-agent-kit/factory-runs/schema";
import { tenantTables as factories } from "@tx-agent-kit/factories/schema";
import { tenantTables as hosts } from "@tx-agent-kit/hosts/schema";
import { tenantTables as queues } from "@tx-agent-kit/queues/schema";
import { tenantTables as automation } from "@tx-agent-kit/automation/schema";
import { tenantTables as creditsPublic } from "@tx-agent-kit/credits/schema";
import { internalTenantTables as creditsInternal } from "@tx-agent-kit/credits/schema.internal";
import { tenantTables as feature_board } from "@tx-agent-kit/feature-board/schema";
import { tenantTables as outboxPublic } from "@tx-agent-kit/outbox/schema";
import { internalTenantTables as outboxInternal } from "@tx-agent-kit/outbox/schema.internal";
import { tenantTables as audit } from "@tx-agent-kit/audit/schema";
import { tenantTables as emailPublic } from "@tx-agent-kit/email/schema";
import { internalTenantTables as emailInternal } from "@tx-agent-kit/email/schema.internal";
import { tenantTables as nativeJobs } from "@tx-agent-kit/native-jobs/schema";

const credits = { ...creditsPublic, ...creditsInternal };
const outbox = { ...outboxPublic, ...outboxInternal };
const email = { ...emailPublic, ...emailInternal };

export const tenantSchema = {
  ...spend,
  ...agents,
  ...bandit_arms,
  ...annotations,
  ...eval_results,
  ...rubrics,
  ...factory_runs,
  ...factories,
  ...hosts,
  ...queues,
  ...automation,
  ...credits,
  ...feature_board,
  ...outbox,
  ...audit,
  ...email,
  ...nativeJobs,
};

export const tenantOwnership = {
  "spend":spend,
  "agents":agents,
  "bandit-arms":bandit_arms,
  "annotations":annotations,
  "eval-results":eval_results,
  "rubrics":rubrics,
  "factory-runs":factory_runs,
  "factories":factories,
  "hosts":hosts,
  "queues":queues,
  automation,
  credits,
  "feature-board": feature_board,
  outbox,
  audit,
  email,
  "native-jobs": nativeJobs,
};
