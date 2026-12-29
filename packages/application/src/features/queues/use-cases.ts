/**
 * Queues: intake and resource queues, pushing work onto them (JSON, CSV or de-duplicated topic
 * proposals) and pausing, resuming or draining them. Every change is audited and announced.
 */
import { Effect } from "effect";
import { inputFromTexts } from "@domains/factory-runs";
import { summarizeQueueSaturation } from "@domains/queues";
import { proposeUniqueTopics } from "../../workflows/propose-topics";
import { queueRules } from "../../workflows/queue-limit";
import { parseCsvToItems } from "../../workflows/queues-andon";
import { type ControlPlaneDeps, refuse, useCase } from "../../platform/use-case";
import * as contract from "./contract";

const QUEUE_ID = /^[a-zA-Z0-9._:-]{1,64}$/;

export const listQueues = useCase({
  ...contract.listQueues,
  deps: ["dispatch", "configStore"],
  run: (deps) => deps.dispatch.listQueues(queueRules(deps.configStore.getConfig())).pipe(Effect.map((queues) => ({ queues }))),
});

export const queueSaturation = useCase({
  ...contract.queueSaturation,
  deps: ["dispatch", "workerRegistry", "configStore"],
  run: (deps, { watermark }) =>
    Effect.gen(function* () {
      const config = deps.configStore.getConfig();
      const queues = yield* deps.dispatch.listQueues(queueRules(config));
      const workers = yield* deps.workerRegistry.list();
      return summarizeQueueSaturation({
        queues,
        workers,
        repeatedFailures: config.alerts.andonConsecutiveFailures,
        watermark,
      });
    }),
});

export const createQueue = useCase({
  ...contract.createQueue,
  deps: ["dispatch", "configStore", "auditLog", "instrumentation", "bus"],
  run: (deps, body) =>
    Effect.gen(function* () {
      const queueId = body.id.trim();
      if (!QUEUE_ID.test(queueId)) {
        return yield* refuse("bad_request", `Queue id must match ${QUEUE_ID}`);
      }
      // What the request leaves out keeps its value, so posting an id again cannot silently drop its spend cap.
      const queue = yield* deps.dispatch.createOrUpdateQueue({
        ...body,
        id: queueId,
        maxConcurrency: body.maxConcurrency === undefined ? undefined : Math.max(1, Math.min(64, Math.floor(body.maxConcurrency))),
      });
      const { kind, max_concurrency: maxConcurrency, spend_cap_millicents: spendCapMillicents } = queue;
      yield* deps.configStore.syncQueueToToml({ id: queueId, kind, maxConcurrency, spendCapMillicents });
      yield* deps.auditLog.record({
        actor: "operator",
        action: "queue.created",
        resourceType: "queue",
        resourceId: queueId,
        detail: { kind, maxConcurrency, spendCapMillicents },
      });
      yield* deps.instrumentation.emit({
        eventType: "queue_created",
        actor: "operator",
        queueId,
        payload: { kind, maxConcurrency, spendCapMillicents },
      });
      deps.bus.emit("queue.created", { queueId, kind, maxConcurrency, spendCapMillicents });
      return { ok: true as const, queue, configSynced: true as const, configPath: deps.configStore.configPath };
    }),
});

export const pushToQueue = useCase({
  ...contract.pushToQueue,
  deps: ["queueAndon"],
  run: (deps, { queueId, ...body }) =>
    deps.queueAndon.pushBatch(queueId, body).pipe(Effect.map((out) => ({ ok: true as const, ...out }))),
});

export const pushCsvToQueue = useCase({
  ...contract.pushCsvToQueue,
  deps: ["db", "queueAndon"],
  run: (deps, { queueId, csv, factoryId, armId, workspaceId }) =>
    Effect.gen(function* () {
      const items = yield* parseCsvToItems(csv, inputFromTexts(deps.db.orm, factoryId));
      const out = yield* deps.queueAndon.pushBatch(queueId, { factoryId, ...(armId ? { armId } : {}), workspaceId, items });
      return { ok: true as const, ...out };
    }),
});

export const proposeTopics = useCase({
  ...contract.proposeTopics,
  deps: ["db", "configStore", "auditLog", "instrumentation", "bus"],
  run: (deps, { queueId, ...body }) =>
    Effect.gen(function* () {
      const out = yield* proposeUniqueTopics(deps, queueId, body);
      for (const accepted of out.accepted) {
        yield* deps.instrumentation.emit({
          eventType: "run_created",
          actor: "operator",
          runId: accepted.runId,
          factoryId: body.factoryId,
          queueId,
          payload: { title: accepted.title, topicHash: accepted.topicHash, via: "propose-topics", ...(body.workspaceId === undefined ? {} : { workspaceId: body.workspaceId }) },
        });
      }
      yield* deps.auditLog.record({
        actor: "operator",
        action: "topics.proposed",
        resourceType: "queue",
        resourceId: queueId,
        detail: { accepted: out.accepted.length, rejected: out.rejected.length },
      });
      deps.bus.emit("queue.pushed", { queueId, count: out.accepted.length });
      return { ok: true as const, queueId, ...out };
    }),
});

const QUEUE_TRANSITIONS = {
  pause: { status: "paused", eventType: "queue_paused" },
  resume: { status: "active", eventType: "queue_resumed" },
  drain: { status: "draining", eventType: "queue_draining" },
} as const;

const setQueueStatus = (
  deps: Pick<ControlPlaneDeps, "dispatch" | "auditLog" | "instrumentation" | "bus">,
  queueId: string,
  action: keyof typeof QUEUE_TRANSITIONS,
) =>
  Effect.gen(function* () {
    const { status, eventType } = QUEUE_TRANSITIONS[action];
    const updated = yield* deps.dispatch.setQueueStatus(queueId, status);
    if (!updated) {
      return yield* refuse("not_found", `Queue "${queueId}" not found`);
    }
    yield* deps.auditLog.record({
      actor: "operator",
      action: `queue.${action}`,
      resourceType: "queue",
      resourceId: queueId,
      detail: { status },
    });
    yield* deps.instrumentation.emit({ eventType, actor: "operator", queueId, payload: { status } });
    deps.bus.emit("queue.status", { queueId, status });
    return { ok: true as const, queueId, status };
  });

const queueStatusDeps = ["dispatch", "auditLog", "instrumentation", "bus"] as const;

export const pauseQueue = useCase({
  ...contract.pauseQueue,
  deps: queueStatusDeps,
  run: (deps, { queueId }) => setQueueStatus(deps, queueId, "pause"),
});

export const resumeQueue = useCase({
  ...contract.resumeQueue,
  deps: queueStatusDeps,
  run: (deps, { queueId }) => setQueueStatus(deps, queueId, "resume"),
});

export const drainQueue = useCase({
  ...contract.drainQueue,
  deps: queueStatusDeps,
  run: (deps, { queueId }) => setQueueStatus(deps, queueId, "drain"),
});

export const queueUseCases = [
  listQueues,
  queueSaturation,
  createQueue,
  pushToQueue,
  pushCsvToQueue,
  proposeTopics,
  pauseQueue,
  resumeQueue,
  drainQueue,
] as const;
