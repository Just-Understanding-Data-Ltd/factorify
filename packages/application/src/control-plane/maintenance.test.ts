import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { addFactories, openFactoryTestDeps, registerArticleWorker } from "./run-workflow/testing";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { defaultFactorifyConfig } from "@factorify/config";
import type { SqliteDb } from "./db/sqlite";
import { runScheduleTicker, sweepControlPlane, tickSchedules } from "./maintenance";
import { claimRun } from "./use-cases/workers";
import { fixedConfigStore, openUseCaseTestDeps } from "./use-cases/testing";

const insertRun = (db: SqliteDb, id: string, status: string, updatedAt: string, leasedBy: string | null = null) =>
  db.raw
    .prepare(
      `INSERT INTO factory_runs
         (id, factory_id, queue_id, title, status, input_sha256, manifest_json, leased_by_worker, attempts, created_at, updated_at)
       VALUES (?, 'f1', 'default', ?, ?, ?, '{}', ?, 1, ?, ?)`,
    )
    .run(id, id, status, `sha-${id}`, leasedBy, updatedAt, updatedAt);

const insertJournal = (db: SqliteDb, runId: string, status: string, wakeAt: string | null = null) =>
  db.raw
    .prepare(
      `INSERT INTO workflow_journal (id, run_id, activity_name, idempotency_key, status, wake_at, kind, started_seq, awaited, created_at, updated_at)
       VALUES (?, ?, 'pause', ?, ?, ?, 'timer', 1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(`j-${runId}`, runId, `key-${runId}`, status, wakeAt);

let recorded = 0;
const insertEvent = (db: SqliteDb, type: string, at: string) =>
  db.raw
    .prepare(
      `INSERT INTO factory_events (event_id, schema_version, event_type, occurred_at, source, actor, payload_json)
       VALUES (?, '1.0.0', ?, ?, 'control-plane', 'test', '{}')`,
    )
    .run(`evt-${(recorded += 1)}`, type, at);

const journalRuns = (db: SqliteDb): ReadonlyArray<string> =>
  db.raw
    .prepare(`SELECT run_id FROM workflow_journal ORDER BY run_id`)
    .all()
    .map((row) => String(row.run_id));

describe("control-plane maintenance", () => {
  it("reads the clock on every schedule tick, so a slot that falls due after boot fires", async () => {
    const program = Effect.gen(function* () {
      const { db, deps } = yield* openFactoryTestDeps();
      yield* deps.schedules.createSchedule({
        id: "sch_after_boot",
        name: "After boot",
        factoryId: "example-editorial",
        cronExpr: "*/5 * * * *",
      });
      db.raw
        .prepare(`UPDATE workflow_schedules SET next_run_at = '2026-12-21T09:00:10.000Z' WHERE id = 'sch_after_boot'`)
        .run();
      const runs = () => Number(db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs`).get()?.n);
      yield* TestClock.setTime(Date.parse("2026-12-21T09:00:00.000Z"));

      const ticker = yield* Effect.forkChild(runScheduleTicker(deps, "5 seconds"));
      yield* TestClock.adjust("5 seconds");
      const beforeDue = runs();
      yield* TestClock.adjust("5 seconds");
      const afterDue = runs();
      yield* Fiber.interrupt(ticker);
      yield* db.close();
      return { beforeDue, afterDue };
    });

    const { beforeDue, afterDue } = await Effect.runPromise(program.pipe(Effect.provide(TestClock.layer())));

    expect(beforeDue).toBe(0);
    expect(afterDue).toBe(1);
  });

  // @spec INV-DISPATCH-042
  it("fires a slot once and leases its run once when two control planes have one database open", () => {
    const folder = mkdtempSync(join(tmpdir(), "factorify-two-"));
    const program = Effect.gen(function* () {
      const open = openUseCaseTestDeps(undefined, { dbPath: join(folder, "control-plane.db") });
      const first = yield* open;
      const servers = [first, yield* open];
      const { db, deps } = first;
      yield* addFactories(db, "example-editorial");
      yield* deps.schedules.createSchedule({ id: "sch", name: "Shared", factoryId: "example-editorial", cronExpr: "0 9 * * *", overlapPolicy: "allow" });
      db.raw.exec(`UPDATE workflow_schedules SET next_run_at = '2026-12-21T09:00:00.000Z'`);

      const ticks = yield* Effect.forEach(servers, (server) => tickSchedules(server.deps, new Date("2026-12-21T09:00:05.000Z")), { concurrency: "unbounded" });
      expect(ticks.flat().map((fired) => fired.outcome)).toEqual(["triggered"]);

      const jobs = yield* Effect.forEach(
        servers,
        (server, i) => registerArticleWorker(server.deps, `w${i}`).pipe(Effect.andThen(claimRun.run(server.deps, { workerId: `w${i}` }))),
        { concurrency: "unbounded" },
      );
      expect(jobs.filter(({ job }) => job !== null)).toHaveLength(1);
      expect(db.raw.prepare(`SELECT status, attempts FROM factory_runs`).all()).toEqual([{ status: "running", attempts: 1 }]);
      for (const server of servers) yield* server.db.close();
    });
    return Effect.runPromise(program).finally(() => rmSync(folder, { recursive: true, force: true }));
  });

  // @spec INV-DISPATCH-024
  it("prunes closed-run history from the sweep once a day, with the configured period", async () => {
    const config = { ...defaultFactorifyConfig, retention: { closedRunHistoryDays: 30 } };
    const { db, deps } = await Effect.runPromise(openFactoryTestDeps(fixedConfigStore(config)));
    const day1 = new Date("2026-06-01T00:00:00.000Z");
    insertEvent(db, "worker_registered", "2026-05-31T12:00:00.000Z");
    insertRun(db, "closed-40d", "passed", "2026-04-22T00:00:00.000Z");
    insertRun(db, "closed-20d", "failed", "2026-05-12T00:00:00.000Z");
    insertRun(db, "open-40d", "waiting-human-review", "2026-04-22T00:00:00.000Z");
    for (const id of ["closed-40d", "closed-20d", "open-40d"]) insertJournal(db, id, "completed");

    await Effect.runPromise(sweepControlPlane(deps, day1));
    expect(journalRuns(db)).toEqual(["closed-20d", "open-40d"]);

    // closed-20d now closed long enough ago, but a pass already ran within the last day.
    const sameDay = new Date(day1.getTime() + 23 * 3_600_000);
    db.raw.prepare(`UPDATE factory_runs SET updated_at = '2026-04-01T00:00:00.000Z' WHERE id = 'closed-20d'`).run();
    await Effect.runPromise(sweepControlPlane(deps, sameDay));
    expect(journalRuns(db)).toEqual(["closed-20d", "open-40d"]);

    await Effect.runPromise(sweepControlPlane(deps, new Date(day1.getTime() + 24 * 3_600_000)));
    expect(journalRuns(db)).toEqual(["open-40d"]);
    const passes = db.raw
      .prepare(
        `SELECT json_extract(payload_json, '$.prunedRuns') AS pruned, json_extract(payload_json, '$.retainDays') AS days
         FROM factory_events WHERE event_type = 'run_history_pruned' ORDER BY occurred_at`,
      )
      .all()
      .map((row) => [row.pruned, row.days]);
    expect(passes).toEqual([
      [1, 30],
      [1, 30],
    ]);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DISPATCH-057
  it("prunes nothing for an hour after the clock jumped ahead, and as usual when it was put right", async () => {
    const { db, deps } = await Effect.runPromise(openFactoryTestDeps());
    const sweep = (at: string) => Effect.runPromise(sweepControlPlane(deps, new Date(at))).then(() => journalRuns(db));
    insertEvent(db, "worker_registered", "2026-06-01T09:00:00.000Z");
    insertRun(db, "closed-10d", "passed", "2026-05-22T00:00:00.000Z");
    insertRun(db, "closed-100d", "passed", "2026-02-21T00:00:00.000Z");
    for (const id of ["closed-10d", "closed-100d"]) insertJournal(db, id, "completed");

    // The machine started ten years ahead, and a schedule fired before the first sweep.
    insertEvent(db, "schedule_missed", "2036-06-01T00:00:00.000Z");
    expect(await sweep("2036-06-01T00:00:15.000Z")).toEqual(["closed-100d", "closed-10d"]);
    expect(await sweep("2036-06-01T00:59:59.000Z")).toEqual(["closed-100d", "closed-10d"]);
    // A pass from then is not the last one of today.
    insertEvent(db, "run_history_pruned", "2036-06-01T00:59:59.000Z");
    expect(await sweep("2026-06-01T10:00:00.000Z")).toEqual(["closed-10d"]);
    // A clock that has been so for an hour is believed.
    expect(await sweep("2036-06-02T01:00:00.000Z")).toEqual([]);
    await Effect.runPromise(db.close());
  });

  it("keeps the reaper's sweeps and expires sign-ins: stale workers reclaimed, clocks woken, old OAuth flows failed", async () => {
    const { db, deps, events } = await Effect.runPromise(openFactoryTestDeps());
    const flow = await Effect.runPromise(deps.providerCredentials.startOAuthFlow("claude", "oauth"));
    db.raw.prepare(`UPDATE provider_oauth_flows SET updated_at = '2026-01-01T00:00:00.000Z'`).run();
    const longAgo = "2026-01-01T00:00:00.000Z";
    db.raw
      .prepare(
        `INSERT INTO workers (worker_id, host_slug, name, status, capabilities_json, registered_at, last_heartbeat_at)
         VALUES ('w-stale', 'studio', 'Stale', 'online', '[]', ?, ?)`,
      )
      .run(longAgo, longAgo);
    // Created recently: a run open longer than the maximum open time is timed out instead (INV-DUR-010).
    const recently = new Date().toISOString();
    insertRun(db, "run-leased", "running", recently, "w-stale");
    insertRun(db, "run-asleep", "sleeping", recently);
    insertJournal(db, "run-asleep", "sleeping", longAgo);

    await Effect.runPromise(sweepControlPlane(deps, new Date()));

    const status = (table: string, key: string, id: string) =>
      db.raw.prepare(`SELECT status FROM ${table} WHERE ${key} = ?`).get(id)?.status;
    expect(status("workers", "worker_id", "w-stale")).toBe("offline");
    expect(status("factory_runs", "id", "run-leased")).toBe("queued");
    expect(status("factory_runs", "id", "run-asleep")).toBe("queued");
    expect(status("workflow_journal", "run_id", "run-asleep")).toBe("completed");
    expect(status("provider_oauth_flows", "flow_id", flow.flowId)).toBe("failed");
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["worker_reclaimed", "worker.reclaimed"]));
    expect(events.filter((e) => e.type === "run.status").map((e) => e.payload)).toContainEqual(
      expect.objectContaining({ runId: "run-asleep", status: "queued" }),
    );
    await Effect.runPromise(db.close());
  });

  // @spec INV-DUR-010
  it("times out only runs whose own execution timeout has passed, whatever they are doing, and announces it", async () => {
    const { db, deps, events } = await Effect.runPromise(openFactoryTestDeps());
    const now = new Date("2027-06-02T12:00:00.000Z");
    const day = 86_400;
    insertRun(db, "timeout-1d-old", "queued", "2027-06-01T06:00:00.000Z");
    insertRun(db, "timeout-1d-young", "running", "2027-06-02T06:00:00.000Z", "w1");
    insertRun(db, "review-timeout-1d", "waiting-human-review", "2027-06-01T06:00:00.000Z");
    // Without a timeout a run may wait for as long as it takes, as in Temporal.
    insertRun(db, "no-timeout-queued", "queued", "2026-01-01T00:00:00.000Z");
    insertRun(db, "no-timeout-review", "waiting-human-review", "2026-01-01T00:00:00.000Z");
    db.raw.prepare(`UPDATE factory_runs SET execution_timeout_sec = ? WHERE id LIKE '%timeout-1d%'`).run(day);

    await Effect.runPromise(sweepControlPlane(deps, now));

    const status = (id: string) => db.raw.prepare(`SELECT status FROM factory_runs WHERE id = ?`).get(id)?.status;
    expect(
      ["timeout-1d-old", "timeout-1d-young", "review-timeout-1d", "no-timeout-queued", "no-timeout-review"].map(status),
    ).toEqual(["timed_out", "running", "timed_out", "queued", "waiting-human-review"]);
    expect(events.filter((e) => e.type === "run_timed_out").map((e) => e.payload.runId).sort()).toEqual([
      "review-timeout-1d",
      "timeout-1d-old",
    ]);
    await Effect.runPromise(db.close());
  });

  // @spec INV-DUR-010
  it("times out a hundred runs in one sweep, and the rest in the next", async () => {
    const { db, deps } = await Effect.runPromise(openFactoryTestDeps());
    for (let n = 0; n < 101; n += 1) insertRun(db, `run-${n}`, "queued", "2027-06-01T00:00:00.000Z");
    db.raw.prepare(`UPDATE factory_runs SET execution_timeout_sec = 60`).run();
    const timedOut = () => db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_runs WHERE status = 'timed_out'`).get()?.n;
    await Effect.runPromise(sweepControlPlane(deps, new Date("2027-06-02T12:00:00.000Z")));
    expect(timedOut()).toBe(100);
    await Effect.runPromise(sweepControlPlane(deps, new Date("2027-06-02T12:00:30.000Z")));
    expect(timedOut()).toBe(101);
    await Effect.runPromise(db.close());
  });
});
