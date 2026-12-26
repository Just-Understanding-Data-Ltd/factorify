import { Schema } from "effect";
import { FactoryApprovalSchema, FactoryInputFieldSchema, FactoryPayloadFieldSchema, FactorySchema, FactoryStopSchema, WorkflowDetailViewConfigSchema } from "@domains/factories/api";
import { CriterionSchema, RubricSchema } from "@domains/rubrics/api";
import { ReasoningLevelSchema } from "@factorify/provider-core/model";
import { ApprovalModeSchema, ArmStatusSchema, ImproveSchema, RewardFormulaSchema, SupervisorSchema, UnitSchema } from "@factorify/sdk/factory-settings";
import { AnswererSchema, ReviewSettingsSchema, WorkflowRefSchema } from "@factorify/sdk/protocol";
import { AgentSchema, AgentSettings } from "@factorify/sdk/settings";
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
  details: "factories.get reads one of them whole.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    factories: Schema.Array(
      Schema.Struct({
        ...FactorySchema.fields,
        /** Who approves its work. */
        approval: FactoryApprovalSchema,
        /** The stop that it is in; null while its runs start. Absent from an older control plane. */
        stopped: Schema.optionalKey(Schema.NullOr(FactoryStopSchema)),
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

const FactoryArm = Schema.Struct({
  id: Schema.String,
  name: Schema.String.annotate({ description: "What a run may name it by, as by its id." }),
  status: ArmStatusSchema.annotate({ description: "New runs try an active one. A candidate waits for a person to make it active, and a retired one is not tried any more." }),
  provider: Schema.optionalKey(Schema.String).annotate({ description: "The provider, by its id, of agents that name none." }),
  model: Schema.optionalKey(Schema.String).annotate({ description: "The model of agents that name none." }),
  reasoning: Schema.optionalKey(ReasoningLevelSchema).annotate({ description: "How much agents think that do not say so themselves." }),
  fallbacks: Schema.optionalKey(Schema.Array(AnswererSchema)).annotate({ description: "Who answers for those when their model has no room left, in this order." }),
  agents: Schema.optionalKey(Schema.Record(Schema.String, Schema.toType(AgentSettings))).annotate({ description: "What it changes of an agent, by the agent's name." }),
  settings: Schema.JsonObject.annotate({ description: "What it sets of the workflow's own `settings`." }),
  misfit: Schema.optionalKey(Schema.String).annotate({ description: "Why each of its runs would fail: the workflow cannot read what it sets." }),
});

export const getFactory = contract({
  id: "factories.get",
  summary: "Read one factory as one document: what a run takes and answers with, its agents, its rubric, its arms and what an arm can set, and who approves its work.",
  details:
    "A run whose input does not fit `input` is refused, and so is an arm that does not fit `settings`. Both are JSON Schema, and null where the factory's code does not say: nothing is refused then. How well each arm does is in bandits.list.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories/:factoryId" },
  input: FactoryIdInput,
  output: Schema.Struct({
    id: Schema.String.annotate({ description: "What its runs, arms, schedules and webhooks name it by." }),
    name: Schema.String.annotate({ description: "What people read." }),
    version: Schema.String.annotate({ description: "Kept with every run, to tell results of before a change from those after it." }),
    vertical: Schema.String.annotate({ description: "The vertical whose code defines it." }),
    workflow: Schema.NullOr(WorkflowRefSchema).annotate({ description: "What carries out its runs. Null until its vertical has been loaded with one." }),
    input: Schema.NullOr(Schema.JsonObject).annotate({ description: "The JSON Schema of a run's input, which queues.push takes as `payloadJson`. Null when its code does not say." }),
    output: Schema.NullOr(
      Schema.Struct({
        types: Schema.Array(Schema.String).annotate({
          description: "The media types that a result can have. A value that is neither text nor a file is kept as application/json. Empty for a file of any type.",
        }),
        schema: Schema.NullOr(Schema.JsonObject).annotate({ description: "The JSON Schema of the result. Null when its code gives only a type." }),
      }),
    ).annotate({ description: "What comes out of a run. Null when its code does not say." }),
    unit: Schema.NullOr(UnitSchema).annotate({ description: "What one good run makes, such as an article. Costs are told for each. Null when its code does not say." }),
    settings: Schema.NullOr(Schema.JsonObject).annotate({
      description:
        "The JSON Schema of what an arm can set beside `provider`, `model`, `reasoning`, `fallbacks` and `agents`. bandits.createArm takes all of these in one object, `configJson`. Null when its code does not say.",
    }),
    agents: Schema.Array(AgentSchema).annotate({
      description:
        "The agents that its code names, each as it is without an arm: the provider that answers (`instanceId`), its model, how much it thinks, the model's own `options`, what each conversation begins with (`instructions`), who answers when it has no room left (`fallbacks`) and its `tools`. An arm can change all but the tools.",
    }),
    rubric: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        version: Schema.String,
        passMark: Schema.Finite.annotate({ description: "The score, 0 to 100, from which work passes." }),
        criteria: Schema.Array(CriterionSchema).annotate({ description: "What the score is made of. Empty when a judge gives one for the whole work." }),
      }),
    ).annotate({ description: "What its work is judged by. Null when it has none, and then work passes from a score of 85." }),
    arms: Schema.Array(FactoryArm).annotate({ description: "The ways of doing the work, the one that has earned most first." }),
    approval: FactoryApprovalSchema.annotate({
      description: "Who approves its work, in the words of factories.setApproval, whether a person chose that (`isChosen`) and what its code says (`byCode`).",
    }),
    stopped: Schema.NullOr(FactoryStopSchema).annotate({
      description: "Why none of its queued runs starts, since when, and whether a person stopped it or its supervisor. Null while they start.",
    }),
    reward: Schema.NullOr(RewardFormulaSchema).annotate({
      description:
        "What a run that passed earns its arm, from 0 to 1: the mean, by weight, of its score and of these metrics. A metric earns a part of `fullMarkAt`, or all of it from `hitAt` on, and counts as it was measured `afterHours` after the run. Null when the score alone counts.",
    }),
    improve: Schema.NullOr(ImproveSchema).annotate({
      description:
        "The agents whose instructions proposals.create may improve, and what must stay as it is (`keep`). A proposal learns from what judges and people said, or with `learnFrom` from the runs that earned least and most, a `worst` and a `best` part of `minRuns` or more. Null when there are none.",
    }),
    supervisor: Schema.NullOr(SupervisorSchema).annotate({
      description:
        "The agent that looks after it: how often it is started (`every`), what it looks at (`prompt`), how far it may go (`may`, \"fix\" when absent), the command that must succeed before changed code is used (`test`), and how many fixes it may try before it asks for you (`tries`, 3 when absent). Null when nobody does.",
    }),
    review: Schema.toType(ReviewSettingsSchema).annotate({
      description:
        "How its work is reviewed, as factories.saveReviewSettings takes it: one result at a time or two side by side (`mode`), the tags on offer, and whether films play and the next run comes up by themselves.",
    }),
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

export const stopFactory = contract({
  id: "factories.stop",
  summary: "Stop a factory: none of its queued runs starts until it is started again.",
  details: "Runs under way go on, and more can be queued. No queue is stopped for it, so other factories go on as before. Once a person has stopped a factory, its supervisor cannot start it.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/stop" },
  input: Schema.Struct({ ...FactoryIdInput.fields, reason: Schema.optional(Schema.String.pipe(Schema.check(Schema.isMaxLength(2000)))) }),
  output: Schema.Struct({ ok: Schema.Literal(true), factoryId: Schema.String, stopped: FactoryStopSchema }),
  effects: WRITE_IDEMPOTENT,
});

export const startFactory = contract({
  id: "factories.start",
  summary: "Start a factory that was stopped, whoever stopped it.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/factories/:factoryId/start" },
  input: FactoryIdInput,
  output: Schema.Struct({ ok: Schema.Literal(true), factoryId: Schema.String }),
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [
  listFactories,
  getFactory,
  getWorkflowView,
  saveWorkflowView,
  resetWorkflowView,
  getReviewSettings,
  saveReviewSettings,
  resetReviewSettings,
  setApproval,
  resetApproval,
  applyApproval,
  stopFactory,
  startFactory,
] as const;
