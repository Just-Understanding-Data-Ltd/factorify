import { Schema } from "effect";
import {
  ProposalCancelInputSchema,
  ProposalCreateInputSchema,
  ProposalDecideInputSchema,
  ProposalPreviewInputSchema,
  ProposalStatusSchema,
} from "../schemas";
import { contract, QueryWholeNumber } from "./contract";

export const createProposal = contract({
  id: "proposals.create",
  summary: "Create a GEPA instruction proposal for one of a factory's agents, or replay an existing one by idempotencyKey.",
  auth: "tailscale-operator",
  http: {
    method: "POST",
    path: "/v1/proposals",
    successStatus: 201,
    status: ({ created }: { readonly created: boolean }) => (created ? 201 : 200),
  },
  input: ProposalCreateInputSchema,
});

export const previewProposal = contract({
  id: "proposals.preview",
  summary: "Preview the evidence a GEPA proposal would send, or why it would be refused, without writing or spending anything.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/proposals/preview" },
  input: ProposalPreviewInputSchema,
  effects: { readOnly: true, idempotent: true },
});

export const listProposals = contract({
  id: "proposals.list",
  summary: "List GEPA proposals newest first, optionally filtered by target factory or derived status.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/proposals" },
  input: Schema.Struct({
    factoryId: Schema.optional(Schema.String),
    status: Schema.optional(ProposalStatusSchema),
    cursor: Schema.optional(Schema.String),
    limit: QueryWholeNumber(25),
  }),
});

export const getProposal = contract({
  id: "proposals.get",
  summary: "Inspect a GEPA proposal: its derived status, target factory, evidence, diagnosis, before/after instructions, cost, candidate arm and trigger.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/proposals/:proposalId" },
  input: Schema.Struct({ proposalId: Schema.String }),
});

export const cancelProposal = contract({
  id: "proposals.cancel",
  summary: "Cancel a GEPA proposal while it is queued or running.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/proposals/:proposalId/cancel" },
  input: Schema.Struct({ ...ProposalCancelInputSchema.fields, proposalId: Schema.String }),
});

export const decideProposal = contract({
  id: "proposals.decide",
  summary: "Activate or retire a waiting GEPA candidate arm. Safe to repeat with the same decision; a different decision afterwards is a conflict.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/proposals/:proposalId/decide" },
  input: Schema.Struct({ ...ProposalDecideInputSchema.fields, proposalId: Schema.String }),
  effects: { idempotent: true },
});

export const proposalContracts = [
  createProposal,
  previewProposal,
  listProposals,
  getProposal,
  cancelProposal,
  decideProposal,
] as const;
