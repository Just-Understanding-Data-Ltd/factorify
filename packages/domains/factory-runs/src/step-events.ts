/**
 * What is known of a run's steps for good. The journal forgets a run after a time, and these events do not: which try
 * of a step began, what it took of its worker, and how it ended.
 */
import type { StartStepInput, StopStepInput } from "@factorify/sdk/protocol";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { appendFactoryEvent } from "./factory-event-log";
import { makeFactoryEventEnvelope } from "./instrumentation";
import type { FactoryEventEnvelope } from "./instrumentation-schema";

/** What the event of a step's start says. An older worker does not tell what the step needs. */
export const stepStart = ({ kind, attempt, needs, resources }: StartStepInput): FactoryEventEnvelope["payload"] => ({
  kind,
  attempt,
  ...(needs ? { needs: JSON.stringify(needs) } : {}),
  ...(resources ? { resources: JSON.stringify(resources) } : {}),
});

/**
 * Record, inside the caller's transaction, how long a step had run that was stopped before it ended. Returns the event
 * the first time that an attempt says it. An older worker does not.
 */
export const recordStepStopped = (
  db: ControlPlaneSqlite,
  run: { readonly factory_id: string; readonly queue_id: string },
  { runId, attempt, name, durationMs, costMillicents }: StopStepInput,
  { workerId, at }: { readonly workerId: string; readonly at: string },
): FactoryEventEnvelope | undefined => {
  if (durationMs === undefined) return undefined;
  const { event, inserted } = appendFactoryEvent(
    db,
    makeFactoryEventEnvelope({
      eventId: `evt_stopped_${runId}_a${attempt}_${name}`,
      eventType: "run_stage_stopped",
      actor: `worker:${workerId}`,
      runId,
      factoryId: run.factory_id,
      queueId: run.queue_id,
      stageId: name,
      workerId,
      occurredAt: at,
      payload: { attempt, durationMs, costMillicents },
    }),
  );
  return inserted ? event : undefined;
};
