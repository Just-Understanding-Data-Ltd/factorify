import { Effect } from "effect";
import type { AnnotationVerdict } from "@factorify/sdk/protocol";
import type { ControlPlaneDeps } from "../platform/use-case";

/** Tell whoever audits or follows a run that something was said about it. */
export const announceAnnotation = (
  deps: Pick<ControlPlaneDeps, "auditLog" | "instrumentation" | "bus">,
  said: { readonly runId: string; readonly factoryId: string; readonly verdict: AnnotationVerdict; readonly reviewer: string; readonly tags?: ReadonlyArray<string> | undefined },
) =>
  Effect.gen(function* () {
    const { runId, factoryId, verdict, reviewer, tags = [] } = said;
    yield* deps.auditLog.record({ actor: reviewer, action: "annotation.created", resourceType: "run", resourceId: runId, detail: { verdict } });
    yield* deps.instrumentation.emit({ eventType: "annotation_recorded", actor: reviewer, runId, factoryId, payload: { verdict, tagCount: tags.length } });
    deps.bus.emit("annotation.created", { runId, verdict });
  });
