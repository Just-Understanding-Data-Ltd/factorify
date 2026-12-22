import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { type FactoryEventType, makeFactoryEventEnvelope } from "@tx-agent-kit/factory-runs";
import { createConfigStore } from "../config-store";
import type { ControlPlaneError } from "../schemas";
import { backupDatabase, checkHealth } from "./admin";
import { listApprovals, resolveApproval } from "./approvals";
import { listRuns } from "./run-telemetry";
import { eventLog, ingestEvent } from "./events";
import { createQueue, drainQueue, listQueues, pauseQueue, pushCsvToQueue, resumeQueue } from "./queues";
import {
  claimRun,
  deregisterWorker,
  drainWorker,
  heartbeatWorker,
  listWorkers,
  registerWorker,
  renewWorkerLease,
} from "./workers";
import { addFactories, openFactoryTestDeps } from "../run-workflow/testing";
import { sendRunSignal } from "./workflow-signals";

// The use cases run straight against an in-memory database: no HTTP server, no ports.
const tempDirs: Array<string> = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const setup = async (configToml?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-uc-ops-"));
  tempDirs.push(dir);
  if (configToml !== undefined) writeFileSync(join(dir, "config.toml"), configToml);
  const configStore = await Effect.runPromise(createConfigStore(join(dir, "config.toml")));
  const { db, deps, events } = await Effect.runPromise(openFactoryTestDeps(configStore));
  await Effect.runPromise(deps.execRepo.ensureQueue("default", "intake", 4));
  return { deps, events, close: () => db.raw.close() };
};

const run = <A>(effect: Effect.Effect<A, ControlPlaneError>) => Effect.runPromise(effect);

/** The error code an effect fails with, or "succeeded". */
const failureCode = async <A>(effect: Effect.Effect<A, ControlPlaneError>): Promise<string> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return "succeeded";
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  return failure?._tag === "Fail" ? failure.error.code : "defect";
};

/** The audit entries for one resource, sorted: entries written in the same millisecond have no order. */
const auditOf = async (deps: Awaited<ReturnType<typeof setup>>["deps"], resourceId: string) =>
  (await run(deps.enterpriseRepo.listAuditKeyset({ limit: 200 }))).items
    .filter((row) => row.resource_id === resourceId)
    .map((row) => `${row.actor} ${row.action}`)
    .sort();

const register = { workerId: "w1", hostSlug: "studio", name: "Studio 1", capabilities: ["video"], workflows: ["article@1"] };

describe("worker use cases", () => {
  it("registers, beats, claims, drains and deregisters a worker, auditing each change", async () => {
    const { deps, events, close } = await setup();
    await run(registerWorker.run(deps, register));
    expect((await run(heartbeatWorker.run(deps, { workerId: "w1", inFlight: 0 }))).ok).toBe(true);
    expect((await run(claimRun.run(deps, { workerId: "w1" }))).job).toBeNull();
    expect((await run(listWorkers.run(deps, {}))).workers.map((w) => w.worker_id)).toEqual(["w1"]);

    expect(await run(drainWorker.run(deps, { workerId: "w1", caller: "worker" }))).toEqual({ ok: true, status: "draining" });
    await run(drainWorker.run(deps, { workerId: "w1", caller: "operator" }));
    await run(deregisterWorker.run(deps, { workerId: "w1" }));

    // The worker token is shared, so a drain through it names the token, not the drained worker:
    // an operator's CLI sends the same token when it drains someone else's worker.
    expect(await auditOf(deps, "w1")).toEqual([
      "operator worker.drained",
      "worker-token worker.drained",
      "worker:w1 worker.deregistered",
      "worker:w1 worker.registered",
    ]);
    expect(events.map((e) => e.type).filter((t) => t.startsWith("worker."))).toEqual([
      "worker.registered",
      "worker.heartbeat",
      "worker.draining",
      "worker.draining",
      "worker.deregistered",
    ]);
    close();
  });

  // Claiming leased a run for the configured [workers] lease TTL (up to 3600 s), but renewing
  // capped it at 600 s while still reporting the configured TTL, so a 30-minute lease shrank to
  // 10 minutes on its first renewal.
  it("renews a lease for the same TTL the claim granted and reports what it granted", async () => {
    const { deps, close } = await setup("[workers]\nlease_reclaim_ttl_sec = 1800\n");
    await run(registerWorker.run(deps, register));
    await run(deps.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId: "r1", title: "R", payloadJson: "{}" }] }));
    const job = (await run(claimRun.run(deps, { workerId: "w1" }))).job;
    expect(job?.id).toBe("r1");
    const leaseSeconds = async () => {
      const row = await run(deps.execRepo.getRun("r1"));
      return (Date.parse(row?.lease_expires_at ?? "") - Date.now()) / 1000;
    };
    expect(await leaseSeconds()).toBeGreaterThan(1790);

    const attempt = job?.attempts ?? 0;
    const renewed = await run(renewWorkerLease.run(deps, { workerId: "w1", runId: "r1", attempt }));
    expect(renewed).toEqual({
      ok: true,
      renewed: true,
      leaseTtlSec: 1800,
      leaseExpiresAt: (await run(deps.execRepo.getRun("r1")))?.lease_expires_at,
      cancelRequested: false,
    });
    expect(await leaseSeconds()).toBeGreaterThan(1790);

    // An asked-for TTL is kept within the same bounds, and the answer says what was granted.
    const huge = await run(renewWorkerLease.run(deps, { workerId: "w1", runId: "r1", attempt, leaseTtlSec: 1_000_000 }));
    expect(huge.leaseTtlSec).toBe(3600);
    expect(await leaseSeconds()).toBeLessThanOrEqual(3600);
    close();
  });

  it("asks an unknown worker to re-register and cannot drain it", async () => {
    const { deps, close } = await setup();
    expect(await failureCode(heartbeatWorker.run(deps, { workerId: "ghost", inFlight: 0 }))).toBe("not_found");
    expect(await failureCode(drainWorker.run(deps, { workerId: "ghost", caller: "operator" }))).toBe("not_found");
    close();
  });
});

describe("queue use cases", () => {
  it("creates a queue with defaults and keeps its spend cap when the id is posted again", async () => {
    const { deps, close } = await setup();
    const created = await run(createQueue.run(deps, { id: " intake-a ", spendCapMillicents: 500, maxConcurrency: 99.7 }));
    expect(created.queue).toMatchObject({ id: "intake-a", kind: "intake", priority_policy: "priority", max_concurrency: 64 });
    expect(created.configPath).toBe(deps.configStore.configPath);

    const reposted = await run(createQueue.run(deps, { id: "intake-a", kind: "resource" }));
    expect(reposted.queue).toMatchObject({ kind: "resource", max_concurrency: 64, spend_cap_millicents: 500 });

    const cleared = await run(createQueue.run(deps, { id: "intake-a", spendCapMillicents: null }));
    expect(cleared.queue.spend_cap_millicents).toBeNull();
    expect(deps.configStore.getConfig().queues.some((q) => q.id === "intake-a")).toBe(true);
    close();
  });

  it("refuses a queue id outside the allowed characters", async () => {
    const { deps, close } = await setup();
    expect(await failureCode(createQueue.run(deps, { id: "bad id/../x" }))).toBe("bad_request");
    close();
  });

  it("pushes a CSV as one run per row, defaulting the factory and arm", async () => {
    const { deps, close } = await setup();
    const out = await run(pushCsvToQueue.run(deps, { queueId: "default", csv: "title,angle\nRivers,maps\nMountains,\n" }));
    expect(out.enqueued).toHaveLength(2);
    const run0 = await run(deps.execRepo.getRun(out.enqueued[0] ?? ""));
    expect(run0?.factory_id).toBe("example-editorial");
    close();
  });

  it("pauses, resumes and drains a queue, and answers not_found for an unknown one", async () => {
    const { deps, events, close } = await setup();
    expect(await run(pauseQueue.run(deps, { queueId: "default" }))).toEqual({ ok: true, queueId: "default", status: "paused" });
    expect((await run(resumeQueue.run(deps, { queueId: "default" }))).status).toBe("active");
    expect((await run(drainQueue.run(deps, { queueId: "default" }))).status).toBe("draining");
    expect((await run(listQueues.run(deps, {}))).queues.find((q) => q.id === "default")?.status).toBe("draining");
    expect(await auditOf(deps, "default")).toEqual(["operator queue.drain", "operator queue.pause", "operator queue.resume"]);
    expect(events.filter((e) => e.type === "queue.status").map((e) => e.payload["status"])).toEqual([
      "paused",
      "active",
      "draining",
    ]);
    expect(await failureCode(pauseQueue.run(deps, { queueId: "missing" }))).toBe("not_found");
    close();
  });
});

describe("event use cases", () => {
  const envelope = (source: "cli" | "workbench" | "control-plane", eventType: FactoryEventType) =>
    makeFactoryEventEnvelope({ eventType, source, actor: `${source}:test`, payload: {} });

  it("ingests worker and CLI events only from a caller that may act as a worker", async () => {
    const { deps, close } = await setup();
    expect(await failureCode(ingestEvent.run(deps, { ...envelope("cli", "run_created"), caller: "operator" }))).toBe(
      "unauthorized",
    );
    expect(await failureCode(ingestEvent.run(deps, { ...envelope("cli", "run_created"), caller: "local" }))).toBe("succeeded");
    expect(await failureCode(ingestEvent.run(deps, { ...envelope("cli", "run_created"), caller: "worker" }))).toBe("succeeded");
    close();
  });

  it("never ingests control-plane events and only ui_* events from the workbench", async () => {
    const { deps, close } = await setup();
    expect(
      await failureCode(ingestEvent.run(deps, { ...envelope("control-plane", "run_created"), caller: "worker" })),
    ).toBe("unauthorized");
    expect(await failureCode(ingestEvent.run(deps, { ...envelope("workbench", "run_created"), caller: "operator" }))).toBe(
      "unauthorized",
    );
    expect(await failureCode(ingestEvent.run(deps, { ...envelope("workbench", "ui_page_viewed"), caller: "operator" }))).toBe(
      "succeeded",
    );
    close();
  });

  // @spec INV-DISPATCH-030
  it("takes from nobody the events that record what the control plane did, which it reads back to decide by", async () => {
    const { deps, close } = await setup();
    for (const eventType of ["run_reset", "run_history_pruned", "run_passed", "run_cancel_requested", "queue_limit_changed"] as const) {
      expect(await failureCode(ingestEvent.run(deps, { ...envelope("cli", eventType), caller: "worker" })), eventType).toBe("unauthorized");
    }
    expect((await run(eventLog.run(deps, {}))).events).toEqual([]);
    close();
  });

  it("pages the log with a whole-number limit, falling back to 50 for anything else", async () => {
    const { deps, close } = await setup();
    for (let i = 0; i < 3; i += 1) {
      await run(ingestEvent.run(deps, { ...envelope("workbench", "ui_page_viewed"), caller: "operator" }));
    }
    const filter = { eventType: "ui_page_viewed" };
    expect((await run(eventLog.run(deps, { ...filter, limit: "2.9" }))).events).toHaveLength(2);
    expect((await run(eventLog.run(deps, { ...filter, limit: 1 }))).events).toHaveLength(1);
    expect((await run(eventLog.run(deps, { ...filter, limit: "-4" }))).events).toHaveLength(3);
    const page = await run(eventLog.run(deps, filter));
    expect(page.countsByType).toContainEqual({ event_type: "ui_page_viewed", cnt: 3 });
    close();
  });
});

describe("approval and admin use cases", () => {
  it("lists no pending approvals on a fresh database and refuses to resolve an unknown gate", async () => {
    const { deps, close } = await setup();
    expect((await run(listApprovals.run(deps, {}))).approvals).toEqual([]);
    const code = await failureCode(
      resolveApproval.run(deps, { approvalId: "missing", decision: "approved", reviewer: "operator" }),
    );
    expect(code).toBe("not_found");
    close();
  });

  it("reports health and runs a backup as the operator", async () => {
    const { deps, close } = await setup();
    await run(registerWorker.run(deps, register));
    const health = await run(checkHealth.run(deps, {}));
    expect(health).toMatchObject({ ok: true, onlineWorkers: 1, queues: 1, sseSubscribers: 1 });

    const actors: Array<string> = [];
    const backup = (actor: string) =>
      Effect.sync(() => {
        actors.push(actor);
        return { ok: true as const, integrityOk: true as const, r2Key: null, localPath: "/tmp/x.db", prunedCount: 0 };
      });
    expect((await run(backupDatabase.run({ backup }, {}))).localPath).toBe("/tmp/x.db");
    expect(actors).toEqual(["operator"]);
    close();
  });
});

// A human verdict was compared with an AI verdict of "rubric score >= 80" in two copies of the
// approval code, while the rubric's own pass mark (pass_threshold, default 85) decides a pass. A
// run scoring 82 on an 85 rubric counted as an AI pass, skewing judge alignment, and the review
// queue's disagreement filter used the same 80.
describe("approval verdicts against the rubric's pass mark", () => {
  const seedRun = async (deps: Awaited<ReturnType<typeof setup>>["deps"], runId: string, gateId: string) => {
    await run(deps.queueAndon.pushBatch("default", { factoryId: "f85", items: [{ runId, title: runId, payloadJson: "{}" }] }));
    deps.db.raw.prepare(`UPDATE factory_runs SET rubric_score = 82, status = 'waiting-human-review' WHERE id = ?`).run(runId);
    deps.db.raw
      .prepare(
        `INSERT INTO approval_gates (id, run_id, factory_id, gate_id, mode, status, deferred_token, created_at)
         VALUES (?, ?, 'f85', ?, 'needs_human_approve', 'pending', ?, '2026-12-21T00:00:00Z')`,
      )
      .run(`apr_${runId}`, runId, gateId, `deferred:${runId}`);
  };
  const aiPassedFor = (deps: Awaited<ReturnType<typeof setup>>["deps"], runId: string) =>
    deps.db.raw.prepare(`SELECT ai_passed FROM annotations WHERE run_id = ?`).all(runId).map((row) => row["ai_passed"]);

  it("records the AI verdict with the factory rubric's threshold on both approval paths", async () => {
    const { deps, close } = await setup();
    deps.db.raw
      .prepare(`INSERT INTO rubrics (id, name, version, pass_threshold, criteria_json, updated_at) VALUES ('rb85', 'R', '1', 85, '[]', 'now')`)
      .run();
    await run(addFactories(deps.db, "f85"));
    deps.db.raw.prepare(`UPDATE factories SET default_rubric_id = 'rb85' WHERE id = 'f85'`).run();
    await seedRun(deps, "r-route", "g1");
    await seedRun(deps, "r-signal", "g2");

    await run(resolveApproval.run(deps, { approvalId: "apr_r-route", decision: "approved", reviewer: "operator" }));
    await run(
      deps.workflow.sendSignal({
        runId: "r-signal",
        signalName: "human_approval:g2",
        payloadJson: JSON.stringify({ decision: "approved", reviewer: "operator" }),
      }),
    );
    expect(aiPassedFor(deps, "r-route")).toEqual([0]);
    expect(aiPassedFor(deps, "r-signal")).toEqual([0]);

    // Both runs were approved by a human while scoring below the pass mark: both disagree.
    const disagreements = await run(listRuns.run(deps, { onlyDisagreements: true, unannotatedOnly: false, rootsOnly: false, limit: 50 }));
    expect(disagreements.runs.map((r) => r.id).sort()).toEqual(["r-route", "r-signal"]);
    close();
  });

  it("announces the run transitions a decision or a wake records, so live views see them", async () => {
    const { deps, events, close } = await setup();
    await run(addFactories(deps.db, "f85"));
    await seedRun(deps, "r-route", "g1");
    await seedRun(deps, "r-signal", "g2");
    await seedRun(deps, "r-wake", "g3");
    deps.db.raw.prepare(`UPDATE factory_runs SET status = 'paused' WHERE id = 'r-wake'`).run();
    const transitionsOf = (runId: string) =>
      events.filter((e) => e.payload["runId"] === runId && e.payload["toStatus"] !== undefined).map((e) => [e.type, e.payload["toStatus"]]);

    await run(resolveApproval.run(deps, { approvalId: "apr_r-route", decision: "approved", reviewer: "operator" }));
    await run(
      sendRunSignal.run(deps, {
        runId: "r-signal",
        signalName: "human_approval:g2",
        payloadJson: JSON.stringify({ decision: "rejected", reviewer: "operator" }),
      }),
    );
    await run(sendRunSignal.run(deps, { runId: "r-wake", signalName: "go", wakeRun: true }));

    expect(transitionsOf("r-route")).toEqual([["run_transitioned", "queued"]]);
    expect(transitionsOf("r-signal")).toEqual([["run_rejected", "rejected"]]);
    expect(transitionsOf("r-wake")).toEqual([["run_transitioned", "queued"]]);
    close();
  });
});
