import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import {
  CreateQueues,
  QueuesPageSchema,
  QueuesRow,
  UpdateQueues,
} from "@tx-agent-kit/queues/api";
import {
  CreateHosts,
  HostsPageSchema,
  HostsRow,
  UpdateHosts,
} from "@tx-agent-kit/hosts/api";
import {
  CreateFactories,
  FactoriesPageSchema,
  FactoriesRow,
  UpdateFactories,
} from "@tx-agent-kit/factories/api";
import {
  CreateFactoryRuns,
  FactoryRunsPageSchema,
  FactoryRunsRow,
  UpdateFactoryRuns,
} from "@tx-agent-kit/factory-runs/api";
import {
  CreateRubrics,
  RubricsPageSchema,
  RubricsRow,
  UpdateRubrics,
} from "@tx-agent-kit/rubrics/api";
import {
  CreateEvalResults,
  EvalResultsPageSchema,
  EvalResultsRow,
  UpdateEvalResults,
} from "@tx-agent-kit/eval-results/api";
import {
  CreateAnnotations,
  AnnotationsPageSchema,
  AnnotationsRow,
  UpdateAnnotations,
} from "@tx-agent-kit/annotations/api";
import {
  CreateBanditArms,
  BanditArmsPageSchema,
  BanditArmsRow,
  UpdateBanditArms,
} from "@tx-agent-kit/bandit-arms/api";
import {
  CreateAgents,
  AgentsPageSchema,
  AgentsRow,
  UpdateAgents,
} from "@tx-agent-kit/agents/api";
import {
  CreateSpend,
  SpendPageSchema,
  SpendRow,
  UpdateSpend,
} from "@tx-agent-kit/spend/api";
import { Authentication, errors, resourceParams, tenantParams } from "./api-primitives";

export const queuesGroup = HttpApiGroup.make("queues")
  .add(
    HttpApiEndpoint.get("queues_list", "/api/organizations/:tenantId/queues", {
      params: tenantParams,
      success: QueuesPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("queues_get", "/api/organizations/:tenantId/queues/:id", {
      params: resourceParams,
      success: QueuesRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("queues_create", "/api/organizations/:tenantId/queues", {
      params: tenantParams,
      payload: CreateQueues,
      success: QueuesRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("queues_update", "/api/organizations/:tenantId/queues/:id", {
      params: resourceParams,
      payload: UpdateQueues,
      success: QueuesRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("queues_remove", "/api/organizations/:tenantId/queues/:id", {
      params: resourceParams,
      success: QueuesRow,
      error: errors,
    }),
  )
  .middleware(Authentication);

export const hostsGroup = HttpApiGroup.make("hosts")
  .add(
    HttpApiEndpoint.get("hosts_list", "/api/organizations/:tenantId/hosts", {
      params: tenantParams,
      success: HostsPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("hosts_get", "/api/organizations/:tenantId/hosts/:id", {
      params: resourceParams,
      success: HostsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("hosts_create", "/api/organizations/:tenantId/hosts", {
      params: tenantParams,
      payload: CreateHosts,
      success: HostsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("hosts_update", "/api/organizations/:tenantId/hosts/:id", {
      params: resourceParams,
      payload: UpdateHosts,
      success: HostsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("hosts_remove", "/api/organizations/:tenantId/hosts/:id", {
      params: resourceParams,
      success: HostsRow,
      error: errors,
    }),
  )
  .middleware(Authentication);

export const factoriesGroup = HttpApiGroup.make("factories")
  .add(
    HttpApiEndpoint.get("factories_list", "/api/organizations/:tenantId/factories", {
      params: tenantParams,
      success: FactoriesPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("factories_get", "/api/organizations/:tenantId/factories/:id", {
      params: resourceParams,
      success: FactoriesRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("factories_create", "/api/organizations/:tenantId/factories", {
      params: tenantParams,
      payload: CreateFactories,
      success: FactoriesRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("factories_update", "/api/organizations/:tenantId/factories/:id", {
      params: resourceParams,
      payload: UpdateFactories,
      success: FactoriesRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("factories_remove", "/api/organizations/:tenantId/factories/:id", {
      params: resourceParams,
      success: FactoriesRow,
      error: errors,
    }),
  )
  .middleware(Authentication);

export const factory_runsGroup = HttpApiGroup.make("factory_runs")
  .add(
    HttpApiEndpoint.get("factory_runs_list", "/api/organizations/:tenantId/factory-runs", {
      params: tenantParams,
      success: FactoryRunsPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("factory_runs_get", "/api/organizations/:tenantId/factory-runs/:id", {
      params: resourceParams,
      success: FactoryRunsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("factory_runs_create", "/api/organizations/:tenantId/factory-runs", {
      params: tenantParams,
      payload: CreateFactoryRuns,
      success: FactoryRunsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("factory_runs_update", "/api/organizations/:tenantId/factory-runs/:id", {
      params: resourceParams,
      payload: UpdateFactoryRuns,
      success: FactoryRunsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("factory_runs_remove", "/api/organizations/:tenantId/factory-runs/:id", {
      params: resourceParams,
      success: FactoryRunsRow,
      error: errors,
    }),
  )
  .middleware(Authentication);

export const rubricsGroup = HttpApiGroup.make("rubrics")
  .add(
    HttpApiEndpoint.get("rubrics_list", "/api/organizations/:tenantId/rubrics", {
      params: tenantParams,
      success: RubricsPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("rubrics_get", "/api/organizations/:tenantId/rubrics/:id", {
      params: resourceParams,
      success: RubricsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("rubrics_create", "/api/organizations/:tenantId/rubrics", {
      params: tenantParams,
      payload: CreateRubrics,
      success: RubricsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("rubrics_update", "/api/organizations/:tenantId/rubrics/:id", {
      params: resourceParams,
      payload: UpdateRubrics,
      success: RubricsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("rubrics_remove", "/api/organizations/:tenantId/rubrics/:id", {
      params: resourceParams,
      success: RubricsRow,
      error: errors,
    }),
  )
  .middleware(Authentication);

export const eval_resultsGroup = HttpApiGroup.make("eval_results")
  .add(
    HttpApiEndpoint.get("eval_results_list", "/api/organizations/:tenantId/eval-results", {
      params: tenantParams,
      success: EvalResultsPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("eval_results_get", "/api/organizations/:tenantId/eval-results/:id", {
      params: resourceParams,
      success: EvalResultsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("eval_results_create", "/api/organizations/:tenantId/eval-results", {
      params: tenantParams,
      payload: CreateEvalResults,
      success: EvalResultsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("eval_results_update", "/api/organizations/:tenantId/eval-results/:id", {
      params: resourceParams,
      payload: UpdateEvalResults,
      success: EvalResultsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("eval_results_remove", "/api/organizations/:tenantId/eval-results/:id", {
      params: resourceParams,
      success: EvalResultsRow,
      error: errors,
    }),
  )
  .middleware(Authentication);

export const annotationsGroup = HttpApiGroup.make("annotations")
  .add(
    HttpApiEndpoint.get("annotations_list", "/api/organizations/:tenantId/annotations", {
      params: tenantParams,
      success: AnnotationsPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("annotations_get", "/api/organizations/:tenantId/annotations/:id", {
      params: resourceParams,
      success: AnnotationsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("annotations_create", "/api/organizations/:tenantId/annotations", {
      params: tenantParams,
      payload: CreateAnnotations,
      success: AnnotationsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("annotations_update", "/api/organizations/:tenantId/annotations/:id", {
      params: resourceParams,
      payload: UpdateAnnotations,
      success: AnnotationsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("annotations_remove", "/api/organizations/:tenantId/annotations/:id", {
      params: resourceParams,
      success: AnnotationsRow,
      error: errors,
    }),
  )
  .middleware(Authentication);

export const bandit_armsGroup = HttpApiGroup.make("bandit_arms")
  .add(
    HttpApiEndpoint.get("bandit_arms_list", "/api/organizations/:tenantId/bandit-arms", {
      params: tenantParams,
      success: BanditArmsPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("bandit_arms_get", "/api/organizations/:tenantId/bandit-arms/:id", {
      params: resourceParams,
      success: BanditArmsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("bandit_arms_create", "/api/organizations/:tenantId/bandit-arms", {
      params: tenantParams,
      payload: CreateBanditArms,
      success: BanditArmsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("bandit_arms_update", "/api/organizations/:tenantId/bandit-arms/:id", {
      params: resourceParams,
      payload: UpdateBanditArms,
      success: BanditArmsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("bandit_arms_remove", "/api/organizations/:tenantId/bandit-arms/:id", {
      params: resourceParams,
      success: BanditArmsRow,
      error: errors,
    }),
  )
  .middleware(Authentication);

export const agentsGroup = HttpApiGroup.make("agents")
  .add(
    HttpApiEndpoint.get("agents_list", "/api/organizations/:tenantId/agents", {
      params: tenantParams,
      success: AgentsPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("agents_get", "/api/organizations/:tenantId/agents/:id", {
      params: resourceParams,
      success: AgentsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("agents_create", "/api/organizations/:tenantId/agents", {
      params: tenantParams,
      payload: CreateAgents,
      success: AgentsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("agents_update", "/api/organizations/:tenantId/agents/:id", {
      params: resourceParams,
      payload: UpdateAgents,
      success: AgentsRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("agents_remove", "/api/organizations/:tenantId/agents/:id", {
      params: resourceParams,
      success: AgentsRow,
      error: errors,
    }),
  )
  .middleware(Authentication);

export const spendGroup = HttpApiGroup.make("spend")
  .add(
    HttpApiEndpoint.get("spend_list", "/api/organizations/:tenantId/spend", {
      params: tenantParams,
      success: SpendPageSchema,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("spend_get", "/api/organizations/:tenantId/spend/:id", {
      params: resourceParams,
      success: SpendRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("spend_create", "/api/organizations/:tenantId/spend", {
      params: tenantParams,
      payload: CreateSpend,
      success: SpendRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("spend_update", "/api/organizations/:tenantId/spend/:id", {
      params: resourceParams,
      payload: UpdateSpend,
      success: SpendRow,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("spend_remove", "/api/organizations/:tenantId/spend/:id", {
      params: resourceParams,
      success: SpendRow,
      error: errors,
    }),
  )
  .middleware(Authentication);
