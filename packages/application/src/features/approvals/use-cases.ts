/** Approval gates: runs suspended for a human decision, and the reviewer's verdict that resumes them. */
import { Effect } from "effect";
import { namedWorkspace } from "../../platform/contract";
import { useCase } from "../../platform/use-case";
import * as contract from "./contract";

export const listApprovals = useCase({
  ...contract.listApprovals,
  deps: ["workflow"],
  run: (deps, { workspaceId }) => deps.workflow.listPendingApprovals(undefined, namedWorkspace(workspaceId)).pipe(Effect.map((approvals) => ({ approvals }))),
});

export const resolveApproval = useCase({
  ...contract.resolveApproval,
  deps: ["workflow", "auditLog", "instrumentation", "bus"],
  run: (deps, { approvalId, ...input }) =>
    Effect.gen(function* () {
      const { events, ...out } = yield* deps.workflow.resolveApprovalGate(approvalId, input);
      // The decision's run transition committed with it; announce it to live subscribers.
      for (const event of events) deps.instrumentation.announce(event);
      yield* deps.auditLog.record({
        actor: input.reviewer,
        action: "approval.resolved",
        resourceType: "approval",
        resourceId: approvalId,
        detail: { runId: out.runId, decision: input.decision, nextStatus: out.nextStatus },
      });
      yield* deps.instrumentation.emit({
        eventType: "approval_resolved",
        actor: input.reviewer,
        runId: out.runId,
        payload: { approvalId, decision: input.decision, nextStatus: out.nextStatus },
      });
      deps.bus.emit("approval.resolved", {
        approvalId,
        runId: out.runId,
        decision: input.decision,
        nextStatus: out.nextStatus,
      });
      return { ok: true as const, ...out };
    }),
});

export const approvalUseCases = [listApprovals, resolveApproval] as const;
