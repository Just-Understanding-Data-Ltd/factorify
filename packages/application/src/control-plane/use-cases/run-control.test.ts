import { describe, expect, it } from "vitest";
import { run } from "@factorify/testing/testing";
import { findCatalogEntry } from "../catalog";
import type { SqliteDb } from "../db/sqlite";
import { cancelRun, terminateRun } from "./run-control";
import { sendRunSignal } from "./workflow-signals";
import { openQueuedRunTestDeps } from "../run-workflow/testing";
import { failureCode } from "./testing";

/** One run of the example factory, pushed onto the default queue and then put in `status`. */
const setup = async (status: string) => {
  const opened = await run(openQueuedRunTestDeps("run_a"));
  const running = status === "running";
  opened.db.raw
    .prepare(`UPDATE factory_runs SET status = ?, leased_by_worker = ?, lease_expires_at = ?, attempts = 1 WHERE id = 'run_a'`)
    .run(status, running ? "w1" : null, running ? "2099-01-01T00:00:00.000Z" : null);
  return opened;
};

const runRow = (db: SqliteDb) =>
  db.raw.prepare(`SELECT status, leased_by_worker, cost_millicents FROM factory_runs WHERE id = 'run_a'`).get();

const eventsOf = (db: SqliteDb, type: string) =>
  db.raw
    .prepare(
      `SELECT actor, json_extract(payload_json, '$.reason') AS reason FROM factory_events
       WHERE run_id = 'run_a' AND event_type = ? ORDER BY rowid`,
    )
    .all(type);

const spendRows = (db: SqliteDb) =>
  Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM spend_entries WHERE run_id = 'run_a'`).get()?.n);

const completion = (ok: boolean) => ({
  runId: "run_a",
  attempt: 1,
  stageId: "render",
  ok,
  durationMs: 1200,
  costMillicents: 500,
});

describe("run control use cases", () => {
  it("are in the catalog: runs.cancel and runs.terminate, operator-only POSTs on the run", () => {
    expect(findCatalogEntry("runs.cancel")).toMatchObject({
      auth: "tailscale-operator",
      http: { method: "POST", path: "/v1/runs/:runId/cancel" },
    });
    expect(findCatalogEntry("runs.terminate")).toMatchObject({
      auth: "tailscale-operator",
      http: { method: "POST", path: "/v1/runs/:runId/terminate" },
      effects: { destructive: true },
    });
  });

  // @spec INV-DUR-007
  it("cancels a queued run at once with 200, recording actor and reason in its event and the audit log", async () => {
    const { db, deps, events, auditFor } = await setup("queued");
    const out = await run(cancelRun.execute(deps, { runId: "run_a", actor: "alice", reason: "wrong brief" }));
    expect(out).toEqual({
      httpStatus: 200,
      output: { ok: true, runId: "run_a", status: "cancelled", fromStatus: "queued", duplicate: false },
    });
    expect(runRow(db)).toMatchObject({ status: "cancelled", leased_by_worker: null });
    expect(eventsOf(db, "run_cancelled")).toEqual([{ actor: "alice", reason: "wrong brief" }]);
    expect(auditFor("run_a")).toContain("run.cancelled");
    expect(events.map((event) => event.type)).toContain("run_cancelled");
    expect(await run(failureCode(cancelRun.execute(deps, { runId: "run_a" })))).toBe("conflict");
    expect(await run(failureCode(cancelRun.execute(deps, { runId: "run_missing" })))).toBe("not_found");
    db.raw.close();
  });

  // @spec INV-DUR-007
  // @spec INV-DISPATCH-010
  it("answers 202 for a running run, keeps its lease, and ends it cancelled when the attempt completes, even ok or retryable", async () => {
    for (const [ok, retryable] of [[true, false], [false, false], [false, true]] as const) {
      const { db, deps, auditFor } = await setup("running");
      const requested = await run(cancelRun.execute(deps, { runId: "run_a", actor: "alice", reason: "stop" }));
      expect(requested).toMatchObject({ httpStatus: 202, output: { status: "cancel_requested", duplicate: false } });
      const again = await run(cancelRun.execute(deps, { runId: "run_a", actor: "alice" }));
      expect(again).toMatchObject({ httpStatus: 202, output: { duplicate: true } });
      expect(auditFor("run_a").filter((action) => action === "run.cancel_requested")).toHaveLength(1);
      expect(runRow(db)).toMatchObject({ status: "running", leased_by_worker: "w1" });

      const done = await run(deps.queueAndon.completeWorkerRun("w1", { ...completion(ok), retryable }));
      expect(done.status).toBe("cancelled");
      expect(runRow(db)).toMatchObject({ status: "cancelled", leased_by_worker: null, cost_millicents: 500 });
      expect(eventsOf(db, "run_cancelled")).toEqual([{ actor: "alice", reason: "stop" }]);
      expect(eventsOf(db, ok ? "run_passed" : "run_failed")).toEqual([]);
      expect(
        db.raw.prepare(`SELECT status FROM workflow_signals WHERE run_id = 'run_a' AND signal_name = '__cancel'`).all(),
      ).toEqual([{ status: "consumed" }]);
      db.raw.close();
    }
  });

  // @spec INV-DUR-007
  it("refuses a client signal with the reserved __ prefix", async () => {
    const { db, deps } = await setup("running");
    const send = sendRunSignal.execute(deps, { runId: "run_a", signalName: "__cancel" });
    expect(await run(failureCode(send))).toBe("bad_request");
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM workflow_signals`).get()).toEqual({ n: 0 });
    db.raw.close();
  });

  // @spec INV-DUR-009
  it("tells live views each run's new status with one run.status event, whichever way it ended", async () => {
    const terminated = await setup("running");
    await run(terminateRun.execute(terminated.deps, { runId: "run_a", actor: "bob" }));
    const cancelled = await setup("queued");
    await run(cancelRun.execute(cancelled.deps, { runId: "run_a", actor: "bob" }));
    const statusEvents = (opened: Awaited<ReturnType<typeof setup>>) =>
      opened.events.filter((event) => event.type === "run.status").map((event) => event.payload);

    expect(statusEvents(terminated)).toEqual([
      expect.objectContaining({ runId: "run_a", status: "terminated", fromStatus: "running", eventType: "run_terminated" }),
    ]);
    expect(statusEvents(cancelled)).toEqual([
      expect.objectContaining({ runId: "run_a", status: "cancelled", fromStatus: "queued", eventType: "run_cancelled" }),
    ]);
    terminated.db.raw.close();
    cancelled.db.raw.close();
  });

  // @spec INV-DUR-009
  it("terminates a running run at once, clears its lease, and audits actor and reason", async () => {
    const { db, deps, auditFor } = await setup("running");
    const out = await run(terminateRun.execute(deps, { runId: "run_a", actor: "bob", reason: "runaway spend" }));
    expect(out).toEqual({
      httpStatus: 200,
      output: { ok: true, runId: "run_a", status: "terminated", fromStatus: "running" },
    });
    expect(runRow(db)).toMatchObject({ status: "terminated", leased_by_worker: null });
    expect(eventsOf(db, "run_terminated")).toEqual([{ actor: "bob", reason: "runaway spend" }]);
    expect(auditFor("run_a")).toContain("run.terminated");
    const audit = db.raw
      .prepare(`SELECT actor, detail_json FROM audit_log WHERE resource_id = 'run_a' AND action = 'run.terminated'`)
      .get();
    expect(audit).toEqual({ actor: "bob", detail_json: JSON.stringify({ fromStatus: "running", reason: "runaway spend" }) });
    expect(await run(failureCode(terminateRun.execute(deps, { runId: "run_a" })))).toBe("conflict");
    expect(eventsOf(db, "run_terminated")).toHaveLength(1);
    db.raw.close();
  });

  // @spec INV-DUR-009
  it("keeps who ended the run and why in its event when the audit log cannot be written", async () => {
    const { db, deps } = await setup("running");
    db.raw.exec(`CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log down'); END`);
    expect(await run(failureCode(terminateRun.execute(deps, { runId: "run_a", actor: "bob", reason: "stop" })))).toBe("db_error");
    expect(runRow(db)).toMatchObject({ status: "terminated", leased_by_worker: null });
    expect(eventsOf(db, "run_terminated")).toEqual([{ actor: "bob", reason: "stop" }]);
    db.raw.close();
  });

  // @spec INV-DUR-009
  it("refuses the former holder's later completion with conflict and records its spend once", async () => {
    const { db, deps } = await setup("running");
    await run(terminateRun.execute(deps, { runId: "run_a", actor: "bob", reason: "stop" }));

    for (let i = 0; i < 2; i += 1) {
      expect(await run(failureCode(deps.queueAndon.completeWorkerRun("w1", completion(true))))).toBe("conflict");
    }
    expect(runRow(db)).toMatchObject({ status: "terminated", cost_millicents: 500 });
    expect(spendRows(db)).toBe(1);
    db.raw.close();
  });
});
