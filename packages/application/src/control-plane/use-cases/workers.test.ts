import { createHash } from "node:crypto";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig, mergeFactorifyConfig } from "@factorify/config";
import { run } from "@factorify/testing/testing";
import type { SqliteDb } from "../db/sqlite";
import { abortedAttemptReport, leaseRenewalAbort } from "../worker-runtime";
import { claimForW1, openFactoryTestDeps, openQueuedRunTestDeps } from "../run-workflow/testing";
import { execute, failureCode, fixedConfigStore } from "./testing";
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

describe("a file that a worker stored itself", () => {
  const sha = "a".repeat(64);
  const at = (place: string) => `file:///shared/${place}`;
  const file = { workerId: "w1", runId: "run_a", attempt: 1, uri: at("run_a/attempt-1/cover-1.png"), sha256: sha, mimeType: "image/png", bytes: 3 };

  // @spec INV-WF-043
  it("is recorded once, however often it is told", async () => {
    const { db, deps } = await setup();
    for (let n = 0; n < 2; n += 1) expect((await run(execute(deps, "workers.recordFile", file))).output).toEqual({ ok: true });
    await run(execute(deps, "workers.recordFile", { ...file, uri: "r2://media/runs/run_a/attempt-1/film.mp4", mimeType: "video/mp4" }));
    const recorded = await run(deps.runArtifacts.listForRun("run_a"));
    expect(recorded.map(({ filename, mime_type, sha256, bytes }) => [filename, mime_type, sha256, bytes]).sort()).toEqual([
      ["cover-1.png", "image/png", sha, 3],
      ["film.mp4", "video/mp4", sha, 3],
    ]);
    db.raw.close();
  });

  // @spec INV-WF-043, INV-WF-033
  it.each([
    ["another worker", { workerId: "w2" }, "conflict"],
    ["an attempt it does not hold", { attempt: 2, uri: at("run_a/attempt-2/cover-1.png") }, "conflict"],
    ["a run that does not exist", { runId: "run_b", uri: at("run_b/attempt-1/cover-1.png") }, "conflict"],
    ["the file of another run", { uri: at("run_b/attempt-1/cover-1.png") }, "bad_request"],
    ["the file of another attempt", { uri: at("run_a/attempt-2/cover-1.png") }, "bad_request"],
    ["a file of this machine", { uri: "file:///etc/passwd" }, "bad_request"],
    ["an address on the web", { uri: "https://example.com/run_a/attempt-1/cover-1.png" }, "bad_request"],
    ["no hash", { sha256: "" }, "bad_request"],
    ["a size below nothing", { bytes: -1 }, "bad_request"],
  ])("is refused for %s, and nothing is recorded", async (_, change, code) => {
    const { db, deps } = await setup();
    expect(await run(failureCode(execute(deps, "workers.recordFile", { ...file, ...change })))).toBe(code);
    expect(await run(deps.runArtifacts.listForRun("run_a"))).toEqual([]);
    db.raw.close();
  });

  // @spec INV-WF-033
  it("keeps the facts of the first when another has its address", async () => {
    const { db, deps } = await setup();
    await run(execute(deps, "workers.recordFile", file));
    expect(await run(failureCode(execute(deps, "workers.recordFile", { ...file, sha256: "b".repeat(64) })))).toBe("bad_request");
    expect((await run(deps.runArtifacts.listForRun("run_a"))).map(({ sha256 }) => sha256)).toEqual([sha]);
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
      await run(deps.execRepo.ensureQueue("default", 4));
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

  // @spec INV-DISPATCH-016
  it("fails the run when no attempts are left, and counts each attempt's spend once", async () => {
    const { db, deps } = await setup();
    const { maxAttempts } = defaultFactorifyConfig.retry;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const report = abortedAttemptReport({ runId: "run_a", attempt }, { stageId: "script", durationMs: 40, costMillicents: 100 }, "shutdown");
      if (report === undefined) throw new Error("Expected a report for an attempt that spent");
      const complete = () => execute(deps, "workers.complete", { workerId: "w1", ...report });
      expect((await run(complete())).output).toMatchObject({ ok: true, status: attempt < maxAttempts ? "queued" : "failed" });
      // Told again, as after a reply that was lost.
      expect(await run(failureCode(complete()))).toBe("conflict");
      db.raw.exec(`UPDATE factory_runs SET not_before = NULL WHERE id = 'run_a'`);
      await run(claimForW1(deps));
    }
    const spent = 100 * maxAttempts;
    expect(db.raw.prepare(`SELECT status, cost_millicents FROM factory_runs WHERE id = 'run_a'`).get()).toEqual({ status: "failed", cost_millicents: spent });
    expect(db.raw.prepare(`SELECT SUM(millicents) AS spent FROM spend_entries WHERE run_id = 'run_a'`).get()).toEqual({ spent });
    db.raw.close();
  });
});
