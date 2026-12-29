import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { defaultFactorifyConfig } from "@factorify/config";
import { pacingOff } from "@domains/bandit-arms/testing";
import { makeWorkflowSchedules } from "@domains/factories";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { must } from "@factorify/testing/testing";
import { tickSchedules } from "./maintenance";
import { queueRules } from "./queue-limit";
import { addFactories, openFactoryTestDeps } from "./run-workflow/testing";
import type { SqliteDb } from "../platform/db/sqlite";
import { openTestDb } from "../platform/testing";

// The factories domain's schedule service against the live control-plane DDL: overlap policies
// read the runs a schedule created from factory_runs.

const CATCH_UP_WINDOW_SEC = 3600;

const makeDue = (db: SqliteDb, id: string, nextRunAt: string) =>
  db.raw.prepare(`UPDATE workflow_schedules SET next_run_at = ? WHERE id = ?`).run(nextRunAt, id);

type ScheduleFields = Omit<Parameters<ReturnType<typeof makeWorkflowSchedules>["createSchedule"]>[0], "id" | "name" | "factoryId">;

/** A database of its own with the schedule service on it. */
const openSchedules = () => Effect.gen(function* () {
  const db = yield* openTestDb();
  yield* addFactories(db, "example-editorial");
  const repo = makeWorkflowSchedules(db.orm, pacingOff);
  const tick = (at: string | Date) => repo.tickDueSchedules(new Date(at), CATCH_UP_WINDOW_SEC);
  return {
    db,
    repo,
    tick,
    /** What a tick at a time of the day, such as 09:01, did with each due schedule. */
    outcomesAt: (time: string) => Effect.map(tick(`2026-12-21T${time}:00.000Z`), (rows) => rows.map((o) => o.outcome)),
    /** Saves a schedule, whose next slot falls due at `dueAt`. */
    schedule: (id: string, dueAt: string, fields: ScheduleFields) => Effect.gen(function* () {
      yield* repo.createSchedule({ id, name: id, factoryId: "example-editorial", ...fields });
      makeDue(db, id, dueAt);
    }),
  };
});

/**
 * The same database, but `beforeFirstTx` runs once just before the first transaction opens: what
 * another ticker or an operator does between this ticker reading the due schedules and firing one.
 */
const interleaved = (orm: ControlPlaneSqlite, beforeFirstTx: () => void): ControlPlaneSqlite => {
  const begin = orm.run.bind(orm);
  orm.run = (query) => {
    orm.run = begin;
    beforeFirstTx();
    return orm.run(query);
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

describe("workflow schedules on the control-plane database", () => {
  // @spec INV-DISPATCH-118
  it.effect("puts each run in the workspace that the schedule has when it fires, and the runs it has started keep theirs", () => Effect.gen(function* () {
    const { db, repo, schedule, tick } = yield* openSchedules();
    yield* schedule("sch_north", "2026-12-21T09:00:00.000Z", { cronExpr: "*/5 * * * *", workspaceId: "north", overlapPolicy: "allow" });
    yield* schedule("sch_free", "2026-12-21T09:00:00.000Z", { cronExpr: "*/5 * * * *", overlapPolicy: "allow" });
    expect(yield* repo.listSchedules()).toMatchObject([{ id: "sch_free", workspace_id: null }, { id: "sch_north", workspace_id: "north" }]);
    yield* tick("2026-12-21T09:01:00.000Z");
    // A change that says nothing of it keeps it, and null takes it away.
    expect(yield* repo.updateSchedule("sch_north", { name: "Renamed" })).toMatchObject({ workspace_id: "north" });
    expect(yield* repo.updateSchedule("sch_north", { workspaceId: null })).toMatchObject({ workspace_id: null });
    expect(yield* repo.updateSchedule("sch_free", { workspaceId: "south" })).toMatchObject({ workspace_id: "south" });
    for (const id of ["sch_north", "sch_free"]) makeDue(db, id, "2026-12-21T09:05:00.000Z");
    yield* tick("2026-12-21T09:06:00.000Z");
    const started = db.raw.prepare(`SELECT json_extract(manifest_json, '$.scheduleId') AS schedule, workspace_id FROM factory_runs ORDER BY created_at, schedule`).all();
    expect(started.map((run) => [run["schedule"], run["workspace_id"]])).toEqual([["sch_free", null], ["sch_north", "north"], ["sch_free", "south"], ["sch_north", null]]);
  }));

  // @spec INV-DISPATCH-019
  it.effect("rechecks a schedule inside the firing transaction: one paused or deleted after the read fires nothing", () => Effect.gen(function* () {
    const { db, schedule } = yield* openSchedules();
    for (const id of ["sch_paused", "sch_deleted", "sch_live"]) {
      yield* schedule(id, "2026-12-21T09:00:00.000Z", { cronExpr: "*/5 * * * *" });
    }
    const ticker = makeWorkflowSchedules(
      interleaved(db.orm, () => {
        db.raw.prepare(`UPDATE workflow_schedules SET status = 'paused' WHERE id = 'sch_paused'`).run();
        db.raw.prepare(`DELETE FROM workflow_schedules WHERE id = 'sch_deleted'`).run();
      }),
      pacingOff,
    );

    const outcomes = yield* ticker.tickDueSchedules(new Date("2026-12-21T09:01:00.000Z"), CATCH_UP_WINDOW_SEC);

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
  }));

  // @spec INV-DISPATCH-019
  it.effect("fires a slot once when two tickers read it together, and not again after a restart", () => Effect.gen(function* () {
    const { db, repo: first, schedule } = yield* openSchedules();
    yield* schedule("sch_once", "2026-12-21T09:00:00.000Z", { cronExpr: "*/5 * * * *", overlapPolicy: "skip" });
    const now = new Date("2026-12-21T09:01:00.000Z");
    let firstOutcomes: ReadonlyArray<{ readonly outcome: string }> = [];
    const services = yield* Effect.context<never>();
    // The second ticker has read the due slot; the first fires it before the second's transaction.
    const second = makeWorkflowSchedules(
      interleaved(db.orm, () => {
        firstOutcomes = Effect.runSyncWith(services)(first.tickDueSchedules(now, CATCH_UP_WINDOW_SEC));
      }),
      pacingOff,
    );

    const secondOutcomes = yield* second.tickDueSchedules(now, CATCH_UP_WINDOW_SEC);

    expect(firstOutcomes.map((o) => o.outcome)).toEqual(["triggered"]);
    expect(secondOutcomes).toEqual([]);
    expect(runCount(db, "sch_once")).toBe(1);
    expect(scheduleRow(db, "sch_once")).toMatchObject({
      next_run_at: "2026-12-21T09:05:00.000Z",
      total_runs: 1,
      skipped_runs: 0,
    });

    const restarted = makeWorkflowSchedules(db.orm, pacingOff);
    expect(
      yield* restarted.tickDueSchedules(new Date("2026-12-21T09:01:30.000Z"), CATCH_UP_WINDOW_SEC),
    ).toEqual([]);
    expect(runCount(db, "sch_once")).toBe(1);
  }));

  // @spec INV-DISPATCH-020
  it.effect("skips a slot older than the catch-up window as missed and fires one exactly at its edge", () => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    // After an outage: the stale slot is one second past the window, the edge slot exactly at it.
    yield* schedule("sch_stale", "2026-12-21T08:59:59.000Z", { cronExpr: "0 7 * * *" });
    yield* schedule("sch_edge", "2026-12-21T09:00:00.000Z", { cronExpr: "0 7 * * *" });

    const outcomes = yield* tick("2026-12-21T10:00:00.000Z");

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
  }));

  // @spec INV-DISPATCH-020
  it.effect("records a missed slot as a schedule_missed event, using the configured catch-up window", () => Effect.gen(function* () {
    const { db, deps, events } = yield* openFactoryTestDeps();
    yield* deps.schedules.createSchedule({ id: "sch_weekend", name: "Weekend", factoryId: "example-editorial", cronExpr: "0 9 * * *" });
    // The slots of Friday, Saturday and Sunday, seen on Monday morning with the default 1 h window.
    makeDue(db, "sch_weekend", "2026-12-18T09:00:00.000Z");

    const outcomes = yield* tickSchedules(deps, new Date("2026-12-21T08:30:00.000Z"));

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
  }));

  // @spec INV-DISPATCH-020
  it.effect("fires the latest slot after an outage and counts the earlier ones, whatever their age", () => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    const after = (id: string, cronExpr: string, dueSince: string, at: string) => Effect.gen(function* () {
      yield* schedule(id, dueSince, { cronExpr, overlapPolicy: "allow" });
      yield* tick(at);
      const slots = db.raw
        .prepare(`SELECT json_extract(manifest_json, '$.scheduledFor') AS slot FROM factory_runs WHERE title = ?`)
        .all(id)
        .map((run) => run["slot"]);
      return { ...scheduleRow(db, id), slots };
    });
    // Friday's slot is too old on Monday, and Monday's is half an hour old.
    expect(yield* after("sch_daily", "0 7 * * *", "2026-12-18T07:00:00.000Z", "2026-12-21T07:30:00.000Z")).toMatchObject({
      slots: ["2026-12-21T07:00:00.000Z"], skipped_runs: 3, next_run_at: "2026-12-22T07:00:00.000Z",
    });
    // All of them within the window: one run says as much as eleven.
    expect(yield* after("sch_often", "*/5 * * * *", "2026-12-21T06:40:00.000Z", "2026-12-21T07:30:00.000Z")).toMatchObject({
      slots: ["2026-12-21T07:30:00.000Z"], skipped_runs: 10, next_run_at: "2026-12-21T07:35:00.000Z",
    });
    expect(yield* after("sch_stale", "0 7 * * *", "2026-12-18T07:00:00.000Z", "2026-12-21T12:00:00.000Z")).toMatchObject({
      slots: [], skipped_runs: 4, next_run_at: "2026-12-22T07:00:00.000Z",
    });
    // Counting stops at 1,000, and the slot that is fired is still the latest.
    expect(yield* after("sch_minute", "* * * * *", "2026-12-14T07:00:00.000Z", "2026-12-21T07:30:20.000Z")).toMatchObject({
      slots: ["2026-12-21T07:30:00.000Z"], skipped_runs: 1000, next_run_at: "2026-12-21T07:31:00.000Z",
    });
  }));

  // @spec INV-DISPATCH-020
  it.effect("records what a tick did in the transaction that moves the clock, or does neither", () => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    yield* schedule("sch_log", "2026-12-20T07:00:00.000Z", { cronExpr: "0 7 * * *" });
    const logged = () => db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'schedule_missed'`).get()?.["n"];

    db.raw.exec(`CREATE TEMP TRIGGER refuse_events BEFORE INSERT ON factory_events BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    expect(yield* tick("2026-12-21T06:00:00.000Z")).toEqual([]);
    expect(scheduleRow(db, "sch_log")).toMatchObject({ skipped_runs: 0, next_run_at: "2026-12-20T07:00:00.000Z" });

    db.raw.exec(`DROP TRIGGER refuse_events`);
    expect((yield* tick("2026-12-21T06:00:00.000Z")).map((o) => o.outcome)).toEqual(["missed"]);
    expect(logged()).toBe(1);
  }));

  // @spec INV-DISPATCH-040
  it.effect("enforces overlap policies (skip, buffer_one, cancel_other) and idempotent tick firing", () => Effect.gen(function* () {
    const { db, repo, schedule, tick } = yield* openSchedules();
    yield* schedule("sch_skip", "2026-12-21T09:00:00.000Z", { cronExpr: "*/5 * * * *", overlapPolicy: "skip" });

    const tick1 = yield* tick("2026-12-21T09:01:00.000Z");
    expect(tick1.length).toBe(1);
    expect(tick1[0]?.outcome).toBe("triggered");
    expect(tick1[0]?.createdRunIds.length).toBe(1);
    expect(tick1[0]?.createdRunIds[0]).toBeTruthy();

    // Re-tick at same timestamp -> nothing due (idempotent advance)
    const tickDup = yield* tick("2026-12-21T09:01:05.000Z");
    expect(tickDup.length).toBe(0);

    // Next fire arrives while firstRunId is still queued -> skipped!
    const tick2 = yield* tick("2026-12-21T09:06:00.000Z");
    expect(tick2[0]?.outcome).toBe("skipped");
    const afterSkip = yield* repo.getSchedule("sch_skip");
    expect(afterSkip?.skipped_runs).toBe(1);

    // buffer_one buffers while active, then fires immediately once previous completes
    yield* schedule("sch_buf", "2026-12-21T09:00:00.000Z", { cronExpr: "0 * * * *", overlapPolicy: "buffer_one" });
    const b1 = yield* tick("2026-12-21T09:01:00.000Z");
    const bufRun1 = must(b1.find((x) => x.scheduleId === "sch_buf")?.createdRunIds[0], "the buffer_one schedule's first run");
    expect(bufRun1).toBeTruthy();

    // Still queued at 10:01 -> buffered
    const b2 = yield* tick("2026-12-21T10:01:00.000Z");
    expect(b2.find((x) => x.scheduleId === "sch_buf")?.outcome).toBe("buffered");

    // Mark bufRun1 passed -> next tick drains buffer immediately even before 11:00!
    db.raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = ?`).run(bufRun1);
    const b3 = yield* tick("2026-12-21T10:05:00.000Z");
    expect(b3.find((x) => x.scheduleId === "sch_buf")?.outcome).toBe("triggered");
  }));

  it.effect("treats a batch as still running while any of its runs is active", () => Effect.gen(function* () {
    // The last run of a batch may finish before the others.
    const { db, schedule, tick } = yield* openSchedules();
    for (const policy of ["skip", "cancel_other"] as const) {
      const scheduleId = `sch_batch_${policy}`;
      yield* schedule(scheduleId, "2026-12-21T09:00:00.000Z", { cronExpr: "*/5 * * * *", overlapPolicy: policy, batchSize: 3 });
      const outcomeAt = (iso: string) =>
        Effect.map(tick(iso), (rows) => must(rows.find((o) => o.scheduleId === scheduleId), `a tick outcome for ${scheduleId}`));
      const first = yield* outcomeAt("2026-12-21T09:01:00.000Z");
      expect(first.createdRunIds).toHaveLength(3);
      const lastRunId = must(first.createdRunIds[2], "the batch's last run");
      db.raw.prepare(`UPDATE factory_runs SET status = 'passed' WHERE id = ?`).run(lastRunId);

      makeDue(db, scheduleId, "2026-12-21T09:05:00.000Z");
      const second = yield* outcomeAt("2026-12-21T09:06:00.000Z");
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
  }));

  // @spec INV-DISPATCH-021
  it.effect("cancels a cancel_other schedule's open runs through run cancellation, and starts the new ones when the running one has ended", () => Effect.gen(function* () {
    const { db, deps, events } = yield* openFactoryTestDeps();
    yield* deps.schedules.createSchedule({
      id: "sch_cancel",
      name: "Cancel other",
      factoryId: "example-editorial",
      cronExpr: "*/5 * * * *",
      overlapPolicy: "cancel_other",
      batchSize: 3,
    });
    makeDue(db, "sch_cancel", "2026-12-21T09:00:00.000Z");
    const [first] = yield* tickSchedules(deps, new Date("2026-12-21T09:01:00.000Z"));
    const earlier = must(first, "the first firing").createdRunIds;
    expect(earlier).toHaveLength(3);

    // One earlier run is running on a worker, one sleeps, one is still queued.
    yield* deps.workerRegistry.register({ workerId: "w1", hostSlug: "studio", name: "w1", capabilities: [], workflows: ["article@1"], maxConcurrency: 4 });
    const job = must(
      (yield* deps.dispatch.claimNextRun("w1", { leaseTtlSec: 3600, dailySpendCapMillicents: null, queueRules: queueRules(defaultFactorifyConfig), now: new Date() })).claimed,
      "a claimed run",
    ).job;
    const [sleeping, queued] = earlier.filter((id) => id !== job.id);
    db.raw.prepare(`UPDATE factory_runs SET status = 'sleeping' WHERE id = ?`).run(must(sleeping, "a second run"));

    makeDue(db, "sch_cancel", "2026-12-21T09:05:00.000Z");
    const [second] = yield* tickSchedules(deps, new Date("2026-12-21T09:06:00.000Z"));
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
    expect(yield* tickSchedules(deps, new Date("2026-12-21T09:11:00.000Z"))).toMatchObject([{ outcome: "buffered" }]);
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
    const done = yield* deps.queueAndon.completeWorkerRun("w1", { runId: job.id, attempt: job.attempts, stageId: job.current_stage, ok: true, durationMs: 5 });
    expect(done.status).toBe("cancelled");
    expect(logged("run_cancelled")).toContainEqual([job.id, "system:scheduler", "schedule_overlap"]);
    const [third] = yield* tickSchedules(deps, new Date("2026-12-21T09:11:05.000Z"));
    expect(third).toMatchObject({ outcome: "triggered" });
    expect(must(third, "the third firing").createdRunIds).toHaveLength(3);
    expect(yield* tickSchedules(deps, new Date("2026-12-21T09:11:10.000Z"))).toEqual([]);
  }));

  // @spec INV-DISPATCH-021
  it.effect("cancels nothing when the firing transaction rolls back", () => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    yield* schedule("sch_rollback", "2026-12-21T09:00:00.000Z", { cronExpr: "*/5 * * * *", overlapPolicy: "cancel_other" });
    const [first] = yield* tick("2026-12-21T09:01:00.000Z");
    const earlier = must(first?.createdRunIds[0], "the first run");

    // Creating the new run fails after the overlap was handled, inside the same transaction.
    db.raw.exec(`CREATE TEMP TRIGGER refuse_new_runs BEFORE INSERT ON factory_runs BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    makeDue(db, "sch_rollback", "2026-12-21T09:05:00.000Z");
    expect(yield* tick("2026-12-21T09:06:00.000Z")).toEqual([]);
    expect(db.raw.prepare(`SELECT status FROM factory_runs WHERE id = ?`).get(earlier)).toEqual({ status: "queued" });
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'run_cancelled'`).get()).toEqual({ n: 0 });
  }));

  // @spec INV-DISPATCH-040
  it.effect("starts a run beside one that waits for a person under allow, and counts the slot under skip", () => Effect.gen(function* () {
    const { db, schedule, outcomesAt } = yield* openSchedules();
    const outcomes: Array<ReadonlyArray<string>> = [];
    for (const overlapPolicy of ["allow", "skip"] as const) {
      const id = `sch_${overlapPolicy}`;
      yield* schedule(id, "2026-12-21T09:00:00.000Z", { cronExpr: "0 * * * *", overlapPolicy });
      for (const time of ["09:01", "10:01"]) {
        outcomes.push(yield* outcomesAt(time));
        db.raw.exec(`UPDATE factory_runs SET status = 'waiting-human-review'`);
      }
      db.raw.prepare(`UPDATE workflow_schedules SET status = 'paused' WHERE id = ?`).run(id);
    }
    expect(outcomes).toEqual([["triggered"], ["triggered"], ["triggered"], ["skipped"]]);
    expect(scheduleRow(db, "sch_allow")).toMatchObject({ total_runs: 2, skipped_runs: 0 });
    expect(scheduleRow(db, "sch_skip")).toMatchObject({ total_runs: 1, skipped_runs: 1 });
  }));

  // @spec INV-DISPATCH-041
  it.effect("fires nothing while paused, and goes on with the first slot after it is resumed", () => Effect.gen(function* () {
    const { db, repo, schedule, tick } = yield* openSchedules();
    // Resuming reads the clock itself, so the slots lie around now, half an hour away from it.
    const cronExpr = `${(new Date().getUTCMinutes() + 30) % 60} * * * *`;
    const hourFromNow = (hours: number) => new Date(Date.now() + hours * 3_600_000);
    const outcomesIn = (hours: number) => Effect.map(tick(hourFromNow(hours)), (rows) => rows.map((o) => o.outcome));
    yield* schedule("sch_pause", hourFromNow(-5).toISOString(), { cronExpr, overlapPolicy: "buffer_one" });
    expect([yield* outcomesIn(-5), yield* outcomesIn(-4)]).toEqual([["triggered"], ["buffered"]]);
    yield* repo.updateSchedule("sch_pause", { status: "paused" });
    db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    expect(yield* outcomesIn(-1)).toEqual([]);

    yield* repo.updateSchedule("sch_pause", { status: "active" });
    expect(yield* outcomesIn(0)).toEqual([]);
    expect(scheduleRow(db, "sch_pause")).toMatchObject({ status: "active", total_runs: 1, skipped_runs: 0 });
    expect(yield* outcomesIn(1)).toEqual(["triggered"]);
  }));

  // @spec INV-DISPATCH-019
  it.effect("fires a slot once even when it falls due again, and a run by hand leaves the clock alone", () => Effect.gen(function* () {
    const { db, repo, schedule, outcomesAt } = yield* openSchedules();
    const slot = "2026-12-21T09:00:00.000Z";
    yield* schedule("sch_once", slot, { cronExpr: "0 * * * *", overlapPolicy: "allow" });
    expect(yield* outcomesAt("09:01")).toEqual(["triggered"]);
    makeDue(db, "sch_once", slot);
    expect(yield* outcomesAt("09:01")).toEqual(["duplicate"]);
    expect(runCount(db, "sch_once")).toBe(1);

    makeDue(db, "sch_once", slot);
    yield* repo.triggerScheduleNow("sch_once");
    expect(scheduleRow(db, "sch_once")).toMatchObject({ next_run_at: slot, total_runs: 2 });
  }));

  // @spec INV-DISPATCH-019, INV-DISPATCH-040
  it.effect("fires a buffered slot once, and only when the earlier runs have ended", () => Effect.gen(function* () {
    const { db, schedule, outcomesAt } = yield* openSchedules();
    yield* schedule("sch_buf", "2026-12-21T09:00:00.000Z", { cronExpr: "0 * * * *", overlapPolicy: "buffer_one" });
    const endAll = () => db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    expect(yield* outcomesAt("09:01")).toEqual(["triggered"]);
    expect(yield* outcomesAt("10:01")).toEqual(["buffered"]);
    expect(yield* outcomesAt("10:02")).toEqual([]);
    endAll();
    expect(yield* outcomesAt("10:03")).toEqual(["triggered"]);
    endAll();
    expect(yield* outcomesAt("10:04")).toEqual([]);
    expect(runCount(db, "sch_buf")).toBe(2);
  }));

  // @spec INV-DISPATCH-028
  it.effect("holds one buffered slot, counts a further one, and drops the one it holds for no other", () => Effect.gen(function* () {
    const { db, repo, schedule, outcomesAt } = yield* openSchedules();
    yield* schedule("sch_buf", "2026-12-21T09:00:00.000Z", { cronExpr: "0 * * * *", overlapPolicy: "buffer_one" });
    const endAll = () => db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    const state = () => db.raw.prepare(`SELECT total_runs, skipped_runs, buffered_pending FROM workflow_schedules WHERE id = 'sch_buf'`).get();

    expect([yield* outcomesAt("09:01"), yield* outcomesAt("10:01"), yield* outcomesAt("11:01")]).toEqual([["triggered"], ["buffered"], ["buffered"]]);
    expect(state()).toEqual({ total_runs: 1, skipped_runs: 1, buffered_pending: 1 });

    yield* repo.triggerScheduleNow("sch_buf");
    expect(state()).toEqual({ total_runs: 2, skipped_runs: 1, buffered_pending: 1 });

    // The earlier runs end and the next slot falls due before the buffered one has been fired.
    endAll();
    expect(yield* outcomesAt("12:01")).toEqual(["triggered"]);
    expect(state()).toEqual({ total_runs: 3, skipped_runs: 1, buffered_pending: 1 });
    endAll();
    expect(yield* outcomesAt("12:02")).toEqual(["triggered"]);
    expect(state()).toEqual({ total_runs: 4, skipped_runs: 1, buffered_pending: 0 });

    // A factory that cannot run takes the buffered slot with the due one.
    expect(yield* outcomesAt("13:01")).toEqual(["buffered"]);
    db.raw.exec(`UPDATE factories SET workflow_name = NULL`);
    expect(yield* outcomesAt("14:01")).toEqual(["skipped"]);
    expect(state()).toEqual({ total_runs: 4, skipped_runs: 3, buffered_pending: 0 });
  }));

  // @spec INV-DISPATCH-028
  it.effect("counts every slot that passed while a run was open under skip, also those that nothing looked at in time", () => Effect.gen(function* () {
    const { db, schedule, outcomesAt } = yield* openSchedules();
    yield* schedule("sch_skip", "2026-12-21T09:00:00.000Z", { cronExpr: "* * * * *", overlapPolicy: "skip" });
    expect([yield* outcomesAt("09:00"), yield* outcomesAt("09:03")]).toEqual([["triggered"], ["skipped"]]);
    expect(scheduleRow(db, "sch_skip")).toMatchObject({ total_runs: 1, skipped_runs: 3 });
  }));

  // @spec INV-DISPATCH-028
  it.effect("starts the newer slot alone when one falls due under cancel_other before the waiting one has started", () => Effect.gen(function* () {
    const { db, schedule, outcomesAt } = yield* openSchedules();
    yield* schedule("sch_newer", "2026-12-21T09:00:00.000Z", { cronExpr: "0 * * * *", overlapPolicy: "cancel_other" });

    expect(yield* outcomesAt("09:01")).toEqual(["triggered"]);
    db.raw.exec(`UPDATE factory_runs SET status = 'running'`);
    expect(yield* outcomesAt("10:01")).toEqual(["buffered"]);
    db.raw.exec(`UPDATE factory_runs SET status = 'cancelled'`);
    expect(yield* outcomesAt("11:01")).toEqual(["triggered"]);
    db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    expect(yield* outcomesAt("11:02")).toEqual([]);
    expect(db.raw.prepare(`SELECT total_runs, skipped_runs, buffered_pending FROM workflow_schedules`).get()).toEqual({ total_runs: 2, skipped_runs: 1, buffered_pending: 0 });
  }));

  // @spec INV-DISPATCH-028
  it.effect("keeps the slot that comes within a second of a late fire", () => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    yield* schedule("sch_late", "2026-12-21T09:00:00.000Z", { cronExpr: "0 * * * *", overlapPolicy: "allow" });

    yield* tick("2026-12-21T09:59:59.500Z");
    expect(scheduleRow(db, "sch_late")).toMatchObject({ next_run_at: "2026-12-21T10:00:00.000Z", total_runs: 1 });
    yield* tick("2026-12-21T10:00:04.500Z");
    expect(scheduleRow(db, "sch_late")).toMatchObject({ next_run_at: "2026-12-21T11:00:00.000Z", total_runs: 2 });
  }));

  // @spec INV-DISPATCH-028
  it.effect("starts nothing for a schedule whose times cannot be read, says why on it, and leaves it due", () => Effect.gen(function* () {
    const { db, repo, schedule, outcomesAt } = yield* openSchedules();
    const due = "2026-12-21T09:00:00.000Z";
    for (const id of ["sch_zone", "sch_words", "sch_good"]) yield* schedule(id, due, { cronExpr: "0 * * * *", overlapPolicy: "allow" });
    // As a program that knew another list of zones, or a hand in the database, may have left them.
    db.raw.exec(`UPDATE workflow_schedules SET timezone = 'Mars/Olympus' WHERE id = 'sch_zone'`);
    db.raw.exec(`UPDATE workflow_schedules SET cron_expr = 'now and then' WHERE id = 'sch_words'`);

    expect([yield* outcomesAt("09:01"), yield* outcomesAt("09:02"), yield* outcomesAt("09:03"), yield* outcomesAt("10:01")]).toEqual([["triggered"], [], [], ["triggered"]]);
    const left = { next_run_at: due, total_runs: 0, skipped_runs: 0, upcomingRuns: [] };
    expect(yield* repo.getSchedule("sch_zone")).toMatchObject({ ...left, last_error: 'There is no time zone "Mars/Olympus"' });
    const words = yield* repo.getSchedule("sch_words");
    expect(words).toMatchObject(left);
    expect(words?.last_error).toContain('"now and then" is not a cron expression');
    expect([runCount(db, "sch_zone"), runCount(db, "sch_words"), runCount(db, "sch_good")]).toEqual([0, 0, 2]);

    // Somebody can still start it by hand, and one that is not due yet is not brought forward.
    yield* repo.triggerScheduleNow("sch_zone");
    makeDue(db, "sch_zone", "2026-12-22T09:00:00.000Z");
    expect(yield* outcomesAt("10:02")).toEqual([]);
    expect(scheduleRow(db, "sch_zone")).toMatchObject({ next_run_at: "2026-12-22T09:00:00.000Z", total_runs: 1 });
  }));

  it.effect("lets a schedule whose times cannot be read be renamed, stopped and put right, but not turned on", () => Effect.gen(function* () {
    const { db, repo, schedule } = yield* openSchedules();
    yield* schedule("sch_zone", "2026-12-21T09:00:00.000Z", { cronExpr: "0 7 * * *" });
    db.raw.exec(`UPDATE workflow_schedules SET timezone = 'Mars/Olympus'`);
    const update = (patch: Parameters<typeof repo.updateSchedule>[1]) => repo.updateSchedule("sch_zone", patch);

    expect(yield* update({ name: "Renamed", status: "paused" })).toMatchObject({ name: "Renamed", status: "paused" });
    expect(yield* Effect.flip(update({ status: "active" }))).toMatchObject({ code: "bad_request", message: 'There is no time zone "Mars/Olympus"' });
    expect(yield* update({ status: "active", timezone: "Europe/London" })).toMatchObject({ status: "active", timezone: "Europe/London", last_error: null });
  }));

  // @spec INV-DISPATCH-057
  it.effect("goes on with the next slot when the clock was years ahead and is put right", () => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    for (const id of ["sch_open", "sch_paused"]) {
      yield* schedule(id, "2026-12-21T09:00:00.000Z", { cronExpr: "0 * * * *", overlapPolicy: "allow" });
    }
    const next = (id: string) => scheduleRow(db, id)?.["next_run_at"];
    expect(yield* tick("2026-12-21T09:00:01.000Z")).toHaveLength(2);
    expect(yield* tick("2036-01-01T00:30:00.000Z")).toHaveLength(2);
    expect(next("sch_open")).toBe("2036-01-01T01:00:00.000Z");
    db.raw.exec(`UPDATE workflow_schedules SET status = 'paused' WHERE id = 'sch_paused'`);
    const runs = runCount(db, "sch_open");

    // The slot of nine o'clock was fired before, so the first one is that of ten.
    expect(yield* tick("2026-12-21T09:00:10.000Z")).toEqual([]);
    expect([next("sch_open"), next("sch_paused")]).toEqual(["2026-12-21T10:00:00.000Z", "2036-01-01T01:00:00.000Z"]);
    expect(yield* tick("2026-12-21T10:00:01.000Z")).toMatchObject([{ scheduleId: "sch_open", outcome: "triggered" }]);
    expect(runCount(db, "sch_open")).toBe(runs + 1);
  }));

  // @spec INV-DISPATCH-057
  it.effect.each(["allow", "skip", "buffer_one", "cancel_other"] as const)("does not decide again on a slot that it fired while the clock was ahead, under %s", (overlapPolicy) => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    yield* schedule("sch", "2026-12-21T10:00:00.000Z", { cronExpr: "0 * * * *", overlapPolicy });
    const next = () => scheduleRow(db, "sch")?.["next_run_at"];
    // More than an hour ahead, for as long as it takes to fire one slot.
    expect(yield* tick("2026-12-21T10:00:01.000Z")).toMatchObject([{ outcome: "triggered" }]);
    expect(yield* tick("2026-12-21T08:30:00.000Z")).toEqual([]);
    expect(next()).toBe("2026-12-21T09:00:00.000Z");
    expect(yield* tick("2026-12-21T09:00:01.000Z")).toHaveLength(1);
    expect(next()).toBe("2026-12-21T11:00:00.000Z");
    const before = runCount(db, "sch");
    expect(yield* tick("2026-12-21T10:00:01.000Z")).toEqual([]);
    expect(runCount(db, "sch")).toBe(before);
    expect(yield* tick("2026-12-21T11:00:01.000Z")).toHaveLength(1);
  }));

  // @spec INV-DISPATCH-057
  it.effect("does not decide again on a slot that it skipped or held back when the clock was ahead by less than an hour", () => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    for (const overlapPolicy of ["skip", "buffer_one"] as const) {
      yield* schedule(overlapPolicy, "2026-12-21T09:00:00.000Z", { cronExpr: "0 * * * *", overlapPolicy });
    }
    const end = () => db.raw.exec(`UPDATE factory_runs SET status = 'passed'`);
    yield* tick("2026-12-21T09:00:01.000Z");
    expect((yield* tick("2026-12-21T10:00:01.000Z")).map((o) => [o.scheduleId, o.outcome])).toEqual(
      expect.arrayContaining([["skip", "skipped"], ["buffer_one", "buffered"]]),
    );
    end();
    expect(yield* tick("2026-12-21T10:00:06.000Z")).toMatchObject([{ scheduleId: "buffer_one", outcome: "triggered" }]);
    end();
    expect(yield* tick("2026-12-21T09:59:50.000Z")).toEqual([]);
    expect(yield* tick("2026-12-21T10:00:01.000Z")).toEqual([]);
    expect(yield* tick("2026-12-21T11:00:01.000Z")).toHaveLength(2);
  }));

  // @spec INV-DISPATCH-028
  it.effect("fires the other due schedules when one of them cannot be fired", () => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    for (const [id, dueAt] of [["sch_a", "2026-12-21T09:00:00.000Z"], ["sch_broken", "2026-12-21T09:00:01.000Z"], ["sch_z", "2026-12-21T09:00:02.000Z"]] as const) {
      yield* schedule(id, dueAt, { cronExpr: "0 * * * *" });
    }
    db.raw.exec(`CREATE TEMP TRIGGER refuse_one BEFORE INSERT ON factory_runs WHEN NEW.title = 'sch_broken' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const outcomes = yield* tick("2026-12-21T09:01:00.000Z");
    expect(outcomes.map((o) => [o.scheduleId, o.outcome])).toEqual([["sch_a", "triggered"], ["sch_z", "triggered"]]);
    // It stays due, so the next tick tries it again.
    expect(scheduleRow(db, "sch_broken")).toMatchObject({ next_run_at: "2026-12-21T09:00:01.000Z", total_runs: 0 });
  }));

  // @spec INV-DISPATCH-028
  it.effect("fires a due schedule behind any number that cannot be fired", () => Effect.gen(function* () {
    const { db, schedule, tick } = yield* openSchedules();
    const broken = Array.from({ length: 50 }, (_, i) => `broken-${i}`);
    for (const id of [...broken, "good"]) {
      yield* schedule(id, id === "good" ? "2026-12-21T09:00:01.000Z" : "2026-12-21T09:00:00.000Z", { cronExpr: "0 * * * *" });
    }
    db.raw.exec(`CREATE TEMP TRIGGER refuse_most BEFORE INSERT ON factory_runs WHEN NEW.title LIKE 'broken-%' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const outcomes = yield* tick("2026-12-21T09:01:00.000Z");
    expect(outcomes.map((o) => o.scheduleId)).toEqual(["good"]);
  }));

  // @spec INV-DISPATCH-028
  it.effect("keeps a due slot when the schedule is saved again with the timing it had", () => Effect.gen(function* () {
    const { db, repo, schedule } = yield* openSchedules();
    const timing = { cronExpr: "0 9 * * *", timezone: "UTC" } as const;
    yield* schedule("sch_saved", "2026-12-21T09:00:00.000Z", timing);
    const slot = () => scheduleRow(db, "sch_saved")?.["next_run_at"];
    yield* repo.updateSchedule("sch_saved", { ...timing, factoryId: "example-editorial", name: "Renamed" });
    expect(slot()).toBe("2026-12-21T09:00:00.000Z");
    for (const change of [{ cronExpr: "0 10 * * *" }, { timezone: "Asia/Tokyo" }]) {
      makeDue(db, "sch_saved", "2026-12-21T09:00:00.000Z");
      yield* repo.updateSchedule("sch_saved", change);
      expect(slot()).not.toBe("2026-12-21T09:00:00.000Z");
    }
  }));

  // @spec INV-DUR-056
  it.effect("is not saved with a payload that is not a JSON object, whether it is created or changed", () => Effect.gen(function* () {
    const { repo } = yield* openSchedules();
    const saved = { id: "sch_tea", name: "Tea", factoryId: "example-editorial", cronExpr: "0 9 * * *" };
    const refused = { code: "bad_request", message: 'payloadJson must be a JSON object that can be read, such as {"topic":"tea"}' };
    for (const payloadJson of ['{"topic":"tea",}', "[1]", "null"]) {
      expect(yield* Effect.flip(repo.createSchedule({ ...saved, payloadJson })), payloadJson).toMatchObject(refused);
    }
    expect(yield* repo.listSchedules()).toEqual([]);
    // A form that is left empty gives no fields.
    expect(yield* repo.createSchedule({ ...saved, payloadJson: " " })).toMatchObject({ payload_json: "{}" });
    expect(yield* Effect.flip(repo.updateSchedule("sch_tea", { payloadJson: "[1]" }))).toMatchObject(refused);
    expect(yield* repo.getSchedule("sch_tea")).toMatchObject({ payload_json: "{}" });
  }));
});

describe("what a schedule says of itself", () => {
  /** The schedule as the list gives it, which is what reading it alone gives too. */
  const openView = (fields: ScheduleFields) => Effect.gen(function* () {
    const opened = yield* openSchedules();
    yield* opened.schedule("sch", "2026-12-21T09:00:00.000Z", fields);
    return {
      ...opened,
      view: () => Effect.gen(function* () {
        const [listed] = yield* opened.repo.listSchedules();
        expect(yield* opened.repo.getSchedule("sch")).toEqual(listed);
        return must(listed, "the schedule");
      }),
      runIds: () => opened.db.raw.prepare(`SELECT id FROM factory_runs ORDER BY rowid`).all().map((row) => String(row["id"])),
      setStatus: (id: string | undefined, status: string) => opened.db.raw.prepare(`UPDATE factory_runs SET status = ? WHERE id = ?`).run(status, must(id, "a run")),
    };
  });

  it.effect("tells how the runs of the last time went, and which has been open for longest", () => Effect.gen(function* () {
    const { view, runIds, setStatus, outcomesAt, repo } = yield* openView({ cronExpr: "0 * * * *", batchSize: 2, overlapPolicy: "allow" });
    expect(yield* view()).toMatchObject({ lastRuns: [], openRuns: { count: 0, oldest: null }, obstacle: null });

    yield* outcomesAt("09:01");
    const [first, second] = runIds();
    setStatus(first, "passed");
    setStatus(second, "waiting-human-review");
    const started = { created_at: "2026-12-21T09:01:00.000Z" };
    expect(yield* view()).toMatchObject({
      lastRuns: [{ id: first, status: "passed", ...started }, { id: second, status: "waiting-human-review", ...started }],
      openRuns: { count: 1, oldest: { id: second, status: "waiting-human-review", ...started } },
      obstacle: null,
    });

    yield* outcomesAt("10:01");
    const [, , third, fourth] = runIds();
    expect(yield* view()).toMatchObject({
      lastRuns: [{ id: third, status: "queued" }, { id: fourth, status: "queued" }],
      openRuns: { count: 3, oldest: { id: second } },
    });
    // One that was started by hand is the last one too.
    yield* repo.triggerScheduleNow("sch");
    expect((yield* view()).lastRuns?.map(({ id }) => id)).toEqual(runIds().slice(4));
  }));

  it.effect("says that it leaves times out while its last run is open, until that run has ended", () => Effect.gen(function* () {
    const { view, runIds, setStatus, outcomesAt } = yield* openView({ cronExpr: "0 * * * *", overlapPolicy: "skip" });
    yield* outcomesAt("09:01");
    // An open run is no trouble before a time has come round again.
    expect(yield* view()).toMatchObject({ obstacle: null, last_error: null });

    expect(yield* outcomesAt("10:01")).toEqual(["skipped"]);
    expect(yield* view()).toMatchObject({
      obstacle: { kind: "skipping", message: "Its last run has not ended, and each time that comes round is left out until it has" },
      last_error: "Its last run had not ended",
    });
    setStatus(runIds()[0], "passed");
    expect(yield* view()).toMatchObject({ obstacle: null });
    expect(yield* outcomesAt("11:01")).toEqual(["triggered"]);
    expect(yield* view()).toMatchObject({ obstacle: null, last_error: null });
  }));

  it.effect.each(["buffer_one", "cancel_other"] as const)("says that a time waits for its last run, under %s", (overlapPolicy) => Effect.gen(function* () {
    const { repo, view, runIds, setStatus, outcomesAt } = yield* openView({ cronExpr: "0 * * * *", overlapPolicy });
    yield* outcomesAt("09:01");
    setStatus(runIds()[0], "running");
    expect(yield* outcomesAt("10:01")).toEqual(["buffered"]);
    // A new name changes nothing of that, nor of when it is due.
    const { next_run_at } = yield* view();
    expect(yield* repo.updateSchedule("sch", { name: "Renamed" })).toMatchObject({ next_run_at });
    expect(yield* view()).toMatchObject({ obstacle: { kind: "waiting", message: "It was due while its last run was going, and starts as soon as that has ended" } });
    setStatus(runIds()[0], "cancelled");
    expect(yield* outcomesAt("10:02")).toEqual(["triggered"]);
    expect(yield* view()).toMatchObject({ obstacle: null });
  }));

  it.effect("says that a time passed while Factorify was not running, until the next one is fired", () => Effect.gen(function* () {
    const { view, tick } = yield* openView({ cronExpr: "0 9 * * *" });
    expect((yield* tick("2026-12-22T07:00:00.000Z")).map((o) => o.outcome)).toEqual(["missed"]);
    expect(yield* view()).toMatchObject({
      obstacle: { kind: "missed", message: "Factorify was not running when it was last due, so nothing was started" },
      last_error: "Factorify was not running",
    });
    yield* tick("2026-12-22T09:00:01.000Z");
    expect(yield* view()).toMatchObject({ obstacle: null, last_error: null });
  }));

  it.effect("says that its factory cannot run, or that its times cannot be read, also while it is paused", () => Effect.gen(function* () {
    const { db, repo, view } = yield* openView({ cronExpr: "0 9 * * *" });
    const set = (column: string, value: string) => db.raw.prepare(`UPDATE workflow_schedules SET ${column} = ?`).run(value);
    for (const status of ["active", "paused"] as const) {
      yield* repo.updateSchedule("sch", { status });
      set("factory_id", "gone");
      expect(yield* view()).toMatchObject({ status, obstacle: { kind: "factory", message: 'There is no factory "gone"' } });
      set("factory_id", "example-editorial");
      set("timezone", "Mars/Olympus");
      expect(yield* view()).toMatchObject({ status, obstacle: { kind: "timing", message: 'There is no time zone "Mars/Olympus"' } });
      set("timezone", "UTC");
      expect(yield* view()).toMatchObject({ status, obstacle: null });
    }
  }));

  it.effect("is quiet about what it left out once it is paused or gets other times", () => Effect.gen(function* () {
    const { repo, view, outcomesAt } = yield* openView({ cronExpr: "0 * * * *", overlapPolicy: "skip" });
    yield* outcomesAt("09:01");
    yield* outcomesAt("10:01");
    expect((yield* view()).obstacle?.kind).toBe("skipping");
    yield* repo.updateSchedule("sch", { status: "paused" });
    expect((yield* view()).obstacle).toBeNull();
    yield* repo.updateSchedule("sch", { status: "active" });
    expect(yield* view()).toMatchObject({ obstacle: null, last_error: null });
  }));
});
