import { toOtlpExport } from "@domains/factory-runs";
import { describe, expect, it } from "@effect/vitest";
import type { Schema } from "effect";
import { Effect } from "effect";
import type { SqliteDb } from "../../platform/db/sqlite";
import { decodeUseCaseInput } from "../../platform/use-case";
import { upsertRunEnrichment } from "../enrichments/use-cases";
import { listRunSpans, listRuns, recordRunMetric } from "./use-cases";
import { createSchedule, triggerSchedule } from "../schedules/use-cases";
import { listAudit } from "../studio/use-cases";
import { openFactoryTestDeps } from "../../workflows/run-workflow/testing";
import { execute } from "../../platform/testing";

const setup = () => Effect.gen(function* () {
  const { db, deps } = yield* openFactoryTestDeps();
  const schedule = yield* createSchedule.run(deps, { name: "Once", factoryId: "example-editorial", cronExpr: "0 3 * * *" });
  const triggered = yield* triggerSchedule.run(deps, { scheduleId: schedule.schedule.id });
  const runId = triggered.createdRunIds[0] ?? "";
  return { db, deps, runId };
});

/** Decode raw query-string fields the way the HTTP adapter hands them over. */
const decodeQuery = <I, E>(useCase: { readonly id: string; readonly input: Schema.Codec<I, E> }, raw: object) =>
  decodeUseCaseInput(useCase.id, useCase.input, raw);

describe("a run's pass mark", () => {
  it.effect("is the one the run was created with, 85 when its factory had no rubric, and its factory's for a run that has none of its own", () => Effect.gen(function* () {
    const { db, deps, runId } = yield* setup();
    const markOf = () => Effect.map(deps.dispatch.getRun(runId), (found) => found?.pass_threshold);
    expect(yield* markOf()).toBe(85);
    db.raw
      .prepare(`INSERT INTO rubrics (id, name, version, pass_threshold, criteria_json, updated_at) VALUES ('rb72', 'R', '1', 72, '[]', 'now')`)
      .run();
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO factories (id, name, version, output_type, workflow_name, workflow_version, default_rubric_id, updated_at)
         VALUES ('example-editorial', 'F', '1', 'text/markdown', 'article', 1, 'rb72', 'now')`,
      )
      .run();
    expect(yield* markOf()).toBe(85);
    db.raw.exec(`UPDATE factory_runs SET manifest_json = json_remove(manifest_json, '$.rubric')`);
    expect(yield* markOf()).toBe(72);
  }));
});

describe("query-string input", () => {
  it.effect("reads a whole-number limit, falling back for anything not positive", () => Effect.gen(function* () {
    expect((yield* decodeQuery(listAudit, {})).limit).toBe(30);
    expect((yield* decodeQuery(listAudit, { limit: "7.9" })).limit).toBe(7);
    for (const limit of ["abc", "0", "-4", ""]) {
      expect((yield* decodeQuery(listAudit, { limit })).limit).toBe(30);
    }
  }));

  it.effect("treats only the exact text true as a set flag", () => Effect.gen(function* () {
    const decoded = yield* decodeQuery(listRuns, { rootsOnly: "true", unannotatedOnly: "1" });
    expect(decoded).toMatchObject({ rootsOnly: true, unannotatedOnly: false, onlyDisagreements: false, limit: 50 });
  }));
});

/** A copy of run `like` with another status. */
const addRun = ({ raw }: SqliteDb, like: string, id: string, status: string) =>
  raw
    .prepare(
      `INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, current_stage, created_at, updated_at)
       SELECT ?, factory_id, queue_id, title, ?, manifest_json, ?, current_stage, created_at, updated_at FROM factory_runs WHERE id = ?`,
    )
    .run(id, id, status, like);

describe("run telemetry use cases", () => {
  // Passed runs used to be among those that wait, so a reviewer had to look for the ones they hold up.
  it.effect("lists the runs that wait for a person apart from those that passed and nobody has judged", () => Effect.gen(function* () {
    const { db, deps, runId } = yield* setup();
    for (const status of ["waiting-human-review", "passed", "failed", "running"]) addRun(db, runId, status, status);
    addRun(db, runId, "judged", "passed");
    db.raw.exec(`UPDATE factory_runs SET human_verdict = 'good' WHERE id = 'judged'`);
    // Another branch of this run is still at work while its review waits.
    addRun(db, runId, "half-waiting", "running");
    db.raw.exec(`INSERT INTO approval_gates (id, run_id, factory_id, gate_id, mode, status, deferred_token, created_at)
      VALUES ('ap1', 'half-waiting', 'example-editorial', 'check', 'needs_human_approve', 'pending', 't', 'now')`);
    const listed = (bucket: string) => Effect.map(listRuns.run(deps, { bucket, rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 50 }), ({ runs }) => runs.map(({ id }) => id));
    expect((yield* listed("human-approval")).sort()).toEqual(["half-waiting", "waiting-human-review"]);
    expect(yield* listed("unjudged")).toEqual(["passed"]);
    expect((yield* deps.runList.analytics()).bucketCounts).toMatchObject({ "human-approval": 2, unjudged: 1 });
  }));

  it.effect("lists every run that stopped short of passing in the paused bucket", () => Effect.gen(function* () {
    const { db, deps, runId } = yield* setup();
    const statuses = ["paused", "failed", "rejected", "cancelled", "terminated", "timed_out", "passed", "running"];
    for (const status of statuses) addRun(db, runId, `run_${status}`, status);
    const page = yield* listRuns.run(deps, { bucket: "paused", rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 50 });
    expect(page.runs.map((r) => r.status).sort()).toEqual(["cancelled", "failed", "paused", "rejected", "terminated", "timed_out"]);
    // The count beside the bucket comes from the same definition as its list.
    expect((yield* deps.runList.analytics()).bucketCounts).toMatchObject({ paused: 6, "in-flight": 1, passed: 1 });
  }));

  it.effect("pages through the runs of a search, which finds its text as it stands, and counts those of every page", () => Effect.gen(function* () {
    const { db, deps, runId } = yield* setup();
    for (const id of ["100%_a", "100%_b", "100%_c", "100xxa", "back\\slash"]) addRun(db, runId, id, "passed");
    const search = (text: string, cursor?: string) =>
      listRuns.run(deps, { search: text, cursor, rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 2 });
    const first = yield* search("0%_");
    const second = yield* search("0%_", first.nextCursor ?? "");
    expect([first, second].map(({ runs, hasMore, totalCount }) => [runs.map(({ id }) => id), hasMore, totalCount])).toEqual([
      [["100%_c", "100%_b"], true, 3],
      [["100%_a"], false, 3],
    ]);
    expect(second.statusCounts).toEqual({ passed: 3 });
    expect((yield* search("\\")).runs.map(({ id }) => id)).toEqual(["back\\slash"]);
  }));

  it.effect("lists the runs whose reviewer and judge disagree by the pass mark they were created with", () => Effect.gen(function* () {
    const { db, deps, runId } = yield* setup();
    db.raw.exec(`UPDATE factory_runs SET manifest_json = json_set(manifest_json, '$.rubric.passMark', 72)`);
    for (const [id, verdict, score] of [["low-pass", "bad", 72], ["agreed", "good", 72], ["high-fail", "good", 71]] as const) {
      addRun(db, runId, id, "passed");
      db.raw.prepare(`UPDATE factory_runs SET human_verdict = ?, rubric_score = ? WHERE id = ?`).run(verdict, score, id);
    }
    const { runs } = yield* listRuns.run(deps, { rootsOnly: false, unannotatedOnly: false, onlyDisagreements: true, limit: 50 });
    expect(runs.map(({ id }) => id)).toEqual(["low-pass", "high-fail"]);
  }));

  it.effect("pages through the runs with the best score first, and refuses an order that it does not know", () => Effect.gen(function* () {
    const { db, deps, runId } = yield* setup();
    for (const [id, score] of [["fair", 71], ["best", 93], ["good", 88]] as const) {
      addRun(db, runId, id, "passed");
      db.raw.prepare(`UPDATE factory_runs SET rubric_score = ? WHERE id = ?`).run(score, id);
    }
    const best = (cursor?: string) =>
      listRuns.run(deps, { bucket: "passed", order: "best", cursor, rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 2 });
    const first = yield* best();
    const second = yield* best(first.nextCursor ?? "");
    expect([first, second].map(({ runs }) => runs.map(({ id }) => id))).toEqual([["best", "good"], ["fair"]]);
    const refused = yield* Effect.flip(listRuns.run(deps, { order: "worst", rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 5 }));
    expect(refused).toMatchObject({ code: "bad_request", message: 'Unknown order "worst" (allowed: newest, best)' });
  }));

  it.effect("refuses a bucket that it does not know before a cursor that it cannot read", () => Effect.gen(function* () {
    const { deps } = yield* setup();
    const refused = (bucket: string) => Effect.flip(listRuns.run(deps, { bucket, cursor: "?", rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 5 }));
    expect(yield* refused("bad")).toMatchObject({
      code: "bad_request",
      message: 'Unknown queue bucket "bad" (allowed: all, human-approval, unjudged, in-flight, queued, paused, passed)',
    });
    expect(yield* refused("passed")).toMatchObject({ code: "bad_request", message: "Invalid keyset cursor on /v1/runs" });
  }));

  it.effect("lists runs and records a metric against an existing run only", () => Effect.gen(function* () {
    const { deps, runId } = yield* setup();
    const page = yield* listRuns.run(deps, { rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 50 });
    expect(page.runs.map((r) => r.id)).toEqual([runId]);

    const metric = { metricKey: "views", value: 120, unit: "count", source: "manual" } as const;
    const recorded = yield* recordRunMetric.run(deps, { runId, ...metric });
    expect(recorded.ok).toBe(true);
    expect((yield* Effect.flip(recordRunMetric.run(deps, { runId: "missing", ...metric }))).code).toBe("not_found");
  }));

  it.effect("refuses a number that JSON cannot hold, which would keep the run's page from opening", () => Effect.gen(function* () {
    const { deps, runId } = yield* setup();
    const metric = { runId, metricKey: "views", value: 120, unit: "count", source: "manual" };
    const item = { runId, sessionId: "s1", stageId: "write", itemType: "reasoning" };
    for (const [id, input] of [
      ["runs.recordMetric", { ...metric, value: Infinity }],
      ["runs.recordMetric", { ...metric, lagHours: Infinity }],
      ["transcripts.recordStreamItem", { ...item, durationMs: Infinity }],
      ["transcripts.recordStreamItem", { ...item, usedTokens: Infinity }],
    ] as const) {
      expect((yield* Effect.flip(execute(deps, id, input))).code).toBe("bad_request");
    }
    expect((yield* execute(deps, "runs.get", { runId })).output).toMatchObject({ metrics: [] });
  }));

  // @spec INV-WF-037
  it.effect("scores a passed run after the fact, and moves its arm's reward by the difference", () => Effect.gen(function* () {
    const { db, deps, runId } = yield* setup();
    db.raw
      .prepare(`INSERT INTO bandit_arms (id, factory_id, slug, config_json, trials, successes, reward_sum, updated_at)
        SELECT 'late', factory_id, 'late', '{}', 2, 2, 2, 'then' FROM factory_runs WHERE id = ?`)
      .run(runId);
    db.raw.prepare(`UPDATE factory_runs SET status = 'passed', published_at = 'then', arm_id = 'late', arm_reward = 1, rubric_score = NULL WHERE id = ?`).run(runId);
    const score = (value: number, metricKey = "score") => recordRunMetric.run(deps, { runId, metricKey, value, unit: "score", source: "manual" });
    const reward = () => Number(db.raw.prepare(`SELECT reward_sum FROM bandit_arms WHERE id = 'late'`).get()?.["reward_sum"]);
    const state = () => db.raw.prepare(`SELECT status, rubric_score FROM factory_runs WHERE id = ?`).get(runId);

    yield* score(40, "hook");
    expect(state()).toEqual({ status: "passed", rubric_score: null });
    yield* score(40);
    expect(state()).toEqual({ status: "passed", rubric_score: 40 });
    expect(reward()).toBeCloseTo(1.4);
    yield* score(90);
    expect(reward()).toBeCloseTo(1.9);

    expect((yield* Effect.flip(score(140))).message).toContain("0 to 100");
    expect(state()).toEqual({ status: "passed", rubric_score: 90 });
  }));

  it.effect("keeps a score out of the arm's reward while the run has not passed", () => Effect.gen(function* () {
    const { db, deps, runId } = yield* setup();
    db.raw
      .prepare(`INSERT INTO bandit_arms (id, factory_id, slug, config_json, trials, successes, reward_sum, updated_at)
        SELECT 'late', factory_id, 'late', '{}', 1, 0, 0, 'then' FROM factory_runs WHERE id = ?`)
      .run(runId);
    db.raw.prepare(`UPDATE factory_runs SET status = 'failed', arm_id = 'late' WHERE id = ?`).run(runId);
    yield* recordRunMetric.run(deps, { runId, metricKey: "score", value: 80, unit: "score", source: "manual" });
    expect(db.raw.prepare(`SELECT status, rubric_score FROM factory_runs WHERE id = ?`).get(runId)).toEqual({ status: "failed", rubric_score: 80 });
    expect(db.raw.prepare(`SELECT reward_sum FROM bandit_arms WHERE id = 'late'`).get()).toEqual({ reward_sum: 0 });
  }));

  it.effect("returns spans as an OTLP export only when asked", () => Effect.gen(function* () {
    const { deps, runId } = yield* setup();
    const plain = yield* listRunSpans.run(deps, { runId });
    expect(plain).toEqual({ runId, spans: [] });
    yield* deps.runSpans.record({ runId, stageId: "write", stageKind: "step", status: "ok", workerId: "w1", durationMs: 5 });
    const { output } = yield* execute(deps, "runs.listSpans", { runId, format: "otlp" });
    expect(output).toEqual(toOtlpExport(runId, yield* deps.runSpans.listForRun(runId)));
  }));
});

describe("enrichment use cases", () => {
  it.effect("refuses malformed enrichments before storing them", () => Effect.gen(function* () {
    const { deps, runId } = yield* setup();
    const enrich = (fields: object) => upsertRunEnrichment.run(deps, { runId, enricherId: "e1", ...fields });
    expect((yield* Effect.flip(enrich({ itemsJson: '{"not":"an array"}' }))).message).toContain("itemsJson must be a valid JSON array");
    expect((yield* Effect.flip(enrich({ featuresJson: "[1]" }))).message).toContain("featuresJson must be a valid JSON object");
    expect((yield* Effect.flip(enrich({ tags: Array.from({ length: 101 }, (_, i) => `t${i}`) }))).message).toContain("tags exceeds");
    expect((yield* Effect.flip(upsertRunEnrichment.run(deps, { runId: "missing", enricherId: "e1" }))).code).toBe("not_found");

    const stored = yield* enrich({ itemsJson: "[]", featuresJson: '{"a":1}' });
    expect(stored.ok).toBe(true);
  }));
});
