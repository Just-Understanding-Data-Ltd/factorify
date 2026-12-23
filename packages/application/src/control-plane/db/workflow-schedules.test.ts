import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig } from "@factorify/config";
import { makeWorkflowSchedules } from "@domains/factories";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { failureOf, must } from "@factorify/testing/testing";
import { tickSchedules } from "../maintenance";
import { queueRules } from "../queue-limit";
import { addFactories, openFactoryTestDeps } from "../run-workflow/testing";
import type { SqliteDb } from "./sqlite";
import { openTestDb } from "../use-cases/testing";

// The factories domain's schedule service against the live control-plane DDL: overlap policies
// read the runs a schedule created from factory_runs.

const CATCH_UP_WINDOW_SEC = 3600;

const openDb = async (): Promise<SqliteDb> => {
  const db = await Effect.runPromise(openTestDb());
  await Effect.runPromise(addFactories(db, "example-editorial"));
  return db;
};

/**
 * The same database, but `beforeFirstTx` runs once just before the first transaction opens: what
 * another ticker or an operator does between this ticker reading the due schedules and firing one.
 */
const interleaved = (orm: ControlPlaneSqlite, beforeFirstTx: () => void): ControlPlaneSqlite => {
  const transaction = orm.transaction.bind(orm);
  orm.transaction = (body, config) => {
    orm.transaction = transaction;
    beforeFirstTx();
    return orm.transaction(body, config);
  };
  return orm;
};

const scheduleRow = (db: SqliteDb, id: string) =>
  db.raw.prepare(`SELECT status, next_run_at, total_runs, skipped_runs FROM workflow_schedules WHERE id = ?`).get(id);

const runCount = (db: SqliteDb, scheduleId: string): number =>
  Number(
    db.raw
      .prepare(`SELECT COUNT(*) AS n FROM factory_runs WHERE json_extract(manifest_json, '$.scheduleId') = ?`)
      .get(scheduleId)?.n,
  );

const makeDue = (db: SqliteDb, id: string, nextRunAt: string) =>
  db.raw.prepare(`UPDATE workflow_schedules SET next_run_at = ? WHERE id = ?`).run(nextRunAt, id);

describe("workflow schedules on the control-plane database", () => {
  // @spec INV-DISPATCH-019
  it("rechecks a schedule inside the firing transaction: one paused or deleted after the read fires nothing", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    for (const id of ["sch_paused", "sch_deleted", "sch_live"]) {
      await Effect.runPromise(
        repo.createSchedule({ id, name: id, factoryId: "example-editorial", cronExpr: "*/5 * * * *" }),
      );
      makeDue(db, id, "2026-12-21T09:00:00.000Z");
    }
    const ticker = makeWorkflowSchedules(
      interleaved(db.orm, () => {
        db.raw.prepare(`UPDATE workflow_schedules SET status = 'paused' WHERE id = 'sch_paused'`).run();
        db.raw.prepare(`DELETE FROM workflow_schedules WHERE id = 'sch_deleted'`).run();
      }),
    );

    const outcomes = await Effect.runPromise(
      ticker.tickDueSchedules(new Date("2026-12-21T09:01:00.000Z"), CATCH_UP_WINDOW_SEC),
    );

    expect(outcomes.map((o) => [o.scheduleId, o.outcome])).toEqual([["sch_live", "triggered"]]);
    expect(runCount(db, "sch_paused")).toBe(0);
    expect(runCount(db, "sch_deleted")).toBe(0);
    expect(runCount(db, "sch_live")).toBe(1);
    expect(scheduleRow(db, "sch_paused")).toMatchObject({
      status: "paused",
      next_run_at: "2026-12-21T09:00:00.000Z",
      total_runs: 0,
      skipped_runs: 0,
    });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-019
  it("fires a slot once when two tickers read it together, and not again after a restart", async () => {
    const db = await openDb();
    const first = makeWorkflowSchedules(db.orm);
    await Effect.runPromise(
      first.createSchedule({
        id: "sch_once",
        name: "Once",
        factoryId: "example-editorial",
        cronExpr: "*/5 * * * *",
        overlapPolicy: "skip",
      }),
    );
    makeDue(db, "sch_once", "2026-12-21T09:00:00.000Z");
    const now = new Date("2026-12-21T09:01:00.000Z");
    let firstOutcomes: ReadonlyArray<{ readonly outcome: string }> = [];
    // The second ticker has read the due slot; the first fires it before the second's transaction.
    const second = makeWorkflowSchedules(
      interleaved(db.orm, () => {
        firstOutcomes = Effect.runSync(first.tickDueSchedules(now, CATCH_UP_WINDOW_SEC));
      }),
    );

    const secondOutcomes = await Effect.runPromise(second.tickDueSchedules(now, CATCH_UP_WINDOW_SEC));

    expect(firstOutcomes.map((o) => o.outcome)).toEqual(["triggered"]);
    expect(secondOutcomes).toEqual([]);
    expect(runCount(db, "sch_once")).toBe(1);
    expect(scheduleRow(db, "sch_once")).toMatchObject({
      next_run_at: "2026-12-21T09:05:00.000Z",
      total_runs: 1,
      skipped_runs: 0,
    });

    const restarted = makeWorkflowSchedules(db.orm);
    expect(
      await Effect.runPromise(restarted.tickDueSchedules(new Date("2026-12-21T09:01:30.000Z"), CATCH_UP_WINDOW_SEC)),
    ).toEqual([]);
    expect(runCount(db, "sch_once")).toBe(1);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-020
  it("skips a slot older than the catch-up window as missed and fires one exactly at its edge", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    for (const id of ["sch_stale", "sch_edge"]) {
      await Effect.runPromise(
        repo.createSchedule({ id, name: id, factoryId: "example-editorial", cronExpr: "0 7 * * *" }),
      );
    }
    // After an outage: the stale slot is one second past the window, the edge slot exactly at it.
    makeDue(db, "sch_stale", "2026-12-21T08:59:59.000Z");
    makeDue(db, "sch_edge", "2026-12-21T09:00:00.000Z");

    const outcomes = await Effect.runPromise(
      repo.tickDueSchedules(new Date("2026-12-21T10:00:00.000Z"), CATCH_UP_WINDOW_SEC),
    );

    expect(outcomes.map((o) => [o.scheduleId, o.outcome, o.createdRunIds.length])).toEqual([
      ["sch_stale", "missed", 0],
      ["sch_edge", "triggered", 1],
    ]);
    expect(runCount(db, "sch_stale")).toBe(0);
    expect(scheduleRow(db, "sch_stale")).toMatchObject({
      next_run_at: "2026-12-22T07:00:00.000Z",
      total_runs: 0,
      skipped_runs: 1,
    });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-020
  it("records a missed slot as a schedule_missed event, using the configured catch-up window", async () => {
    const { db, deps, events } = await Effect.runPromise(openFactoryTestDeps());
    await Effect.runPromise(
      deps.schedules.createSchedule({ id: "sch_weekend", name: "Weekend", factoryId: "example-editorial", cronExpr: "0 9 * * *" }),
    );
    // The slots of Friday, Saturday and Sunday, seen on Monday morning with the default 1 h window.
    makeDue(db, "sch_weekend", "2026-12-18T09:00:00.000Z");

    const outcomes = await Effect.runPromise(tickSchedules(deps, new Date("2026-12-21T08:30:00.000Z")));

    expect(outcomes.map((o) => o.outcome)).toEqual(["missed"]);
    expect(runCount(db, "sch_weekend")).toBe(0);
    expect(scheduleRow(db, "sch_weekend")).toMatchObject({ next_run_at: "2026-12-21T09:00:00.000Z", skipped_runs: 3 });
    const logged = db.raw
      .prepare(
        `SELECT actor, json_extract(payload_json, '$.scheduleId') AS schedule_id, json_extract(payload_json, '$.skippedSlots') AS skipped
         FROM factory_events
         WHERE event_type = 'schedule_missed'`,
      )
      .all()
      .map((row) => [row.actor, row.schedule_id, row.skipped]);
    expect(logged).toEqual([["system:scheduler", "sch_weekend", 3]]);
    expect(events.filter((e) => e.type === "schedule_missed")).toHaveLength(1);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-020
  it("fires the latest slot after an outage and counts the earlier ones, whatever their age", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    const after = async (id: string, cronExpr: string, dueSince: string, at: string) => {
      await Effect.runPromise(repo.createSchedule({ id, name: id, factoryId: "example-editorial", cronExpr, overlapPolicy: "allow" }));
      makeDue(db, id, dueSince);
      await Effect.runPromise(repo.tickDueSchedules(new Date(at), CATCH_UP_WINDOW_SEC));
      const slots = db.raw
        .prepare(`SELECT json_extract(manifest_json, '$.scheduledFor') AS slot FROM factory_runs WHERE title = ?`)
        .all(id)
        .map((run) => run["slot"]);
      return { ...scheduleRow(db, id), slots };
    };
    // Friday's slot is too old on Monday, and Monday's is half an hour old.
    expect(await after("sch_daily", "0 7 * * *", "2026-12-18T07:00:00.000Z", "2026-12-21T07:30:00.000Z")).toMatchObject({
      slots: ["2026-12-21T07:00:00.000Z"], skipped_runs: 3, next_run_at: "2026-12-22T07:00:00.000Z",
    });
    // All of them within the window: one run says as much as eleven.
    expect(await after("sch_often", "*/5 * * * *", "2026-12-21T06:40:00.000Z", "2026-12-21T07:30:00.000Z")).toMatchObject({
      slots: ["2026-12-21T07:30:00.000Z"], skipped_runs: 10, next_run_at: "2026-12-21T07:35:00.000Z",
    });
    expect(await after("sch_stale", "0 7 * * *", "2026-12-18T07:00:00.000Z", "2026-12-21T12:00:00.000Z")).toMatchObject({
      slots: [], skipped_runs: 4, next_run_at: "2026-12-22T07:00:00.000Z",
    });
    // Counting stops at 1,000, and the slot that is fired is still the latest.
    expect(await after("sch_minute", "* * * * *", "2026-12-14T07:00:00.000Z", "2026-12-21T07:30:20.000Z")).toMatchObject({
      slots: ["2026-12-21T07:30:00.000Z"], skipped_runs: 1000, next_run_at: "2026-12-21T07:31:00.000Z",
    });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-020
  it("records what a tick did in the transaction that moves the clock, or does neither", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    await Effect.runPromise(repo.createSchedule({ id: "sch_log", name: "Log", factoryId: "example-editorial", cronExpr: "0 7 * * *" }));
    makeDue(db, "sch_log", "2026-12-20T07:00:00.000Z");
    const tick = () => Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T06:00:00.000Z"), CATCH_UP_WINDOW_SEC));
    const logged = () => db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'schedule_missed'`).get()?.["n"];

    db.raw.exec(`CREATE TEMP TRIGGER refuse_events BEFORE INSERT ON factory_events BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    expect(await tick()).toEqual([]);
    expect(scheduleRow(db, "sch_log")).toMatchObject({ skipped_runs: 0, next_run_at: "2026-12-20T07:00:00.000Z" });

    db.raw.exec(`DROP TRIGGER refuse_events`);
    expect((await tick()).map((o) => o.outcome)).toEqual(["missed"]);
    expect(logged()).toBe(1);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-040
  it("enforces overlap policies (skip, buffer_one, cancel_other) and idempotent tick firing", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);

    const sSkip = await Effect.runPromise(
      repo.createSchedule({
        id: "sch_skip",
        name: "Skip Overlap",
        factoryId: "example-editorial",
        cronExpr: "*/5 * * * *",
        overlapPolicy: "skip",
      }),
    );

    // Force due in the past
    const dueTime = "2026-12-21T09:00:00.000Z";
    db.raw.prepare(`UPDATE workflow_schedules SET next_run_at = ? WHERE id = ?`).run(dueTime, sSkip.id);

    const tick1 = await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T09:01:00.000Z"), CATCH_UP_WINDOW_SEC));
    expect(tick1.length).toBe(1);
    expect(tick1[0]?.outcome).toBe("triggered");
    expect(tick1[0]?.createdRunIds.length).toBe(1);
    expect(tick1[0]?.createdRunIds[0]).toBeTruthy();

    // Re-tick at same timestamp -> nothing due (idempotent advance)
    const tickDup = await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T09:01:05.000Z"), CATCH_UP_WINDOW_SEC));
    expect(tickDup.length).toBe(0);

    // Next fire arrives while firstRunId is still queued -> skipped!
    const tick2 = await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T09:06:00.000Z"), CATCH_UP_WINDOW_SEC));
    expect(tick2[0]?.outcome).toBe("skipped");
    const afterSkip = await Effect.runPromise(repo.getSchedule(sSkip.id));
    expect(afterSkip?.skipped_runs).toBe(1);

    // buffer_one buffers while active, then fires immediately once previous completes
    const sBuf = await Effect.runPromise(
      repo.createSchedule({
        id: "sch_buf",
        name: "Buffer One",
        factoryId: "example-editorial",
        cronExpr: "0 * * * *",
        overlapPolicy: "buffer_one",
      }),
    );
    db.raw.prepare(`UPDATE workflow_schedules SET next_run_at = ? WHERE id = ?`).run("2026-12-21T09:00:00.000Z", sBuf.id);
    const b1 = await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T09:01:00.000Z"), CATCH_UP_WINDOW_SEC));
    const bufRun1 = must(b1.find((x) => x.scheduleId === sBuf.id)?.createdRunIds[0], "the buffer_one schedule's first run");
    expect(bufRun1).toBeTruthy();

    // Still queued at 10:01 -> buffered
    const b2 = await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T10:01:00.000Z"), CATCH_UP_WINDOW_SEC));
    expect(b2.find((x) => x.scheduleId === sBuf.id)?.outcome).toBe("buffered");

    // Mark bufRun1 passed -> next tick drains buffer immediately even before 11:00!
    db.raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = ?`).run(bufRun1);
    const b3 = await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T10:05:00.000Z"), CATCH_UP_WINDOW_SEC));
    expect(b3.find((x) => x.scheduleId === sBuf.id)?.outcome).toBe("triggered");
    await Effect.runPromise(db.close());
  });

  it("treats a batch as still running while any of its runs is active", async () => {
    // The last run of a batch may finish before the others.
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    for (const policy of ["skip", "cancel_other"] as const) {
      const sch = await Effect.runPromise(
        repo.createSchedule({
          id: `sch_batch_${policy}`,
          name: `Batch ${policy}`,
          factoryId: "example-editorial",
          cronExpr: "*/5 * * * *",
          overlapPolicy: policy,
          batchSize: 3,
        }),
      );
      db.raw.prepare(`UPDATE workflow_schedules SET next_run_at = ? WHERE id = ?`).run("2026-12-21T09:00:00.000Z", sch.id);
      const tick = async (iso: string) =>
        must(
          (await Effect.runPromise(repo.tickDueSchedules(new Date(iso), CATCH_UP_WINDOW_SEC))).find((o) => o.scheduleId === sch.id),
          `a tick outcome for ${sch.id}`,
        );
      const first = await tick("2026-12-21T09:01:00.000Z");
      expect(first.createdRunIds).toHaveLength(3);
      const lastRunId = must(first.createdRunIds[2], "the batch's last run");
      db.raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = ?`).run(lastRunId);

      db.raw.prepare(`UPDATE workflow_schedules SET next_run_at = ? WHERE id = ?`).run("2026-12-21T09:05:00.000Z", sch.id);
      const second = await tick("2026-12-21T09:06:00.000Z");
      const statuses = first.createdRunIds.slice(0, 2).map(
        (id) => db.raw.prepare(`SELECT status FROM factory_runs WHERE id = ?`).get(id)?.status,
      );
      if (policy === "skip") {
        expect(second.outcome).toBe("skipped");
        expect(statuses).toEqual(["queued", "queued"]);
      } else {
        expect(second.outcome).toBe("triggered");
        expect(statuses).toEqual(["cancelled", "cancelled"]);
      }
    }
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-021
  it("cancels a cancel_other schedule's open runs through run cancellation, and starts the new ones when the running one has ended", async () => {
    const { db, deps, events } = await Effect.runPromise(openFactoryTestDeps());
    await Effect.runPromise(
      deps.schedules.createSchedule({
        id: "sch_cancel",
        name: "Cancel other",
        factoryId: "example-editorial",
        cronExpr: "*/5 * * * *",
        overlapPolicy: "cancel_other",
        batchSize: 3,
      }),
    );
    makeDue(db, "sch_cancel", "2026-12-21T09:00:00.000Z");
    const [first] = await Effect.runPromise(tickSchedules(deps, new Date("2026-12-21T09:01:00.000Z")));
    const earlier = must(first, "the first firing").createdRunIds;
    expect(earlier).toHaveLength(3);

    // One earlier run is running on a worker, one sleeps, one is still queued.
    await Effect.runPromise(
      deps.workerRegistry.register({ workerId: "w1", hostSlug: "studio", name: "w1", capabilities: [], workflows: ["article@1"], maxConcurrency: 4 }),
    );
    const job = must(
      (await Effect.runPromise(deps.execRepo.claimNextRun("w1", { leaseTtlSec: 3600, dailySpendCapMillicents: null, queueRules: queueRules(defaultFactorifyConfig), now: new Date() }))).claimed,
      "a claimed run",
    ).job;
    const [sleeping, queued] = earlier.filter((id) => id !== job.id);
    db.raw.prepare(`UPDATE factory_runs SET status = 'sleeping' WHERE id = ?`).run(must(sleeping, "a second run"));

    makeDue(db, "sch_cancel", "2026-12-21T09:05:00.000Z");
    const [second] = await Effect.runPromise(tickSchedules(deps, new Date("2026-12-21T09:06:00.000Z")));
    expect(second).toMatchObject({ outcome: "buffered", createdRunIds: [] });

    const statusOf = (runId: string) => db.raw.prepare(`SELECT status, leased_by_worker FROM factory_runs WHERE id = ?`).get(runId);
    expect(statusOf(must(queued, "a third run"))).toEqual({ status: "cancelled", leased_by_worker: null });
    expect(statusOf(must(sleeping, "a second run"))).toEqual({ status: "cancelled", leased_by_worker: null });
    expect(statusOf(job.id)).toEqual({ status: "running", leased_by_worker: "w1" });
    const logged = (eventType: string) =>
      db.raw
        .prepare(
          `SELECT run_id, actor, json_extract(payload_json, '$.reason') AS reason FROM factory_events
           WHERE event_type = ? ORDER BY run_id`,
        )
        .all(eventType)
        .map((row) => [row.run_id, row.actor, row.reason]);
    expect(logged("run_cancelled")).toEqual(
      [sleeping, queued].sort().map((runId) => [runId, "system:scheduler", "schedule_overlap"]),
    );
    // The next slot finds the run still at it: the slot that waits is counted, and nobody is asked twice.
    expect(await Effect.runPromise(tickSchedules(deps, new Date("2026-12-21T09:11:00.000Z")))).toMatchObject([{ outcome: "buffered" }]);
    expect(scheduleRow(db, "sch_cancel")).toMatchObject({ total_runs: 3, skipped_runs: 1 });
    expect(logged("run_cancel_requested")).toEqual([[job.id, "system:scheduler", "schedule_overlap"]]);
    expect(
      db.raw.prepare(`SELECT sender, note, status FROM workflow_signals WHERE run_id = ? AND signal_name = '__cancel'`).all(job.id),
    ).toEqual([{ sender: "system:scheduler", note: "schedule_overlap", status: "delivered" }]);
    // What the firing recorded is announced once it has committed.
    expect(events.filter((e) => e.type === "run_cancelled")).toHaveLength(2);
    expect(events.filter((e) => e.type === "run_cancel_requested")).toHaveLength(1);

    // The running attempt's completion honours the request.
    db.raw.prepare(`UPDATE factory_runs SET lease_expires_at = '2099-01-01T00:00:00.000Z' WHERE id = ?`).run(job.id);
    const done = await Effect.runPromise(
      deps.queueAndon.completeWorkerRun("w1", { runId: job.id, attempt: job.attempts, stageId: job.current_stage, ok: true, durationMs: 5 }),
    );
    expect(done.status).toBe("cancelled");
    expect(logged("run_cancelled")).toContainEqual([job.id, "system:scheduler", "schedule_overlap"]);
    const [third] = await Effect.runPromise(tickSchedules(deps, new Date("2026-12-21T09:11:05.000Z")));
    expect(third).toMatchObject({ outcome: "triggered" });
    expect(must(third, "the third firing").createdRunIds).toHaveLength(3);
    expect(await Effect.runPromise(tickSchedules(deps, new Date("2026-12-21T09:11:10.000Z")))).toEqual([]);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-021
  it("cancels nothing when the firing transaction rolls back", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    await Effect.runPromise(
      repo.createSchedule({ id: "sch_rollback", name: "Rollback", factoryId: "example-editorial", cronExpr: "*/5 * * * *", overlapPolicy: "cancel_other" }),
    );
    makeDue(db, "sch_rollback", "2026-12-21T09:00:00.000Z");
    const [first] = await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T09:01:00.000Z"), CATCH_UP_WINDOW_SEC));
    const earlier = must(first?.createdRunIds[0], "the first run");

    // Creating the new run fails after the overlap was handled, inside the same transaction.
    db.raw.exec(`CREATE TEMP TRIGGER refuse_new_runs BEFORE INSERT ON factory_runs BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    makeDue(db, "sch_rollback", "2026-12-21T09:05:00.000Z");
    expect(await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T09:06:00.000Z"), CATCH_UP_WINDOW_SEC))).toEqual([]);
    expect(db.raw.prepare(`SELECT status FROM factory_runs WHERE id = ?`).get(earlier)).toEqual({ status: "queued" });
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'run_cancelled'`).get()).toEqual({ n: 0 });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-040
  it("starts a run beside one that waits for a person under allow, and counts the slot under skip", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    const outcomes: Array<ReadonlyArray<string>> = [];
    for (const overlapPolicy of ["allow", "skip"] as const) {
      const id = `sch_${overlapPolicy}`;
      await Effect.runPromise(repo.createSchedule({ id, name: id, factoryId: "example-editorial", cronExpr: "0 * * * *", overlapPolicy }));
      makeDue(db, id, "2026-12-21T09:00:00.000Z");
      for (const time of ["09:01", "10:01"]) {
        outcomes.push((await Effect.runPromise(repo.tickDueSchedules(new Date(`2026-12-21T${time}:00.000Z`), CATCH_UP_WINDOW_SEC))).map((o) => o.outcome));
        db.raw.exec(`UPDATE factory_runs SET status = 'waiting-human-review'`);
      }
      db.raw.prepare(`UPDATE workflow_schedules SET status = 'paused' WHERE id = ?`).run(id);
    }
    expect(outcomes).toEqual([["triggered"], ["triggered"], ["triggered"], ["skipped"]]);
    expect(scheduleRow(db, "sch_allow")).toMatchObject({ total_runs: 2, skipped_runs: 0 });
    expect(scheduleRow(db, "sch_skip")).toMatchObject({ total_runs: 1, skipped_runs: 1 });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-041
  it("fires nothing while paused, and goes on with the first slot after it is resumed", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    // Resuming reads the clock itself, so the slots lie around now, half an hour away from it.
    const cronExpr = `${(new Date().getUTCMinutes() + 30) % 60} * * * *`;
    const hourFromNow = (hours: number) => new Date(Date.now() + hours * 3_600_000);
    const tick = async (hours: number) => (await Effect.runPromise(repo.tickDueSchedules(hourFromNow(hours), CATCH_UP_WINDOW_SEC))).map((o) => o.outcome);
    await Effect.runPromise(repo.createSchedule({ id: "sch_pause", name: "Pause", factoryId: "example-editorial", cronExpr, overlapPolicy: "buffer_one" }));
    makeDue(db, "sch_pause", hourFromNow(-5).toISOString());
    expect([await tick(-5), await tick(-4)]).toEqual([["triggered"], ["buffered"]]);
    await Effect.runPromise(repo.updateSchedule("sch_pause", { status: "paused" }));
    db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    expect(await tick(-1)).toEqual([]);

    await Effect.runPromise(repo.updateSchedule("sch_pause", { status: "active" }));
    expect(await tick(0)).toEqual([]);
    expect(scheduleRow(db, "sch_pause")).toMatchObject({ status: "active", total_runs: 1, skipped_runs: 0 });
    expect(await tick(1)).toEqual(["triggered"]);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-019
  it("fires a slot once even when it falls due again, and a run by hand leaves the clock alone", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    await Effect.runPromise(repo.createSchedule({ id: "sch_once", name: "Once", factoryId: "example-editorial", cronExpr: "0 * * * *", overlapPolicy: "allow" }));
    const slot = "2026-12-21T09:00:00.000Z";
    const outcomes: Array<string | undefined> = [];
    for (const _ of [1, 2]) {
      makeDue(db, "sch_once", slot);
      outcomes.push((await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T09:01:00.000Z"), CATCH_UP_WINDOW_SEC)))[0]?.outcome);
    }
    expect(outcomes).toEqual(["triggered", "duplicate"]);
    expect(runCount(db, "sch_once")).toBe(1);

    makeDue(db, "sch_once", slot);
    await Effect.runPromise(repo.triggerScheduleNow("sch_once"));
    expect(scheduleRow(db, "sch_once")).toMatchObject({ next_run_at: slot, total_runs: 2 });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-019, INV-DISPATCH-040
  it("fires a buffered slot once, and only when the earlier runs have ended", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    await Effect.runPromise(repo.createSchedule({ id: "sch_buf", name: "Buffer", factoryId: "example-editorial", cronExpr: "0 * * * *", overlapPolicy: "buffer_one" }));
    makeDue(db, "sch_buf", "2026-12-21T09:00:00.000Z");
    const tick = async (time: string) =>
      (await Effect.runPromise(repo.tickDueSchedules(new Date(`2026-12-21T${time}:00.000Z`), CATCH_UP_WINDOW_SEC))).map((o) => o.outcome);
    const endAll = () => db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    expect(await tick("09:01")).toEqual(["triggered"]);
    expect(await tick("10:01")).toEqual(["buffered"]);
    expect(await tick("10:02")).toEqual([]);
    endAll();
    expect(await tick("10:03")).toEqual(["triggered"]);
    endAll();
    expect(await tick("10:04")).toEqual([]);
    expect(runCount(db, "sch_buf")).toBe(2);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-028
  it("holds one buffered slot, counts a further one, and drops the one it holds for no other", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    await Effect.runPromise(repo.createSchedule({ id: "sch_buf", name: "Buffer", factoryId: "example-editorial", cronExpr: "0 * * * *", overlapPolicy: "buffer_one" }));
    makeDue(db, "sch_buf", "2026-12-21T09:00:00.000Z");
    const tick = async (time: string) =>
      (await Effect.runPromise(repo.tickDueSchedules(new Date(`2026-12-21T${time}:00.000Z`), CATCH_UP_WINDOW_SEC))).map((o) => o.outcome);
    const endAll = () => db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    const state = () => db.raw.prepare(`SELECT total_runs, skipped_runs, buffered_pending FROM workflow_schedules WHERE id = 'sch_buf'`).get();

    expect([await tick("09:01"), await tick("10:01"), await tick("11:01")]).toEqual([["triggered"], ["buffered"], ["buffered"]]);
    expect(state()).toEqual({ total_runs: 1, skipped_runs: 1, buffered_pending: 1 });

    await Effect.runPromise(repo.triggerScheduleNow("sch_buf"));
    expect(state()).toEqual({ total_runs: 2, skipped_runs: 1, buffered_pending: 1 });

    // The earlier runs end and the next slot falls due before the buffered one has been fired.
    endAll();
    expect(await tick("12:01")).toEqual(["triggered"]);
    expect(state()).toEqual({ total_runs: 3, skipped_runs: 1, buffered_pending: 1 });
    endAll();
    expect(await tick("12:02")).toEqual(["triggered"]);
    expect(state()).toEqual({ total_runs: 4, skipped_runs: 1, buffered_pending: 0 });

    // A factory that cannot run takes the buffered slot with the due one.
    expect(await tick("13:01")).toEqual(["buffered"]);
    db.raw.exec(`UPDATE factories SET workflow_name = NULL`);
    expect(await tick("14:01")).toEqual(["skipped"]);
    expect(state()).toEqual({ total_runs: 4, skipped_runs: 3, buffered_pending: 0 });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-028
  it("starts the newer slot alone when one falls due under cancel_other before the waiting one has started", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    await Effect.runPromise(repo.createSchedule({ id: "sch_newer", name: "Newer", factoryId: "example-editorial", cronExpr: "0 * * * *", overlapPolicy: "cancel_other" }));
    makeDue(db, "sch_newer", "2026-12-21T09:00:00.000Z");
    const tick = async (time: string) =>
      (await Effect.runPromise(repo.tickDueSchedules(new Date(`2026-12-21T${time}:00.000Z`), CATCH_UP_WINDOW_SEC))).map((o) => o.outcome);

    expect(await tick("09:01")).toEqual(["triggered"]);
    db.raw.exec(`UPDATE factory_runs SET status = 'running'`);
    expect(await tick("10:01")).toEqual(["buffered"]);
    db.raw.exec(`UPDATE factory_runs SET status = 'cancelled'`);
    expect(await tick("11:01")).toEqual(["triggered"]);
    db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    expect(await tick("11:02")).toEqual([]);
    expect(db.raw.prepare(`SELECT total_runs, skipped_runs, buffered_pending FROM workflow_schedules`).get()).toEqual({ total_runs: 2, skipped_runs: 1, buffered_pending: 0 });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-028
  it("keeps the slot that comes within a second of a late fire", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    await Effect.runPromise(repo.createSchedule({ id: "sch_late", name: "Late", factoryId: "example-editorial", cronExpr: "0 * * * *", overlapPolicy: "allow" }));
    makeDue(db, "sch_late", "2026-12-21T09:00:00.000Z");
    const tick = (at: string) => Effect.runPromise(repo.tickDueSchedules(new Date(at), CATCH_UP_WINDOW_SEC));

    await tick("2026-12-21T09:59:59.500Z");
    expect(scheduleRow(db, "sch_late")).toMatchObject({ next_run_at: "2026-12-21T10:00:00.000Z", total_runs: 1 });
    await tick("2026-12-21T10:00:04.500Z");
    expect(scheduleRow(db, "sch_late")).toMatchObject({ next_run_at: "2026-12-21T11:00:00.000Z", total_runs: 2 });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-057
  it("goes on with the next slot when the clock was years ahead and is put right", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    for (const id of ["sch_open", "sch_paused"]) {
      await Effect.runPromise(repo.createSchedule({ id, name: id, factoryId: "example-editorial", cronExpr: "0 * * * *", overlapPolicy: "allow" }));
      makeDue(db, id, "2026-12-21T09:00:00.000Z");
    }
    const tick = async (at: string) =>
      (await Effect.runPromise(repo.tickDueSchedules(new Date(at), CATCH_UP_WINDOW_SEC))).map((o) => [o.scheduleId, o.outcome]);
    const next = (id: string) => scheduleRow(db, id)?.["next_run_at"];
    expect(await tick("2026-12-21T09:00:01.000Z")).toHaveLength(2);
    expect(await tick("2036-01-01T00:30:00.000Z")).toHaveLength(2);
    expect(next("sch_open")).toBe("2036-01-01T01:00:00.000Z");
    db.raw.exec(`UPDATE workflow_schedules SET status = 'paused' WHERE id = 'sch_paused'`);
    const runs = runCount(db, "sch_open");

    // The slot of nine o'clock was fired before, so the first one is that of ten.
    expect(await tick("2026-12-21T09:00:10.000Z")).toEqual([]);
    expect([next("sch_open"), next("sch_paused")]).toEqual(["2026-12-21T10:00:00.000Z", "2036-01-01T01:00:00.000Z"]);
    expect(await tick("2026-12-21T10:00:01.000Z")).toEqual([["sch_open", "triggered"]]);
    expect(runCount(db, "sch_open")).toBe(runs + 1);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-057
  it.each(["allow", "skip", "buffer_one", "cancel_other"] as const)("does not decide again on a slot that it fired while the clock was ahead, under %s", async (overlapPolicy) => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    await Effect.runPromise(repo.createSchedule({ id: "sch", name: "Hourly", factoryId: "example-editorial", cronExpr: "0 * * * *", overlapPolicy }));
    makeDue(db, "sch", "2026-12-21T10:00:00.000Z");
    const tick = async (at: string) => (await Effect.runPromise(repo.tickDueSchedules(new Date(at), CATCH_UP_WINDOW_SEC))).map((o) => o.outcome);
    const next = () => scheduleRow(db, "sch")?.["next_run_at"];
    // More than an hour ahead, for as long as it takes to fire one slot.
    expect(await tick("2026-12-21T10:00:01.000Z")).toEqual(["triggered"]);
    expect(await tick("2026-12-21T08:30:00.000Z")).toEqual([]);
    expect(next()).toBe("2026-12-21T09:00:00.000Z");
    expect(await tick("2026-12-21T09:00:01.000Z")).toHaveLength(1);
    expect(next()).toBe("2026-12-21T11:00:00.000Z");
    const before = runCount(db, "sch");
    expect(await tick("2026-12-21T10:00:01.000Z")).toEqual([]);
    expect(runCount(db, "sch")).toBe(before);
    expect(await tick("2026-12-21T11:00:01.000Z")).toHaveLength(1);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-057
  it("does not decide again on a slot that it skipped or held back when the clock was ahead by less than an hour", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    for (const overlapPolicy of ["skip", "buffer_one"] as const) {
      await Effect.runPromise(repo.createSchedule({ id: overlapPolicy, name: overlapPolicy, factoryId: "example-editorial", cronExpr: "0 * * * *", overlapPolicy }));
      makeDue(db, overlapPolicy, "2026-12-21T09:00:00.000Z");
    }
    const tick = async (at: string) => (await Effect.runPromise(repo.tickDueSchedules(new Date(at), CATCH_UP_WINDOW_SEC))).map((o) => [o.scheduleId, o.outcome]);
    const end = () => db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    await tick("2026-12-21T09:00:01.000Z");
    expect(await tick("2026-12-21T10:00:01.000Z")).toEqual(expect.arrayContaining([["skip", "skipped"], ["buffer_one", "buffered"]]));
    end();
    expect(await tick("2026-12-21T10:00:06.000Z")).toEqual([["buffer_one", "triggered"]]);
    end();
    expect(await tick("2026-12-21T09:59:50.000Z")).toEqual([]);
    expect(await tick("2026-12-21T10:00:01.000Z")).toEqual([]);
    expect(await tick("2026-12-21T11:00:01.000Z")).toHaveLength(2);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-028
  it("fires the other due schedules when one of them cannot be fired", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    for (const [id, dueAt] of [["sch_a", "2026-12-21T09:00:00.000Z"], ["sch_broken", "2026-12-21T09:00:01.000Z"], ["sch_z", "2026-12-21T09:00:02.000Z"]] as const) {
      await Effect.runPromise(repo.createSchedule({ id, name: id, factoryId: "example-editorial", cronExpr: "0 * * * *" }));
      makeDue(db, id, dueAt);
    }
    db.raw.exec(`CREATE TEMP TRIGGER refuse_one BEFORE INSERT ON factory_runs WHEN NEW.title = 'sch_broken' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const outcomes = await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T09:01:00.000Z"), CATCH_UP_WINDOW_SEC));
    expect(outcomes.map((o) => [o.scheduleId, o.outcome])).toEqual([["sch_a", "triggered"], ["sch_z", "triggered"]]);
    // It stays due, so the next tick tries it again.
    expect(scheduleRow(db, "sch_broken")).toMatchObject({ next_run_at: "2026-12-21T09:00:01.000Z", total_runs: 0 });
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-028
  it("fires a due schedule behind any number that cannot be fired", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    const broken = Array.from({ length: 50 }, (_, i) => `broken-${i}`);
    for (const id of [...broken, "good"]) {
      await Effect.runPromise(repo.createSchedule({ id, name: id, factoryId: "example-editorial", cronExpr: "0 * * * *" }));
      makeDue(db, id, id === "good" ? "2026-12-21T09:00:01.000Z" : "2026-12-21T09:00:00.000Z");
    }
    db.raw.exec(`CREATE TEMP TRIGGER refuse_most BEFORE INSERT ON factory_runs WHEN NEW.title LIKE 'broken-%' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const outcomes = await Effect.runPromise(repo.tickDueSchedules(new Date("2026-12-21T09:01:00.000Z"), CATCH_UP_WINDOW_SEC));
    expect(outcomes.map((o) => o.scheduleId)).toEqual(["good"]);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-028
  it("keeps a due slot when the schedule is saved again with the timing it had", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    const saved = { name: "Saved", factoryId: "example-editorial", cronExpr: "0 9 * * *", timezone: "UTC" } as const;
    await Effect.runPromise(repo.createSchedule({ id: "sch_saved", ...saved }));
    makeDue(db, "sch_saved", "2026-12-21T09:00:00.000Z");
    const slot = () => scheduleRow(db, "sch_saved")?.["next_run_at"];
    await Effect.runPromise(repo.updateSchedule("sch_saved", { ...saved, name: "Renamed" }));
    expect(slot()).toBe("2026-12-21T09:00:00.000Z");
    for (const change of [{ cronExpr: "0 10 * * *" }, { timezone: "Asia/Tokyo" }]) {
      makeDue(db, "sch_saved", "2026-12-21T09:00:00.000Z");
      await Effect.runPromise(repo.updateSchedule("sch_saved", change));
      expect(slot()).not.toBe("2026-12-21T09:00:00.000Z");
    }
    await Effect.runPromise(db.close());
  });

  // @spec INV-DUR-056
  it("is not saved with a payload that is not a JSON object, whether it is created or changed", async () => {
    const db = await openDb();
    const repo = makeWorkflowSchedules(db.orm);
    const saved = { id: "sch_tea", name: "Tea", factoryId: "example-editorial", cronExpr: "0 9 * * *" };
    const refused = { code: "bad_request", message: 'payloadJson must be a JSON object that can be read, such as {"topic":"tea"}' };
    for (const payloadJson of ['{"topic":"tea",}', "[1]", "null"]) {
      expect(await failureOf(repo.createSchedule({ ...saved, payloadJson })), payloadJson).toMatchObject(refused);
    }
    expect(await Effect.runPromise(repo.listSchedules())).toEqual([]);
    // A form that is left empty gives no fields.
    expect(await Effect.runPromise(repo.createSchedule({ ...saved, payloadJson: " " }))).toMatchObject({ payload_json: "{}" });
    expect(await failureOf(repo.updateSchedule("sch_tea", { payloadJson: "[1]" }))).toMatchObject(refused);
    expect(await Effect.runPromise(repo.getSchedule("sch_tea"))).toMatchObject({ payload_json: "{}" });
    await Effect.runPromise(db.close());
  });
});
