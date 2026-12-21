import { Schema } from "effect";
import {
  EvalResultsListQuery,
  EvalResultsPageSchema,
  EvalResultsRow,
  EvalResultsService,
  CreateEvalResults,
  UpdateEvalResults,
} from "@tx-agent-kit/eval-results";
import { inTenant } from "../context";
import { op } from "../operation";

const Scope = Schema.Struct({ tenantId: Schema.String });
const Resource = Schema.Struct({
  tenantId: Schema.String,
  id: Schema.String,
});

export const eval_resultsOperations = [
  op(
    "eval_results_list",
    "eval-results list",
    "GET",
    "/api/organizations/:tenantId/eval-results",
    Schema.Struct({
      ...Scope.fields,
      ...EvalResultsListQuery.InputSchema.fields,
    }),
    EvalResultsPageSchema,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        EvalResultsService.use((s) => s.list(i)),
        EvalResultsService.Live,
      ),
    {
      effects: {
        readOnly: true,
        billable: false,
        destructive: false,
        idempotent: true,
      },
      admin: false,
      kind: "crud",
      resource: "eval-results",
      action: "list",
      group: "eval_results",
    },
  ),
  op(
    "eval_results_get",
    "eval-results get",
    "GET",
    "/api/organizations/:tenantId/eval-results/:id",
    Resource,
    EvalResultsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        EvalResultsService.use((s) => s.get(i.id)),
        EvalResultsService.Live,
      ),
    {
      effects: {
        readOnly: true,
        billable: false,
        destructive: false,
        idempotent: true,
      },
      admin: false,
      kind: "crud",
      resource: "eval-results",
      action: "get",
      group: "eval_results",
    },
  ),
  op(
    "eval_results_create",
    "eval-results create",
    "POST",
    "/api/organizations/:tenantId/eval-results",
    Schema.Struct({ ...Scope.fields, ...CreateEvalResults.fields }),
    EvalResultsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        EvalResultsService.use((s) => s.create({ runId: i.runId, rubricId: i.rubricId, rubricVersion: i.rubricVersion, stageId: i.stageId, artifactSha256: i.artifactSha256, judgeModel: i.judgeModel, overallScore: i.overallScore, passed: i.passed, blockerCount: i.blockerCount, criteriaScoresJson: i.criteriaScoresJson })),
        EvalResultsService.Live,
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: false,
        idempotent: false,
      },
      admin: true,
      kind: "crud",
      resource: "eval-results",
      action: "create",
      group: "eval_results",
    },
  ),
  op(
    "eval_results_update",
    "eval-results update",
    "PATCH",
    "/api/organizations/:tenantId/eval-results/:id",
    Schema.Struct({ ...Resource.fields, ...UpdateEvalResults.fields }),
    EvalResultsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        EvalResultsService.use((s) => s.update(i.id, { ...(i.runId !== undefined ? { runId: i.runId } : {}), ...(i.rubricId !== undefined ? { rubricId: i.rubricId } : {}), ...(i.rubricVersion !== undefined ? { rubricVersion: i.rubricVersion } : {}), ...(i.stageId !== undefined ? { stageId: i.stageId } : {}), ...(i.artifactSha256 !== undefined ? { artifactSha256: i.artifactSha256 } : {}), ...(i.judgeModel !== undefined ? { judgeModel: i.judgeModel } : {}), ...(i.overallScore !== undefined ? { overallScore: i.overallScore } : {}), ...(i.passed !== undefined ? { passed: i.passed } : {}), ...(i.blockerCount !== undefined ? { blockerCount: i.blockerCount } : {}), ...(i.criteriaScoresJson !== undefined ? { criteriaScoresJson: i.criteriaScoresJson } : {}) })),
        EvalResultsService.Live,
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: false,
        idempotent: false,
      },
      admin: true,
      kind: "crud",
      resource: "eval-results",
      action: "update",
      group: "eval_results",
    },
  ),
  op(
    "eval_results_remove",
    "eval-results remove",
    "DELETE",
    "/api/organizations/:tenantId/eval-results/:id",
    Resource,
    EvalResultsRow,
    (c, i) =>
      inTenant(
        c.env,
        i.tenantId,
        EvalResultsService.use((s) => s.remove(i.id)),
        EvalResultsService.Live,
      ),
    {
      effects: {
        readOnly: false,
        billable: false,
        destructive: true,
        idempotent: true,
      },
      admin: true,
      kind: "crud",
      resource: "eval-results",
      action: "remove",
      group: "eval_results",
    },
  ),
];
export const eval_resultsResource = {
  name: "eval-results",
  label: "EvalResults",
  scope: "organization",
  fields: [{"name":"runId","type":"text"},{"name":"rubricId","type":"text"},{"name":"rubricVersion","type":"text"},{"name":"stageId","type":"text"},{"name":"artifactSha256","type":"text"},{"name":"judgeModel","type":"text"},{"name":"overallScore","type":"integer"},{"name":"passed","type":"boolean"},{"name":"blockerCount","type":"integer"},{"name":"criteriaScoresJson","type":"text"}],
  operations: {
    list: "eval_results_list",
    get: "eval_results_get",
    create: "eval_results_create",
    update: "eval_results_update",
    remove: "eval_results_remove",
  },
} as const;
