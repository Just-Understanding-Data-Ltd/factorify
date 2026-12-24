import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { type FactoryEventSource, type FactoryEventType, FactoryEventTypeSchema, makeFactoryEventEnvelope } from "@domains/factory-runs";
import { factoryEvents } from "@domains/factory-runs/schema";
import { createFactoryEventsFactory, insertRuns } from "@domains/factory-runs/testing";
import { tempDir } from "@factorify/testing/testing";
import { createConfigStore } from "./platform/config-store";
import { backupDatabase, checkHealth } from "./features/admin/use-cases";
import { listApprovals, resolveApproval } from "./features/approvals/use-cases";
import { listRuns } from "./features/run-telemetry/use-cases";
import { eventLog, ingestEvent } from "./features/events/use-cases";
import { createQueue, drainQueue, listQueues, pauseQueue, pushCsvToQueue, pushToQueue, resumeQueue } from "./features/queues/use-cases";
import { recordRunStreamItem } from "./features/run-transcripts/use-cases";
import {
  claimRun,
  deregisterWorker,
  drainWorker,
  heartbeatWorker,
  listWorkers,
  registerWorker,
  renewWorkerLease,
  resumeWorker,
} from "./features/workers/use-cases";
import { addFactories, openFactoryTestDeps } from "./workflows/run-workflow/testing";
import { sendRunSignal } from "./features/workflow-signals/use-cases";
import type { ControlPlaneDeps } from "./platform/use-case";
import { addQueue, failureCode } from "./platform/testing";

const setup = (configToml?: string) => Effect.gen(function* () {
  const dir = tempDir();
  if (configToml !== undefined) writeFileSync(join(dir, "config.toml"), configToml);
  const configStore = yield* createConfigStore(join(dir, "config.toml"));
  const { deps, events } = yield* openFactoryTestDeps(configStore);
  yield* addQueue(deps, "default", 4);
  return { deps, events };
});

/** The audit entries for one resource, sorted: entries written in the same millisecond have no order. */
const auditOf = (deps: ControlPlaneDeps, resourceId: string) =>
  Effect.map(deps.auditLog.page({ limit: 200 }), (rows) => rows
    .filter((row) => row.resource_id === resourceId)
    .map((row) => `${row.actor} ${row.action}`)
    .sort());

const register = { workerId: "w1", hostSlug: "studio", name: "Studio 1", capabilities: ["video"], workflows: ["article@1"] };

describe("worker use cases", () => {
  it.effect("registers, beats, claims, drains and deregisters a worker, auditing each change", () => Effect.gen(function* () {
    const { deps, events } = yield* setup();
    yield* registerWorker.run(deps, register);
    expect((yield* heartbeatWorker.run(deps, { workerId: "w1", inFlight: 0 })).ok).toBe(true);
    expect((yield* claimRun.run(deps, { workerId: "w1" })).job).toBeNull();
    const load = { queues: [{ name: "agent", resource: "provider", limit: 4, slots: 4, running: 1, waiting: 0 }], cpuBusy: 0.2 } as const;
    yield* heartbeatWorker.run(deps, { workerId: "w1", inFlight: 1, load });
    expect((yield* listWorkers.run(deps, {})).workers).toMatchObject([{ worker_id: "w1", load }]);

    expect(yield* drainWorker.run(deps, { workerId: "w1", caller: "worker" })).toEqual({ ok: true, status: "draining" });
    yield* drainWorker.run(deps, { workerId: "w1", caller: "operator" });
    yield* deregisterWorker.run(deps, { workerId: "w1" });

    // The worker token is shared, so a drain through it names the token, not the drained worker:
    // an operator's CLI sends the same token when it drains someone else's worker.
    expect(yield* auditOf(deps, "w1")).toEqual([
      "operator worker.drained",
      "worker-token worker.drained",
      "worker:w1 worker.deregistered",
      "worker:w1 worker.registered",
    ]);
    expect(events.map((e) => e.type).filter((t) => t.startsWith("worker."))).toEqual([
      "worker.registered",
      "worker.heartbeat",
      "worker.heartbeat",
      "worker.draining",
      "worker.draining",
      "worker.deregistered",
    ]);
  }));

  // Claiming leased a run for the configured [workers] lease TTL (up to 3600 s), but renewing
  // capped it at 600 s while still reporting the configured TTL, so a 30-minute lease shrank to
  // 10 minutes on its first renewal.
  it.effect("renews a lease for the same TTL the claim granted and reports what it granted", () => Effect.gen(function* () {
    const { deps } = yield* setup("[workers]\nlease_reclaim_ttl_sec = 1800\n");
    yield* registerWorker.run(deps, register);
    yield* deps.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId: "r1", title: "R", payloadJson: "{}" }] });
    const job = (yield* claimRun.run(deps, { workerId: "w1" })).job;
    expect(job?.id).toBe("r1");
    const leaseSeconds = () => Effect.gen(function* () {
      const row = yield* deps.dispatch.getRun("r1");
      return (Date.parse(row?.lease_expires_at ?? "") - Date.now()) / 1000;
    });
    expect(yield* leaseSeconds()).toBeGreaterThan(1790);

    const attempt = job?.attempts ?? 0;
    const renewed = yield* renewWorkerLease.run(deps, { workerId: "w1", runId: "r1", attempt });
    expect(renewed).toEqual({
      ok: true,
      renewed: true,
      leaseTtlSec: 1800,
      leaseExpiresAt: (yield* deps.dispatch.getRun("r1"))?.lease_expires_at,
      cancelRequested: false,
    });
    expect(yield* leaseSeconds()).toBeGreaterThan(1790);

    // An asked-for TTL is kept within the same bounds, and the answer says what was granted.
    const huge = yield* renewWorkerLease.run(deps, { workerId: "w1", runId: "r1", attempt, leaseTtlSec: 1_000_000 });
    expect(huge.leaseTtlSec).toBe(3600);
    expect(yield* leaseSeconds()).toBeLessThanOrEqual(3600);
  }));

  it.effect("lists the runs each worker holds, and where they are", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    yield* registerWorker.run(deps, register);
    yield* registerWorker.run(deps, { ...register, workerId: "w2" });
    const items = ["r1", "r2"].map((runId) => ({ runId, title: `Film ${runId}`, payloadJson: "{}" }));
    yield* deps.queueAndon.pushBatch("default", { factoryId: "example-editorial", items });
    const held = () => Effect.map(listWorkers.run(deps, {}), ({ workers }) => new Map(workers.map(({ worker_id, holds }) => [worker_id, holds])));
    expect(yield* held()).toEqual(new Map([["w1", []], ["w2", []]]));

    const job = (yield* claimRun.run(deps, { workerId: "w1" })).job;
    yield* deps.runWorkflow.startStep("w1", { runId: job?.id ?? "", attempt: job?.attempts ?? 0, name: "render", kind: "step" });
    expect(yield* held()).toEqual(new Map([["w1", [{ runId: job?.id, title: job?.title, step: "render" }]], ["w2", []]]));
  }));

  it.effect("lists all the runs that a worker holds, however many there are", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    yield* registerWorker.run(deps, register);
    insertRuns(deps.db.orm, ...Array.from({ length: 201 }, (_, n) => ({ id: `r${n}`, status: "running", leased_by_worker: "w1" })));
    expect((yield* listWorkers.run(deps, {})).workers[0]?.holds).toHaveLength(201);
  }));

  it.effect("lets a drained worker take runs again, and leaves any other as it is", () => Effect.gen(function* () {
    const { deps, events } = yield* setup();
    const statusOf = () => Effect.map(listWorkers.run(deps, {}), ({ workers }) => workers[0]?.status);
    yield* registerWorker.run(deps, register);
    yield* drainWorker.run(deps, { workerId: "w1", caller: "worker" });
    expect(yield* resumeWorker.run(deps, { workerId: "w1", caller: "worker" })).toEqual({ ok: true, status: "online" });
    expect(yield* statusOf()).toBe("online");
    expect(yield* auditOf(deps, "w1")).toEqual(["worker-token worker.drained", "worker-token worker.resumed", "worker:w1 worker.registered"]);
    expect(events.map(({ type }) => type).slice(-2)).toEqual(["worker_resumed", "worker.resumed"]);

    const { retry } = deps.configStore.getConfig();
    yield* deps.dispatch.reclaimStaleWorkers({ ttlSec: 60, retry, now: new Date(Date.now() + 3_600_000) });
    expect(yield* resumeWorker.run(deps, { workerId: "w1", caller: "operator" })).toEqual({ ok: true, status: "offline" });
  }));

  it.effect("asks an unknown worker to re-register, and can neither drain nor resume it", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    expect(yield* failureCode(heartbeatWorker.run(deps, { workerId: "ghost", inFlight: 0 }))).toBe("not_found");
    expect(yield* failureCode(drainWorker.run(deps, { workerId: "ghost", caller: "operator" }))).toBe("not_found");
    expect(yield* failureCode(resumeWorker.run(deps, { workerId: "ghost", caller: "operator" }))).toBe("not_found");
  }));
});

describe("queue use cases", () => {
  it.effect("creates a queue with defaults and keeps its spend cap when the id is posted again", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const created = yield* createQueue.run(deps, { id: " intake-a ", spendCapMillicents: 500, maxConcurrency: 99.7 });
    expect(created.queue).toMatchObject({ id: "intake-a", kind: "intake", max_concurrency: 64 });
    expect(created.configPath).toBe(deps.configStore.configPath);

    const reposted = yield* createQueue.run(deps, { id: "intake-a", kind: "resource" });
    expect(reposted.queue).toMatchObject({ kind: "resource", max_concurrency: 64, spend_cap_millicents: 500 });
    expect(readFileSync(created.configPath, "utf8")).toContain("spend_cap_millicents = 500");

    const cleared = yield* createQueue.run(deps, { id: "intake-a", spendCapMillicents: null });
    expect(cleared.queue).toMatchObject({ kind: "resource", spend_cap_millicents: null });
    expect(deps.configStore.getConfig().queues.some((q) => q.id === "intake-a")).toBe(true);
  }));

  it.effect("refuses a queue id outside the allowed characters", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    expect(yield* failureCode(createQueue.run(deps, { id: "bad id/../x" }))).toBe("bad_request");
  }));

  it.effect("refuses a spend cap that config.toml could not give back, and leaves the queue as it was", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    yield* createQueue.run(deps, { id: "intake-a", spendCapMillicents: 500 });
    for (const spendCapMillicents of [-5, 0.5, 1e300]) {
      const { code, message } = yield* Effect.flip(createQueue.execute(deps, { id: "intake-a", spendCapMillicents }));
      expect([code, message]).toEqual(["bad_request", expect.stringContaining("spendCapMillicents")]);
    }
    expect(deps.configStore.getConfig().queues.find(({ id }) => id === "intake-a")?.spendCapMillicents).toBe(500);
    yield* createQueue.execute(deps, { id: "intake-a", spendCapMillicents: 0 });
    expect(deps.configStore.getConfig().queues.find(({ id }) => id === "intake-a")?.spendCapMillicents).toBe(0);
  }));

  it.effect("refuses a push with an item that says more than an item can, and names it", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const push = (item: object) => pushToQueue.execute(deps, { queueId: "default", factoryId: "example-editorial", items: [{ title: "Rivers", payloadJson: "{}" }, { title: "Tides", payloadJson: "{}", ...item }] });
    const { code, message } = yield* Effect.flip(push({ armId: "bold" }));
    expect([code, message]).toEqual(["bad_request", expect.stringMatching(/not armId\. .*\["items"\]\[1\]/s)]);
    expect((yield* deps.dispatch.listQueues({ adaptive: false, repeatedFailures: 3 }))[0]?.queued).toBe(0);
    expect((yield* push({ runId: "tides" })).output).toMatchObject({ enqueued: [expect.any(String), "tides"] });
  }));

  it.effect("pushes a CSV as one run per row, defaulting the arm", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const out = yield* pushCsvToQueue.run(deps, { queueId: "default", factoryId: "example-editorial", csv: "title,angle\nRivers,maps\nMountains,\n" });
    expect(out.enqueued).toHaveLength(2);
    const run0 = yield* deps.dispatch.getRun(out.enqueued[0] ?? "");
    expect(run0?.factory_id).toBe("example-editorial");
  }));

  it.effect("pauses, resumes and drains a queue, and answers not_found for an unknown one", () => Effect.gen(function* () {
    const { deps, events } = yield* setup();
    expect(yield* pauseQueue.run(deps, { queueId: "default" })).toEqual({ ok: true, queueId: "default", status: "paused" });
    expect((yield* resumeQueue.run(deps, { queueId: "default" })).status).toBe("active");
    expect((yield* drainQueue.run(deps, { queueId: "default" })).status).toBe("draining");
    expect((yield* listQueues.run(deps, {})).queues.find((q) => q.id === "default")?.status).toBe("draining");
    expect(yield* auditOf(deps, "default")).toEqual(["operator queue.drain", "operator queue.pause", "operator queue.resume"]);
    expect(events.filter((e) => e.type === "queue.status").map((e) => e.payload["status"])).toEqual([
      "paused",
      "active",
      "draining",
    ]);
    expect(yield* failureCode(pauseQueue.run(deps, { queueId: "missing" }))).toBe("not_found");
  }));
});

/** The events a worker or the CLI may report. A new kind of event fails the test until somebody adds it here or has it refused. */
const ANYONE_MAY_SEND: ReadonlySet<string> = new Set(
  `
  run_created run_stage_started run_stage_completed run_enriched approval_requested approval_resolved
  annotation_recorded review_settings_updated annotation_view_updated worker_booted worker_registered
  worker_lease_renewed worker_lease_lost worker_drained worker_resumed worker_deregistered worker_reclaimed
  queue_batch_pushed queue_paused queue_resumed queue_draining andon_triggered session_upserted
  bandit_arm_selected bandit_arm_created bandit_drift_decayed bandit_arm_status_changed queue_created
  child_workflow_started child_workflow_completed child_workflow_failed attachment_uploaded agent_message_recorded
  session_forked session_compacted workflow_signal_sent schedule_created schedule_updated schedule_triggered
  schedule_skipped schedule_missed schedule_deleted agent_stream_item
  `
    .trim()
    .split(/\s+/),
);

describe("event use cases", () => {
  const envelope = (source: FactoryEventSource, eventType: FactoryEventType) =>
    makeFactoryEventEnvelope({ eventType, source, actor: `${source}:test`, payload: {} });

  // @spec INV-DISPATCH-030
  it.effect("takes from nobody the events that record what the control plane did, which it reads back to decide by", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const refused = FactoryEventTypeSchema.literals.filter((eventType) => !ANYONE_MAY_SEND.has(eventType));
    for (const eventType of refused) {
      for (const source of ["cli", "studio-worker"] as const) {
        const code = yield* failureCode(ingestEvent.run(deps, envelope(source, eventType)));
        expect(code, `${eventType} from ${source}`).toBe("unauthorized");
      }
    }
    // And none in its name.
    expect(yield* failureCode(ingestEvent.run(deps, envelope("control-plane", "run_created")))).toBe("unauthorized");
    expect((yield* eventLog.run(deps, { limit: 50 })).events).toEqual([]);

    const allowed = FactoryEventTypeSchema.literals.filter((eventType) => ANYONE_MAY_SEND.has(eventType));
    expect(allowed).toHaveLength(ANYONE_MAY_SEND.size);
    for (const eventType of allowed) {
      expect(yield* failureCode(ingestEvent.run(deps, envelope("cli", eventType))), eventType).toBe("succeeded");
    }
  }));

  it.effect("filters the log by type, up to the limit, also by one that only an older version wrote", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    for (let i = 0; i < 3; i += 1) yield* ingestEvent.run(deps, envelope("cli", "andon_triggered"));
    const filter = { eventType: "andon_triggered" };
    expect((yield* eventLog.run(deps, { ...filter, limit: 1 })).events).toHaveLength(1);
    const page = yield* eventLog.run(deps, { ...filter, limit: 50 });
    expect(page.events).toHaveLength(3);
    // And nothing of the rest of the log, which only grows: to count it holds up everybody else.
    expect(Object.keys(page).sort()).toEqual(["events", "hasMore", "nextCursor"]);
    deps.db.orm.insert(factoryEvents).values(createFactoryEventsFactory({ event_type: "activity_completed" })).run();
    expect((yield* eventLog.run(deps, { eventType: "activity_completed, andon_triggered", limit: 50 })).events).toHaveLength(4);
  }));

  // The log is kept for ever, and a run's page shows its newest: these came every few seconds, and hid whatever else happened.
  it.effect("logs no piece of an answer and no renewal of a lease, but that a lease was lost", () => Effect.gen(function* () {
    const { deps, events } = yield* setup();
    yield* registerWorker.run(deps, register);
    yield* deps.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId: "r1", title: "R", payloadJson: "{}" }] });
    const attempt = (yield* claimRun.run(deps, { workerId: "w1" })).job?.attempts ?? 0;
    const logged = () => Effect.map(eventLog.run(deps, { limit: 200 }), ({ events }) => events.map(({ event_type }) => event_type));
    const before = yield* logged();
    // One of each every 30 seconds, for an hour.
    for (let n = 0; n < 120; n += 1) {
      yield* recordRunStreamItem.run(deps, { runId: "r1", sessionId: "s1", stageId: "draft", itemId: "answer", itemType: "message_delta", detailText: "word ", appendDelta: true });
      expect(yield* renewWorkerLease.run(deps, { workerId: "w1", runId: "r1", attempt })).toMatchObject({ renewed: true });
    }
    expect(yield* logged()).toEqual(before);
    // An open page still hears of each piece.
    expect(events.filter(({ type }) => type === "agent.stream")).toHaveLength(120);

    expect(yield* renewWorkerLease.run(deps, { workerId: "w1", runId: "r1", attempt: attempt + 1 })).toMatchObject({ renewed: false });
    expect(yield* logged()).toEqual(["worker_lease_lost", ...before]);
  }));
});

describe("approval and admin use cases", () => {
  it.effect("lists no pending approvals on a fresh database and refuses to resolve an unknown gate", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    expect((yield* listApprovals.run(deps, {})).approvals).toEqual([]);
    const code = yield* failureCode(resolveApproval.run(deps, { approvalId: "missing", decision: "approved", reviewer: "operator" }));
    expect(code).toBe("not_found");
  }));

  it.effect("reports health and runs a backup as the operator", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    yield* registerWorker.run(deps, register);
    const health = yield* checkHealth.run(deps, {});
    expect(health).toMatchObject({ ok: true, onlineWorkers: 1, queues: 1, sseSubscribers: 1 });

    const actors: Array<string> = [];
    const backup = (actor: string) =>
      Effect.sync(() => {
        actors.push(actor);
        return { ok: true as const, integrityOk: true as const, r2Key: null, localPath: "/tmp/x.db", prunedCount: 0 };
      });
    expect((yield* backupDatabase.run({ backup }, {})).localPath).toBe("/tmp/x.db");
    expect(actors).toEqual(["operator"]);
  }));
});

// The rubric's own pass mark decides a pass, in judge alignment and in the review queue's disagreement
// filter.
describe("approval verdicts against the rubric's pass mark", () => {
  const seedRun = (deps: ControlPlaneDeps, runId: string, gateId: string) => Effect.gen(function* () {
    yield* deps.queueAndon.pushBatch("default", { factoryId: "f85", items: [{ runId, title: runId, payloadJson: "{}" }] });
    deps.db.raw.prepare(`UPDATE factory_runs SET rubric_score = 82, status = 'waiting-human-review' WHERE id = ?`).run(runId);
    deps.db.raw
      .prepare(
        `INSERT INTO approval_gates (id, run_id, factory_id, gate_id, mode, status, deferred_token, created_at)
         VALUES (?, ?, 'f85', ?, 'needs_human_approve', 'pending', ?, '2026-12-21T00:00:00Z')`,
      )
      .run(`apr_${runId}`, runId, gateId, `deferred:${runId}`);
  });
  const aiPassedFor = (deps: ControlPlaneDeps, runId: string) =>
    deps.db.raw.prepare(`SELECT ai_passed FROM annotations WHERE run_id = ?`).all(runId).map((row) => row["ai_passed"]);

  it.effect("records the AI verdict with the factory rubric's threshold on both approval paths", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    deps.db.raw
      .prepare(`INSERT INTO rubrics (id, name, version, pass_threshold, criteria_json, updated_at) VALUES ('rb85', 'R', '1', 85, '[]', 'now')`)
      .run();
    yield* addFactories(deps.db, "f85");
    deps.db.raw.prepare(`UPDATE factories SET default_rubric_id = 'rb85' WHERE id = 'f85'`).run();
    yield* seedRun(deps, "r-route", "g1");
    yield* seedRun(deps, "r-signal", "g2");

    yield* resolveApproval.run(deps, { approvalId: "apr_r-route", decision: "approved", reviewer: "operator" });
    yield* deps.workflow.sendSignal({
      runId: "r-signal",
      signalName: "human_approval:g2",
      payloadJson: JSON.stringify({ decision: "approved", reviewer: "operator" }),
      limits: deps.configStore.getConfig().runs,
    });
    expect(aiPassedFor(deps, "r-route")).toEqual([0]);
    expect(aiPassedFor(deps, "r-signal")).toEqual([0]);

    // Both runs were approved by a human while scoring below the pass mark: both disagree.
    const disagreements = yield* listRuns.run(deps, { onlyDisagreements: true, unannotatedOnly: false, rootsOnly: false, limit: 50 });
    expect(disagreements.runs.map((r) => r.id).sort()).toEqual(["r-route", "r-signal"]);
  }));

  it.effect("announces the run transitions a decision or a wake records, so live views see them", () => Effect.gen(function* () {
    const { deps, events } = yield* setup();
    yield* addFactories(deps.db, "f85");
    yield* seedRun(deps, "r-route", "g1");
    yield* seedRun(deps, "r-signal", "g2");
    yield* seedRun(deps, "r-wake", "g3");
    deps.db.raw.prepare(`UPDATE factory_runs SET status = 'paused' WHERE id = 'r-wake'`).run();
    const transitionsOf = (runId: string) =>
      events.filter((e) => e.payload["runId"] === runId && e.payload["toStatus"] !== undefined).map((e) => [e.type, e.payload["toStatus"]]);

    yield* resolveApproval.run(deps, { approvalId: "apr_r-route", decision: "approved", reviewer: "operator" });
    yield* sendRunSignal.run(deps, {
      runId: "r-signal",
      signalName: "human_approval:g2",
      payloadJson: JSON.stringify({ decision: "rejected", reviewer: "operator" }),
    });
    yield* sendRunSignal.run(deps, { runId: "r-wake", signalName: "go", wakeRun: true });

    expect(transitionsOf("r-route")).toEqual([["run_transitioned", "queued"]]);
    expect(transitionsOf("r-signal")).toEqual([["run_rejected", "rejected"]]);
    expect(transitionsOf("r-wake")).toEqual([["run_transitioned", "queued"]]);
  }));
});
