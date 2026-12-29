import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { insertQueuedRootRun } from "./control-plane-runs";
import { appendFactoryEvent } from "./factory-event-log";
import { makeFactoryEventEnvelope } from "./instrumentation";
import { transitionRun } from "./run-state-machine";
import { RUN_STATUSES, type RunStatus } from "./run-status";
import { makeRunThroughput } from "./run-throughput";
import { openDurableWorkflowDb } from "./testing";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A time of 23 December 2026, such as 09:05. */
const at = (clock: string): string => `2026-12-23T${clock}:00.000Z`;
const ms = (clock: string): number => Date.parse(at(clock));

/** The hours from one o'clock until another, which is left out. */
const hours = (from: number, until: number) => Array.from({ length: until - from }, (_, hour) => ({ start: ms("00:00") + (from + hour) * HOUR, end: ms("00:00") + (from + hour + 1) * HOUR }));

/** A control plane with two factories that nobody has heard of. */
const open = () => {
  const opened = openDurableWorkflowDb();
  opened.raw.exec(`INSERT INTO factories (id, workflow_name, workflow_version) VALUES ('kites', 'kite', 1), ('lanterns', 'lantern', 1)`);
  return { ...opened, throughput: makeRunThroughput(opened.db) };
};

/** A new run, as every creator makes one and writes it down. */
const create = (db: ControlPlaneSqlite, id: string, factoryId: string, clock: string, workspaceId?: string): void => {
  insertQueuedRootRun(db, { id, factoryId, queueId: "default", armId: "default", workspaceId, title: id, inputSha256: id, priority: "normal", manifestJson: "{}", createdAt: at(clock) });
  appendFactoryEvent(db, makeFactoryEventEnvelope({ eventType: "run_created", actor: "test", runId: id, factoryId, queueId: "default", occurredAt: at(clock) }));
};

const KINDS = { running: "claim", queued: "wake", "waiting-human-review": "hold", sleeping: "sleep", passed: "complete", failed: "complete", rejected: "approval", cancelled: "cancel" } as const;

/** Move a run through the state machine, which writes what the figures are read from. */
const move = (
  db: ControlPlaneSqlite,
  runId: string,
  to: keyof typeof KINDS,
  clock: string,
  { reopen = false, step, signature }: { readonly reopen?: boolean; readonly step?: string; readonly signature?: string } = {},
): void => {
  const from: ReadonlyArray<RunStatus> = RUN_STATUSES;
  const result = transitionRun(db, {
    runId,
    from,
    to,
    kind: reopen ? "reset" : KINDS[to],
    actor: "test",
    at: at(clock),
    event: { stageId: step, detail: signature === undefined ? {} : { errorSignature: signature } },
  });
  expect(result.ok, `${runId} to ${to} at ${clock}`).toBe(true);
};

/** A step of a workflow that ended, as the control plane writes it down when a worker reports it. */
const finishStep = (db: ControlPlaneSqlite, factoryId: string, step: string, clock: string, payload: { readonly ok: boolean; readonly durationMs?: number }): void => {
  appendFactoryEvent(db, makeFactoryEventEnvelope({ eventType: "run_stage_completed", actor: "worker:w1", runId: "r", factoryId, stageId: step, occurredAt: at(clock), payload: { attempt: 1, ...payload } }));
};

const NOTHING = { started: 0, finished: 0, passed: 0, failed: 0, calledOff: 0, took: null, waited: null };
const morning = { steps: hours(9, 13), until: ms("13:00"), now: ms("13:00") };

describe("how much work went through each factory", () => {
  it.effect("counts a run where it began and where it ended, and measures it whole when it went over the hour", () => Effect.gen(function* () {
    const { db, throughput } = open();
    create(db, "quick", "kites", "09:05");
    move(db, "quick", "running", "09:10");
    move(db, "quick", "passed", "09:40");
    // Waits an hour for a worker, and is not done in the hour that it began in.
    create(db, "slow", "kites", "10:50");
    move(db, "slow", "running", "11:50");
    move(db, "slow", "passed", "12:20");

    const { all, factories } = yield* throughput.between(morning);
    expect(factories.map(({ factoryId }) => factoryId)).toEqual(["kites"]);
    const [kites] = factories;
    expect(kites?.steps.map(({ start }) => start)).toEqual([at("09:00"), at("10:00"), at("11:00"), at("12:00")]);
    expect(kites?.steps[0]).toEqual({ start: at("09:00"), ...NOTHING, started: 1, finished: 1, passed: 1, finishedPerHour: 1, took: { count: 1, medianMs: 35 * MINUTE, p90Ms: 35 * MINUTE }, waited: { count: 1, medianMs: 5 * MINUTE, p90Ms: 5 * MINUTE } });
    // An hour without runs is there, with nothing counted and nothing measured.
    expect(kites?.steps[1]).toEqual({ start: at("10:00"), ...NOTHING, finishedPerHour: 0 });
    expect(kites?.steps[2]).toEqual({ start: at("11:00"), ...NOTHING, started: 1, finishedPerHour: 0 });
    expect(kites?.steps[3]).toEqual({ start: at("12:00"), ...NOTHING, finished: 1, passed: 1, finishedPerHour: 1, took: { count: 1, medianMs: 90 * MINUTE, p90Ms: 90 * MINUTE }, waited: { count: 1, medianMs: 60 * MINUTE, p90Ms: 60 * MINUTE } });
    expect(kites).toMatchObject({ started: 2, finished: 2, passed: 2, failed: 0, finishedPerHour: 0.5, took: { count: 2, medianMs: 62.5 * MINUTE, p90Ms: 90 * MINUTE }, waited: { count: 2, medianMs: 32.5 * MINUTE, p90Ms: 60 * MINUTE } });
    expect(all).toMatchObject({ started: 2, finished: 2, passed: 2, finishedPerHour: 0.5, took: { count: 2 } });
  }));

  it.effect("counts a run that was made again each time, and measures the second making from when it was reopened", () => Effect.gen(function* () {
    const { db, throughput } = open();
    create(db, "r", "kites", "09:00");
    move(db, "r", "running", "09:10");
    move(db, "r", "passed", "09:30");
    move(db, "r", "queued", "11:00", { reopen: true });
    move(db, "r", "running", "11:05");
    move(db, "r", "passed", "11:25");

    const { factories: [kites] } = yield* throughput.between(morning);
    expect(kites).toMatchObject({ started: 2, finished: 2, passed: 2 });
    expect(kites?.steps[2]).toMatchObject({ started: 1, finished: 1, passed: 1, took: { count: 1, medianMs: 25 * MINUTE }, waited: { count: 1, medianMs: 5 * MINUTE } });
  }));

  it.effect("counts a run that was tried again after a failure of its worker as one start", () => Effect.gen(function* () {
    const { db, throughput } = open();
    create(db, "r", "kites", "09:00");
    move(db, "r", "running", "09:00");
    move(db, "r", "queued", "09:10");
    move(db, "r", "running", "09:20");
    move(db, "r", "passed", "09:30");
    const { factories: [kites] } = yield* throughput.between(morning);
    expect(kites).toMatchObject({ started: 1, finished: 1, passed: 1, took: { medianMs: 30 * MINUTE }, waited: { medianMs: 10 * MINUTE } });
  }));

  it.effect("has work that waits for a person as finished and not as passed, and leaves that wait out of how long the run took", () => Effect.gen(function* () {
    const { db, throughput } = open();
    create(db, "r", "lanterns", "09:00");
    move(db, "r", "running", "09:00");
    move(db, "r", "waiting-human-review", "09:30");
    const before = yield* throughput.between({ ...morning, until: ms("11:00"), now: ms("11:00") });
    expect(before.factories[0]).toMatchObject({ started: 1, finished: 1, passed: 0, took: null, waited: null });

    // Two hours later a person lets it go on, and it posts what it made.
    move(db, "r", "queued", "11:30");
    move(db, "r", "running", "11:31");
    move(db, "r", "passed", "11:36");
    const { factories: [lanterns] } = yield* throughput.between(morning);
    expect(lanterns).toMatchObject({ started: 1, finished: 1, passed: 1, took: { count: 1, medianMs: 36 * MINUTE }, waited: { count: 1, medianMs: MINUTE } });
    expect(lanterns?.steps.map(({ finished, passed }) => [finished, passed])).toEqual([[1, 0], [0, 0], [0, 1], [0, 0]]);
  }));

  it.effect("says at which step runs failed and of what, the most frequent first, and has a run that was called off in neither number", () => Effect.gen(function* () {
    const { db, throughput } = open();
    for (const [id, clock, signature] of [["a", "09:20", "out_of_memory"], ["b", "10:20", "out_of_memory"], ["c", "10:40", "no_wind"]] as const) {
      create(db, id, "kites", "09:00");
      move(db, id, "running", "09:01");
      move(db, id, "failed", clock, { step: "fly", signature });
    }
    create(db, "turned-down", "kites", "09:00");
    move(db, "turned-down", "running", "09:00");
    move(db, "turned-down", "waiting-human-review", "09:10");
    move(db, "turned-down", "rejected", "12:10", { step: "look" });
    create(db, "called-off", "kites", "09:00");
    move(db, "called-off", "cancelled", "09:05");

    const { factories: [kites] } = yield* throughput.between(morning);
    expect(kites).toMatchObject({ started: 4, finished: 1, passed: 0, failed: 4, calledOff: 1, took: null });
    expect(kites?.failures).toEqual([
      { step: "fly", ending: "failed", cause: "out_of_memory", count: 2, lastAt: at("10:20") },
      { step: "fly", ending: "failed", cause: "no_wind", count: 1, lastAt: at("10:40") },
      { step: "look", ending: "rejected", cause: null, count: 1, lastAt: at("12:10") },
    ]);
  }));

  it.effect("says how long each step of the workflows took, the one that took the most time first", () => Effect.gen(function* () {
    const { db, throughput } = open();
    finishStep(db, "kites", "cut", "09:10", { ok: true, durationMs: 1000 });
    finishStep(db, "kites", "cut", "09:20", { ok: true, durationMs: 3000 });
    finishStep(db, "kites", "fly", "09:30", { ok: false, durationMs: 60_000 });
    // What a step noted down while it ran is part of it, and no step.
    finishStep(db, "kites", "fly##job", "09:25", { ok: true, durationMs: 5 });
    // An older worker did not say how long.
    finishStep(db, "kites", "glue", "09:40", { ok: true });
    finishStep(db, "lanterns", "light", "09:40", { ok: true, durationMs: 50 });
    // Not in these hours.
    finishStep(db, "kites", "cut", "13:00", { ok: true, durationMs: 9_000_000 });

    const { factories } = yield* throughput.between(morning);
    expect(factories.map(({ factoryId, workflowSteps }) => [factoryId, workflowSteps])).toEqual([
      ["kites", [
        { step: "fly", ended: 1, failed: 1, took: { count: 1, medianMs: 60_000, p90Ms: 60_000 }, totalMs: 60_000 },
        { step: "cut", ended: 2, failed: 0, took: { count: 2, medianMs: 2000, p90Ms: 3000 }, totalMs: 4000 },
        { step: "glue", ended: 1, failed: 0, took: null, totalMs: null },
      ]],
      ["lanterns", [{ step: "light", ended: 1, failed: 0, took: { count: 1, medianMs: 50, p90Ms: 50 }, totalMs: 50 }]],
    ]);
  }));

  it.effect("says null, and never no time, for a run whose beginning nobody wrote down", () => Effect.gen(function* () {
    const { db, throughput } = open();
    insertQueuedRootRun(db, { id: "old", factoryId: "kites", queueId: "default", armId: "default", title: "old", inputSha256: "old", priority: "normal", manifestJson: "{}", createdAt: at("09:00") });
    move(db, "old", "running", "09:10");
    move(db, "old", "passed", "09:30");
    const { factories: [kites] } = yield* throughput.between(morning);
    expect(kites).toMatchObject({ started: 1, passed: 1, took: null, waited: null });
  }));

  it.effect("keeps each factory's figures apart, adds them up for all, and gives one factory alone when asked", () => Effect.gen(function* () {
    const { db, throughput } = open();
    for (const [id, factoryId, minutes] of [["k1", "kites", "10"], ["k2", "kites", "20"], ["l1", "lanterns", "50"]] as const) {
      create(db, id, factoryId, "09:00");
      move(db, id, "running", "09:00");
      move(db, id, "passed", `09:${minutes}`);
    }
    const { all, factories } = yield* throughput.between(morning);
    expect(factories.map(({ factoryId, passed, took }) => [factoryId, passed, took?.medianMs])).toEqual([["kites", 2, 15 * MINUTE], ["lanterns", 1, 50 * MINUTE]]);
    expect(all).toMatchObject({ passed: 3, took: { count: 3, medianMs: 20 * MINUTE, p90Ms: 50 * MINUTE } });
    const alone = yield* throughput.between({ ...morning, factoryId: "lanterns" });
    expect(alone.factories.map(({ factoryId }) => factoryId)).toEqual(["lanterns"]);
    expect(alone.all).toMatchObject({ passed: 1 });
  }));

  it.effect("counts all of it only until an instant, while its hours are whole, and has no rate for an hour yet to come", () => Effect.gen(function* () {
    const { db, throughput } = open();
    for (const [id, clock] of [["early", "09:10"], ["late", "09:50"]] as const) {
      create(db, id, "kites", "09:00");
      move(db, id, "running", "09:00");
      move(db, id, "passed", clock);
    }
    const { factories: [kites] } = yield* throughput.between({ steps: hours(9, 11), until: ms("09:30"), now: ms("09:30") });
    expect(kites).toMatchObject({ started: 2, passed: 1, finishedPerHour: 2 });
    expect(kites?.steps).toMatchObject([{ passed: 2, finishedPerHour: 4 }, { passed: 0, finishedPerHour: null }]);
  }));
});

describe("the work of one workspace", () => {
  // @spec INV-DISPATCH-119
  it.effect("is counted and measured without the runs of another workspace, and without those that belong to none", () => Effect.gen(function* () {
    const { db, throughput } = open();
    const places = [["north", "north", "09:30"], ["south", "south", "10:30"], ["free", undefined, "11:30"]] as const;
    for (const [id, workspaceId, passes] of places) {
      create(db, id, "kites", "09:00", workspaceId);
      move(db, id, "running", "09:10");
      move(db, id, "passed", passes);
      create(db, `${id}-queued`, "kites", "12:00", workspaceId);
    }
    create(db, "south-shown", "lanterns", "09:00", "south");
    move(db, "south-shown", "running", "09:10");
    move(db, "south-shown", "waiting-human-review", "09:50");

    const north = yield* throughput.between({ ...morning, workspaceId: "north" });
    expect(north.factories.map(({ factoryId }) => factoryId)).toEqual(["kites"]);
    expect(north.all).toMatchObject({ started: 1, finished: 1, passed: 1, took: { count: 1, medianMs: 30 * MINUTE }, waited: { count: 1, medianMs: 10 * MINUTE } });
    const south = yield* throughput.between({ ...morning, workspaceId: "south" });
    expect(south.factories.map(({ factoryId, started, passed }) => [factoryId, started, passed])).toEqual([["kites", 1, 1], ["lanterns", 1, 0]]);
    expect(south.all).toMatchObject({ started: 2, finished: 2, passed: 1, took: { count: 1, medianMs: 90 * MINUTE } });
    expect((yield* throughput.between({ ...morning, workspaceId: "south", factoryId: "lanterns" })).all).toMatchObject({ started: 1, finished: 1, passed: 0 });
    expect((yield* throughput.between({ ...morning, workspaceId: "nobody" })).all).toMatchObject({ started: 0, finished: 0, took: null });
    expect((yield* throughput.between(morning)).all).toMatchObject({ started: 4, finished: 4, passed: 3 });

    expect(yield* throughput.waitingNow({ workspaceId: "north" })).toEqual([{ factoryId: "kites", queued: 1, running: 0, asleep: 0, waitingForPerson: 0, longestQueuedSince: at("12:00") }]);
    expect(yield* throughput.waitingNow({ workspaceId: "south" })).toMatchObject([{ factoryId: "kites", queued: 1 }, { factoryId: "lanterns", waitingForPerson: 1 }]);
    expect(yield* throughput.waitingNow({ workspaceId: "south", factoryId: "kites" })).toMatchObject([{ factoryId: "kites", queued: 1, waitingForPerson: 0 }]);
    expect(yield* throughput.waitingNow({ workspaceId: "nobody" })).toEqual([]);
    expect(yield* throughput.waitingNow()).toMatchObject([{ factoryId: "kites", queued: 3 }, { factoryId: "lanterns", waitingForPerson: 1 }]);
  }));
});

describe("what waits now", () => {
  it.effect("counts the runs of each factory that are not over by what they wait for", () => Effect.gen(function* () {
    const { db, throughput } = open();
    expect(yield* throughput.waitingNow()).toEqual([]);
    create(db, "q1", "kites", "09:00");
    create(db, "q2", "kites", "09:30");
    create(db, "busy", "kites", "09:00");
    move(db, "busy", "running", "09:40");
    create(db, "shown", "lanterns", "09:00");
    move(db, "shown", "running", "09:10");
    move(db, "shown", "waiting-human-review", "09:50");
    create(db, "done", "lanterns", "09:00");
    move(db, "done", "running", "09:10");
    move(db, "done", "passed", "09:20");

    expect(yield* throughput.waitingNow()).toEqual([
      { factoryId: "kites", queued: 2, running: 1, asleep: 0, waitingForPerson: 0, longestQueuedSince: at("09:00") },
      { factoryId: "lanterns", queued: 0, running: 0, asleep: 0, waitingForPerson: 1, longestQueuedSince: null },
    ]);
    expect(yield* throughput.waitingNow({ factoryId: "lanterns" })).toMatchObject([{ factoryId: "lanterns" }]);
  }));
});
