import type { ArmStatus } from "@factorify/sdk/factory-settings";
import { Effect } from "effect";
import type { ControlPlaneDeps } from "../platform/use-case";

/** Tell whoever audits or follows the arms that an operator switched one on or off. */
export const announceArmStatus = (deps: Pick<ControlPlaneDeps, "auditLog" | "instrumentation">, changed: { readonly armId: string; readonly status: ArmStatus }) =>
  Effect.gen(function* () {
    const { armId, status } = changed;
    yield* deps.auditLog.record({ actor: "operator", action: "bandit.status_updated", resourceType: "bandit", resourceId: armId, detail: { status } });
    yield* deps.instrumentation.emit({ eventType: "bandit_arm_status_changed", actor: "operator", payload: { armId, status } });
  });
