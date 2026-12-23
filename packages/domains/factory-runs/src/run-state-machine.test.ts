import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  holdRunForReview,
  settleRunVerdict,
  wakeHeldRun,
  wakeSleepingRun,
} from "./control-plane-runs";
import { cancelRunInTransaction } from "./run-cancellation";
import { isLegalRunTransition, transitionRun } from "./run-state-machine";
import { RUN_STATUSES, TERMINAL_RUN_STATUSES, type RunStatus } from "./run-status";
import { eventsOf, openDurableWorkflowDb, runState, seedRun } from "./testing";

const AT = "2026-12-21T10:00:00.000Z";

describe("run state machine", () => {
  // @spec INV-DUR-001
  it("moves a run along every legal pair and refuses every illegal pair, leaving row and log unchanged", () => {
    for (const from of RUN_STATUSES) {
      for (const to of RUN_STATUSES) {
        const { raw, db } = openDurableWorkflowDb();
        seedRun(raw, { id: "r", status: from });
        const before = runState(raw, "r");
        const result = transitionRun(db, { runId: "r", from: [from], to, kind: "release", actor: "test", at: AT });
        if (isLegalRunTransition(from, to, "release")) {
          expect(result, `${from} -> ${to}`).toMatchObject({ ok: true, fromStatus: from });
          expect(runState(raw, "r").status).toBe(to);
          expect(eventsOf(raw, "r")).toHaveLength(1);
        } else {
          expect(result, `${from} -> ${to}`).toEqual({ ok: false, currentStatus: from });
          expect(runState(raw, "r")).toEqual(before);
          expect(eventsOf(raw, "r")).toEqual([]);
        }
        raw.close();
      }
    }
  });

  // @spec INV-DUR-001
  it("lets only a reset leave a terminal status, only to queued, and never resets a running run", () => {
    for (const from of RUN_STATUSES) {
      const { raw, db } = openDurableWorkflowDb();
      seedRun(raw, { id: "r", status: from });
      const toFailed = transitionRun(db, { runId: "r", from: [from], to: "failed", kind: "reset", actor: "op", at: AT });
      expect(toFailed.ok, `reset ${from} -> failed`).toBe(false);
      const reset = transitionRun(db, { runId: "r", from: [from], to: "queued", kind: "reset", actor: "op", at: AT });
      expect(reset.ok, `reset ${from} -> queued`).toBe(from !== "running");
      expect(runState(raw, "r").status).toBe(from === "running" ? "running" : "queued");
      raw.close();
    }
    for (const terminal of TERMINAL_RUN_STATUSES) {
      expect(isLegalRunTransition(terminal, "queued", "release")).toBe(false);
    }
  });

  // @spec INV-DUR-001
  it("rejects the loser of two writers racing on one run, a status the caller did not expect, a failed fence and a missing run", () => {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r", status: "waiting-human-review" });
    const reject = transitionRun(db, { runId: "r", from: ["waiting-human-review"], to: "rejected", kind: "approval", actor: "rev", at: AT });
    const cancel = transitionRun(db, { runId: "r", from: ["waiting-human-review"], to: "cancelled", kind: "cancel", actor: "op", at: AT });
    expect(reject.ok).toBe(true);
    expect(cancel).toEqual({ ok: false, currentStatus: "rejected" });
    expect(runState(raw, "r").status).toBe("rejected");

    seedRun(raw, { id: "q", status: "queued" });
    // queued -> cancelled is legal, but this writer expected the run to be running.
    expect(transitionRun(db, { runId: "q", from: ["running"], to: "cancelled", kind: "cancel", actor: "op", at: AT })).toEqual({
      ok: false,
      currentStatus: "queued",
    });

    seedRun(raw, { id: "held", status: "running", attempts: 2 });
    const fenced = transitionRun(db, {
      runId: "held",
      from: ["running"],
      to: "passed",
      kind: "complete",
      actor: "worker:w2",
      where: sql`leased_by_worker = ${"w2"} AND attempts = ${2}`,
      at: AT,
    });
    expect(fenced).toEqual({ ok: false, currentStatus: "running" });
    expect(runState(raw, "held").status).toBe("running");
    expect(eventsOf(raw, "held")).toEqual([]);

    expect(transitionRun(db, { runId: "nope", from: ["queued"], to: "running", kind: "claim", actor: "w", at: AT })).toEqual({
      ok: false,
      currentStatus: null,
    });
    raw.close();
  });

  // @spec INV-DUR-002
  it("refuses every non-reset run write on a terminal run: verdicts, completions, holds, wakes and schedule cancels", () => {
    for (const terminal of TERMINAL_RUN_STATUSES) {
      const { raw, db } = openDurableWorkflowDb();
      seedRun(raw, { id: "r", status: terminal });
      const before = runState(raw, "r");
      const verdicts = (["rejected", "queued"] as const).map((status) =>
        settleRunVerdict(
          db,
          { id: "r", status, humanVerdict: "good", currentStage: "draft", reviewer: "rev" },
          "2026-12-21T11:00:00.000Z",
        ),
      );
      const passed = transitionRun(db, { runId: "r", from: ["running"], to: "passed", kind: "complete", actor: "worker:w1", at: AT });
      const held = holdRunForReview(db, "r", "review", AT);
      const wokeHeld = wakeHeldRun(db, "r", AT);
      const wokeSleeping = wakeSleepingRun(db, "r", AT);
      cancelRunInTransaction(db, { runId: "r", actor: "system:scheduler", reason: "schedule_overlap", at: AT });
      expect(runState(raw, "r"), terminal).toEqual(before);
      const conflict = { ok: false, currentStatus: terminal };
      expect([...verdicts, passed, held, wokeHeld], terminal).toEqual([conflict, conflict, conflict, conflict, conflict]);
      expect(wokeSleeping).toEqual(conflict);
      expect(eventsOf(raw, "r")).toEqual([]);
      raw.close();
    }
  });

  // @spec INV-DUR-002
  it("still moves open runs: a verdict settles a held run, a hold releases a running run's lease", () => {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "held", status: "waiting-human-review" });
    expect(
      settleRunVerdict(db, { id: "held", status: "queued", humanVerdict: "rewind", currentStage: "draft", reviewer: "rev" }, AT).ok,
    ).toBe(true);
    expect(runState(raw, "held")).toMatchObject({ status: "queued", current_stage: "draft", leased_by_worker: null, human_verdict: "rewind" });
    seedRun(raw, { id: "busy", status: "running" });
    expect(holdRunForReview(db, "busy", "review", AT).ok).toBe(true);
    expect(runState(raw, "busy")).toMatchObject({ status: "waiting-human-review", current_stage: "review", leased_by_worker: null });
    raw.close();
  });

  // @spec INV-DUR-003
  it("records exactly one event per committed transition, in transition order, naming from, to, kind, attempt and actor", () => {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r", status: "queued" });
    const path: ReadonlyArray<readonly [RunStatus, RunStatus, "claim" | "hold" | "approval" | "complete"]> = [
      ["queued", "running", "claim"],
      ["running", "waiting-human-review", "hold"],
      ["waiting-human-review", "queued", "approval"],
      ["queued", "running", "claim"],
      ["running", "passed", "complete"],
    ];
    for (const [from, to, kind] of path) {
      const result = transitionRun(db, {
        runId: "r",
        from: [from],
        to,
        kind,
        actor: `actor:${kind}`,
        reason: kind === "approval" ? "rewound by reviewer" : undefined,
        set: kind === "claim" ? { attempts: sql`attempts + 1` } : undefined,
        at: AT,
      });
      expect(result.ok).toBe(true);
    }
    expect(eventsOf(raw, "r")).toEqual([
      { type: "run_claimed", actor: "actor:claim", fromStatus: "queued", toStatus: "running", kind: "claim", attempt: 1 },
      { type: "run_transitioned", actor: "actor:hold", fromStatus: "running", toStatus: "waiting-human-review", kind: "hold", attempt: 1 },
      {
        type: "run_transitioned",
        actor: "actor:approval",
        fromStatus: "waiting-human-review",
        toStatus: "queued",
        kind: "approval",
        attempt: 1,
        reason: "rewound by reviewer",
      },
      { type: "run_claimed", actor: "actor:claim", fromStatus: "queued", toStatus: "running", kind: "claim", attempt: 2 },
      { type: "run_passed", actor: "actor:complete", fromStatus: "running", toStatus: "passed", kind: "complete", attempt: 2 },
    ]);
    raw.close();
  });

  // @spec INV-DUR-003
  it("rolls the transition and its event back together, whether the caller's transaction or the event insert fails", () => {
    const { raw, db } = openDurableWorkflowDb();
    seedRun(raw, { id: "r", status: "running" });
    raw.exec("BEGIN IMMEDIATE");
    expect(transitionRun(db, { runId: "r", from: ["running"], to: "passed", kind: "complete", actor: "w", at: AT }).ok).toBe(true);
    raw.exec("ROLLBACK");
    expect(runState(raw, "r").status).toBe("running");
    expect(eventsOf(raw, "r")).toEqual([]);

    raw.exec(`CREATE TRIGGER refuse_events BEFORE INSERT ON factory_events BEGIN SELECT RAISE(ABORT, 'event log down'); END`);
    expect(() => transitionRun(db, { runId: "r", from: ["running"], to: "passed", kind: "complete", actor: "w", at: AT })).toThrow(
      /insert into "factory_events"/,
    );
    expect(runState(raw, "r").status).toBe("running");
    raw.exec("DROP TRIGGER refuse_events");

    raw.exec("BEGIN IMMEDIATE");
    raw.exec(`CREATE TRIGGER refuse_events BEFORE INSERT ON factory_events BEGIN SELECT RAISE(ABORT, 'event log down'); END`);
    expect(() => transitionRun(db, { runId: "r", from: ["running"], to: "failed", kind: "complete", actor: "w", at: AT })).toThrow();
    expect(raw.isTransaction).toBe(true);
    raw.exec("ROLLBACK");
    expect(runState(raw, "r").status).toBe("running");
    raw.close();
  });
});
