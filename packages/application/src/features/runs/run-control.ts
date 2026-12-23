/**
 * Run control: an operator cancels or terminates a run (INV-DUR-007..009). The domain does the work
 * in one transaction, events included; this announces those events, records the audit entry and
 * answers. A cancel of a run no worker holds ends it at once (200); a cancel of a running run is a
 * durable request its attempt's completion honours (202).
 */
import { Effect } from "effect";
import { terminateRun as terminateDomainRun } from "@domains/factory-runs";
import * as contract from "./contract";
import { useCase } from "../../platform/use-case";
import { cancelRunFor } from "../../workflows/cancel-run";

const actorOf = (actor: string | undefined): string => actor?.trim() || "operator";

export const cancelRun = useCase({
  ...contract.cancelRun,
  deps: ["db", "auditLog", "instrumentation"],
  run: (deps, { runId, actor, reason }) =>
    Effect.map(cancelRunFor(deps, { runId, actor: actorOf(actor), reason, resourceType: "run" }), (cancelled) => ({ ok: true as const, runId, ...cancelled })),
});

export const terminateRun = useCase({
  ...contract.terminateRun,
  deps: ["db", "auditLog", "instrumentation"],
  run: (deps, { runId, actor, reason }) =>
    Effect.gen(function* () {
      const by = actorOf(actor);
      const out = yield* terminateDomainRun(deps.db.orm, { runId, actor: by, reason, at: new Date().toISOString() });
      for (const event of out.events) deps.instrumentation.announce(event);
      yield* deps.auditLog.record({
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
