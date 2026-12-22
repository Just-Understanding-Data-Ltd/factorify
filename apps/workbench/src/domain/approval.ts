/** What an operator chooses on a gated run, as the workbench names it. */
export type ApprovalChoice = "approve" | "reject" | "rewind";

/** The control plane's ApprovalResolveInputSchema accepts only these decision values. */
const WIRE_DECISION = {
  approve: "approved",
  reject: "rejected",
  rewind: "rewind",
} as const satisfies Record<ApprovalChoice, string>;

/** Body for POST /v1/approvals/:id/resolve. */
export const resolveApprovalBody = (p: {
  readonly approvalId: string;
  readonly decision: ApprovalChoice;
  readonly reviewer: string;
  readonly note?: string | undefined;
  readonly tags?: ReadonlyArray<string>;
}) => ({
  decision: WIRE_DECISION[p.decision],
  reviewer: p.reviewer,
  ...(p.note ? { note: p.note } : {}),
  ...(p.tags ? { tags: p.tags } : {}),
});
