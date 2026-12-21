/**
 * Human approvals as workflow signals: a signal named "human_approval" or "human_approval:<gateId>"
 * whose payload is a reviewer's decision resolves the run's pending approval gate.
 */
import { Schema } from "effect";

export const ApprovalResolutionSchema = Schema.Struct({
  decision: Schema.Literals(["approved", "rejected", "rewind"]),
  reviewer: Schema.String,
  note: Schema.optional(Schema.String),
  rewindToStage: Schema.optional(Schema.String),
});
export type ApprovalResolution = typeof ApprovalResolutionSchema.Type;

export const HUMAN_APPROVAL_SIGNAL = "human_approval" as const;

export const humanApprovalSignalName = (gateId?: string): string =>
  gateId && gateId.trim().length > 0 ? `${HUMAN_APPROVAL_SIGNAL}:${gateId.trim()}` : HUMAN_APPROVAL_SIGNAL;

export const isHumanApprovalSignal = (signalName: string): boolean =>
  signalName === HUMAN_APPROVAL_SIGNAL || signalName.startsWith(`${HUMAN_APPROVAL_SIGNAL}:`);

const RawHumanApprovalSignalJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    decision: Schema.String,
    reviewer: Schema.optional(Schema.String),
    note: Schema.optional(Schema.String),
    rewindToStage: Schema.optional(Schema.String),
  }),
);

export const parseHumanApprovalSignalPayload = (
  payloadJson: string,
  fallbackReviewer: string,
  fallbackNote?: string,
): ApprovalResolution | null => {
  try {
    const raw = Schema.decodeUnknownSync(RawHumanApprovalSignalJsonSchema)(payloadJson);
    const rawDecision = raw.decision.toLowerCase();
    const decision: "approved" | "rejected" | "rewind" | null =
      rawDecision === "approved" || rawDecision === "approve" || rawDecision === "good"
        ? "approved"
        : rawDecision === "rejected" || rawDecision === "reject" || rawDecision === "bad"
          ? "rejected"
          : rawDecision === "rewind"
            ? "rewind"
            : null;
    if (!decision) return null;
    const reviewer = raw.reviewer && raw.reviewer.trim().length > 0 ? raw.reviewer.trim() : fallbackReviewer;
    const note = raw.note && raw.note.trim().length > 0 ? raw.note.trim() : fallbackNote;
    const rewindToStage =
      raw.rewindToStage && raw.rewindToStage.trim().length > 0 ? raw.rewindToStage.trim() : undefined;
    return {
      decision,
      reviewer,
      ...(note !== undefined ? { note } : {}),
      ...(rewindToStage !== undefined ? { rewindToStage } : {}),
    };
  } catch {
    return null;
  }
};

