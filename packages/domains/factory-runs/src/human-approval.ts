/**
 * Human approvals as workflow signals: a signal named "human_approval" or "human_approval:<gateId>"
 * whose payload is a reviewer's decision resolves the run's pending approval gate.
 */
import { Option, Schema } from "effect";
import { type Remarks, RemarksSchema } from "@factorify/sdk/protocol";

/** A reviewer's answer to a gate, with what the review page asked for besides. */
export interface ApprovalDecision extends Remarks {
  readonly decision: "approved" | "rejected" | "rewind";
  readonly reviewer: string;
  /** The step a rewind goes back to; without one, where the review says, else the step before it. */
  readonly rewindToStage?: string | undefined;
}

export const HUMAN_APPROVAL_SIGNAL = "human_approval" as const;

export const humanApprovalSignalName = (gateId?: string): string =>
  gateId && gateId.trim().length > 0 ? `${HUMAN_APPROVAL_SIGNAL}:${gateId.trim()}` : HUMAN_APPROVAL_SIGNAL;

export const isHumanApprovalSignal = (signalName: string): boolean =>
  signalName === HUMAN_APPROVAL_SIGNAL || signalName.startsWith(`${HUMAN_APPROVAL_SIGNAL}:`);

const decodePayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      decision: Schema.String,
      reviewer: Schema.optional(Schema.String),
      ...RemarksSchema.fields,
      rewindToStage: Schema.optional(Schema.String),
    }),
  ),
);

/** The words a decision may be sent with. */
const DECISIONS: ReadonlyMap<string, ApprovalDecision["decision"]> = new Map([
  ["approved", "approved"],
  ["approve", "approved"],
  ["good", "approved"],
  ["rejected", "rejected"],
  ["reject", "rejected"],
  ["bad", "rejected"],
  ["rewind", "rewind"],
]);

/** The decision in a signal's payload, or null when it holds none. */
export const parseHumanApprovalSignalPayload = (payloadJson: string, fallbackReviewer: string, fallbackNote?: string): ApprovalDecision | null => {
  const sent = Option.getOrUndefined(decodePayload(payloadJson));
  const decision = sent && DECISIONS.get(sent.decision.toLowerCase());
  if (!sent || !decision) return null;
  const { tags, data } = sent;
  const note = sent.note?.trim() || fallbackNote;
  const rewindToStage = sent.rewindToStage?.trim();
  return {
    decision,
    reviewer: sent.reviewer?.trim() || fallbackReviewer,
    ...(note === undefined ? {} : { note }),
    ...(tags ? { tags } : {}),
    ...(data ? { data } : {}),
    ...(rewindToStage ? { rewindToStage } : {}),
  };
};
