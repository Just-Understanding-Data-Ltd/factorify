import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import { run } from "@factorify/testing/testing";
import type { SqliteDb } from "../db/sqlite";
import { abortedAttemptReport, leaseRenewalAbort } from "../worker-runtime";
import { claimForW1, openFactoryTestDeps, openQueuedRunTestDeps, pushRun, registerArticleWorker } from "../run-workflow/testing";
import { addQueue, execute, failureCode, fixedConfigStore } from "./testing";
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

/** Worker w1 holds attempt 1 of run_a. */
const setup = async () => {
  const testDeps = await run(openQueuedRunTestDeps("run_a"));
  await run(claimForW1(testDeps.deps));
  return testDeps;
};

/** Every worker call on a run, completion last since it ends the attempt. */
const WITHOUT_ATTEMPT: ReadonlyArray<readonly [string, object]> = [
  ["workers.renewLease", { workerId: "w1", runId: "run_a", leaseTtlSec: 120 }],
  ["workers.complete", { workerId: "w1", runId: "run_a", stageId: "script", ok: true, durationMs: 5, costMillicents: 300 }],
];

describe("worker calls name their attempt", () => {
  // @spec INV-DISPATCH-001
  it("refuses a renewal or completion without an attempt with bad_request, changing nothing", async () => {
    const { db, deps } = await setup();
    for (const [id, raw] of WITHOUT_ATTEMPT) {
      const before = databaseHash(db);
      expect(await run(failureCode(execute(deps, id, raw))), id).toBe("bad_request");
      expect(databaseHash(db), id).toBe(before);
    }
    db.raw.close();
  });

  // @spec INV-DISPATCH-001
  it("accepts the same calls once they name the claimed attempt", async () => {
    const { db, deps } = await setup();
    for (const [id, raw] of WITHOUT_ATTEMPT) {
      expect(await run(failureCode(execute(deps, id, { ...raw, attempt: 1 }))), id).toBe("succeeded");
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
    const renew = () => run(execute(deps, "workers.renewLease", { workerId: "w1", runId: "run_a", attempt: 1, leaseTtlSec: 120 }));

    const plain = await renew();
    expect(plain.output).toEqual({
      ok: true,
      renewed: true,
      leaseTtlSec: 120,
      leaseExpiresAt: leaseExpiresAt(db, "run_a"),
      cancelRequested: false,
    });

    await run(execute(deps, "runs.cancel", { runId: "run_a", actor: "alice", reason: "stop" }));
    const requested = await renew();
    expect(requested.output).toEqual({
      ok: true,
      renewed: true,
      leaseTtlSec: 120,
      leaseExpiresAt: leaseExpiresAt(db, "run_a"),
      cancelRequested: true,
    });

    // A refused renewal grants nothing: no new expiry, and the run's request is still reported.
    const stale = await run(
      execute(deps, "workers.renewLease", { workerId: "w1", runId: "run_a", attempt: 2, leaseTtlSec: 120 }),
    );
    expect(stale.output).toEqual({ ok: true, renewed: false, leaseTtlSec: 120, leaseExpiresAt: null, cancelRequested: true });

    // Once the attempt completes the request is consumed, so the run no longer holds one.
    await run(
      execute(deps, "workers.complete", { workerId: "w1", runId: "run_a", attempt: 1, stageId: "script", ok: true, durationMs: 5 }),
    );
    const after = await renew();
    expect(after.output).toMatchObject({ renewed: false, cancelRequested: false });
    db.raw.close();
  });

  // @spec INV-DISPATCH-005
  it("lets the worker runtime stop the attempt on cancelRequested, and its report ends the run cancelled", async () => {
    const { db, deps } = await setup();
    await run(execute(deps, "runs.cancel", { runId: "run_a", actor: "alice", reason: "stop" }));
    const renewal = await run(renewWorkerLease.run(deps, { workerId: "w1", runId: "run_a", attempt: 1 }));
    const reason = leaseRenewalAbort(renewal);
    expect(reason).toBe("cancel_requested");
    if (reason === undefined) throw new Error("Expected the renewal to stop the attempt");

    const report = abortedAttemptReport({ runId: "run_a", attempt: 1 }, { stageId: "script", durationMs: 40 }, reason);
    expect(report).toBeDefined();
    const done = await run(execute(deps, "workers.complete", { workerId: "w1", ...report }));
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
      const { db, deps } = await run(openFactoryTestDeps(fixedConfigStore(config)));
      await run(addQueue(deps, "default", 4));
      await run(
        registerWorker.run(deps, { workerId: "w1", hostSlug: "studio", name: "Studio 1", capabilities: [], workflows: ["article@1"] }),
      );
      await run(
        deps.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId: "run_a", title: "A", payloadJson: "{}" }] }),
      );
      db.raw.prepare(`UPDATE factory_runs SET cost_millicents = 1200 WHERE id = 'run_a'`).run();
      const { output } = await run(execute(deps, "workers.claim", { workerId: "w1" }));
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

// @spec INV-WF-039
it("says with a claimed run for how long it is leased, within the bounds of a lease", async () => {
  for (const [leaseReclaimTtlSec, leaseTtlSec] of [
    [120, 120],
    [5, 15],
  ] as const) {
    const { db, deps } = await run(openQueuedRunTestDeps("run_a", fixedConfigStore({ ...defaultFactorifyConfig, workers: { ...defaultFactorifyConfig.workers, leaseReclaimTtlSec } })));
    await run(registerArticleWorker(deps));
    const { output } = await run(execute(deps, "workers.claim", { workerId: "w1" }));
    expect(output).toMatchObject({ job: { id: "run_a" }, leaseTtlSec });
    expect((await run(execute(deps, "workers.claim", { workerId: "w1" }))).output).toEqual({ job: null });
    db.raw.close();
  }
});

describe("aborted attempt reports", () => {
  // @spec INV-DISPATCH-016
  it("requeues the run when a shutdown report reaches a control plane that still holds the worker's lease", async () => {
    // The worker's deregister failed or timed out, so the run is still leased to it when the
    // report of its stopped attempt arrives: a worker restart must not fail the run.
    const { db, deps } = await setup();
    const report = abortedAttemptReport({ runId: "run_a", attempt: 1 }, { stageId: "script", durationMs: 40, costMillicents: 100 }, "shutdown");
    if (report === undefined) throw new Error("Expected a report for an attempt that spent");
    const done = await run(execute(deps, "workers.complete", { workerId: "w1", ...report }));
    expect(done.output).toMatchObject({ ok: true, status: "queued" });
    expect(db.raw.prepare(`SELECT status, cost_millicents FROM factory_runs WHERE id = 'run_a'`).get()).toEqual({
      status: "queued",
      cost_millicents: 100,
    });
    db.raw.close();
  });
});

describe("two processes under one worker name", () => {
  const worker = { workerId: "w1", hostSlug: "studio", name: "w1", capabilities: [], workflows: ["article@1"] };
  /** Process "a" is w1 and holds run_a; run_b waits. */
  const taken = async () => {
    const { db, deps } = await run(openQueuedRunTestDeps("run_a"));
    const call = (operation: string, input: object) => run(execute(deps, `workers.${operation}`, { workerId: "w1", ...input }));
    const refusal = (operation: string, input: object) => run(Effect.flip(execute(deps, `workers.${operation}`, { workerId: "w1", ...input })));
    await call("register", { ...worker, instanceId: "a" });
    expect((await call("claim", { instanceId: "a" })).output).toMatchObject({ job: { id: "run_a" } });
    await run(addQueue(deps, "default", 4));
    await run(pushRun(deps, "run_b"));
    const holder = () => db.raw.prepare(`SELECT status, leased_by_worker FROM factory_runs WHERE id = 'run_a'`).get();
    const instance = () => db.raw.prepare(`SELECT instance_id FROM workers WHERE worker_id = 'w1'`).get()?.["instance_id"];
    const lastHeard = (secondsAgo: number) =>
      db.raw.prepare(`UPDATE workers SET last_heartbeat_at = ?`).run(new Date(Date.now() - secondsAgo * 1000).toISOString());
    return { db, call, refusal, holder, instance, lastHeard };
  };

  // @spec INV-DISPATCH-050
  it("refuses the second one and says what to do, and nothing it asks changes the first one's registration or runs", async () => {
    const { db, call, refusal, holder } = await taken();
    const before = databaseHash(db);
    const refused = await refusal("register", { ...worker, instanceId: "b" });
    expect(refused.code).toBe("conflict");
    expect(refused.message).toBe(
      'Another process is running as the worker "w1". Stop that one, or give this one a name of its own with --name or FACTORIFY_WORKER_NAME',
    );
    expect((await refusal("heartbeat", { inFlight: 0, instanceId: "b" })).code).toBe("not_found");
    expect((await refusal("drain", { instanceId: "b", caller: "worker" })).code).toBe("not_found");
    expect((await call("claim", { instanceId: "b" })).output).toEqual({ job: null });
    expect((await refusal("deregister", { instanceId: "b" })).code).toBe("conflict");
    expect(databaseHash(db)).toBe(before);
    expect(holder()).toEqual({ status: "running", leased_by_worker: "w1" });
    // The first one goes on, and may register again with what it offers.
    await call("heartbeat", { inFlight: 1, instanceId: "a" });
    await call("register", { ...worker, refresh: true, instanceId: "a" });
    db.raw.close();
  });

  // @spec INV-DISPATCH-050
  it("gives the name away once the first one was not heard of for as long as a lease lasts, or is offline", async () => {
    const { db, call, refusal, instance, lastHeard } = await taken();
    lastHeard(80);
    expect((await refusal("register", { ...worker, instanceId: "b" })).code).toBe("conflict");
    lastHeard(100);
    await call("register", { ...worker, instanceId: "b" });
    expect(instance()).toBe("b");
    // The first one wakes up: it is told to register again, and that is refused.
    expect((await refusal("heartbeat", { inFlight: 1, instanceId: "a" })).code).toBe("not_found");
    expect((await refusal("register", { ...worker, instanceId: "a" })).code).toBe("conflict");
    db.raw.prepare(`UPDATE workers SET status = 'offline'`).run();
    await call("register", { ...worker, instanceId: "a" });
    expect(instance()).toBe("a");
    db.raw.close();
  });

  // @spec INV-DISPATCH-050
  it("asks nobody who names no process: an operator removes the worker, and an older worker takes the name", async () => {
    const operator = await taken();
    expect((await operator.call("deregister", {})).output).toMatchObject({ releasedRuns: 1 });
    expect(operator.instance()).toBeUndefined();
    operator.db.raw.close();

    const { db, call, instance } = await taken();
    await call("register", worker);
    expect(instance()).toBeNull();
    await call("heartbeat", { inFlight: 0, instanceId: "b" });
    await call("register", { ...worker, instanceId: "b" });
    expect(instance()).toBe("b");
    db.raw.close();
  });
});
