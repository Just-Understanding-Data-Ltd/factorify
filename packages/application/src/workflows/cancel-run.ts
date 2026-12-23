/** Cancelling a run (INV-DUR-007), whether it is asked for as a run or as the proposal it carries out. */
import { requestRunCancel } from "@domains/factory-runs";
import { Effect } from "effect";
import type { ControlPlaneDeps } from "../platform/use-case";

/**
 * Ask the domain, which does it in one transaction, and tell whoever follows or audits the run. Asking again for a
 * run that its worker has yet to end adds nothing.
 */
export const cancelRunFor = (
  deps: Pick<ControlPlaneDeps, "db" | "auditLog" | "instrumentation">,
  request: { readonly runId: string; readonly actor: string; readonly reason: string | undefined; readonly resourceType: "run" | "gepa" },
) =>
  Effect.gen(function* () {
    const { runId, actor, reason, resourceType } = request;
    const out = yield* requestRunCancel(deps.db.orm, { runId, actor, reason, at: new Date().toISOString() });
    for (const event of out.events) deps.instrumentation.announce(event);
    const { status, fromStatus } = out;
    const duplicate = out.status === "cancel_requested" && out.duplicate;
    if (!duplicate) {
      yield* deps.auditLog.record({
        actor,
        action: status === "cancelled" ? "run.cancelled" : "run.cancel_requested",
        resourceType,
        resourceId: runId,
        detail: { fromStatus, reason: reason ?? null },
      });
    }
    return { status, fromStatus, duplicate };
  });
