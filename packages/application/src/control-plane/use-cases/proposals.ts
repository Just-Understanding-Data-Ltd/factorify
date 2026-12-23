/**
 * First-class GEPA proposals: derived directly from `factorify-gepa` runs, their events, and their
 * candidate arm `arm_<runId>`. No extra table or stored second status.
 */
import { Effect, Option, Schema } from "effect";
import {
  ArmProposalSchema,
  decideCandidateArm,
  deriveProposalStatusFromRow,
  getProposalRecord,
  listProposalRecords,
  type ProposalDetailRow,
  type ProposalStatus,
} from "@factorify/bandit-arms";
import { entryOutcome, findEntry, listRunEntries, requestRunCancel } from "@factorify/factory-runs";
import { ACCEPTED_STEP, Proposal, PROPOSAL_FACTORY_ID, ProposalInput } from "@factorify/optimizer";
import { parseJsonObject } from "@factorify/runtime";
import * as contract from "../catalog/proposals";
import { keysetPage, readKeysetCursor } from "../db/keyset";
import { instructionsUnder, noticeOf, previewProposalPlan, PROPOSAL_DEPS, requestProposal } from "../gepa";
import { ControlPlaneError } from "../schemas";
import { fromDomainError, refuse, useCase } from "../use-case";
import { recordBanditArmStatusChange } from "./bandits";

const decodeManifestPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ payload: ProposalInput })),
);
const decodeArmProposal = Schema.decodeUnknownOption(Schema.fromJsonString(ArmProposalSchema));
const decodeAccepted = Schema.decodeUnknownOption(Proposal);

const statusOf = (row: ProposalDetailRow): ProposalStatus =>
  deriveProposalStatusFromRow({
    runStatus: row.status,
    armStatus: row.arm_status,
    refused: row.refusal_reason !== null,
  });

const payloadOf = (row: ProposalDetailRow): ProposalInput | undefined =>
  Option.getOrUndefined(decodeManifestPayload(row.manifest_json))?.payload;

export const createProposal = useCase({
  ...contract.createProposal,
  deps: PROPOSAL_DEPS,
  run: (deps, input) =>
    Effect.map(
      requestProposal(deps, { ...input, actor: "operator", now: new Date() }),
      (asked) => ({ ok: true as const, ...asked }),
    ),
});

export const previewProposal = useCase({
  ...contract.previewProposal,
  deps: PROPOSAL_DEPS,
  run: (deps, input) => previewProposalPlan(deps, { ...input, actor: "operator", now: new Date() }),
});

export const listProposals = useCase({
  ...contract.listProposals,
  deps: ["db"],
  run: (deps, { factoryId, status: wantedStatus, cursor, limit: rawLimit }) =>
    Effect.gen(function* () {
      const limit = Math.max(1, Math.min(200, rawLimit));
      let after = yield* readKeysetCursor(cursor, "Invalid keyset cursor on /v1/proposals");
      const matched: Array<ProposalDetailRow> = [];
      const batchSize = Math.min(200, Math.max(limit + 1, 50));

      for (;;) {
        const rows = listProposalRecords(deps.db.orm, PROPOSAL_FACTORY_ID, {
          ...(factoryId ? { factoryId } : {}),
          ...(after ? { after } : {}),
          limit: batchSize,
        });
        if (rows.length === 0) break;
        for (const row of rows) {
          if (wantedStatus === undefined || statusOf(row) === wantedStatus) {
            matched.push(row);
            if (matched.length > limit) break;
          }
        }
        if (matched.length > limit || rows.length < batchSize) break;
        const last = rows.at(-1);
        if (!last) break;
        after = { createdAt: last.created_at, id: last.id };
      }

      const page = keysetPage(matched, limit);
      return {
        proposals: page.items.map((row) => {
          const payload = payloadOf(row);
          const status = statusOf(row);
          return {
            proposalId: row.id,
            status,
            factoryId: payload?.targetFactoryId ?? null,
            agent: payload?.agent ?? null,
            parentArmId: payload?.parentArmId ?? null,
            triggeredBy: row.triggered_by ?? "unknown",
            costMillicents: row.cost_millicents,
            candidateArmId: row.arm_id,
            candidateArmStatus: row.arm_status,
            notice: status === "queued" && payload ? noticeOf(deps.db, payload.proposer.instanceId) : null,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          };
        }),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      };
    }),
});

export const getProposal = useCase({
  ...contract.getProposal,
  deps: ["db"],
  run: (deps, { proposalId }) =>
    Effect.gen(function* () {
      const row = getProposalRecord(deps.db.orm, PROPOSAL_FACTORY_ID, proposalId);
      if (!row) {
        return yield* new ControlPlaneError({ code: "not_found", message: `Proposal "${proposalId}" not found` });
      }
      const status = statusOf(row);
      const payload = payloadOf(row);
      const armProposal = Option.getOrUndefined(decodeArmProposal(row.arm_proposal_json));

      const entries = listRunEntries(deps.db.orm, proposalId);
      const journalPruned = entries.length === 0 && row.had_stage_activity !== 0;

      const acceptedEntry = findEntry(deps.db.orm, proposalId, ACCEPTED_STEP);
      const acceptedOutcome = acceptedEntry && entryOutcome(acceptedEntry);
      const accepted = acceptedOutcome?.ok ? Option.getOrUndefined(decodeAccepted(acceptedOutcome.value)) : undefined;

      const diagnosis = armProposal?.diagnosis ?? accepted?.diagnosis ?? null;
      const instructionsBefore = armProposal?.before ?? payload?.instructions ?? null;
      const instructionsAfter =
        armProposal && row.arm_config_json !== null
          ? instructionsUnder(parseJsonObject(row.arm_config_json), { name: armProposal.agent })
          : accepted?.instructions ?? null;

      const prunedFields: Array<string> = [];
      if (journalPruned) {
        prunedFields.push("journal");
        if (diagnosis === null && (status === "collecting" || status === "refused")) {
          prunedFields.push("diagnosis", "instructionsAfter");
        }
      }

      return {
        proposalId: row.id,
        status,
        factoryId: payload?.targetFactoryId ?? null,
        agent: payload?.agent ?? armProposal?.agent ?? null,
        parentArmId: payload?.parentArmId ?? row.arm_parent_id,
        triggeredBy: row.triggered_by ?? "unknown",
        evidence: payload
          ? {
              mode: payload.learnFrom === "reward" ? ("reward" as const) : ("score" as const),
              traces: payload.traces,
              goodExamples: payload.goodExamples,
              keep: payload.keep,
            }
          : null,
        diagnosis,
        instructionsBefore,
        instructionsAfter,
        costMillicents: row.cost_millicents,
        candidateArm:
          row.arm_id !== null && row.arm_slug !== null && row.arm_status !== null
            ? {
                id: row.arm_id,
                slug: row.arm_slug,
                status: row.arm_status,
                parentArmId: row.arm_parent_id,
                trials: row.arm_trials ?? 0,
                successes: row.arm_successes ?? 0,
                rewardSum: row.arm_reward_sum ?? 0,
              }
            : null,
        refusalReason: row.refusal_reason,
        lastError: row.last_error,
        notice: status === "queued" && payload ? noticeOf(deps.db, payload.proposer.instanceId) : null,
        journalPruned,
        prunedFields,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }),
});

export const cancelProposal = useCase({
  ...contract.cancelProposal,
  deps: ["db", "enterpriseRepo", "instrumentation"],
  run: (deps, { proposalId, reason }) =>
    Effect.gen(function* () {
      const row = getProposalRecord(deps.db.orm, PROPOSAL_FACTORY_ID, proposalId);
      if (!row) {
        return yield* new ControlPlaneError({ code: "not_found", message: `Proposal "${proposalId}" not found` });
      }
      const status = statusOf(row);
      if (status !== "queued" && status !== "running") {
        return yield* refuse(
          "conflict",
          `Proposal "${proposalId}" cannot be cancelled from status "${status}" (only queued or running proposals may be cancelled)`,
        );
      }
      const out = yield* requestRunCancel(deps.db.orm, {
        runId: proposalId,
        actor: "operator",
        reason,
        at: new Date().toISOString(),
      }).pipe(Effect.mapError(fromDomainError));
      for (const event of out.events) deps.instrumentation.announce(event);
      const duplicate = out.status === "cancel_requested" && out.duplicate;
      if (!duplicate) {
        yield* deps.enterpriseRepo.recordAudit({
          actor: "operator",
          action: out.status === "cancelled" ? "run.cancelled" : "run.cancel_requested",
          resourceType: "gepa",
          resourceId: proposalId,
          detail: { fromStatus: out.fromStatus, reason: reason ?? null },
        });
      }
      return {
        ok: true as const,
        proposalId,
        status: out.status === "cancelled" ? ("cancelled" as const) : ("running" as const),
        cancelStatus: out.status,
        duplicate,
      };
    }),
});

export const decideProposal = useCase({
  ...contract.decideProposal,
  deps: ["db", "enterpriseRepo", "instrumentation"],
  run: (deps, { proposalId, decision }) =>
    Effect.gen(function* () {
      const targetArmStatus = decision === "activate" ? ("active" as const) : ("retired" as const);
      const targetProposalStatus = decision === "activate" ? ("activated" as const) : ("retired" as const);
      const outcome = yield* deps.db.withImmediateTx(() => {
        const row = getProposalRecord(deps.db.orm, PROPOSAL_FACTORY_ID, proposalId);
        if (!row) return refuse("not_found", `Proposal "${proposalId}" not found`);
        const current = statusOf(row);
        if (current === targetProposalStatus) {
          return { armId: row.arm_id ?? `arm_${proposalId}`, unchanged: true as const };
        }
        if (current === "activated" || current === "retired") {
          return refuse("conflict", `Proposal "${proposalId}" is already ${current} and cannot be changed to "${decision}"`);
        }
        if (current !== "awaiting_decision" || row.arm_id === null) {
          return refuse("conflict", `Proposal "${proposalId}" is "${current}"; only a proposal awaiting decision can be decided`);
        }
        const changed = decideCandidateArm(deps.db.orm, { armId: row.arm_id, status: targetArmStatus, at: new Date().toISOString() });
        if (!changed) {
          return refuse("conflict", `Candidate arm "${row.arm_id}" is no longer awaiting decision`);
        }
        return { armId: row.arm_id, unchanged: false as const };
      });
      if (outcome instanceof ControlPlaneError) return yield* outcome;
      if (!outcome.unchanged) {
        yield* recordBanditArmStatusChange(deps, { armId: outcome.armId, status: targetArmStatus });
      }
      return {
        ok: true as const,
        proposalId,
        armId: outcome.armId,
        decision,
        status: targetProposalStatus,
        unchanged: outcome.unchanged,
      };
    }),
});

export const proposalUseCases = [
  createProposal,
  previewProposal,
  listProposals,
  getProposal,
  cancelProposal,
  decideProposal,
] as const;
