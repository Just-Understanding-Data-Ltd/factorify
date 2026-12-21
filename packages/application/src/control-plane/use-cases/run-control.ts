/**
 * Run control: an operator cancels or terminates a run (INV-DUR-007..009). The domain does the work
 * in one transaction, events included; this announces those events, records the audit entry and
 * answers. A cancel of a run no worker holds ends it at once (200); a cancel of a running run is a
 * durable request its attempt's completion honours (202).
 */
import { Effect } from "effect";
import { requestRunCancel, terminateRun as terminateDomainRun } from "@tx-agent-kit/factory-runs";
import * as contract from "../catalog/runs";
import { fromDomainError, useCase } from "../use-case";

const now = () => new Date().toISOString();

const actorOf = (actor: string | undefined): string => actor?.trim() || "operator";

export const cancelRun = useCase({
  ...contract.cancelRun,
  deps: ["db", "enterpriseRepo", "instrumentation"],
  run: (deps, { runId, actor, reason }) =>
    Effect.gen(function* () {
      const by = actorOf(actor);
      const out = yield* requestRunCancel(deps.db.orm, { runId, actor: by, reason, at: now() }).pipe(
        Effect.mapError(fromDomainError),
      );
      for (const event of out.events) deps.instrumentation.announce(event);
      const duplicate = out.status === "cancel_requested" && out.duplicate;
      if (!duplicate) {
        yield* deps.enterpriseRepo.recordAudit({
          actor: by,
          action: out.status === "cancelled" ? "run.cancelled" : "run.cancel_requested",
          resourceType: "run",
          resourceId: runId,
          detail: { fromStatus: out.fromStatus, reason: reason ?? null },
        });
      }
      return { ok: true as const, runId, status: out.status, fromStatus: out.fromStatus, duplicate };
    }),
});

export const terminateRun = useCase({
  ...contract.terminateRun,
  deps: ["db", "enterpriseRepo", "instrumentation"],
  run: (deps, { runId, actor, reason }) =>
    Effect.gen(function* () {
      const by = actorOf(actor);
      const out = yield* terminateDomainRun(deps.db.orm, { runId, actor: by, reason, at: now() }).pipe(
        Effect.mapError(fromDomainError),
      );
      for (const event of out.events) deps.instrumentation.announce(event);
      yield* deps.enterpriseRepo.recordAudit({
        actor: by,
        action: "run.terminated",
        resourceType: "run",
        resourceId: runId,
        detail: { fromStatus: out.fromStatus, reason: reason ?? null },
      });
      return { ok: true as const, runId, status: "terminated" as const, fromStatus: out.fromStatus };
    }),
});

export const runControlUseCases = [cancelRun, terminateRun] as const;
