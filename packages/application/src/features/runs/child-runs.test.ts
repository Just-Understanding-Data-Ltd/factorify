import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { defaultFactorifyConfig, type FactorifyConfig } from "@factorify/config";
import type { SqliteDb } from "../../platform/db/sqlite";
import { cancelRun, terminateRun } from "./run-control";
import { spawnChildRun } from "./use-cases";
import { openQueuedRunTestDeps } from "../../workflows/run-workflow/testing";
import { failureCode, fixedConfigStore } from "../../platform/testing";

const setup = (runs: Partial<FactorifyConfig["runs"]> = {}) =>
  openQueuedRunTestDeps("run_root", fixedConfigStore({ ...defaultFactorifyConfig, runs: { ...defaultFactorifyConfig.runs, ...runs } }));

const child = (title: string, runId?: string, parentClosePolicy?: "terminate" | "request_cancel" | "abandon") => ({
  parentRunId: "run_root",
  parentStageId: "generate",
  factoryId: "example-editorial",
  title,
  payloadJson: "{}",
  ...(runId === undefined ? {} : { runId }),
  ...(parentClosePolicy === undefined ? {} : { parentClosePolicy }),
});

/** Put a run in `status`, held by worker w1 for attempt 1 when running. */
const putIn = (db: SqliteDb, runId: string, status: string): void => {
  const running = status === "running";
  db.raw
    .prepare(`UPDATE factory_runs SET status = ?, leased_by_worker = ?, lease_expires_at = ?, attempts = 1 WHERE id = ?`)
    .run(status, running ? "w1" : null, running ? "2099-01-01T00:00:00.000Z" : null, runId);
};

const statusOf = (db: SqliteDb, runId: string) =>
  db.raw.prepare(`SELECT status, parent_close_policy FROM factory_runs WHERE id = ?`).get(runId);

/** The root's child_workflow activity that waits on this child. */
const activityOf = (db: SqliteDb, childRunId: string) =>
  db.raw
    .prepare(`SELECT status, output_json, failure_json FROM run_activities WHERE child_run_id = ? AND activity_kind = 'child_workflow'`)
    .get(childRunId);

const completion = (runId: string, ok: boolean) => ({ runId, attempt: 1, stageId: "render", ok, durationMs: 5 });

describe("runs.spawnChild", () => {
  // @spec INV-DUR-022
  it.effect("refuses a spawn past the configured [runs] max_children_per_run with bad_request", () => Effect.gen(function* () {
    const { deps } = yield* setup({ maxChildrenPerRun: 2 });
    yield* spawnChildRun.run(deps, child("One"));
    yield* spawnChildRun.run(deps, child("Two"));
    expect(yield* failureCode(spawnChildRun.run(deps, child("Three")))).toBe("bad_request");
  }));

  // @spec INV-DUR-023
  it.effect("refuses a spawn under a finished parent with conflict", () => Effect.gen(function* () {
    const { db, deps } = yield* setup();
    db.raw.prepare(`UPDATE factory_runs SET status = 'cancelled' WHERE id = 'run_root'`).run();
    expect(yield* failureCode(spawnChildRun.run(deps, child("One")))).toBe("conflict");
  }));

  // @spec INV-DUR-024
  it.effect("returns the existing child for a repeated spawn and announces only the first", () => Effect.gen(function* () {
    const { deps, events } = yield* setup();
    const first = yield* spawnChildRun.run(deps, child("One", "run_child"));
    const again = yield* spawnChildRun.run(deps, child("One", "run_child"));
    expect(again).toEqual(first);
    expect(events.filter((event) => event.type === "run.child_spawned")).toHaveLength(1);
    expect(yield* failureCode(spawnChildRun.run(deps, child("Other", "run_child")))).toBe("conflict");
  }));

  // @spec INV-DUR-026
  it.effect("stores the spawn's parentClosePolicy, or config [runs] parent_close_policy, and applies it when the parent closes", () => Effect.gen(function* () {
    const { db, deps } = yield* setup({ parentClosePolicy: "abandon" });
    yield* spawnChildRun.run(deps, child("Default", "run_default"));
    yield* spawnChildRun.run(deps, child("Terminate", "run_terminate", "terminate"));
    expect(statusOf(db, "run_default")).toEqual({ status: "queued", parent_close_policy: "abandon" });
    expect(statusOf(db, "run_terminate")).toEqual({ status: "queued", parent_close_policy: "terminate" });

    yield* terminateRun.execute(deps, { runId: "run_root", actor: "bob", reason: "stop" });
    expect(statusOf(db, "run_default")).toMatchObject({ status: "queued" });
    expect(statusOf(db, "run_terminate")).toMatchObject({ status: "terminated" });
  }));
});

describe("child settlement on worker completion", () => {
  // @spec INV-DUR-025
  it.effect("settles a cancel-requested child's activity cancelled, whatever the worker reports", () => Effect.gen(function* () {
    for (const ok of [true, false]) {
      const { db, deps, events } = yield* setup();
      yield* spawnChildRun.run(deps, child("One", "run_child"));
      putIn(db, "run_child", "running");
      const requested = yield* cancelRun.execute(deps, { runId: "run_child", actor: "alice", reason: "stop" });
      expect(requested).toMatchObject({ httpStatus: 202 });

      expect((yield* deps.queueAndon.completeWorkerRun("w1", completion("run_child", ok))).status).toBe(
        "cancelled",
      );
      expect(activityOf(db, "run_child")).toEqual({
        status: "cancelled",
        output_json: null,
        failure_json: JSON.stringify({ signature: "cancelled", message: "stop" }),
      });
      // The parent's history hears of it as a child that did not complete, announced once.
      expect(events.map((event) => event.type).filter((type) => type.startsWith("child_workflow_"))).toEqual([
        "child_workflow_started",
        "child_workflow_failed",
      ]);
    }
  }));

  // @spec INV-DUR-025
  it.effect("settles a passed child's activity completed and a failed one failed, with the worker's result, once", () => Effect.gen(function* () {
    const { db, deps } = yield* setup();
    yield* spawnChildRun.run(deps, child("Passes", "run_passes"));
    yield* spawnChildRun.run(deps, child("Fails", "run_fails"));
    putIn(db, "run_passes", "running");
    putIn(db, "run_fails", "running");

    yield* deps.queueAndon.completeWorkerRun("w1", completion("run_passes", true));
    yield* deps.queueAndon.completeWorkerRun("w1", { ...completion("run_fails", false), errorSignature: "render_timeout" });

    expect(activityOf(db, "run_passes")).toEqual({
      status: "completed",
      output_json: JSON.stringify({ artifactUri: null, rubricScore: null }),
      failure_json: null,
    });
    expect(activityOf(db, "run_fails")).toEqual({
      status: "failed",
      output_json: null,
      failure_json: JSON.stringify({ signature: "render_timeout", message: "Child workflow failed" }),
    });
    expect(
      db.raw
        .prepare(`SELECT event_type FROM factory_events WHERE run_id = 'run_root' AND event_type LIKE 'child_workflow_%' ORDER BY rowid`)
        .all(),
    ).toEqual([
      { event_type: "child_workflow_started" },
      { event_type: "child_workflow_started" },
      { event_type: "child_workflow_completed" },
      { event_type: "child_workflow_failed" },
    ]);
  }));
});
