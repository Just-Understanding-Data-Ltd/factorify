import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { mergeFactorifyConfig } from "@tx-agent-kit/config";
import type { SqliteDb } from "../db/sqlite";
import { abortedAttemptReport, leaseRenewalAbort } from "../worker-runtime";
import { controlPlaneUseCases } from "./index";
import { openFactoryTestDeps } from "../run-workflow/testing";
import { failureCode, fixedConfigStore } from "./testing";
import { registerWorker, renewWorkerLease } from "./workers";

// Worker calls on a claimed run, run through each use case's full pipeline (precondition, input
// decoding, handler) as every adapter runs them, against the exact production DDL.

/** A hash of every table's rows, so "changed nothing" covers the whole database. */
const databaseHash = (db: SqliteDb): string =>
  createHash("sha256")
    .update(
      JSON.stringify(
        db.raw
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
          .all()
          .map((row) => db.raw.prepare(`SELECT * FROM "${String(row.name)}" ORDER BY rowid`).all()),
      ),
    )
    .digest("hex");

const execute = (deps: Awaited<ReturnType<typeof setup>>["deps"], id: string, raw: object) => {
  const useCase = controlPlaneUseCases.find((candidate) => candidate.id === id);
  if (!useCase) throw new Error(`No use case ${id}`);
  return useCase.execute(deps, raw);
};

/** Worker w1 holds attempt 1 of run_a, which has a buffered signal waiting to be awaited. */
const setup = async () => {
  const testDeps = await Effect.runPromise(openFactoryTestDeps());
  const { deps } = testDeps;
  await Effect.runPromise(deps.execRepo.ensureQueue("default", "intake", 4));
  await Effect.runPromise(
    deps.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId: "run_a", title: "A", payloadJson: "{}" }] }),
  );
  await Effect.runPromise(execute(deps, "workers.register", { workerId: "w1", hostSlug: "studio", name: "Studio", capabilities: [], workflows: ["article@1"] }));
  await Effect.runPromise(execute(deps, "workers.claim", { workerId: "w1" }));
  await Effect.runPromise(execute(deps, "signals.send", { runId: "run_a", signalName: "go", payloadJson: "{}" }));
  return testDeps;
};

/** Every worker call on a run, completion last since it ends the attempt. */
const WITHOUT_ATTEMPT: ReadonlyArray<readonly [string, object]> = [
  ["workers.renewLease", { workerId: "w1", runId: "run_a", leaseTtlSec: 120 }],
  ["runs.recordActivity", { runId: "run_a", stageId: "script", activityName: "write", status: "running", workerId: "w1" }],
  ["signals.await", { runId: "run_a", signalName: "go", workerId: "w1" }],
  ["workers.complete", { workerId: "w1", runId: "run_a", stageId: "script", ok: true, durationMs: 5, costMillicents: 300 }],
];

describe("worker calls name their attempt", () => {
  // @spec INV-DISPATCH-001
  it("refuses a renewal, completion, activity write or signal await without an attempt with bad_request, changing nothing", async () => {
    const { db, deps } = await setup();
    for (const [id, raw] of WITHOUT_ATTEMPT) {
      const before = databaseHash(db);
      expect(await Effect.runPromise(failureCode(execute(deps, id, raw))), id).toBe("bad_request");
      expect(databaseHash(db), id).toBe(before);
    }
    db.raw.close();
  });

  // @spec INV-DISPATCH-001
  it("accepts the same calls once they name the claimed attempt", async () => {
    const { db, deps } = await setup();
    for (const [id, raw] of WITHOUT_ATTEMPT) {
      expect(await Effect.runPromise(failureCode(execute(deps, id, { ...raw, attempt: 1 }))), id).toBe("succeeded");
    }
    db.raw.close();
  });
});

const LeaseExpiry = Schema.Struct({ lease_expires_at: Schema.NullOr(Schema.String) });

const leaseExpiresAt = (db: SqliteDb, runId: string): string | null =>
  Schema.decodeUnknownSync(LeaseExpiry)(db.raw.prepare(`SELECT lease_expires_at FROM factory_runs WHERE id = ?`).get(runId))
    .lease_expires_at;

describe("the lease renewal answer", () => {
  // @spec INV-DISPATCH-005
  it("carries the granted TTL, the new lease_expires_at and cancelRequested, true exactly while a cancel request is pending", async () => {
    const { db, deps } = await setup();
    const renew = () => Effect.runPromise(execute(deps, "workers.renewLease", { workerId: "w1", runId: "run_a", attempt: 1, leaseTtlSec: 120 }));

    const plain = await renew();
    expect(plain.output).toEqual({
      ok: true,
      renewed: true,
      leaseTtlSec: 120,
      leaseExpiresAt: leaseExpiresAt(db, "run_a"),
      cancelRequested: false,
    });

    await Effect.runPromise(execute(deps, "runs.cancel", { runId: "run_a", actor: "alice", reason: "stop" }));
    const requested = await renew();
    expect(requested.output).toEqual({
      ok: true,
      renewed: true,
      leaseTtlSec: 120,
      leaseExpiresAt: leaseExpiresAt(db, "run_a"),
      cancelRequested: true,
    });

    // A refused renewal grants nothing: no new expiry, and the run's request is still reported.
    const stale = await Effect.runPromise(
      execute(deps, "workers.renewLease", { workerId: "w1", runId: "run_a", attempt: 2, leaseTtlSec: 120 }),
    );
    expect(stale.output).toEqual({ ok: true, renewed: false, leaseTtlSec: 120, leaseExpiresAt: null, cancelRequested: true });

    // Once the attempt completes the request is consumed, so the run no longer holds one.
    await Effect.runPromise(
      execute(deps, "workers.complete", { workerId: "w1", runId: "run_a", attempt: 1, stageId: "script", ok: true, durationMs: 5 }),
    );
    const after = await renew();
    expect(after.output).toMatchObject({ renewed: false, cancelRequested: false });
    db.raw.close();
  });

  // @spec INV-DISPATCH-005
  it("lets the worker runtime stop the attempt on cancelRequested, and its report ends the run cancelled", async () => {
    const { db, deps } = await setup();
    await Effect.runPromise(execute(deps, "runs.cancel", { runId: "run_a", actor: "alice", reason: "stop" }));
    const renewal = await Effect.runPromise(renewWorkerLease.run(deps, { workerId: "w1", runId: "run_a", attempt: 1 }));
    const reason = leaseRenewalAbort(renewal);
    expect(reason).toBe("cancel_requested");
    if (reason === undefined) throw new Error("Expected the renewal to stop the attempt");

    const report = abortedAttemptReport({ runId: "run_a", attempt: 1 }, { stageId: "script", durationMs: 40 }, reason);
    expect(report).toBeDefined();
    const done = await Effect.runPromise(execute(deps, "workers.complete", { workerId: "w1", ...report }));
    expect(done.output).toMatchObject({ ok: true, status: "cancelled" });
    expect(db.raw.prepare(`SELECT status, leased_by_worker FROM factory_runs WHERE id = 'run_a'`).get()).toEqual({
      status: "cancelled",
      leased_by_worker: null,
    });
    db.raw.close();
  });
});

describe("spend limits on a claim", () => {
  it("carries the per-run cap, the allowed providers and the run's spend so far, only while spend is enforced", async () => {
    const claimWith = async (enforced: boolean) => {
      const config = mergeFactorifyConfig({
        spend: { enforced, perRunMaxMillicents: 5_000, allowedBilledProviders: ["elevenlabs"] },
      });
      const { db, deps } = await Effect.runPromise(openFactoryTestDeps(fixedConfigStore(config)));
      await Effect.runPromise(deps.execRepo.ensureQueue("default", "intake", 4));
      await Effect.runPromise(
        registerWorker.run(deps, { workerId: "w1", hostSlug: "studio", name: "Studio 1", capabilities: [], workflows: ["article@1"] }),
      );
      await Effect.runPromise(
        deps.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId: "run_a", title: "A", payloadJson: "{}" }] }),
      );
      db.raw.prepare(`UPDATE factory_runs SET cost_millicents = 1200 WHERE id = 'run_a'`).run();
      const { output } = await Effect.runPromise(execute(deps, "workers.claim", { workerId: "w1" }));
      db.raw.close();
      return output;
    };
    expect(await claimWith(true)).toMatchObject({
      job: { id: "run_a" },
      spendLimits: { perRunMaxMillicents: 5_000, allowedBilledProviders: ["elevenlabs"], runSpentMillicents: 1_200 },
    });
    expect(await claimWith(false)).not.toHaveProperty("spendLimits");
  });
});

describe("aborted attempt reports", () => {
  // @spec INV-DISPATCH-016
  it("requeues the run when a shutdown report reaches a control plane that still holds the worker's lease", async () => {
    // The worker's deregister failed or timed out, so the run is still leased to it when the
    // report of its stopped attempt arrives: a worker restart must not fail the run.
    const { db, deps } = await setup();
    const report = abortedAttemptReport({ runId: "run_a", attempt: 1 }, { stageId: "script", durationMs: 40, costMillicents: 100 }, "shutdown");
    if (report === undefined) throw new Error("Expected a report for an attempt that spent");
    const done = await Effect.runPromise(execute(deps, "workers.complete", { workerId: "w1", ...report }));
    expect(done.output).toMatchObject({ ok: true, status: "queued" });
    expect(db.raw.prepare(`SELECT status, cost_millicents FROM factory_runs WHERE id = 'run_a'`).get()).toEqual({
      status: "queued",
      cost_millicents: 100,
    });
    db.raw.close();
  });
});
