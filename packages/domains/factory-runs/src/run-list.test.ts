import { describe, expect, it, vi } from "vitest";
import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import { failureOf, run } from "@factorify/testing/testing";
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
  const ids = async (filter: RunListFilter) => {
    const { runs, totalCount } = await run(list.page({ ...filter, limit: 50 }));
    expect(totalCount).toBe(runs.length);
    return runs.map(({ id }) => id);
  };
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
  it("says whether the run passed, whatever its factory's is", async () => {
    const judged = { rubric_score: 65, human_verdict: "bad", manifest_json: JSON.stringify(pinned) };
    const { db, raw, ids } = setup({ id: "own", ...judged }, { id: "older", ...judged, manifest_json: "{}" });
    withPassMark(raw);
    expect(findRun(db, "own")?.pass_threshold).toBe(60);
    expect([runAiPassed(db, "own"), runAiPassed(db, "older")]).toEqual([1, 0]);
    // The judge passed what the reviewer found bad.
    expect(await ids({ onlyDisagreements: true })).toEqual(["own"]);
  });

  it("is with the run, and its criteria are left out of a list", async () => {
    const { db, list } = setup({ id: "r1", manifest_json: JSON.stringify(pinned) });
    const { runs } = await run(list.page({ limit: 50 }));
    expect(runs[0]?.manifest_json).toBe(JSON.stringify({ ...pinned, rubric: { passMark: 60 } }));
    expect(findRun(db, "r1")?.manifest_json).toBe(JSON.stringify(pinned));
  });
});

describe("a page of runs", () => {
  it("goes on after a run, newest first, by id when two are as old, and counts the runs of all pages", async () => {
    const [old, late] = ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"];
    const { list } = setup({ id: "b", created_at: old }, { id: "c", created_at: old }, { id: "a", created_at: old }, { id: "z", created_at: late });
    const page = async (after?: { readonly createdAt: string; readonly id: string }) => {
      const { runs, totalCount } = await run(list.page({ after, limit: 2 }));
      return [runs.map(({ id }) => id), totalCount];
    };
    // One run more than was asked for says that there is another page.
    expect(await page()).toEqual([["z", "c", "b"], 4]);
    expect(await page({ createdAt: old, id: "c" })).toEqual([["b", "a"], 4]);
    expect(await page({ createdAt: old, id: "a" })).toEqual([[], 4]);
  });

  it("counts the runs that each one started", async () => {
    const { list } = setup({ id: "parent" }, { id: "one", parent_run_id: "parent" }, { id: "two", parent_run_id: "parent" }, { id: "below", parent_run_id: "one" });
    const { runs } = await run(list.page({ limit: 50 }));
    expect(Object.fromEntries(runs.map(({ id, child_count }) => [id, child_count]))).toEqual({ parent: 2, one: 1, two: 0, below: 0 });
  });

  it("counts the runs of every status that the other filters find, whichever status is asked for", async () => {
    const { list } = setup({ id: "a", status: "failed" }, { id: "b", status: "failed" }, { id: "c", status: "passed" }, { id: "d", status: "running", factory_id: "f2" });
    const { statusCounts, totalCount } = await run(list.page({ factoryId: "f1", status: "failed", limit: 1 }));
    expect([statusCounts, totalCount]).toEqual([{ failed: 2, passed: 1 }, 2]);
    expect((await run(list.page({ search: "nothing", limit: 1 }))).statusCounts).toEqual({});
  });

  it("says when a worker first took up each run and how many steps it has begun, beside how many the last good run of its factory took", async () => {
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

    const { runs } = await run(list.page({ limit: 50 }));
    expect(runs.map(({ id, started_at, step_count, usual_step_count }) => [id, started_at, step_count, usual_step_count])).toEqual([
      ["first", null, 1, null],
      ["queued", null, 0, 3],
      ["busy", "2026-01-04T01:00", 2, 3],
      ["cleaned", null, 0, 3],
      ["good", null, 3, 3],
      ["older", null, 1, 3],
    ]);
  });

  it("says how long workers have had each run, and since when one has it now, without the waits between", async () => {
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

    const { runs } = await run(list.page({ limit: 50 }));
    expect(Object.fromEntries(runs.map(({ id, worked_ms, working_since }) => [id, [worked_ms, working_since]]))).toEqual({
      queued: [null, null],
      waits: [30 * 60_000, null],
      busy: [60_000, "2026-01-04T02:00:00Z"],
    });
  });

  it("looks for the text of a search as it stands", async () => {
    const { ids } = setup(
      { id: "percent", title: "100% wool" },
      { id: "plain", title: "100 wool" },
      { id: "under_score", title: "x" },
      { id: "underxscore", title: "y" },
      { id: "slash", title: "back\\slash" },
      { id: "step", title: "z", current_stage: "50%_done" },
      { id: "accent", title: "École 東京" },
    );
    const found = async (search: string) => (await ids({ search })).sort();
    expect(await found("%")).toEqual(["percent", "step"]);
    expect(await found("r_s")).toEqual(["under_score"]);
    expect(await found("\\")).toEqual(["slash"]);
    expect(await found(" WOOL ")).toEqual(["percent", "plain"]);
    expect(await found("東京")).toEqual(["accent"]);
    expect(await found("  ")).toHaveLength(7);
  });

  it("finds the runs whose reviewer and judge disagree, by the pass mark of the factory and what blocks", async () => {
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
    expect((await ids({ onlyDisagreements: true })).sort()).toEqual(["bad-passed", "default-mark", "good-blocked", "good-failed"]);
  });

  it("leaves Factorify's own runs out, unless that factory is asked for", async () => {
    const { ids } = setup({ id: "theirs", status: "passed" }, { id: "ours", factory_id: PROPOSAL_FACTORY_ID, status: "passed" });
    for (const filter of [{}, { bucket: "all" }, { bucket: "passed" }, { unannotatedOnly: true }] as const) expect(await ids(filter)).toEqual(["theirs"]);
    expect(await ids({ factoryId: PROPOSAL_FACTORY_ID, bucket: "unjudged" })).toEqual(["ours"]);
  });

  it("narrows by status, step, parent and roots at once", async () => {
    const { ids } = setup({ id: "root", status: "running", current_stage: "render" }, { id: "child", status: "running", current_stage: "render", parent_run_id: "root" }, { id: "done", status: "passed" });
    expect(await ids({ status: "running", stage: "render", rootsOnly: true })).toEqual(["root"]);
    expect(await ids({ parentRunId: "root", rootsOnly: true })).toEqual(["child"]);
    expect(await ids({ factoryId: "f2" })).toEqual([]);
  });

  it("says that the database failed", async () => {
    const { list, raw } = setup();
    raw.exec("DROP TABLE factory_runs");
    expect(await failureOf(list.page({ limit: 1 }))).toMatchObject({ code: "db_error", message: "SQLite all failed: no such table: factory_runs" });
  });
});

describe("the review queue's buckets", () => {
  it("are known by their names", () => {
    expect(RUN_BUCKETS).toEqual(["all", "human-approval", "unjudged", "in-flight", "queued", "paused", "passed"]);
    expect([isRunBucket("paused"), isRunBucket("toString"), isRunBucket("")]).toEqual([true, false, false]);
  });

  it("list the runs that they count", async () => {
    const { db, ids, list } = setup(...RUN_STATUSES.map((status) => ({ id: status, status })), { id: "judged", status: "passed", human_verdict: "good" }, { id: "sent-back", status: "passed", human_verdict: "rewind" }, { id: "half", status: "running" }, { id: "ours", factory_id: PROPOSAL_FACTORY_ID });
    db.insert(approvalGates).values({ id: "ap1", run_id: "half", factory_id: "f1", gate_id: "g", mode: "m", status: "pending", deferred_token: "t", created_at: "now" }).run();
    const { bucketCounts } = await run(list.analytics());
    const listed = Object.fromEntries(await Promise.all(RUN_BUCKETS.map(async (bucket) => [bucket, (await ids({ bucket })).sort()] as const)));
    expect(listed).toMatchObject({
      "human-approval": ["half", "waiting-human-review"],
      unjudged: ["passed", "sent-back"],
      "in-flight": ["half", "running"],
      queued: ["queued", "sleeping"],
      paused: ["cancelled", "failed", "paused", "rejected", "terminated", "timed_out"],
      passed: ["judged", "passed", "sent-back"],
    });
    expect(bucketCounts).toEqual(Object.fromEntries(Object.entries(listed).map(([bucket, found]) => [bucket, found.length])));
  });
});

describe("the analytics", () => {
  it("are empty lists and zeros without a run", async () => {
    expect(await run(setup({ factory_id: PROPOSAL_FACTORY_ID }).list.analytics())).toEqual({
      bucketCounts: { "human-approval": 0, unjudged: 0, "in-flight": 0, queued: 0, paused: 0, passed: 0, all: 0 },
      scoreBuckets: [],
      hourlyThroughput: [],
    });
  });

  it("count by score and hour", async () => {
    const hour = (n: number) => new Date(Date.UTC(2026, 0, 1, n, 30)).toISOString();
    const { list } = setup(
      ...Array.from({ length: 26 }, (_, n) => ({ status: "passed", created_at: hour(n) })),
      { status: "rejected", rubric_score: 69.9, created_at: hour(25) },
      { status: "queued", rubric_score: 90, created_at: hour(25) },
      { status: "queued", rubric_score: 70, created_at: hour(25) },
      { status: "queued", rubric_score: 100, created_at: hour(25) },
    );
    const analytics = await run(list.analytics());
    expect(analytics.scoreBuckets).toEqual([
      { bucket: "90-100", cnt: 2 },
      { bucket: "70-79", cnt: 1 },
      { bucket: "<70", cnt: 1 },
    ]);
    // The last 24 hours, the oldest first.
    expect(analytics.hourlyThroughput).toHaveLength(24);
    expect(analytics.hourlyThroughput[0]).toEqual({ hour: "2026-01-01T02:00", passed: 1, failed: 0, total: 1 });
    expect(analytics.hourlyThroughput[23]).toEqual({ hour: "2026-01-02T01:00", passed: 1, failed: 1, total: 5 });
  });
});

describe("what came of the runs of a time", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
  /** Each event is its type, the minute after ten at which it happened, and what else of it matters. */
  const withEvents = (...events: ReadonlyArray<readonly [type: string, minute: number, row?: Partial<typeof factoryEvents.$inferInsert>]>) => {
    const { db, raw, list } = setup();
    for (const [event_type, minute, row] of events) {
      db.insert(factoryEvents).values(createFactoryEventsFactory({ event_type, occurred_at: at(minute), run_id: "r1", factory_id: "f1", payload_json: "{}", ...row })).run();
    }
    return { raw, list };
  };
  const scored = (minute: number, rubricScore: number | null, factory_id = "f1") => ["run_stage_completed", minute, { factory_id, payload_json: JSON.stringify({ ok: true, rubricScore }) }] as const;

  it("is how each ended, at the moment that it did, by factory", async () => {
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
      // The end of the time is not in it.
      ["run_passed", 30],
    );
    expect(await run(list.outcomes(at(0), at(30)))).toEqual([
      { factoryId: "f1", passed: 1, failed: 4, scores: null },
      { factoryId: "f2", passed: 1, failed: 0, scores: null },
    ]);
    expect(await run(list.outcomes(at(31), at(59)))).toEqual([]);
  });

  it("counts a run each time that it ended", async () => {
    const { list } = withEvents(["run_failed", 1], ["run_failed", 2], ["run_passed", 3]);
    expect(await run(list.outcomes(at(0), at(30)))).toEqual([{ factoryId: "f1", passed: 1, failed: 2, scores: null }]);
  });

  it("is what the judge gave, also a zero, and not what a step without a judge says", async () => {
    const { list } = withEvents(scored(1, 90), scored(2, 0), scored(3, null), ["run_stage_completed", 4], scored(5, 72.5));
    expect(await run(list.outcomes(at(0), at(30)))).toEqual([{ factoryId: "f1", passed: 0, failed: 0, scores: { count: 3, average: 162.5 / 3, lowest: 0, highest: 90 } }]);
    expect(await run(list.outcomes(at(3), at(5)))).toEqual([{ factoryId: "f1", passed: 0, failed: 0, scores: null }]);
  });

  it("is read by type and time, and never from all of the log", async () => {
    const { raw, list } = withEvents(["run_passed", 0]);
    const prepare = vi.spyOn(raw, "prepare");
    await run(list.outcomes(at(0), at(30)));
    const [[read] = []] = prepare.mock.calls;
    prepare.mockRestore();
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${read}`).all(...Array.from({ length: String(read).split("?").length - 1 }, () => "x")).map(({ detail }) => detail);
    expect(plan[0]).toBe("SEARCH factory_events USING INDEX idx_events_type (event_type=? AND occurred_at>? AND occurred_at<?)");
  });

  it("has the pass marks of factories, each once, the lowest first", async () => {
    const { list, raw } = setup();
    withPassMark(raw);
    expect(await run(list.passMarks(["f2", "f1", "unknown"]))).toEqual([72, 85]);
    expect(await run(list.passMarks([]))).toEqual([]);
  });

  it("begins with the first run that is somebody's own", async () => {
    const { list } = setup({ created_at: at(5) }, { created_at: at(3) }, { created_at: at(1), factory_id: PROPOSAL_FACTORY_ID });
    expect(await run(list.firstRunAt())).toBe(at(3));
    expect(await run(setup().list.firstRunAt())).toBeNull();
  });
});
