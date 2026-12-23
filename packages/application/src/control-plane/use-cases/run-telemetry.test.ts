import { toOtlpExport } from "@domains/factory-runs";
import type { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { failureOf, run } from "@factorify/testing/testing";
import type { SqliteDb } from "../db/sqlite";
import { decodeUseCaseInput } from "../use-case";
import { upsertRunEnrichment } from "./enrichments";
import { listRunSpans, listRuns, recordRunMetric } from "./run-telemetry";
import { createSchedule, triggerSchedule } from "./schedules";
import { listAudit } from "./studio";
import { openFactoryTestDeps } from "../run-workflow/testing";
import { execute } from "./testing";

const setup = async () => {
  const { db, deps } = await run(openFactoryTestDeps());
  const schedule = await run(
    createSchedule.run(deps, { name: "Once", factoryId: "example-editorial", cronExpr: "0 3 * * *" }),
  );
  const triggered = await run(triggerSchedule.run(deps, { scheduleId: schedule.schedule.id }));
  const runId = triggered.createdRunIds[0] ?? "";
  return { db, deps, runId };
};

/** Decode raw query-string fields the way the HTTP adapter hands them over. */
const decodeQuery = <I, E>(useCase: { readonly id: string; readonly input: Schema.Codec<I, E> }, raw: object) =>
  run(decodeUseCaseInput(useCase.id, useCase.input, raw));

describe("a run's pass mark", () => {
  it("is the one the run was created with, 85 when its factory had no rubric, and its factory's for a run that has none of its own", async () => {
    const { db, deps, runId } = await setup();
    const markOf = async () => (await run(deps.execRepo.getRun(runId)))?.pass_threshold;
    expect(await markOf()).toBe(85);
    db.raw
      .prepare(`INSERT INTO rubrics (id, name, version, pass_threshold, criteria_json, updated_at) VALUES ('rb72', 'R', '1', 72, '[]', 'now')`)
      .run();
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO factories (id, name, version, output_type, workflow_name, workflow_version, default_rubric_id, updated_at)
         VALUES ('example-editorial', 'F', '1', 'text/markdown', 'article', 1, 'rb72', 'now')`,
      )
      .run();
    expect(await markOf()).toBe(85);
    db.raw.exec(`UPDATE factory_runs SET manifest_json = json_remove(manifest_json, '$.rubric')`);
    expect(await markOf()).toBe(72);
    db.raw.close();
  });
});

describe("query-string input", () => {
  it("reads a whole-number limit, falling back for anything not positive", async () => {
    expect((await decodeQuery(listAudit, {})).limit).toBe(30);
    expect((await decodeQuery(listAudit, { limit: "7.9" })).limit).toBe(7);
    for (const limit of ["abc", "0", "-4", ""]) {
      expect((await decodeQuery(listAudit, { limit })).limit).toBe(30);
    }
  });

  it("treats only the exact text true as a set flag", async () => {
    const decoded = await decodeQuery(listRuns, { rootsOnly: "true", unannotatedOnly: "1" });
    expect(decoded).toMatchObject({ rootsOnly: true, unannotatedOnly: false, onlyDisagreements: false, limit: 50 });
  });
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
  it("lists the runs that wait for a person apart from those that passed and nobody has judged", async () => {
    const { db, deps, runId } = await setup();
    for (const status of ["waiting-human-review", "passed", "failed", "running"]) addRun(db, runId, status, status);
    addRun(db, runId, "judged", "passed");
    db.raw.exec(`UPDATE factory_runs SET human_verdict = 'good' WHERE id = 'judged'`);
    // Another branch of this run is still at work while its review waits.
    addRun(db, runId, "half-waiting", "running");
    db.raw.exec(`INSERT INTO approval_gates (id, run_id, factory_id, gate_id, mode, status, deferred_token, created_at)
      VALUES ('ap1', 'half-waiting', 'example-editorial', 'check', 'needs_human_approve', 'pending', 't', 'now')`);
    const listed = async (bucket: string) => (await run(listRuns.run(deps, { bucket, rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 50 }))).runs.map(({ id }) => id);
    expect((await listed("human-approval")).sort()).toEqual(["half-waiting", "waiting-human-review"]);
    expect(await listed("unjudged")).toEqual(["passed"]);
    expect((await run(deps.runList.analytics())).bucketCounts).toMatchObject({ "human-approval": 2, unjudged: 1 });
    db.raw.close();
  });

  it("lists every run that stopped short of passing in the paused bucket", async () => {
    const { db, deps, runId } = await setup();
    const statuses = ["paused", "failed", "rejected", "cancelled", "terminated", "timed_out", "passed", "running"];
    for (const status of statuses) addRun(db, runId, `run_${status}`, status);
    const page = await run(
      listRuns.run(deps, { bucket: "paused", rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 50 }),
    );
    expect(page.runs.map((r) => r.status).sort()).toEqual(["cancelled", "failed", "paused", "rejected", "terminated", "timed_out"]);
    // The count beside the bucket comes from the same definition as its list.
    expect((await run(deps.runList.analytics())).bucketCounts).toMatchObject({ paused: 6, "in-flight": 1, passed: 1 });
    db.raw.close();
  });

  it("pages through the runs of a search, which finds its text as it stands, and counts those of every page", async () => {
    const { db, deps, runId } = await setup();
    for (const id of ["100%_a", "100%_b", "100%_c", "100xxa", "back\\slash"]) addRun(db, runId, id, "passed");
    const search = (text: string, cursor?: string) =>
      run(listRuns.run(deps, { search: text, cursor, rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 2 }));
    const first = await search("0%_");
    const second = await search("0%_", first.nextCursor ?? "");
    expect([first, second].map(({ runs, hasMore, totalCount }) => [runs.map(({ id }) => id), hasMore, totalCount])).toEqual([
      [["100%_c", "100%_b"], true, 3],
      [["100%_a"], false, 3],
    ]);
    expect((await search("\\")).runs.map(({ id }) => id)).toEqual(["back\\slash"]);
    db.raw.close();
  });

  it("lists the runs whose reviewer and judge disagree by the pass mark they were created with", async () => {
    const { db, deps, runId } = await setup();
    db.raw.exec(`UPDATE factory_runs SET manifest_json = json_set(manifest_json, '$.rubric.passMark', 72)`);
    for (const [id, verdict, score] of [["low-pass", "bad", 72], ["agreed", "good", 72], ["high-fail", "good", 71]] as const) {
      addRun(db, runId, id, "passed");
      db.raw.prepare(`UPDATE factory_runs SET human_verdict = ?, rubric_score = ? WHERE id = ?`).run(verdict, score, id);
    }
    const { runs } = await run(listRuns.run(deps, { rootsOnly: false, unannotatedOnly: false, onlyDisagreements: true, limit: 50 }));
    expect(runs.map(({ id }) => id)).toEqual(["low-pass", "high-fail"]);
    db.raw.close();
  });

  it("refuses a bucket that it does not know before a cursor that it cannot read", async () => {
    const { db, deps } = await setup();
    const refused = (bucket: string) => failureOf(listRuns.run(deps, { bucket, cursor: "?", rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 5 }));
    expect(await refused("bad")).toMatchObject({
      code: "bad_request",
      message: 'Unknown queue bucket "bad" (allowed: all, human-approval, unjudged, in-flight, queued, paused, passed)',
    });
    expect(await refused("passed")).toMatchObject({ code: "bad_request", message: "Invalid keyset cursor on /v1/runs" });
    db.raw.close();
  });

  it("lists runs and records a metric against an existing run only", async () => {
    const { db, deps, runId } = await setup();
    const page = await run(listRuns.run(deps, { rootsOnly: false, unannotatedOnly: false, onlyDisagreements: false, limit: 50 }));
    expect(page.runs.map((r) => r.id)).toEqual([runId]);

    const metric = { metricKey: "views", value: 120, unit: "count", source: "manual" } as const;
    const recorded = await run(recordRunMetric.run(deps, { runId, ...metric }));
    expect(recorded.ok).toBe(true);
    expect((await failureOf(recordRunMetric.run(deps, { runId: "missing", ...metric }))).code).toBe("not_found");
    db.raw.close();
  });

  it("refuses a number that JSON cannot hold, which would keep the run's page from opening", async () => {
    const { db, deps, runId } = await setup();
    const metric = { runId, metricKey: "views", value: 120, unit: "count", source: "manual" };
    const item = { runId, sessionId: "s1", stageId: "write", itemType: "reasoning" };
    for (const [id, input] of [
      ["runs.recordMetric", { ...metric, value: Infinity }],
      ["runs.recordMetric", { ...metric, lagHours: Infinity }],
      ["transcripts.recordStreamItem", { ...item, durationMs: Infinity }],
      ["transcripts.recordStreamItem", { ...item, usedTokens: Infinity }],
    ] as const) {
      expect((await failureOf(execute(deps, id, input))).code).toBe("bad_request");
    }
    expect((await run(execute(deps, "runs.get", { runId }))).output).toMatchObject({ metrics: [] });
    db.raw.close();
  });

  // @spec INV-WF-037
  it("scores a passed run after the fact, and moves its arm's reward by the difference", async () => {
    const { db, deps, runId } = await setup();
    db.raw
      .prepare(`INSERT INTO bandit_arms (id, factory_id, slug, config_json, trials, successes, reward_sum, updated_at)
        SELECT 'late', factory_id, 'late', '{}', 2, 2, 2, 'then' FROM factory_runs WHERE id = ?`)
      .run(runId);
    db.raw.prepare(`UPDATE factory_runs SET status = 'passed', published_at = 'then', arm_id = 'late', arm_reward = 1, rubric_score = NULL WHERE id = ?`).run(runId);
    const score = (value: number, metricKey = "score") => recordRunMetric.run(deps, { runId, metricKey, value, unit: "score", source: "manual" });
    const reward = () => Number(db.raw.prepare(`SELECT reward_sum FROM bandit_arms WHERE id = 'late'`).get()?.["reward_sum"]);
    const state = () => db.raw.prepare(`SELECT status, rubric_score FROM factory_runs WHERE id = ?`).get(runId);

    await run(score(40, "hook"));
    expect(state()).toEqual({ status: "passed", rubric_score: null });
    await run(score(40));
    expect(state()).toEqual({ status: "passed", rubric_score: 40 });
    expect(reward()).toBeCloseTo(1.4);
    await run(score(90));
    expect(reward()).toBeCloseTo(1.9);

    expect((await failureOf(score(140))).message).toContain("0 to 100");
    expect(state()).toEqual({ status: "passed", rubric_score: 90 });
    db.raw.close();
  });

  it("keeps a score out of the arm's reward while the run has not passed", async () => {
    const { db, deps, runId } = await setup();
    db.raw
      .prepare(`INSERT INTO bandit_arms (id, factory_id, slug, config_json, trials, successes, reward_sum, updated_at)
        SELECT 'late', factory_id, 'late', '{}', 1, 0, 0, 'then' FROM factory_runs WHERE id = ?`)
      .run(runId);
    db.raw.prepare(`UPDATE factory_runs SET status = 'failed', arm_id = 'late' WHERE id = ?`).run(runId);
    await run(recordRunMetric.run(deps, { runId, metricKey: "score", value: 80, unit: "score", source: "manual" }));
    expect(db.raw.prepare(`SELECT status, rubric_score FROM factory_runs WHERE id = ?`).get(runId)).toEqual({ status: "failed", rubric_score: 80 });
    expect(db.raw.prepare(`SELECT reward_sum FROM bandit_arms WHERE id = 'late'`).get()).toEqual({ reward_sum: 0 });
    db.raw.close();
  });

  it("returns spans as an OTLP export only when asked", async () => {
    const { db, deps, runId } = await setup();
    const plain = await run(listRunSpans.run(deps, { runId }));
    expect(plain).toEqual({ runId, spans: [] });
    await run(deps.runSpans.record({ runId, stageId: "write", stageKind: "step", status: "ok", parentSpanId: "0a1b2c3d4e5f6071", workerId: "w1", durationMs: 5 }));
    const { output } = await run(execute(deps, "runs.listSpans", { runId, format: "otlp" }));
    expect(output).toEqual(toOtlpExport(runId, await run(deps.runSpans.listForRun(runId))));
    db.raw.close();
  });
});

describe("enrichment use cases", () => {
  it("refuses malformed enrichments before storing them", async () => {
    const { db, deps, runId } = await setup();
    const enrich = (fields: object) => upsertRunEnrichment.run(deps, { runId, enricherId: "e1", ...fields });
    expect((await failureOf(enrich({ itemsJson: '{"not":"an array"}' }))).message).toContain("itemsJson must be a valid JSON array");
    expect((await failureOf(enrich({ featuresJson: "[1]" }))).message).toContain("featuresJson must be a valid JSON object");
    expect((await failureOf(enrich({ tags: Array.from({ length: 101 }, (_, i) => `t${i}`) }))).message).toContain("tags exceeds");
    expect((await failureOf(upsertRunEnrichment.run(deps, { runId: "missing", enricherId: "e1" }))).code).toBe("not_found");

    const stored = await run(enrich({ itemsJson: "[]", featuresJson: '{"a":1}' }));
    expect(stored.ok).toBe(true);
    db.raw.close();
  });
});
