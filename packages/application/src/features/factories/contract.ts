import { Schema } from "effect";
import { FactoryPayloadFieldSchema, FactorySchema, WorkflowDetailViewConfigSchema } from "@domains/factories/api";
import { RubricSchema } from "@domains/rubrics/api";
import { ReviewSettingsSchema } from "@factorify/sdk/protocol";
import { AgentSchema } from "@factorify/sdk/settings";
import { contract, DELETE, WRITE_IDEMPOTENT } from "../../platform/contract";

const FactoryIdInput = Schema.Struct({ factoryId: Schema.String });
const WorkflowViewOutput = Schema.Struct({ factoryId: Schema.String, config: Schema.toType(WorkflowDetailViewConfigSchema) });
const WorkflowViewChanged = Schema.Struct({ ok: Schema.Literal(true), ...WorkflowViewOutput.fields });
const ReviewSettingsOutput = Schema.Struct({ factoryId: Schema.String, settings: Schema.toType(ReviewSettingsSchema) });
const ReviewSettingsChanged = Schema.Struct({ ok: Schema.Literal(true), ...ReviewSettingsOutput.fields });

export const listFactories = contract({
  id: "factories.list",
  summary: "List every factory with the payload fields its runs take, and every rubric.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    factories: Schema.Array(
      Schema.Struct({
        ...FactorySchema.fields,
        /** The agents that its workflow names. */
        agents: Schema.Array(AgentSchema),
        /** What a new arm can set. */
        payloadFields: Schema.Array(FactoryPayloadFieldSchema),
      }),
    ),
    rubrics: Schema.Array(RubricSchema),
  }),
});

export const getWorkflowView = contract({
  id: "factories.getWorkflowView",
  summary: "Read the layout of a factory's workflow detail page.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories/:factoryId/workflow-view" },
  input: FactoryIdInput,
  output: WorkflowViewOutput,
});

export const saveWorkflowView = contract({
  id: "factories.saveWorkflowView",
  summary: "Save the layout of a factory's workflow detail page.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/factories/:factoryId/workflow-view" },
  input: Schema.Struct({ ...WorkflowDetailViewConfigSchema.fields, ...FactoryIdInput.fields }),
  output: WorkflowViewChanged,
  effects: WRITE_IDEMPOTENT,
});

export const resetWorkflowView = contract({
  id: "factories.resetWorkflowView",
  summary: "Put a factory's workflow detail page back to its default layout.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/workflow-view/reset" },
  input: FactoryIdInput,
  output: WorkflowViewChanged,
  effects: DELETE,
});

export const getReviewSettings = contract({
  id: "factories.getReviewSettings",
  summary: "Read how a factory's work is reviewed: one result at a time or two side by side, the tags on offer, and whether films play and the next run comes up by themselves.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories/:factoryId/review-settings" },
  input: FactoryIdInput,
  output: ReviewSettingsOutput,
});

export const saveReviewSettings = contract({
  id: "factories.saveReviewSettings",
  summary: "Change how a factory's work is reviewed.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/factories/:factoryId/review-settings" },
  input: Schema.Struct({ ...ReviewSettingsSchema.fields, ...FactoryIdInput.fields }),
  output: ReviewSettingsChanged,
  effects: WRITE_IDEMPOTENT,
});

export const resetReviewSettings = contract({
  id: "factories.resetReviewSettings",
  summary: "Go back to the review settings the factory's vertical gives, or to the defaults when it gives none.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/review-settings/reset" },
  input: FactoryIdInput,
  output: ReviewSettingsChanged,
  effects: DELETE,
});

export const contracts = [
  listFactories,
  getWorkflowView,
  saveWorkflowView,
  resetWorkflowView,
  getReviewSettings,
  saveReviewSettings,
  resetReviewSettings,
] as const;
