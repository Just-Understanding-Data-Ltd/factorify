import type { ExternalRef } from "@domains/factory-runs";
import type { ControlPlaneDeps } from "../platform/use-case";

/** Tell whoever follows a run that it made something in another system. */
export const announceExternalRef = (deps: Pick<ControlPlaneDeps, "instrumentation">, ref: ExternalRef, workerId?: string) =>
  deps.instrumentation.emit({
    eventType: "external_ref_recorded",
    actor: workerId === undefined ? "operator" : `worker:${workerId}`,
    runId: ref.run_id,
    factoryId: ref.factory_id,
    ...(ref.step_name === null ? {} : { stageId: ref.step_name }),
    ...(workerId === undefined ? {} : { workerId }),
    payload: { refId: ref.id, system: ref.system, kind: ref.kind, externalId: ref.external_id, publishedAt: ref.published_at },
  });
