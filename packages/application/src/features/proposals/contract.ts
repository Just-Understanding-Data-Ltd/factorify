import { ProposalStatusSchema } from "@domains/bandit-arms/api";
import { ProposalInput } from "@factorify/optimizer/proposal";
import { Schema } from "effect";
import { contract, DELETE, PageEndFields, QueryCursor, QueryPageSize, QueryText, READ, SPENDS, WRITE_IDEMPOTENT } from "../../platform/contract";

const Done = Schema.Struct({ ok: Schema.Literal(true) });
const ProposalIdInput = Schema.Struct({ proposalId: Schema.String });

const Target = Schema.Struct({
  factoryId: Schema.String,
  parentArmId: Schema.optional(Schema.String).annotate({ description: "The arm to improve. By default the best one that is active." }),
  agent: Schema.optional(Schema.String).annotate({ description: "One of the factory's `improve.agents`. By default they take turns." }),
});

/** Why it waits in the queue, when no worker can carry it out now. */
const Notice = Schema.NullOr(Schema.String);

/** What an agent is sent to learn from. */
const EvidenceFields = {
  /** Learnt from scores and from what people said, or from measured results. */
  mode: Schema.Literals(["score", "reward"]),
  /** The runs that went wrong, or that measured worst. */
  traces: ProposalInput.fields.traces,
  goodExamples: ProposalInput.fields.goodExamples,
  /** What the new instructions must leave as it is. */
  keep: ProposalInput.fields.keep,
};

const ProposalFields = {
  /** The id of the run that carries it out. */
  proposalId: Schema.String,
  status: ProposalStatusSchema,
  /** This and the next two are null when what was asked for can no longer be read. */
  factoryId: Schema.NullOr(Schema.String),
  agent: Schema.NullOr(Schema.String),
  parentArmId: Schema.NullOr(Schema.String),
  /** Who asked for it, which is `system:gepa` when nobody did. */
  triggeredBy: Schema.String,
  costMillicents: Schema.Finite,
  notice: Notice,
  createdAt: Schema.String,
  updatedAt: Schema.String,
};

export const createProposal = contract({
  id: "proposals.create",
  summary: "Ask an agent for better instructions for one of a factory's agents, learnt from its runs. Answers with the proposal, which becomes a candidate arm.",
  details:
    "Off by default: it needs `enabled = true` under `[gepa]` in config.toml, and `improve` on the factory. No run uses the candidate until it is activated. It is refused when there is nothing to learn from. `notice` says when it waits because no online worker can ask the provider. Asked again with the same `idempotencyKey`, the same request gets the first proposal.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/proposals",
    successStatus: 201,
    status: ({ created }: { readonly created: boolean }) => (created ? 201 : 200),
    otherStatuses: {
      200: "The same request was made before with this key",
      409: "One is under way already, the day's limit is reached, too few runs were measured, or the key belongs to another request",
    },
  },
  input: Schema.Struct({
    ...Target.fields,
    idempotencyKey: Schema.optional(Schema.String).annotate({ description: "Text of your own that stands for this request." }),
  }),
  output: Schema.Struct({
    ...Done.fields,
    proposalId: Schema.String,
    /** The same id, by which the run is found among other runs. */
    runId: Schema.String,
    status: ProposalStatusSchema,
    factoryId: Schema.String,
    parentArmId: Schema.String,
    agent: Schema.String,
    /** How many runs that went wrong it learns from. */
    learntFromRuns: Schema.Finite,
    /** How many runs were compared to find them. Null when the proposal was made before. */
    cohortSize: Schema.NullOr(Schema.Finite),
    created: Schema.Boolean,
    notice: Notice,
  }),
  effects: SPENDS,
});

export const previewProposal = contract({
  id: "proposals.preview",
  summary: "Show what a proposal would be made from now, or why it would be refused, without making one.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/proposals/preview" },
  input: Target,
  output: Schema.Union([
    Schema.Struct({
      ...Done.fields,
      canPropose: Schema.Literal(true),
      factoryId: Schema.String,
      parentArmId: Schema.String,
      agent: Schema.String,
      ...EvidenceFields,
      /** What the agent is told now. */
      instructions: Schema.String,
      proposer: ProposalInput.fields.proposer,
      /** How many runs were compared to find these. */
      cohortSize: Schema.Finite,
      notice: Notice,
    }),
    Schema.Struct({
      ...Done.fields,
      canPropose: Schema.Literal(false),
      refusal: Schema.Struct({
        code: Schema.Literals(["bad_request", "not_found", "conflict"]),
        message: Schema.String,
        /** Whether asking again may work without anything having been learnt or changed. */
        later: Schema.Boolean,
      }),
      /** How many runs were compared, if it came to that. */
      cohortSize: Schema.NullOr(Schema.Finite),
    }),
  ]),
  effects: READ,
});

export const listProposals = contract({
  id: "proposals.list",
  summary: "List proposals of better instructions, the newest first.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/proposals" },
  input: Schema.Struct({
    factoryId: QueryText("Only proposals for this factory."),
    status: Schema.optional(ProposalStatusSchema).annotate({ description: "Only proposals with this status." }),
    cursor: QueryCursor,
    limit: QueryPageSize(25),
  }),
  output: Schema.Struct({
    proposals: Schema.Array(
      Schema.Struct({ ...ProposalFields, candidateArmId: Schema.NullOr(Schema.String), candidateArmStatus: Schema.NullOr(Schema.String) }),
    ),
    ...PageEndFields,
  }),
});

export const getProposal = contract({
  id: "proposals.get",
  summary: "Read a proposal: what it was made from, what went wrong, the instructions before and after, its cost and its candidate arm.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/proposals/:proposalId" },
  input: ProposalIdInput,
  output: Schema.Struct({
    ...ProposalFields,
    evidence: Schema.NullOr(Schema.Struct(EvidenceFields)),
    /** What the runs have in common that went wrong. Null until there is an answer. */
    diagnosis: Schema.NullOr(Schema.String),
    /** What the parent arm told the agent when this was asked for. */
    instructionsBefore: Schema.NullOr(Schema.String),
    /** What it tells the agent now, which may have changed since. */
    instructionsNow: Schema.NullOr(Schema.String),
    /** Null until there is an answer. */
    instructionsAfter: Schema.NullOr(Schema.String),
    candidateArm: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        slug: Schema.String,
        status: Schema.String,
        parentArmId: Schema.NullOr(Schema.String),
        trials: Schema.Finite,
        successes: Schema.Finite,
        rewardSum: Schema.Finite,
      }),
    ),
    /** Why its answer became no arm. */
    refusalReason: Schema.NullOr(Schema.String),
    lastError: Schema.NullOr(Schema.String),
    /** Whether the history of its run has been deleted, and what cannot be shown because of that. */
    journalPruned: Schema.Boolean,
    prunedFields: Schema.Array(Schema.Literals(["journal", "diagnosis", "instructionsAfter"])),
  }),
});

export const cancelProposal = contract({
  id: "proposals.cancel",
  summary: "Cancel a proposal that is queued or running.",
  details: "One that a worker carries out stays `running` until its attempt ends; `cancelStatus` is then `cancel_requested`.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/proposals/:proposalId/cancel", otherStatuses: { 409: "It is neither queued nor running" } },
  input: Schema.Struct({ reason: Schema.optional(Schema.String), ...ProposalIdInput.fields }),
  output: Schema.Struct({
    ...Done.fields,
    proposalId: Schema.String,
    status: Schema.Literals(["cancelled", "running"]),
    cancelStatus: Schema.Literals(["cancelled", "cancel_requested"]),
    /** Whether it had been asked to cancel already. */
    duplicate: Schema.Boolean,
  }),
  effects: DELETE,
});

export const decideProposal = contract({
  id: "proposals.decide",
  summary: "Activate or retire the candidate arm of a proposal that awaits a decision.",
  details: "The same decision again changes nothing. Another one is refused: from then on it is an arm like any other, which `bandits.setArmStatus` switches on and off.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/proposals/:proposalId/decide",
    otherStatuses: { 409: "It has no candidate yet, or something else was decided" },
  },
  input: Schema.Struct({ decision: Schema.Literals(["activate", "retire"]), ...ProposalIdInput.fields }),
  output: Schema.Struct({
    ...Done.fields,
    proposalId: Schema.String,
    armId: Schema.String,
    decision: Schema.Literals(["activate", "retire"]),
    status: Schema.Literals(["activated", "retired"]),
    /** Whether that had been decided already. */
    unchanged: Schema.Boolean,
  }),
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [createProposal, previewProposal, listProposals, getProposal, cancelProposal, decideProposal] as const;
