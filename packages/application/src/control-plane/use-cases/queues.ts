/**
 * Queues: intake and resource queues, pushing work onto them (JSON, CSV or de-duplicated topic
 * proposals) and pausing, resuming or draining them. Every change is audited and announced.
 */
import { Effect } from "effect";
import { queueRules } from "../queue-limit";
import { parseCsvToItems } from "../queues-andon";
import { ControlPlaneError } from "../schemas";
import { type ControlPlaneDeps, useCase } from "../use-case";
import * as contract from "../catalog/queues";

const QUEUE_ID = /^[a-zA-Z0-9._:-]{1,64}$/;

export const listQueues = useCase({
  ...contract.listQueues,
  deps: ["execRepo", "configStore"],
  run: (deps) => deps.execRepo.listQueues(queueRules(deps.configStore.getConfig())).pipe(Effect.map((queues) => ({ queues }))),
});

export const createQueue = useCase({
  ...contract.createQueue,
  deps: ["execRepo", "configStore", "enterpriseRepo", "instrumentation", "bus"],
  run: (deps, body) =>
    Effect.gen(function* () {
      const queueId = body.id.trim();
      if (!QUEUE_ID.test(queueId)) {
        return yield* new ControlPlaneError({
          code: "bad_request",
          message: "Queue id must match /^[a-zA-Z0-9._:-]{1,64}$/",
        });
      }
      // On an existing queue a field the request leaves out keeps its current value (an explicit
      // null still clears the cap), so re-posting an id cannot silently drop its spend cap.
      const existing = yield* deps.execRepo.getQueue(queueId);
      const storedKind = existing?.kind === "resource" ? "resource" : "intake";
      const storedPolicy =
        existing?.priority_policy === "fifo" || existing?.priority_policy === "deadline" ? existing.priority_policy : "priority";
      const config = {
        id: queueId,
        kind: body.kind ?? storedKind,
        maxConcurrency: Math.max(1, Math.min(64, Math.floor(body.maxConcurrency ?? existing?.max_concurrency ?? 3))),
        priorityPolicy: body.priorityPolicy ?? storedPolicy,
        spendCapMillicents:
          body.spendCapMillicents !== undefined ? body.spendCapMillicents : (existing?.spend_cap_millicents ?? null),
      };
      const { kind, maxConcurrency, priorityPolicy, spendCapMillicents } = config;
      const queue = yield* deps.execRepo.createOrUpdateQueue(config);
      yield* deps.configStore.syncQueueToToml(config);
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "queue.created",
        resourceType: "queue",
        resourceId: queueId,
        detail: { kind, maxConcurrency, priorityPolicy, spendCapMillicents },
      });
      yield* deps.instrumentation.emit({
        eventType: "queue_created",
        actor: "operator",
        queueId,
        payload: { kind, maxConcurrency, priorityPolicy, spendCapMillicents },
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
  deps: ["queueAndon"],
  run: (deps, { queueId, csv, factoryId, armId }) =>
    deps.queueAndon
      .pushBatch(queueId, {
        factoryId: factoryId ?? "example-editorial",
        ...(armId ? { armId } : {}),
        items: parseCsvToItems(csv),
      })
      .pipe(Effect.map((out) => ({ ok: true as const, ...out }))),
});

export const proposeTopics = useCase({
  ...contract.proposeTopics,
  deps: ["enterpriseRepo", "instrumentation", "bus"],
  run: (deps, { queueId, ...body }) =>
    Effect.gen(function* () {
      const out = yield* deps.enterpriseRepo.proposeUniqueTopics(queueId, body);
      for (const accepted of out.accepted) {
        yield* deps.instrumentation.emit({
          eventType: "run_created",
          actor: "operator",
          runId: accepted.runId,
          factoryId: body.factoryId,
          queueId,
          payload: { title: accepted.title, topicHash: accepted.topicHash, via: "propose-topics" },
        });
      }
      yield* deps.enterpriseRepo.recordAudit({
        actor: "operator",
        action: "topics.proposed",
        resourceType: "queue",
        resourceId: queueId,
        detail: { accepted: out.accepted.length, rejected: out.rejected.length },
      });
      deps.bus.emit("queue.pushed", { queueId, count: out.accepted.length });
      return { ok: true as const, ...out };
    }),
});

const QUEUE_TRANSITIONS = {
  pause: { status: "paused", eventType: "queue_paused" },
  resume: { status: "active", eventType: "queue_resumed" },
  drain: { status: "draining", eventType: "queue_draining" },
} as const;

const setQueueStatus = (
  deps: Pick<ControlPlaneDeps, "execRepo" | "enterpriseRepo" | "instrumentation" | "bus">,
  queueId: string,
  action: keyof typeof QUEUE_TRANSITIONS,
) =>
  Effect.gen(function* () {
    const { status, eventType } = QUEUE_TRANSITIONS[action];
    const updated = yield* deps.execRepo.setQueueStatus(queueId, status);
    if (updated.changes === 0) {
      return yield* new ControlPlaneError({ code: "not_found", message: `Queue "${queueId}" not found` });
    }
    yield* deps.enterpriseRepo.recordAudit({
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

const queueStatusDeps = ["execRepo", "enterpriseRepo", "instrumentation", "bus"] as const;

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
  createQueue,
  pushToQueue,
  pushCsvToQueue,
  proposeTopics,
  pauseQueue,
  resumeQueue,
  drainQueue,
] as const;
