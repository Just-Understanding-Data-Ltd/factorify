/** Starting a child run: what the spawn needs from other domains, and what is announced once it commits. */
import { Effect } from "effect";
import { resolveRunArm } from "@tx-agent-kit/bandit-arms";
import type { FactorifyConfig } from "@tx-agent-kit/config";
import type { ChildRunSpawnContext, SpawnedChildRun } from "@tx-agent-kit/factory-runs";
import { ensureIntakeQueue } from "@tx-agent-kit/queues";
import type { EventBus } from "./adapters";
import type { SqliteDb } from "./db/sqlite";
import type { Instrumentation } from "./instrumentation";
import type { ControlPlaneError } from "./schemas";

export const childSpawnContext = (orm: SqliteDb["orm"], runs: FactorifyConfig["runs"], at: string): ChildRunSpawnContext => ({
  maxChildrenPerRun: runs.maxChildrenPerRun,
  defaultParentClosePolicy: runs.parentClosePolicy,
  resolveArm: (factoryId, armRef) => resolveRunArm(orm, factoryId, armRef),
  ensureQueue: (queueId) => ensureIntakeQueue(orm, { id: queueId, maxConcurrency: 3, cwnd: 1, ssthresh: 3, updatedAt: at }),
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
