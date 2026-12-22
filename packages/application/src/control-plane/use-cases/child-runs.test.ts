import { describe, expect, it } from "vitest";
import { mergeFactorifyConfig, type FactorifyConfig } from "@tx-agent-kit/config";
import { run } from "@tx-agent-kit/testing/testing";
import type { SqliteDb } from "../db/sqlite";
import { cancelRun, terminateRun } from "./run-control";
import { spawnChildRun } from "./runs";
import { openQueuedRunTestDeps } from "../run-workflow/testing";
import { failureCode, fixedConfigStore } from "./testing";

const setup = (runs: Partial<FactorifyConfig["runs"]> = {}) =>
  run(openQueuedRunTestDeps("run_root", fixedConfigStore(mergeFactorifyConfig({ runs }))));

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
  it("refuses a spawn past the configured [runs] max_children_per_run with bad_request", async () => {
    const { db, deps } = await setup({ maxChildrenPerRun: 2 });
    await run(spawnChildRun.run(deps, child("One")));
    await run(spawnChildRun.run(deps, child("Two")));
    expect(await run(failureCode(spawnChildRun.run(deps, child("Three"))))).toBe("bad_request");
    db.raw.close();
  });

  // @spec INV-DUR-023
  it("refuses a spawn under a finished parent with conflict", async () => {
    const { db, deps } = await setup();
    db.raw.prepare(`UPDATE factory_runs SET status = 'cancelled' WHERE id = 'run_root'`).run();
    expect(await run(failureCode(spawnChildRun.run(deps, child("One"))))).toBe("conflict");
    db.raw.close();
  });

  // @spec INV-DUR-024
  it("returns the existing child for a repeated spawn and announces only the first", async () => {
    const { db, deps, events } = await setup();
    const first = await run(spawnChildRun.run(deps, child("One", "run_child")));
    const again = await run(spawnChildRun.run(deps, child("One", "run_child")));
    expect(again).toEqual(first);
    expect(events.filter((event) => event.type === "run.child_spawned")).toHaveLength(1);
    expect(await run(failureCode(spawnChildRun.run(deps, child("Other", "run_child"))))).toBe("conflict");
    db.raw.close();
  });

  // @spec INV-DUR-026
  it("stores the spawn's parentClosePolicy, or config [runs] parent_close_policy, and applies it when the parent closes", async () => {
    const { db, deps } = await setup({ parentClosePolicy: "abandon" });
    await run(spawnChildRun.run(deps, child("Default", "run_default")));
    await run(spawnChildRun.run(deps, child("Terminate", "run_terminate", "terminate")));
    expect(statusOf(db, "run_default")).toEqual({ status: "queued", parent_close_policy: "abandon" });
    expect(statusOf(db, "run_terminate")).toEqual({ status: "queued", parent_close_policy: "terminate" });

    await run(terminateRun.execute(deps, { runId: "run_root", actor: "bob", reason: "stop" }));
    expect(statusOf(db, "run_default")).toMatchObject({ status: "queued" });
    expect(statusOf(db, "run_terminate")).toMatchObject({ status: "terminated" });
    db.raw.close();
  });
});

describe("child settlement on worker completion", () => {
  // @spec INV-DUR-025
  it("settles a cancel-requested child's activity cancelled, whatever the worker reports", async () => {
    for (const ok of [true, false]) {
      const { db, deps, events } = await setup();
      await run(spawnChildRun.run(deps, child("One", "run_child")));
      putIn(db, "run_child", "running");
      const requested = await run(cancelRun.execute(deps, { runId: "run_child", actor: "alice", reason: "stop" }));
      expect(requested).toMatchObject({ httpStatus: 202 });

      expect((await run(deps.queueAndon.completeWorkerRun("w1", completion("run_child", ok)))).status).toBe(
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
      db.raw.close();
    }
  });

  // @spec INV-DUR-025
  it("settles a passed child's activity completed and a failed one failed, with the worker's result, once", async () => {
    const { db, deps } = await setup();
    await run(spawnChildRun.run(deps, child("Passes", "run_passes")));
    await run(spawnChildRun.run(deps, child("Fails", "run_fails")));
    putIn(db, "run_passes", "running");
    putIn(db, "run_fails", "running");

    await run(deps.queueAndon.completeWorkerRun("w1", completion("run_passes", true)));
    await run(
      deps.queueAndon.completeWorkerRun("w1", { ...completion("run_fails", false), errorSignature: "render_timeout" }),
    );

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
    db.raw.close();
  });
});
