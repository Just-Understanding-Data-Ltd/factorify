/** Starting a child run: what the spawn needs from other domains, and what is announced once it commits. */
import { Effect } from "effect";
import { currentPacing, resolveRunArm } from "@domains/bandit-arms";
import type { FactorifyConfig } from "@factorify/config";
import type { ChildRunSpawnContext, SpawnedChildRun } from "@domains/factory-runs";
import { ensureIntakeQueue } from "@domains/queues";
import type { EventBus } from "../platform/adapters";
import type { SqliteDb } from "../platform/db/sqlite";
import type { Instrumentation } from "../platform/instrumentation";
import type { ControlPlaneError } from "../platform/schemas";

export const childSpawnContext = (orm: SqliteDb["orm"], { runs, providerPacing }: FactorifyConfig, at: string): ChildRunSpawnContext => ({
  maxChildrenPerRun: runs.maxChildrenPerRun,
  defaultParentClosePolicy: runs.parentClosePolicy,
  resolveArm: (factoryId, armRef) => resolveRunArm(orm, factoryId, armRef, currentPacing(orm, providerPacing, Date.parse(at))),
  ensureQueue: (queueId) => ensureIntakeQueue(orm, { id: queueId, updatedAt: at }),
});

export const announceChildSpawn = (
  deps: { readonly instrumentation: Instrumentation; readonly bus: EventBus },
  child: SpawnedChildRun,
  factoryId: string,
): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    const { childRunId, parentRunId, parentStageId, depth, activityId } = child;
    yield* deps.instrumentation.emit({
      eventType: "child_workflow_started",
      actor: "control-plane",
      runId: parentRunId,
      factoryId,
      stageId: parentStageId,
      payload: { childRunId, depth, activityId },
    });
    yield* deps.instrumentation.emit({
      eventType: "run_created",
      actor: "control-plane",
      runId: childRunId,
      factoryId,
      payload: { parentRunId, parentStageId, depth },
    });
    deps.bus.emit("run.child_spawned", { parentRunId, childRunId, parentStageId });
  });
