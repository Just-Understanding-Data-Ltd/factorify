/**
 * GEPA proposals as things of their own: asked for, looked at beforehand, listed, read, cancelled and decided on. A
 * proposal is the run that carries it out, with the arm made of its answer; its status is worked out from those.
 */
import { Effect } from "effect";
import { findProposal, listProposals as listProposalRecords, type ProposalRecord, setArmStatus } from "@domains/bandit-arms";
import { inTransaction } from "@factorify/runtime";
import { keysetPage, readKeysetCursor } from "../../platform/db/keyset";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import { announceArmStatus } from "../../workflows/announce-arm-status";
import { cancelRunFor } from "../../workflows/cancel-run";
import { acceptedAnswer, noticeOf, PLAN_DEPS, previewProposal as preview, PROPOSAL_DEPS, proposalOf, requestProposal, toldNow } from "../../workflows/gepa";
import * as contract from "./contract";

const notFound = (proposalId: string) => refuse("not_found", `There is no proposal "${proposalId}"`);

/** What the list and the page of one proposal both say. */
const summaryOf = (db: ControlPlaneDeps["db"], { id: proposalId, status, input, ...proposal }: ProposalRecord) => ({
  proposalId,
  status,
  factoryId: input?.targetFactoryId ?? null,
  agent: input?.agent ?? null,
  parentArmId: input?.parentArmId ?? null,
  triggeredBy: proposal.askedBy ?? "unknown",
  costMillicents: proposal.cost_millicents,
  notice: input ? noticeOf(db, { status, instanceId: input.proposer.instanceId }) : null,
  createdAt: proposal.created_at,
  updatedAt: proposal.updated_at,
});

export const createProposal = useCase({
  ...contract.createProposal,
  deps: PROPOSAL_DEPS,
  run: (deps, input) => Effect.map(requestProposal(deps, { ...input, actor: "operator", now: new Date() }), (asked) => ({ ok: true as const, ...asked })),
});

export const previewProposal = useCase({
  ...contract.previewProposal,
  deps: PLAN_DEPS,
  run: (deps, target) => Effect.map(preview(deps, target, new Date()), (found) => ({ ok: true as const, ...found })),
});

export const listProposals = useCase({
  ...contract.listProposals,
  deps: ["db"],
  run: ({ db }, { factoryId, status, cursor, limit }) =>
    Effect.map(readKeysetCursor(cursor, "Invalid keyset cursor on /v1/proposals"), (after) => {
      const { items, ...pageEnd } = keysetPage(listProposalRecords(db.orm, { factoryId, status, after, limit }), limit);
      return {
        proposals: items.map((proposal) => ({
          ...summaryOf(db, proposal),
          candidateArmId: proposal.arm?.id ?? null,
          candidateArmStatus: proposal.arm?.status ?? null,
        })),
        ...pageEnd,
      };
    }),
});

export const getProposal = useCase({
  ...contract.getProposal,
  deps: ["db", "arms", "factoryDefinitions"],
  run: ({ db, arms, factoryDefinitions }, { proposalId }) =>
    Effect.gen(function* () {
      const proposal = findProposal(db.orm, proposalId);
      if (!proposal) return yield* notFound(proposalId);
      const { arm, input, status } = proposal;
      const instructionsNow =
        input &&
        toldNow(
          yield* factoryDefinitions.find(input.targetFactoryId),
          (yield* arms.list(input.targetFactoryId)).find(({ id }) => id === input.parentArmId),
          input.agent,
        );
      // The arm keeps the answer when the history of the run is deleted.
      const kept = arm && proposalOf(arm);
      const answer = kept ? { diagnosis: kept.diagnosis, instructions: kept.after } : acceptedAnswer(db, proposalId);
      const journalPruned = proposal.history_pruned_at !== null;
      const answerPruned = journalPruned && !answer && (status === "collecting" || status === "refused");
      return {
        ...summaryOf(db, proposal),
        evidence: input && { mode: input.learnFrom ?? ("score" as const), traces: input.traces, goodExamples: input.goodExamples, keep: input.keep },
        diagnosis: answer?.diagnosis ?? null,
        instructionsBefore: input?.instructions ?? null,
        instructionsNow,
        instructionsAfter: answer?.instructions ?? null,
        candidateArm: arm && {
          id: arm.id,
          slug: arm.slug,
          status: arm.status,
          parentArmId: arm.parent_arm_id,
          trials: arm.trials,
          successes: arm.successes,
          rewardSum: arm.reward_sum,
        },
        refusalReason: proposal.refusal,
        lastError: proposal.last_error,
        journalPruned,
        prunedFields: [...(journalPruned ? (["journal"] as const) : []), ...(answerPruned ? (["diagnosis", "instructionsAfter"] as const) : [])],
      };
    }),
});

export const cancelProposal = useCase({
  ...contract.cancelProposal,
  deps: ["db", "auditLog", "instrumentation"],
  run: (deps, { proposalId, reason }) =>
    Effect.gen(function* () {
      const proposal = findProposal(deps.db.orm, proposalId);
      if (!proposal) return yield* notFound(proposalId);
      if (proposal.status !== "queued" && proposal.status !== "running") {
        return yield* refuse("conflict", `Proposal "${proposalId}" is ${proposal.status}, and only one that is queued or running can be cancelled`);
      }
      const { status: cancelStatus, duplicate } = yield* cancelRunFor(deps, { runId: proposalId, actor: "operator", reason, resourceType: "gepa" });
      return { ok: true as const, proposalId, status: cancelStatus === "cancelled" ? cancelStatus : ("running" as const), cancelStatus, duplicate };
    }),
});

/** What the proposal and its arm become. */
const DECISIONS = {
  activate: { status: "activated", armStatus: "active" },
  retire: { status: "retired", armStatus: "retired" },
} as const;

export const decideProposal = useCase({
  ...contract.decideProposal,
  deps: ["db", "auditLog", "instrumentation"],
  run: (deps, { proposalId, decision }) =>
    Effect.gen(function* () {
      const { status, armStatus } = DECISIONS[decision];
      const { armId, unchanged } = yield* inTransaction(deps.db.orm, (tx) => {
        const proposal = findProposal(tx, proposalId);
        if (!proposal) return notFound(proposalId);
        const { arm } = proposal;
        const unchanged = proposal.status === status;
        if (!arm || (!unchanged && proposal.status !== "awaiting_decision")) {
          return refuse("conflict", `Proposal "${proposalId}" is ${proposal.status}, and only one that awaits a decision can be decided on`);
        }
        if (!unchanged) setArmStatus(tx, arm.id, armStatus, new Date().toISOString());
        return { armId: arm.id, unchanged };
      });
      if (!unchanged) yield* announceArmStatus(deps, { armId, status: armStatus });
      return { ok: true as const, proposalId, armId, decision, status, unchanged };
    }),
});

export const proposalUseCases = [createProposal, previewProposal, listProposals, getProposal, cancelProposal, decideProposal] as const;
