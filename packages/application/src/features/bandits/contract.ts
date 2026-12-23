import { Schema } from "effect";
import { ArmProposalSchema, ArmsVerdictSchema, BanditArmSchema, BetaCredibleIntervalSchema, ProposalRunSchema, TwoLevelArmStateSchema } from "@domains/bandit-arms/api";
import { RunMetricSchema } from "@domains/factory-runs/api";
import {
  BanditArmStatusInputSchema,
  BanditDecayInputSchema,
  BanditSelectInputSchema,
  GepaTriggerInputSchema,
} from "../../platform/schemas";
import { BanditArmCreateInputSchema } from "../../platform/schemas-execution";
import { contract, QueryText, SPENDS, WRITE, WRITE_IDEMPOTENT } from "../../platform/contract";

const Done = Schema.Struct({ ok: Schema.Literal(true) });

const ListedArm = Schema.Struct({
  ...BanditArmSchema.fields,
  role: TwoLevelArmStateSchema.fields.role,
  ci95: BetaCredibleIntervalSchema,
  /** An arm is not up for retirement before it has had this many posts. */
  freezeWindowPosts: Schema.Finite,
  isLeader: Schema.Boolean,
  recommendedRetire: Schema.Boolean,
  /** No other active arm beats it on quality, agreement with people, cost and time at once. */
  onFrontier: Schema.Boolean,
  /** What a GEPA candidate changes, and why; null for every other arm. */
  proposal: Schema.NullOr(Schema.Struct({ ...ArmProposalSchema.fields, after: Schema.String })),
});

const GepaState = Schema.Struct({
  enabled: Schema.Boolean,
  /** Null when it is on. */
  howToEnable: Schema.NullOr(Schema.String),
  /** The factories that let it improve instructions. */
  factories: Schema.Array(
    Schema.Struct({
      factoryId: Schema.String,
      agents: Schema.Array(Schema.String),
      /** The last one, and why it waits when it does. */
      proposal: Schema.NullOr(Schema.Struct({ ...ProposalRunSchema.fields, notice: Schema.NullOr(Schema.String) })),
    }),
  ),
});

export const listBandits = contract({
  id: "bandits.list",
  summary: "List the arms with how well each does, how sure that is, and which to retire, factory by factory.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/bandits" },
  input: Schema.Struct({ factoryId: QueryText("Only the arms of this factory, with their metrics.") }),
  output: Schema.Struct({
    arms: Schema.Array(ListedArm),
    /** One verdict for the factory that was asked for, otherwise one for each factory by its id. */
    killAndSpawn: Schema.Union([ArmsVerdictSchema, Schema.Record(Schema.String, ArmsVerdictSchema)]),
    /** Empty unless one factory was asked for. */
    metrics: Schema.Array(RunMetricSchema),
    gepa: GepaState,
  }),
});

export const createBanditArm = contract({
  id: "bandits.createArm",
  summary: "Create a bandit arm from an operator-typed config, stamped with its role and config hash.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/arms", successStatus: 201 },
  input: BanditArmCreateInputSchema,
  output: Schema.Struct({ ...Done.fields, arm: BanditArmSchema, configHash: Schema.String }),
  effects: WRITE,
});

export const selectBanditArm = contract({
  id: "bandits.select",
  summary: "Select an active arm for a factory.",
  details: "An arm with less than `minShareFloor` of the posts (10% unless told otherwise) goes first; otherwise the choice is by Thompson sampling.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/select" },
  input: BanditSelectInputSchema,
  output: Schema.Struct({
    ...Done.fields,
    selected: Schema.Struct({ arm: TwoLevelArmStateSchema, reason: Schema.Literals(["floor", "thompson"]), draw: Schema.Finite }),
  }),
  effects: WRITE,
});

export const decayBandits = contract({
  id: "bandits.decay",
  summary: "Decay the evidence of active arms (default factor 0.95), for one factory or all.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/decay" },
  input: BanditDecayInputSchema,
  output: Schema.Struct({ ...Done.fields, updatedArms: Schema.Finite, decayFactor: Schema.Finite }),
  effects: WRITE,
});

export const setBanditArmStatus = contract({
  id: "bandits.setArmStatus",
  summary: "Activate, park as candidate, or retire a bandit arm.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/:armId/status" },
  input: Schema.Struct({ ...BanditArmStatusInputSchema.fields, armId: Schema.String }),
  output: Schema.Struct({ ...Done.fields, armId: Schema.String, ...BanditArmStatusInputSchema.fields }),
  effects: WRITE_IDEMPOTENT,
});

export const triggerGepa = contract({
  id: "bandits.triggerGepa",
  summary: "Ask an agent for better instructions for one of a factory's agents, learnt from its runs that went wrong. Answers with the run that proposes them as a candidate arm.",
  details: "Off by default: it needs `enabled = true` under `[gepa]` in config.toml, and `improve` on the factory. No run uses the candidate until it is activated. It is refused when there is nothing to learn from. `notice` says when the run waits because no online worker can ask the provider.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/bandits/gepa/trigger",
    successStatus: 201,
    otherStatuses: { 409: "One is under way already, or the day's limit is reached" },
  },
  input: GepaTriggerInputSchema,
  output: Schema.Struct({
    ...Done.fields,
    runId: Schema.String,
    factoryId: Schema.String,
    parentArmId: Schema.String,
    agent: Schema.String,
    learntFromRuns: Schema.Finite,
    /** Why the run waits, when no worker can carry it out now. */
    notice: Schema.NullOr(Schema.String),
  }),
  effects: SPENDS,
});

export const contracts = [listBandits, createBanditArm, selectBanditArm, decayBandits, setBanditArmStatus, triggerGepa] as const;
