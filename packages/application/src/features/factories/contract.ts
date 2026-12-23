import { Schema } from "effect";
import { FactoryApprovalSchema, FactoryInputFieldSchema, FactoryPayloadFieldSchema, FactorySchema, WorkflowDetailViewConfigSchema } from "@domains/factories/api";
import { RubricSchema } from "@domains/rubrics/api";
import { ApprovalModeSchema } from "@factorify/sdk/factory-settings";
import { ReviewSettingsSchema } from "@factorify/sdk/protocol";
import { AgentSchema } from "@factorify/sdk/settings";
import { contract, DELETE, WRITE_IDEMPOTENT } from "../../platform/contract";

const FactoryIdInput = Schema.Struct({ factoryId: Schema.String });
const WorkflowViewOutput = Schema.Struct({ factoryId: Schema.String, config: Schema.toType(WorkflowDetailViewConfigSchema) });
const WorkflowViewChanged = Schema.Struct({ ok: Schema.Literal(true), ...WorkflowViewOutput.fields });
const ReviewSettingsOutput = Schema.Struct({ factoryId: Schema.String, settings: Schema.toType(ReviewSettingsSchema) });
const ReviewSettingsChanged = Schema.Struct({ ok: Schema.Literal(true), ...ReviewSettingsOutput.fields });
/** How many of the factory's runs have a review open that nobody has answered. */
const waiting = Schema.Finite;
const ApprovalChanged = Schema.Struct({ ok: Schema.Literal(true), factoryId: Schema.String, approval: FactoryApprovalSchema, waiting });

export const listFactories = contract({
  id: "factories.list",
  summary: "List every factory with what a run of it is given and what a new arm can set, and every rubric.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    factories: Schema.Array(
      Schema.Struct({
        ...FactorySchema.fields,
        /** Who approves its work. */
        approval: FactoryApprovalSchema,
        /** The agents that its workflow names. */
        agents: Schema.Array(AgentSchema),
        /** What a new arm can set. */
        payloadFields: Schema.Array(FactoryPayloadFieldSchema),
        /** What a run is given, as far as its workflow says. Absent from an older control plane. */
        inputFields: Schema.optionalKey(Schema.Array(FactoryInputFieldSchema)),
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

export const setApproval = contract({
  id: "factories.setApproval",
  summary: "Choose who approves a factory's work, over what its code says.",
  details:
    "With needs_human_approve, every review waits for a person. With auto_approve, a review passes by itself unless the last verdict turned the work down, and with a minScore only from that score on; otherwise it waits. With review_after nothing waits and no verdict fails a run: every run goes on to its end, and a person approves or rejects the result afterwards. The choice outlasts restarts, and counts for runs under way from their next review on. Runs that wait already go on waiting: factories.applyApproval lets them go.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/factories/:factoryId/approval" },
  input: Schema.Struct({
    ...FactoryIdInput.fields,
    mode: ApprovalModeSchema,
    /** Only with auto_approve. Without it, work passes from the pass mark of the factory's rubric. */
    minScore: Schema.optional(Schema.NullOr(Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100 }))))),
  }),
  output: ApprovalChanged,
  effects: WRITE_IDEMPOTENT,
});

export const resetApproval = contract({
  id: "factories.resetApproval",
  summary: "Go back to who approves a factory's work by its code.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/approval/reset" },
  input: FactoryIdInput,
  output: ApprovalChanged,
  effects: DELETE,
});

export const applyApproval = contract({
  id: "factories.applyApproval",
  summary: "Let the runs of a factory go on that wait for a person already, where its rule as it stands now would not have asked.",
  details: "Answers how many went on and how many still wait. A run that goes on this way was approved by nobody: once it has passed, it is among the finished results that a person approves or rejects.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/approval/apply" },
  input: FactoryIdInput,
  output: Schema.Struct({ ok: Schema.Literal(true), factoryId: Schema.String, wentOn: Schema.Finite, waiting }),
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [
  listFactories,
  getWorkflowView,
  saveWorkflowView,
  resetWorkflowView,
  getReviewSettings,
  saveReviewSettings,
  resetReviewSettings,
  setApproval,
  resetApproval,
  applyApproval,
] as const;
