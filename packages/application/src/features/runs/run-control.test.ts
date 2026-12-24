import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { findCatalogEntry } from "../../catalog";
import type { SqliteDb } from "../../platform/db/sqlite";
import { cancelRun, terminateRun } from "./run-control";
import { sendRunSignal } from "../workflow-signals/use-cases";
import { openQueuedRunTestDeps } from "../../workflows/run-workflow/testing";
import { failureCode } from "../../platform/testing";

/** One run of the example factory, pushed onto the default queue and then put in `status`. */
const setup = (status: string) => Effect.gen(function* () {
  const opened = yield* openQueuedRunTestDeps("run_a");
  const running = status === "running";
  opened.db.raw
    .prepare(`UPDATE factory_runs SET status = ?, leased_by_worker = ?, lease_expires_at = ?, attempts = 1 WHERE id = 'run_a'`)
    .run(status, running ? "w1" : null, running ? "2099-01-01T00:00:00.000Z" : null);
  return opened;
});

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
  it.effect("cancels a queued run at once with 200, recording actor and reason in its event and the audit log", () => Effect.gen(function* () {
    const { db, deps, events, auditFor } = yield* setup("queued");
    const out = yield* cancelRun.execute(deps, { runId: "run_a", actor: "alice", reason: "wrong brief" });
    expect(out).toEqual({
      httpStatus: 200,
      output: { ok: true, runId: "run_a", status: "cancelled", fromStatus: "queued", duplicate: false },
    });
    expect(runRow(db)).toMatchObject({ status: "cancelled", leased_by_worker: null });
    expect(eventsOf(db, "run_cancelled")).toEqual([{ actor: "alice", reason: "wrong brief" }]);
    expect(auditFor("run_a")).toContain("run.cancelled");
    expect(events.map((event) => event.type)).toContain("run_cancelled");
    expect(yield* failureCode(cancelRun.execute(deps, { runId: "run_a" }))).toBe("conflict");
    expect(yield* failureCode(cancelRun.execute(deps, { runId: "run_missing" }))).toBe("not_found");
  }));

  // @spec INV-DUR-007
  // @spec INV-DISPATCH-010
  it.effect("answers 202 for a running run, keeps its lease, and ends it cancelled when the attempt completes, even ok or retryable", () => Effect.gen(function* () {
    for (const [ok, retryable] of [[true, false], [false, false], [false, true]] as const) {
      const { db, deps, auditFor } = yield* setup("running");
      const requested = yield* cancelRun.execute(deps, { runId: "run_a", actor: "alice", reason: "stop" });
      expect(requested).toMatchObject({ httpStatus: 202, output: { status: "cancel_requested", duplicate: false } });
      const again = yield* cancelRun.execute(deps, { runId: "run_a", actor: "alice" });
      expect(again).toMatchObject({ httpStatus: 202, output: { duplicate: true } });
      expect(auditFor("run_a").filter((action) => action === "run.cancel_requested")).toHaveLength(1);
      expect(runRow(db)).toMatchObject({ status: "running", leased_by_worker: "w1" });

      const done = yield* deps.queueAndon.completeWorkerRun("w1", { ...completion(ok), retryable });
      expect(done.status).toBe("cancelled");
      expect(runRow(db)).toMatchObject({ status: "cancelled", leased_by_worker: null, cost_millicents: 500 });
      expect(eventsOf(db, "run_cancelled")).toEqual([{ actor: "alice", reason: "stop" }]);
      expect(eventsOf(db, ok ? "run_passed" : "run_failed")).toEqual([]);
      expect(
        db.raw.prepare(`SELECT status FROM workflow_signals WHERE run_id = 'run_a' AND signal_name = '__cancel'`).all(),
      ).toEqual([{ status: "consumed" }]);
    }
  }));

  // @spec INV-DUR-007
  it.effect("refuses a client signal with the reserved __ prefix", () => Effect.gen(function* () {
    const { db, deps } = yield* setup("running");
    const send = sendRunSignal.execute(deps, { runId: "run_a", signalName: "__cancel" });
    expect(yield* failureCode(send)).toBe("bad_request");
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM workflow_signals`).get()).toEqual({ n: 0 });
  }));

  // @spec INV-DUR-009
  it.effect("tells live views each run's new status with one run.status event, whichever way it ended", () => Effect.gen(function* () {
    const terminated = yield* setup("running");
    yield* terminateRun.execute(terminated.deps, { runId: "run_a", actor: "bob" });
    const cancelled = yield* setup("queued");
    yield* cancelRun.execute(cancelled.deps, { runId: "run_a", actor: "bob" });
    const statusEvents = (opened: Effect.Success<ReturnType<typeof setup>>) =>
      opened.events.filter((event) => event.type === "run.status").map((event) => event.payload);

    expect(statusEvents(terminated)).toEqual([
      expect.objectContaining({ runId: "run_a", status: "terminated", fromStatus: "running", eventType: "run_terminated" }),
    ]);
    expect(statusEvents(cancelled)).toEqual([
      expect.objectContaining({ runId: "run_a", status: "cancelled", fromStatus: "queued", eventType: "run_cancelled" }),
    ]);
  }));

  // @spec INV-DUR-009
  it.effect("terminates a running run at once, clears its lease, and audits actor and reason", () => Effect.gen(function* () {
    const { db, deps, auditFor } = yield* setup("running");
    const out = yield* terminateRun.execute(deps, { runId: "run_a", actor: "bob", reason: "runaway spend" });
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
    expect(yield* failureCode(terminateRun.execute(deps, { runId: "run_a" }))).toBe("conflict");
    expect(eventsOf(db, "run_terminated")).toHaveLength(1);
  }));

  // @spec INV-DUR-009
  it.effect("keeps who ended the run and why in its event when the audit log cannot be written", () => Effect.gen(function* () {
    const { db, deps } = yield* setup("running");
    db.raw.exec(`CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log down'); END`);
    expect(yield* failureCode(terminateRun.execute(deps, { runId: "run_a", actor: "bob", reason: "stop" }))).toBe("db_error");
    expect(runRow(db)).toMatchObject({ status: "terminated", leased_by_worker: null });
    expect(eventsOf(db, "run_terminated")).toEqual([{ actor: "bob", reason: "stop" }]);
  }));

  // @spec INV-DUR-009
  it.effect("refuses the former holder's later completion with conflict and records its spend once", () => Effect.gen(function* () {
    const { db, deps } = yield* setup("running");
    yield* terminateRun.execute(deps, { runId: "run_a", actor: "bob", reason: "stop" });

    for (let i = 0; i < 2; i += 1) {
      expect(yield* failureCode(deps.queueAndon.completeWorkerRun("w1", completion(true)))).toBe("conflict");
    }
    expect(runRow(db)).toMatchObject({ status: "terminated", cost_millicents: 500 });
    expect(spendRows(db)).toBe(1);
  }));
});
