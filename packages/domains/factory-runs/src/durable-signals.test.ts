import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { run } from "@factorify/testing/testing";
import { makeDurableWorkflow } from "./durable-workflow";
import { requestRunCancel, terminateRun } from "./run-cancellation";
import { findEntry, forgetEntries, startEntry } from "./run-entries";
import { transitionRun } from "./run-state-machine";
import { TERMINAL_RUN_STATUSES } from "./run-status";
import { timeOutExpiredRuns } from "./run-timeouts";
import { registerSignalWaiter, takeBufferedSignal } from "./run-waits";
import {
  eventsOf,
  failureCode,
  holdAtReview,
  openDurableWorkflowDb,
  runState,
  seedRun,
  signalLimits,
} from "./testing";

afterEach(() => {
  vi.useRealTimers();
});

const AT = "2026-12-21T10:00:00.000Z";
const payloadOf = (n: number) => JSON.stringify({ n });

/** The entry a workflow starts when it waits for a signal. */
const waitFor = (db: ControlPlaneSqlite, name: string) =>
  startEntry(db, { runId: "r1", name, kind: "signal", attempt: 1, workerId: "w1", at: AT, wait: { kind: "signal", name } });

describe("durable signal order", () => {
  // @spec INV-DUR-012
  it.effect("gives a workflow's waits the signals of one name in send order, even when they were sent in the same millisecond", () => Effect.gen(function* () {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T09:00:00.000Z"));
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1" });
    const workflow = makeDurableWorkflow(db);
    for (const n of [1, 2, 3, 4, 5]) {
      yield* workflow.sendSignal({ runId: "r1", signalName: "step", payloadJson: payloadOf(n), limits: signalLimits });
    }
    const taken: Array<string | null | undefined> = [];
    for (let i = 0; i < 5; i += 1) {
      expect(takeBufferedSignal(db, waitFor(db, "step"), AT).taken).toBe(true);
      const entry = findEntry(db, "r1", "step");
      taken.push(entry?.result_json);
      // The run is sent back, so its workflow waits for the signal again.
      forgetEntries(db, entry ? [entry] : [], AT);
    }
    expect(taken).toEqual([1, 2, 3, 4, 5].map((n) => JSON.stringify({ ok: true, value: { n } })));
    expect(takeBufferedSignal(db, waitFor(db, "step"), AT).taken).toBe(false);
    expect((yield* workflow.listSignalsForRun("r1")).map((signal) => signal.payload_json)).toEqual(
      [5, 4, 3, 2, 1].map(payloadOf),
    );
  }));

  // @spec INV-DUR-012
  it.effect("takes the signal that was stored first, also when the clock went back before the second", () => Effect.gen(function* () {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1" });
    const workflow = makeDurableWorkflow(db);
    for (const [n, at] of ["2026-12-21T09:00:01.000Z", "2026-12-21T09:00:00.000Z"].entries()) {
      vi.setSystemTime(new Date(at));
      yield* workflow.sendSignal({ runId: "r1", signalName: "step", payloadJson: payloadOf(n), limits: signalLimits });
    }
    takeBufferedSignal(db, waitFor(db, "step"), AT);
    expect(findEntry(db, "r1", "step")?.result_json).toBe(JSON.stringify({ ok: true, value: { n: 0 } }));
  }));
});

describe("durable signal request ids", () => {
  // @spec INV-DUR-013
  it.effect("returns the original signal for a repeated request id and writes nothing, even after it was consumed", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1" });
    const workflow = makeDurableWorkflow(db);
    const send = (payloadJson: string) =>
      workflow.sendSignal({ runId: "r1", signalName: "tweak", payloadJson, requestId: "req-1", limits: signalLimits });

    const first = yield* send('{"v":1}');
    expect(first.duplicate).toBe(false);
    expect(first.signal.request_id).toBe("req-1");

    expect(takeBufferedSignal(db, waitFor(db, "tweak"), AT).taken).toBe(true);

    for (const payload of ['{"v":1}', '{"v":2}', '{"v":3}']) {
      const again = yield* send(payload);
      expect(again).toMatchObject({
        duplicate: true,
        matchedWaiter: false,
        nextRunStatus: null,
        signal: { id: first.signal.id, status: "consumed", payload_json: '{"v":1}' },
      });
    }
    expect(yield* workflow.listSignalsForRun("r1")).toHaveLength(1);

    // The same request id on another run is a different request.
    const other = yield* workflow.sendSignal({ runId: "r2", signalName: "tweak", requestId: "req-1", limits: signalLimits });
    expect(other.duplicate).toBe(false);

    // The unique index makes a second row for (run_id, request_id) impossible.
    expect(() =>
      raw
        .prepare(
          `INSERT INTO workflow_signals (id, run_id, signal_name, deferred_token, created_at, request_id)
           VALUES ('sig_dupe', 'r1', 'tweak', 'signal:r1:tweak:sig_dupe', 'now', 'req-1')`,
        )
        .run(),
    ).toThrow(/UNIQUE/);
  }));

  // @spec INV-DUR-013
  it.effect("keeps the request id on the waiter a send fulfils, so a retry does not buffer a second signal", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1" });
    const workflow = makeDurableWorkflow(db);
    registerSignalWaiter(db, waitFor(db, "go"), AT);
    const [waiter] = yield* workflow.listSignalsForRun("r1");
    const send = () => workflow.sendSignal({ runId: "r1", signalName: "go", requestId: " req-9 ", limits: signalLimits });
    const first = yield* send();
    expect(first).toMatchObject({ matchedWaiter: true, duplicate: false, signal: { id: waiter?.id, request_id: "req-9" } });
    const retry = yield* send();
    expect(retry).toMatchObject({ duplicate: true, signal: { id: waiter?.id, status: "consumed" } });
    expect(yield* workflow.listSignalsForRun("r1")).toHaveLength(1);
  }));
});

describe("durable signal bounds", () => {
  // @spec INV-DUR-015
  it.effect("refuses a payload over the configured byte limit with payload_too_large, counting UTF-8 bytes", () => Effect.gen(function* () {
    const { db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    const limits = { ...signalLimits, signalPayloadMaxBytes: 16 };
    const send = (payloadJson: string) => workflow.sendSignal({ runId: "r1", signalName: "big", payloadJson, limits });

    const atLimit = JSON.stringify({ p: "x".repeat(8) });
    expect(new TextEncoder().encode(atLimit).byteLength).toBe(16);
    expect(yield* failureCode(send(atLimit))).toBe("succeeded");
    // Eight characters but sixteen bytes: the limit is on bytes stored, not characters.
    expect(yield* failureCode(send(JSON.stringify({ p: "é".repeat(8) })))).toBe("payload_too_large");
    expect(yield* failureCode(send(JSON.stringify({ p: "x".repeat(9) })))).toBe("payload_too_large");
    expect(yield* workflow.listSignalsForRun("r1")).toHaveLength(1);
  }));

  // @spec INV-DUR-015
  it.effect("refuses a new signal once the run holds the configured number of open signals, storing nothing", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1" });
    const workflow = makeDurableWorkflow(db);
    const limits = { ...signalLimits, maxOpenSignalsPerRun: 2 };
    const send = (signalName: string) => workflow.sendSignal({ runId: "r1", signalName, limits });

    registerSignalWaiter(db, waitFor(db, "answer"), AT);
    expect(yield* failureCode(send("note"))).toBe("succeeded");
    expect(yield* failureCode(send("note"))).toBe("payload_too_large");
    expect(yield* workflow.listSignalsForRun("r1")).toHaveLength(2);

    // Fulfilling a waiter opens nothing new, so it is still accepted at the cap.
    expect(yield* failureCode(send("answer"))).toBe("succeeded");
    // The workflow took it, so it is no longer open, which makes room again.
    expect(yield* failureCode(send("note"))).toBe("succeeded");
    expect(yield* failureCode(send("note"))).toBe("payload_too_large");
    // Other runs have their own allowance.
    expect(yield* failureCode(workflow.sendSignal({ runId: "r2", signalName: "note", limits }))).toBe("succeeded");
    expect(yield* workflow.listSignalsForRun("r1")).toHaveLength(3);
    // A person can always stop the run.
    expect(yield* requestRunCancel(db, { runId: "r1", actor: "ann", at: AT })).toMatchObject({ status: "cancel_requested", duplicate: false });
  }));
});

const SignalRows = Schema.Array(Schema.Struct({ run_id: Schema.String, signal_name: Schema.String, status: Schema.String }));
const signalsOf = (raw: DatabaseSync) =>
  Schema.decodeUnknownSync(SignalRows)(
    raw.prepare(`SELECT run_id, signal_name, status FROM workflow_signals ORDER BY run_id, rowid`).all(),
  );

/** A signal row as a workflow's earlier wait (waiting) or an operator's earlier send (delivered) left it. */
const seedSignal = (raw: DatabaseSync, runId: string, signalName: string, status: "waiting" | "delivered" | "consumed") => {
  raw
    .prepare(
      `INSERT INTO workflow_signals (id, run_id, signal_name, deferred_token, status, payload_json, sender, created_at)
       VALUES (?, ?, ?, ?, ?, '{}', 'workflow', ?)`,
    )
    .run(`sig_${runId}_${signalName}`, runId, signalName, `signal:${runId}:${signalName}`, status, AT);
};

describe("signals on a finished run", () => {
  // @spec INV-DUR-011
  it.effect("refuses a send to a run in any terminal status with conflict, writing no signal", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    for (const status of TERMINAL_RUN_STATUSES) {
      seedRun(raw, { id: `run_${status}`, status });
      expect(
        yield* failureCode(workflow.sendSignal({ runId: `run_${status}`, signalName: "go", limits: signalLimits })),
        status,
      ).toBe("conflict");
      expect(
        yield* failureCode(workflow.sendSignal({ runId: `run_${status}`, signalName: "human_approval", limits: signalLimits })),
        status,
      ).toBe("conflict");
    }
    expect(signalsOf(raw)).toEqual([]);

    // A retry of a send the run accepted while it was open still answers with that signal.
    seedRun(raw, { id: "r1" });
    const first = yield* workflow.sendSignal({ runId: "r1", signalName: "go", requestId: "req-1", limits: signalLimits });
    raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = 'r1'`).run();
    const retry = yield* workflow.sendSignal({ runId: "r1", signalName: "go", requestId: "req-1", limits: signalLimits });
    expect(retry).toMatchObject({ duplicate: true, signal: { id: first.signal.id } });
    expect(signalsOf(raw)).toEqual([{ run_id: "r1", signal_name: "go", status: "delivered" }]);
  }));

  /** Every way a run reaches a terminal status, each from the status it ends from. */
  const TERMINAL_PATHS: ReadonlyArray<{
    readonly path: string;
    readonly from: string;
    readonly to: string;
    readonly end: (db: ControlPlaneSqlite, runId: string) => Promise<void>;
  }> = [
    {
      path: "worker completion",
      from: "running",
      to: "passed",
      end: async (db, runId) => {
        transitionRun(db, { runId, from: ["running"], to: "passed", kind: "complete", actor: "worker:w1", at: AT });
      },
    },
    {
      path: "dead letter",
      from: "running",
      to: "failed",
      end: async (db, runId) => {
        transitionRun(db, { runId, from: ["running"], to: "failed", kind: "dead_letter", actor: "system", at: AT });
      },
    },
    {
      path: "cancel",
      from: "paused",
      to: "cancelled",
      end: (db, runId) => run(Effect.asVoid(requestRunCancel(db, { runId, actor: "ops", at: AT }))),
    },
    {
      path: "terminate",
      from: "running",
      to: "terminated",
      end: (db, runId) => run(Effect.asVoid(terminateRun(db, { runId, actor: "ops", at: AT }))),
    },
    {
      path: "run timeout",
      from: "sleeping",
      to: "timed_out",
      end: (db, runId) => {
        db.run(sql`UPDATE factory_runs SET execution_timeout_sec = 3600 WHERE id = ${runId}`);
        return run(Effect.asVoid(timeOutExpiredRuns(db, { now: new Date("2099-06-01T00:00:00.000Z"), batchSize: 10 })));
      },
    },
    {
      path: "rejection",
      from: "running",
      to: "rejected",
      end: async (db, runId) => {
        const workflow = makeDurableWorkflow(db);
        const gate = holdAtReview(db, { runId, gateId: "final" });
        await run(workflow.resolveApprovalGate(gate, { decision: "rejected", reviewer: "ann" }));
      },
    },
  ];

  // @spec INV-DUR-011
  it("times out the waiting signals of a run that reaches a terminal status, on every terminal path", async () => {
    for (const { path, from, to, end } of TERMINAL_PATHS) {
      const { raw, db } = openDurableWorkflowDb();
      seedRun(raw, { id: "r1", status: from });
      seedRun(raw, { id: "r2", status: "running" });
      // Only r1 is old enough for the run timeout.
      raw.prepare(`UPDATE factory_runs SET created_at = ?, updated_at = ? WHERE id = 'r1'`).run(AT, AT);
      seedSignal(raw, "r1", "go", "waiting");
      seedSignal(raw, "r1", "note", "delivered");
      seedSignal(raw, "r2", "go", "waiting");

      await end(db, "r1");

      expect(runState(raw, "r1").status, path).toBe(to);
      expect(
        signalsOf(raw).filter((signal) => !signal.signal_name.startsWith("human_approval")),
        path,
      ).toEqual([
        { run_id: "r1", signal_name: "go", status: "timed_out" },
        { run_id: "r1", signal_name: "note", status: "delivered" },
        { run_id: "r2", signal_name: "go", status: "waiting" },
      ]);
    }
  });

  // @spec INV-DUR-051
  it("names the signals a run never used in one event with its end, on every terminal path", async () => {
    for (const { path, from, end } of TERMINAL_PATHS) {
      const { raw, db } = openDurableWorkflowDb();
      const named = () => eventsOf(raw, "r1").filter(({ type }) => type === "signals_unused");
      seedRun(raw, { id: "r1", status: from });
      seedRun(raw, { id: "r2", status: from });
      raw.exec(`UPDATE factory_runs SET created_at = '${AT}', updated_at = '${AT}'`);
      for (const [name, status] of [["note", "delivered"], ["go", "waiting"], ["title", "delivered"], ["used", "consumed"], ["__cancel", "delivered"]] as const) seedSignal(raw, "r1", name, status);

      await end(db, "r1");
      expect(named(), path).toMatchObject([{ signals: '["note","title"]' }]);
      await end(db, "r2");
      expect(eventsOf(raw, "r2").map(({ type }) => type), path).not.toContain("signals_unused");
    }
  });

  // @spec INV-DUR-051
  it("does not end a run without saying which signals it never used", () => {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r1", status: "running" });
    seedSignal(raw, "r1", "note", "delivered");
    raw.exec(`CREATE TRIGGER refuse BEFORE INSERT ON factory_events WHEN NEW.event_type = 'signals_unused' BEGIN SELECT RAISE(ABORT, 'no'); END`);
    expect(() => transitionRun(db, { runId: "r1", from: ["running"], to: "passed", kind: "complete", actor: "worker:w1", at: AT })).toThrow();
    expect(runState(raw, "r1").status).toBe("running");
  });

  // @spec INV-DUR-011
  it.effect("still delivers a reviewer's decision to the gate's own waiter when the decision ends the run", () => Effect.gen(function* () {
    const { raw, db } = openDurableWorkflowDb();
    const workflow = makeDurableWorkflow(db);
    seedRun(raw, { id: "r1" });
    const gate = holdAtReview(db, { runId: "r1", gateId: "final" });
    yield* workflow.resolveApprovalGate(gate, { decision: "rejected", reviewer: "ann" });
    expect(runState(raw, "r1").status).toBe("rejected");
    expect(signalsOf(raw)).toEqual([{ run_id: "r1", signal_name: "human_approval:final", status: "delivered" }]);
  }));
});
