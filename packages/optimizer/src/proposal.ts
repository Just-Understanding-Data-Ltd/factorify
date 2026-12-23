/**
 * What a proposal is made from, how that is sent and what is answered, without the workflow, for whoever asks
 * for a proposal, keeps one or shows one.
 */
import { AgentChoiceSchema } from "@factorify/sdk/protocol";
import { Schema } from "effect";

/** The factory whose runs are proposals, and the queue they wait in, apart from everybody else's work. */
export const PROPOSAL_FACTORY_ID = "factorify-gepa";
export const PROPOSAL_QUEUE_ID = "factorify-gepa";

/** A run that went wrong, or that measured worst. */
const Trace = Schema.Struct({
  runId: Schema.String,
  title: Schema.String,
  /** Such as "below the pass mark" or "sent back by a reviewer". */
  problem: Schema.String,
  score: Schema.optionalKey(Schema.Number),
  /** What the judge found, criterion by criterion or in its own words. */
  findings: Schema.Array(Schema.String),
  /** What people wrote about it. */
  notes: Schema.Array(Schema.String),
  /** What the agent had answered. */
  output: Schema.optionalKey(Schema.String),
});
export type EvidenceTrace = typeof Trace.Type;

/** A run whose work is to be kept up. */
const Example = Schema.Struct({
  runId: Schema.String,
  title: Schema.String,
  output: Schema.String,
  /** What was measured of it, when proposals learn from that. */
  feedback: Schema.optionalKey(Schema.String),
});
export type GoodExample = typeof Example.Type;

export const ProposalInput = Schema.Struct({
  targetFactoryId: Schema.NonEmptyString,
  parentArmId: Schema.NonEmptyString,
  /** The agent whose instructions are to improve. */
  agent: Schema.NonEmptyString,
  /** What it is told now; empty when it has no instructions. */
  instructions: Schema.String,
  /** What the new instructions must leave as it is. */
  keep: Schema.Array(Schema.String),
  traces: Schema.Array(Trace),
  goodExamples: Schema.Array(Example),
  /** When "reward", the traces and good examples are the worst and best measured runs of the same instructions. */
  learnFrom: Schema.optionalKey(Schema.Literal("reward")),
  /** Who proposes, from the settings as they were when the run was created. */
  proposer: AgentChoiceSchema,
});
export type ProposalInput = typeof ProposalInput.Type;

export const Proposal = Schema.Struct({
  diagnosis: Schema.String.annotate({ description: "What these runs have in common that went wrong, in a few plain sentences" }),
  instructions: Schema.String.annotate({ description: "The complete new instructions for the agent" }),
});
export type Proposal = typeof Proposal.Type;

/** Text from outside, as JSON that cannot close the tag it stands in. */
export const asSent = (value: Schema.Json): string => JSON.stringify(value).replaceAll("<", "\\u003c");

/** How many characters a value takes where it is sent. One character of text can take six. */
export const promptChars = (value: Schema.Json): number => asSent(value).length;
