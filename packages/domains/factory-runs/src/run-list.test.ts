import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { plansOf } from "@factorify/testing/testing";
import { BUILT_IN_FACTORIES, PROPOSAL_FACTORY_ID, SUPERVISOR_FACTORY_ID } from "./built-in";
import { runAiPassed } from "./control-plane-runs";
import { findRun, findRunRow, isRunBucket, makeRunList, RUN_BUCKETS, type RunListFilter } from "./run-list";
import { RUN_STATUSES } from "./run-status";
import { noteName } from "@factorify/sdk/protocol";
import { closeAttempt, openAttempt } from "./run-attempts";
import { startEntry } from "./run-entries";
import { approvalGates, factoryEvents, workflowJournal } from "./schema";
import { createFactoryEventsFactory, createWorkflowJournalFactory, insertRuns, openDurableWorkflowDb, type RunRow } from "./testing";

const setup = (...rows: ReadonlyArray<RunRow>) => {
  const { db, raw } = openDurableWorkflowDb();
  insertRuns(db, ...rows);
  const list = makeRunList(db);
  const ids = (filter: RunListFilter) => Effect.gen(function* () {
    const { runs, totalCount } = yield* list.page({ ...filter, limit: 50 });
    expect(totalCount).toBe(runs.length);
    return runs.map(({ id }) => id);
  });
  return { db, raw, list, ids };
};

/** Rubric rb72 is the one of factory f1; f2 has none. */
const withPassMark = (raw: ReturnType<typeof setup>["raw"]) =>
  raw.exec(`INSERT INTO rubrics (id, pass_threshold) VALUES ('rb72', 72); INSERT INTO factories (id, default_rubric_id) VALUES ('f1', 'rb72'), ('f2', 'gone')`);

describe("one run", () => {
  it("comes with every column, in the order of the table, and its factory's pass mark, 85 when it has none", () => {
    const { db, raw } = setup({ id: "r1" }, { id: "r2", factory_id: "f2" });
    withPassMark(raw);
    const row = findRunRow(db, "r1");
    expect(Object.keys(row ?? {})).toEqual(raw.prepare(`SELECT name FROM pragma_table_info('factory_runs')`).all().map(({ name }) => name));
    expect(findRun(db, "r1")).toEqual({ ...row, pass_threshold: 72 });
    expect(findRun(db, "r2")?.pass_threshold).toBe(85);
    expect([findRun(db, "nobody"), findRunRow(db, "nobody")]).toEqual([undefined, undefined]);
  });
});

describe("the rubric a run was created with", () => {
  const pinned = { workflow: { name: "film", version: 1 }, rubric: { passMark: 60, criteriaJson: "[]" }, payload: { id: "9007199254740993" } };

  // @spec INV-DUR-006
  it.effect("says whether the run passed, whatever its factory's is", () => Effect.gen(function* () {
    const judged = { rubric_score: 65, human_verdict: "bad", manifest_json: JSON.stringify(pinned) };
    const { db, raw, ids } = setup({ id: "own", ...judged }, { id: "older", ...judged, manifest_json: "{}" });
    withPassMark(raw);
    expect(findRun(db, "own")?.pass_threshold).toBe(60);
    expect([runAiPassed(db, "own"), runAiPassed(db, "older")]).toEqual([1, 0]);
    // The judge passed what the reviewer found bad.
    expect(yield* ids({ onlyDisagreements: true })).toEqual(["own"]);
  }));

  it.effect("is with the run, and its criteria are left out of a list", () => Effect.gen(function* () {
    const { db, list } = setup({ id: "r1", manifest_json: JSON.stringify(pinned) });
    const { runs } = yield* list.page({ limit: 50 });
    expect(runs[0]?.manifest_json).toBe(JSON.stringify({ ...pinned, rubric: { passMark: 60 } }));
    expect(findRun(db, "r1")?.manifest_json).toBe(JSON.stringify(pinned));
  }));
});

describe("a page of runs", () => {
  it.effect("goes on after a run, newest first, by id when two are as old, and counts the runs of all pages", () => Effect.gen(function* () {
    const [old, late] = ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"];
    const { list } = setup({ id: "b", created_at: old }, { id: "c", created_at: old }, { id: "a", created_at: old }, { id: "z", created_at: late });
    const page = (after?: { readonly createdAt: string; readonly id: string }) => Effect.gen(function* () {
      const { runs, totalCount } = yield* list.page({ after, limit: 2 });
      return [runs.map(({ id }) => id), totalCount];
    });
    // One run more than was asked for says that there is another page.
    expect(yield* page()).toEqual([["z", "c", "b"], 4]);
    expect(yield* page({ createdAt: old, id: "c" })).toEqual([["b", "a"], 4]);
    expect(yield* page({ createdAt: old, id: "a" })).toEqual([[], 4]);
  }));

  it.effect("has the best score first when that is asked for, the newer of two as good, and at the end those without a score", () => Effect.gen(function* () {
    const [old, late] = ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"];
    const { list } = setup(
      { id: "none", created_at: late },
      { id: "good", created_at: old, rubric_score: 91.5 },
      { id: "as-good", created_at: late, rubric_score: 91.5 },
      { id: "zero", created_at: old, rubric_score: 0 },
      { id: "best", created_at: old, rubric_score: 94 },
      { id: "none-older", created_at: old },
    );
    const page = (after?: { readonly createdAt: string; readonly id: string }) =>
      Effect.map(list.page({ after, order: "best", limit: 2 }), ({ runs, totalCount }) => [runs.map(({ id }) => id), totalCount]);
    expect(yield* page()).toEqual([["best", "as-good", "good"], 6]);
    expect(yield* page({ createdAt: late, id: "as-good" })).toEqual([["good", "zero", "none"], 6]);
    expect(yield* page({ createdAt: old, id: "zero" })).toEqual([["none", "none-older"], 6]);
    expect(yield* page({ createdAt: old, id: "none-older" })).toEqual([[], 6]);
  }));

  it.effect("counts the runs that each one started", () => Effect.gen(function* () {
    const { list } = setup({ id: "parent" }, { id: "one", parent_run_id: "parent" }, { id: "two", parent_run_id: "parent" }, { id: "below", parent_run_id: "one" });
    const { runs } = yield* list.page({ limit: 50 });
    expect(Object.fromEntries(runs.map(({ id, child_count }) => [id, child_count]))).toEqual({ parent: 2, one: 1, two: 0, below: 0 });
  }));

  it.effect("counts the runs of every status that the other filters find, whichever status is asked for", () => Effect.gen(function* () {
    const { list } = setup({ id: "a", status: "failed" }, { id: "b", status: "failed" }, { id: "c", status: "passed" }, { id: "d", status: "running", factory_id: "f2" });
    const { statusCounts, totalCount } = yield* list.page({ factoryId: "f1", status: "failed", limit: 1 });
    expect([statusCounts, totalCount]).toEqual([{ failed: 2, passed: 1 }, 2]);
    expect((yield* list.page({ search: "nothing", limit: 1 })).statusCounts).toEqual({});
  }));

  it.effect("says when a worker first took up each run and how many steps it has begun, beside how many the last good run of its factory took", () => Effect.gen(function* () {
    const { db, list } = setup(
      { id: "older", status: "passed", created_at: "2026-01-01" },
      { id: "good", status: "passed", created_at: "2026-01-02" },
      // Its history was cleaned up, so nobody knows how many steps it took.
      { id: "cleaned", status: "passed", created_at: "2026-01-03", history_pruned_at: "2026-02-01" },
      { id: "busy", status: "running", created_at: "2026-01-04" },
      { id: "queued", created_at: "2026-01-05" },
      { id: "first", status: "running", created_at: "2026-01-06", factory_id: "f2" },
    );
    const begin = (runId: string, ...names: ReadonlyArray<string>) => {
      for (const name of names) startEntry(db, { runId, name, kind: "step", attempt: 1, workerId: "w1", at: "then" });
    };
    begin("older", "facts");
    // What a step only notes down is no step.
    begin("good", "facts", "draft", noteName("draft", "job"), "approve");
    begin("busy", "facts", "draft");
    db.insert(workflowJournal).values(createWorkflowJournalFactory({ run_id: "busy", activity_name: "draft", kind: "step", status: "invalidated" })).run();
    begin("first", "facts");
    for (const [attempt, at] of [[1, "2026-01-04T01:00"], [2, "2026-01-04T02:00"]] as const) openAttempt(db, { runId: "busy", stageId: "facts", attempt, workerId: "w1", at });

    const { runs } = yield* list.page({ limit: 50 });
    expect(runs.map(({ id, started_at, step_count, usual_step_count }) => [id, started_at, step_count, usual_step_count])).toEqual([
      ["first", null, 1, null],
      ["queued", null, 0, 3],
      ["busy", "2026-01-04T01:00", 2, 3],
      ["cleaned", null, 0, 3],
      ["good", null, 3, 3],
      ["older", null, 1, 3],
    ]);
  }));

  it.effect("says how long workers have had each run, and since when one has it now, without the waits between", () => Effect.gen(function* () {
    const { db, list } = setup({ id: "queued" }, { id: "waits", status: "waiting-human-review" }, { id: "busy", status: "running" });
    const work = (runId: string, attempt: number, from: string, to?: string) => {
      const taken = { runId, stageId: "facts", attempt, workerId: "w1" };
      openAttempt(db, { ...taken, at: from });
      if (to !== undefined) closeAttempt(db, { ...taken, factoryId: "f1", queueId: "default", outcome: "suspended", actor: "w1", at: to });
    };
    work("waits", 1, "2026-01-04T01:00:00Z", "2026-01-04T01:20:00Z");
    work("waits", 2, "2026-01-04T05:00:00Z", "2026-01-04T05:10:00Z");
    work("busy", 1, "2026-01-04T01:00:00Z", "2026-01-04T01:01:00Z");
    work("busy", 2, "2026-01-04T02:00:00Z");

    const { runs } = yield* list.page({ limit: 50 });
    expect(Object.fromEntries(runs.map(({ id, worked_ms, working_since }) => [id, [worked_ms, working_since]]))).toEqual({
      queued: [null, null],
      waits: [30 * 60_000, null],
      busy: [60_000, "2026-01-04T02:00:00Z"],
    });
  }));

  it.effect("looks for the text of a search as it stands", () => Effect.gen(function* () {
    const { ids } = setup(
      { id: "percent", title: "100% wool" },
      { id: "plain", title: "100 wool" },
      { id: "under_score", title: "x" },
      { id: "underxscore", title: "y" },
      { id: "slash", title: "back\\slash" },
      { id: "step", title: "z", current_stage: "50%_done" },
      { id: "accent", title: "École 東京" },
    );
    const found = (search: string) => Effect.map(ids({ search }), (rows) => rows.sort());
    expect(yield* found("%")).toEqual(["percent", "step"]);
    expect(yield* found("r_s")).toEqual(["under_score"]);
    expect(yield* found("\\")).toEqual(["slash"]);
    expect(yield* found(" WOOL ")).toEqual(["percent", "plain"]);
    expect(yield* found("東京")).toEqual(["accent"]);
    expect(yield* found("  ")).toHaveLength(7);
  }));

  it.effect("finds the runs whose reviewer and judge disagree, by the pass mark of the factory and what blocks", () => Effect.gen(function* () {
    const { ids, raw } = setup(
      { id: "bad-passed", human_verdict: "bad", rubric_score: 72 },
      { id: "good-failed", human_verdict: "good", rubric_score: 71.9 },
      { id: "agreed", human_verdict: "good", rubric_score: 72 },
      { id: "no-score", human_verdict: "bad" },
      { id: "no-verdict", rubric_score: 10 },
      { id: "default-mark", factory_id: "f2", human_verdict: "good", rubric_score: 84 },
      { id: "good-blocked", human_verdict: "good", rubric_score: 99, blocker_count: 1 },
      { id: "bad-blocked", human_verdict: "bad", rubric_score: 99, blocker_count: 1 },
    );
    withPassMark(raw);
    expect((yield* ids({ onlyDisagreements: true })).sort()).toEqual(["bad-passed", "default-mark", "good-blocked", "good-failed"]);
  }));

  it.effect("leaves Factorify's own runs out, unless that factory is asked for", () => Effect.gen(function* () {
    const { ids } = setup({ id: "theirs", status: "passed" }, ...BUILT_IN_FACTORIES.map((factory_id) => ({ id: `of ${factory_id}`, factory_id, status: "passed" })));
    for (const filter of [{}, { bucket: "all" }, { bucket: "passed" }, { unannotatedOnly: true }] as const) expect(yield* ids(filter)).toEqual(["theirs"]);
    for (const factoryId of BUILT_IN_FACTORIES) expect(yield* ids({ factoryId, bucket: "unjudged" })).toEqual([`of ${factoryId}`]);
  }));

  it.effect("narrows by status, step, parent and roots at once", () => Effect.gen(function* () {
    const { ids } = setup({ id: "root", status: "running", current_stage: "render" }, { id: "child", status: "running", current_stage: "render", parent_run_id: "root" }, { id: "done", status: "passed" });
    expect(yield* ids({ status: "running", stage: "render", rootsOnly: true })).toEqual(["root"]);
    expect(yield* ids({ parentRunId: "root", rootsOnly: true })).toEqual(["child"]);
    expect(yield* ids({ factoryId: "f2" })).toEqual([]);
  }));

  it.effect("says that the database failed", () => Effect.gen(function* () {
    const { list, raw } = setup();
    raw.exec("DROP TABLE factory_runs");
    expect(yield* Effect.flip(list.page({ limit: 1 }))).toMatchObject({ code: "db_error", message: "SQLite all failed: no such table: factory_runs" });
  }));
});

describe("the review queue's buckets", () => {
  it("are known by their names", () => {
    expect(RUN_BUCKETS).toEqual(["all", "human-approval", "unjudged", "in-flight", "queued", "paused", "passed"]);
    expect([isRunBucket("paused"), isRunBucket("toString"), isRunBucket("")]).toEqual([true, false, false]);
  });

  it.effect("list the runs that they count", () => Effect.gen(function* () {
    const { db, ids, list } = setup(...RUN_STATUSES.map((status) => ({ id: status, status })), { id: "judged", status: "passed", human_verdict: "good" }, { id: "sent-back", status: "passed", human_verdict: "rewind" }, { id: "half", status: "running" }, { id: "ours", factory_id: SUPERVISOR_FACTORY_ID });
    db.insert(approvalGates).values({ id: "ap1", run_id: "half", factory_id: "f1", gate_id: "g", mode: "m", status: "pending", deferred_token: "t", created_at: "now" }).run();
    const { bucketCounts } = yield* list.analytics();
    const listed = Object.fromEntries(yield* Effect.forEach(RUN_BUCKETS, (bucket) => Effect.map(ids({ bucket }), (rows) => [bucket, rows.sort()] as const), { concurrency: "unbounded" }));
    expect(listed).toMatchObject({
      "human-approval": ["half", "waiting-human-review"],
      unjudged: ["passed", "sent-back"],
      "in-flight": ["half", "running"],
      queued: ["queued", "sleeping"],
      paused: ["cancelled", "failed", "paused", "rejected", "terminated", "timed_out"],
      passed: ["judged", "passed", "sent-back"],
    });
    expect(bucketCounts).toEqual(Object.fromEntries(Object.entries(listed).map(([bucket, found]) => [bucket, found.length])));
  }));
});

describe("the analytics", () => {
  it.effect("are zeros without a run", () => Effect.gen(function* () {
    expect(yield* setup({ factory_id: PROPOSAL_FACTORY_ID }).list.analytics()).toEqual({
      bucketCounts: { "human-approval": 0, unjudged: 0, "in-flight": 0, queued: 0, paused: 0, passed: 0, all: 0 },
    });
  }));
});

describe("what came of the runs of a time", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
  /** Each event is its type, the minute after ten at which it happened, and what else of it matters. */
  const withEvents = (...events: ReadonlyArray<readonly [type: string, minute: number, row?: Partial<typeof factoryEvents.$inferInsert>]>) => {
    const { db, raw, list } = setup();
    for (const [event_type, minute, row] of events) {
      db.insert(factoryEvents).values(createFactoryEventsFactory({ event_type, occurred_at: at(minute), source: "control-plane", run_id: "r1", factory_id: "f1", payload_json: "{}", ...row })).run();
    }
    return { raw, list };
  };
  const scored = (minute: number, rubricScore: number | null, factory_id = "f1") => ["run_stage_completed", minute, { factory_id, payload_json: JSON.stringify({ ok: true, rubricScore }) }] as const;

  it.effect("is how each ended, at the moment that it did, by factory", () => Effect.gen(function* () {
    const { list } = withEvents(
      ["run_passed", 0],
      ["run_failed", 5],
      ["run_dead_lettered", 6],
      ["run_rejected", 7],
      ["run_timed_out", 8],
      // Somebody called these two off, which says nothing of the work.
      ["run_cancelled", 9],
      ["run_terminated", 9],
      ["run_claimed", 9],
      ["run_passed", 10, { factory_id: "f2" }],
      ["run_passed", 11, { factory_id: PROPOSAL_FACTORY_ID }],
      ["run_failed", 12, { factory_id: SUPERVISOR_FACTORY_ID }],
      // The end of the time is not in it.
      ["run_passed", 30],
    );
    expect(yield* list.outcomes(at(0), at(30))).toEqual([
      { factoryId: "f1", passed: 1, failed: 4, scores: null },
      { factoryId: "f2", passed: 1, failed: 0, scores: null },
    ]);
    expect(yield* list.outcomes(at(31), at(59))).toEqual([]);
  }));

  it.effect("counts a run each time that it ended", () => Effect.gen(function* () {
    const { list } = withEvents(["run_failed", 1], ["run_failed", 2], ["run_passed", 3]);
    expect(yield* list.outcomes(at(0), at(30))).toEqual([{ factoryId: "f1", passed: 1, failed: 2, scores: null }]);
  }));

  it.effect("is what the judge gave, also a zero, and not what a step without a judge says", () => Effect.gen(function* () {
    const { list } = withEvents(scored(1, 90), scored(2, 0), scored(3, null), ["run_stage_completed", 4], scored(5, 72.5));
    expect(yield* list.outcomes(at(0), at(30))).toEqual([{ factoryId: "f1", passed: 0, failed: 0, scores: { count: 3, average: 162.5 / 3, lowest: 0, highest: 90 } }]);
    expect(yield* list.outcomes(at(3), at(5))).toEqual([{ factoryId: "f1", passed: 0, failed: 0, scores: null }]);
  }));

  it.effect("goes by what the control plane saw, and not by what a program outside reported", () => Effect.gen(function* () {
    const [type, minute, row] = scored(1, 5);
    const { list } = withEvents(scored(1, 90), [type, minute, { ...row, source: "cli" }], [type, minute, { ...row, source: "studio-worker", factory_id: "f2" }]);
    expect(yield* list.outcomes(at(0), at(30))).toEqual([{ factoryId: "f1", passed: 0, failed: 0, scores: { count: 1, average: 90, lowest: 90, highest: 90 } }]);
  }));

  it("is read by type and time, and never from all of the log", () => {
    const { raw, list } = withEvents(["run_passed", 0]);
    expect(plansOf(raw, () => Effect.runSync(list.outcomes(at(0), at(30))))).toEqual(["SEARCH factory_events USING INDEX idx_events_type (event_type=? AND occurred_at>? AND occurred_at<?)"]);
  });

  it.effect("has the pass marks of factories, each once, the lowest first", () => Effect.gen(function* () {
    const { list, raw } = setup();
    withPassMark(raw);
    expect(yield* list.passMarks(["f2", "f1", "unknown"])).toEqual([72, 85]);
    expect(yield* list.passMarks([])).toEqual([]);
  }));

  it.effect("begins with the first run that is somebody's own", () => Effect.gen(function* () {
    const { list } = setup({ created_at: at(5) }, { created_at: at(3) }, { created_at: at(1), factory_id: SUPERVISOR_FACTORY_ID });
    expect(yield* list.firstRunAt()).toBe(at(3));
    expect(yield* setup().list.firstRunAt()).toBeNull();
  }));
});
