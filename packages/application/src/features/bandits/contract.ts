import { Schema } from "effect";
import {
  ArmPacingSchema,
  ArmProposalSchema,
  BanditArmSchema,
  BetaCredibleIntervalSchema,
  ProposalRunSchema,
  ProviderPaceSchema,
  TwoLevelArmStateSchema,
} from "@domains/bandit-arms/api";
import { ArmScoresSchema } from "@domains/factory-runs/api";
import {
  BanditArmStatusInputSchema,
  BanditDecayInputSchema,
  BanditSelectInputSchema,
} from "../../platform/schemas";
import { BanditArmCreateInputSchema } from "../../platform/schemas-execution";
import { contract, Done, QueryText, WRITE, WRITE_IDEMPOTENT } from "../../platform/contract";

const ListedArm = Schema.Struct({
  ...BanditArmSchema.fields,
  role: TwoLevelArmStateSchema.fields.role,
  ci95: BetaCredibleIntervalSchema,
  isLeader: Schema.Boolean,
  /** It has had at least 20 runs, and its whole 95% interval is below the leader's. */
  recommendedRetire: Schema.Boolean,
  /** No other active arm beats it on quality, agreement with people, cost and time at once. */
  onFrontier: Schema.Boolean,
  /** What a GEPA candidate changes, and why; null for every other arm. */
  proposal: Schema.NullOr(
    Schema.Struct({
      ...ArmProposalSchema.fields,
      /** What the parent arm tells the agent now, which may have changed since. */
      now: Schema.String,
      after: Schema.String,
    }),
  ),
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
  input: Schema.Struct({ factoryId: QueryText("Only the arms of this factory.") }),
  output: Schema.Struct({
    arms: Schema.Array(ListedArm),
    gepa: GepaState,
  }),
});

export const compareBandits = contract({
  id: "bandits.compare",
  summary: "Compare the measured scores of each two arms on the items that both have made, and how likely chance alone is to give that.",
  details:
    "An item is a title with its input: push it once for each arm, with `armId`. Its scores count when the same version of the factory and of its rubric gave them, also while the run waits for a person, and when it failed or was rejected. An arm that made an item several times counts by its mean. Nothing here changes what an arm has earned.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/bandits/compare" },
  input: Schema.Struct({ factoryId: QueryText("Only the arms of this factory.") }),
  output: Schema.Struct({ comparisons: Schema.Array(ArmScoresSchema) }),
});

export const createBanditArm = contract({
  id: "bandits.createArm",
  summary: "Create a bandit arm from an operator-typed config, stamped with its role and config hash.",
  details:
    "`configJson` is one object with `provider`, `model`, `reasoning` and `agents`, as far as the arm changes them, beside the workflow's own settings, which `settings` of factories.get lists. An arm that the workflow cannot read is refused, and so is a setting that neither the workflow nor another arm has. 409 when the factory has an arm of that name already: a run may name its arm.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/arms", successStatus: 201 },
  input: BanditArmCreateInputSchema,
  output: Schema.Struct({ ...Done.fields, arm: BanditArmSchema, configHash: Schema.String }),
  effects: WRITE,
});

export const selectBanditArm = contract({
  id: "bandits.select",
  summary: "Select an active arm for a factory, as for a run that names none.",
  details:
    "An arm that had less than `minShareFloor` (10% unless told otherwise) of the last 100 runs of the active arms goes first; otherwise the choice is by Thompson sampling. While pacing is on (`[provider_pacing]`), what is left of the limits of each arm's agents counts too, and `pacing` says what that did.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/bandits/select" },
  input: BanditSelectInputSchema,
  output: Schema.Struct({
    ...Done.fields,
    selected: Schema.Struct({
      arm: TwoLevelArmStateSchema,
      reason: Schema.Literals(["floor", "thompson"]),
      draw: Schema.Finite,
      /** Absent while pacing is off. */
      pacing: Schema.optionalKey(ArmPacingSchema),
    }),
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

export const getPacing = contract({
  id: "bandits.getPacing",
  summary: "Read whether provider pacing is on, and what it does to the arms of each agent whose limits are known.",
  details: "While it is off, `providers` says what it would do. An agent of which no worker has told for an hour is left out: pacing does nothing to its arms.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/bandits/pacing" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    enabled: Schema.Boolean,
    /** The reserve of each provider that has none of its own: an arm is left out, while another can be chosen, once this much or less is left of a limit that it uses up. */
    reserveFloorPct: Schema.Finite,
    providers: Schema.Array(
      Schema.Struct({
        providerId: Schema.String,
        /** Empty when no factory has some active arms that use up its limits and some that do not: there is nothing to choose then. */
        paces: Schema.Array(ProviderPaceSchema),
      }),
    ),
  }),
});

export const setPacing = contract({
  id: "bandits.setPacing",
  summary: "Turn provider pacing on or off, and optionally set the reserve of every provider without one of its own, from the next run on.",
  details: "It is written to `[provider_pacing]` in config.toml. `providers.update` sets the reserve of one provider. If the file cannot be written, nothing changes.",
  auth: "tailscale-operator",
  http: { method: "PUT", path: "/v1/bandits/pacing" },
  input: Schema.Struct({
    enabled: Schema.Boolean,
    reserveFloorPct: Schema.optionalKey(Schema.Finite.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 95 })))),
  }),
  output: Schema.Struct({ ...Done.fields, enabled: Schema.Boolean, reserveFloorPct: Schema.Finite }),
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [listBandits, compareBandits, createBanditArm, selectBanditArm, decayBandits, setBanditArmStatus, getPacing, setPacing] as const;
