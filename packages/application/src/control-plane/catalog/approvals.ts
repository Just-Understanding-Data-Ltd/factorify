import { ApprovalGateSchema } from "@domains/factory-runs/api";
import { Schema } from "effect";
import { ApprovalResolveInputSchema } from "../schemas";
import { contract, SPENDS } from "./contract";

export const listApprovals = contract({
  id: "approvals.list",
  summary: "List approval gates waiting for a reviewer.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/approvals" },
  input: Schema.Struct({}),
  output: Schema.Struct({ approvals: Schema.Array(ApprovalGateSchema) }),
});

export const resolveApproval = contract({
  id: "approvals.resolve",
  summary: "Approve, reject or rewind a gated run, auditing the reviewer's decision.",
  details: "The note, the tags and the review page's own fields (`data`) are kept as one annotation, and go to the workflow, or to the step the run goes back to.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/approvals/:approvalId/resolve",
    otherStatuses: { 409: "The review has an answer already, or its run no longer waits" },
  },
  input: Schema.Struct({ ...ApprovalResolveInputSchema.fields, approvalId: Schema.String }),
  output: Schema.Struct({ ok: Schema.Literal(true), approvalId: Schema.String, runId: Schema.String, nextStatus: Schema.String }),
  // Sending a run back forgets steps, as resuming it from one does.
  effects: { ...SPENDS, destructive: true },
});

export const contracts = [listApprovals, resolveApproval] as const;
