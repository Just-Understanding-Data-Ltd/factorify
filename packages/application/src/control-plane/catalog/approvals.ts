import { Schema } from "effect";
import { ApprovalResolveInputSchema } from "../schemas";
import { contract } from "./contract";

export const listApprovals = contract({
  id: "approvals.list",
  summary: "List approval gates waiting for a reviewer.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/approvals" },
  input: Schema.Struct({}),
});

export const resolveApproval = contract({
  id: "approvals.resolve",
  summary: "Approve, reject or rewind a gated run, auditing the reviewer's decision.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/approvals/:approvalId/resolve" },
  input: Schema.Struct({ ...ApprovalResolveInputSchema.fields, approvalId: Schema.String }),
});

export const approvalContracts = [listApprovals, resolveApproval] as const;