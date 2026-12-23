/** Proposals that learn from what was measured of runs, on a real control plane. */
import { promptChars, PROPOSAL_FACTORY_ID, reflectionPrompt } from "@factorify/optimizer";
import type { VerticalFactorySpec } from "@factorify/sdk/factory-settings";
import { run } from "@factorify/testing/testing";
import { Effect, Result, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { createAnnotation } from "../features/annotations/use-cases";
import { recordRunMetric } from "../features/run-telemetry/use-cases";
import { cancelRun } from "../features/runs/run-control";
import { registerVerticalPlugin } from "./plugins";
import { factory, ok } from "./run-workflow/testing";
import { agents, news } from "./testing";

describe("learning from measured reward", () => {
  const rewardFormula = {
    scoreWeight: 0,
    metrics: [{ metric: "stayed_pct", weight: 1, fullMarkAt: 100 }],
  };
  const rewardFactory = (over: Partial<VerticalFactorySpec> = {}) =>
    news(
      { enabled: true, maxPerDay: 20, maxTraces: 10 },
      {
        reward: rewardFormula,
        improve: { agents: ["writer"], keep: ["Name every source"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
        ...over,
      },
    );
  const measure = (
    test: Awaited<ReturnType<typeof news>>,
    runId: string,
    metricKey: string,
    value: number,
    more: { readonly unit?: "count" | "ratio" | "percent" | "seconds" | "currency" | "score"; readonly observedAt?: string; readonly lagHours?: number } = {},
  ) =>
    run(
      recordRunMetric.run(test.deps, {
        runId,
        metricKey,
        value,
        unit: more.unit ?? "percent",
        source: "api",
        ...(more.observedAt !== undefined ? { observedAt: more.observedAt } : {}),
        ...(more.lagHours !== undefined ? { lagHours: more.lagHours } : {}),
      }),
    );

  it("refuses learnFrom at registration when the factory reward has no metrics", async () => {
    const test = await news();
    const res = await run(
      Effect.result(
        registerVerticalPlugin(test.db, {
          id: "no-metrics",
          name: "No metrics",
          version: "1",
          rubrics: [],
          arms: [],
          factories: [
            factory("score-only", {
              defaultRubricId: "news-rubric",
              agents,
              reward: { scoreWeight: 1, metrics: [] },
              improve: { agents: ["writer"], learnFrom: { by: "reward" } },
            }),
          ],
        }),
      ),
    );
    expect(Result.isFailure(res)).toBe(true);
    if (Result.isFailure(res)) expect(res.failure.message).toMatch(/reward has no metrics/i);
  });

  // @spec INV-GEPA-010
  it("turns a high judge score with poor metrics into a lesson, keeps findings and notes, and adds cohort median feedback", async () => {
    const test = await rewardFactory();
    await test.article("r1", 98, { text: "Polished but dull", evidence: "Great prose" });
    await run(createAnnotation.run(test.deps, { runId: "r1", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Slow opening" }));
    await test.article("r2", 85, { text: "Average A" });
    await test.article("r3", 85, { text: "Average B" });
    await test.article("r4", 82, { text: "Punchy opening" });

    // Cohort stayed_pct: [41, 56, 60, 82] -> median 58.
    await measure(test, "r1", "stayed_pct", 41);
    await measure(test, "r2", "stayed_pct", 56);
    await measure(test, "r3", "stayed_pct", 60);
    await measure(test, "r4", "stayed_pct", 82);

    const { runId } = await test.asked();
    const { payload } = test.inputOf(runId);
    expect(payload.learnFrom).toBe("reward");
    expect(payload.traces.map(({ runId: id }) => id)).toEqual(["r1"]);
    expect(payload.goodExamples.map(({ runId: id }) => id)).toEqual(["r4"]);
    expect(payload.traces[0]).toMatchObject({
      runId: "r1",
      score: 98,
      notes: ["Slow opening"],
      output: "Polished but dull",
    });
    expect(payload.traces[0]?.findings).toEqual(["A note"]);
    expect(payload.traces[0]?.problem).toContain("stayed_pct 41 (median 58)");
    expect(payload.goodExamples[0]?.feedback).toContain("stayed_pct 82 (median 58)");

    // Proposal still only becomes a candidate arm.
    await test.answer(runId);
    await test.sweep();
    expect(test.arms().find((arm) => arm["id"] === `arm_${runId}`)).toMatchObject({ status: "candidate", optimizer: "gepa" });
  });

  // @spec INV-GEPA-011
  it("excludes runs missing any metric or outside afterHours, and includes measurements whose lagHours fall in window", async () => {
    const test = await rewardFactory({
      reward: {
        scoreWeight: 0,
        metrics: [
          { metric: "stayed_pct", weight: 1, fullMarkAt: 100, afterHours: { from: 24, to: 48 } },
          { metric: "ctr", weight: 1, fullMarkAt: 10 },
        ],
      },
    });
    for (const id of ["r1", "r2", "r3", "r4", "missing-ctr", "out-of-window"]) await test.article(id, 90);
    // Missing second metric: excluded.
    await measure(test, "missing-ctr", "stayed_pct", 5, { lagHours: 30 });
    // Outside afterHours (lagHours 10 < 24): excluded.
    await measure(test, "out-of-window", "stayed_pct", 1, { lagHours: 10 });
    await measure(test, "out-of-window", "ctr", 0.1);
    // Four fully measured runs with lagHours inside [24, 48].
    for (const [id, stayed, ctr] of [["r1", 20, 1], ["r2", 40, 4], ["r3", 60, 6], ["r4", 90, 9]] as const) {
      await measure(test, id, "stayed_pct", stayed, { lagHours: 36 });
      await measure(test, id, "ctr", ctr);
    }

    const { payload } = test.inputOf((await test.asked()).runId);
    expect(payload.traces.map(({ runId }) => runId)).toEqual(["r1"]);
    expect(payload.goodExamples.map(({ runId }) => runId)).toEqual(["r4"]);
    expect(payload.traces[0]?.problem).toContain("stayed_pct 20 (median 50)");
    expect(payload.traces[0]?.problem).toContain("ctr 1 (median 5)");
  });

  // @spec INV-GEPA-009
  it("refuses below minRuns without recording a skip, and proposes automatically once the completing metric arrives", async () => {
    const test = await news(
      { enabled: true, everyRuns: 2, maxPerDay: 10 },
      {
        reward: rewardFormula,
        improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
      },
    );
    for (const id of ["r1", "r2", "r3", "r4"]) await test.article(id, 90);
    await measure(test, "r1", "stayed_pct", 20);
    await measure(test, "r2", "stayed_pct", 50);
    await measure(test, "r3", "stayed_pct", 80);

    expect(await test.refused()).toMatch(/3 of 4 runs measured/);
    await test.sweep(new Date());
    expect(test.proposals()).toBe(0);
    // Below minRuns is marked `later`, so no skip is recorded.
    expect(test.events("gepa_proposal_skipped")).toEqual([]);

    // The 4th metric completes the batch and triggers the automatic sweep.
    await measure(test, "r4", "stayed_pct", 90);
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);
  });

  // @spec INV-GEPA-009
  it("treats backdated observed_at as news via metric_recorded, and does not propose twice on the same measurements", async () => {
    const test = await news(
      { enabled: true, everyRuns: 1, maxPerDay: 10 },
      {
        reward: rewardFormula,
        improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
      },
    );
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    for (const id of ["r1", "r2", "r3", "r4", "r5"]) await test.article(id, 90);
    await measure(test, "r1", "stayed_pct", 20);
    await measure(test, "r2", "stayed_pct", 50);
    await measure(test, "r3", "stayed_pct", 60);
    await measure(test, "r4", "stayed_pct", 90);
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);

    const firstId = String(test.db.raw.prepare(`SELECT id FROM factory_runs WHERE factory_id = ? ORDER BY rowid DESC`).get(PROPOSAL_FACTORY_ID)?.["id"]);
    await run(cancelRun.run(test.deps, { runId: firstId }));

    // Second sweep without new metrics proposes nothing.
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);

    // Late metric with a heavily backdated observed_at still counts as news because metric_recorded is now.
    await pause();
    await measure(test, "r5", "stayed_pct", 10, { observedAt: "2020-01-01T00:00:00.000Z" });
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(2);
  });

  // @spec INV-GEPA-009, INV-GEPA-011
  it("does not spend on a second automatic proposal when only an out-of-window metric arrives", async () => {
    const test = await news(
      { enabled: true, everyRuns: 1, maxPerDay: 10 },
      {
        reward: { scoreWeight: 0, metrics: [{ metric: "stayed_pct", weight: 1, fullMarkAt: 100, afterHours: { from: 24, to: 48 } }] },
        improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.25, best: 0.25 } },
      },
    );
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    for (const [id, val] of [["r1", 20], ["r2", 50], ["r3", 60], ["r4", 90]] as const) {
      await test.article(id, 90);
      await measure(test, id, "stayed_pct", val, { lagHours: 36 });
    }
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);

    const firstId = String(test.db.raw.prepare(`SELECT id FROM factory_runs WHERE factory_id = ? ORDER BY rowid DESC`).get(PROPOSAL_FACTORY_ID)?.["id"]);
    await run(cancelRun.run(test.deps, { runId: firstId }));

    // A later snapshot outside afterHours (lagHours 72) does not change any winning measurement and must not pay for a second proposal.
    await pause();
    await measure(test, "r1", "stayed_pct", 15, { lagHours: 72 });
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);
    expect(test.events("gepa_proposal_skipped")).toHaveLength(1);
  });

  // @spec INV-GEPA-009
  it("takes a run that was measured before it passed for news once it passes", async () => {
    const test = await news(
      { enabled: true, everyRuns: 1, maxPerDay: 10 },
      {
        reward: { scoreWeight: 0, metrics: [{ metric: "stayed_pct", weight: 1, fullMarkAt: 100, afterHours: { from: 24, to: 48 } }] },
        improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4 } },
      },
    );
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    for (const [id, stayed] of [["r1", 20], ["r2", 50], ["r3", 60], ["r4", 90]] as const) {
      await test.article(id, 90);
      await measure(test, id, "stayed_pct", stayed, { lagHours: 36 });
    }
    await run(test.push("r5", "news"));
    const attempt = await run(test.take("r5"));
    await measure(test, "r5", "stayed_pct", 55, { lagHours: 36 });
    await pause();
    const { runId } = await test.asked({}, new Date());
    await run(cancelRun.run(test.deps, { runId }));

    // What was recorded since counts for no reward, so only the run that has passed can be news.
    await pause();
    await measure(test, "r1", "stayed_pct", 15, { lagHours: 72 });
    await test.sweep(new Date());
    expect(test.proposals()).toBe(1);
    await run(attempt.finish());
    await measure(test, "r1", "stayed_pct", 15, { lagHours: 72 });
    await pause();
    await test.sweep(new Date());
    expect(test.proposals()).toBe(2);
  });

  // @spec INV-GEPA-013, INV-GEPA-014
  it("handles equal rewards, deterministic ties, disjoint groups, and human overrides", async () => {
    // 1. Equal rewards -> nothing to learn from.
    const equal = await rewardFactory();
    for (const id of ["e1", "e2", "e3", "e4"]) {
      await equal.article(id, 90);
      await measure(equal, id, "stayed_pct", 50);
    }
    expect(await equal.refused()).toMatch(/do not differ in reward/i);

    // 2. Ties and disjoint groups (50% worst, 50% best on 4 runs = 2 + 2, no overlap, deterministic by id).
    const tied = await rewardFactory({
      improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 } },
    });
    for (const [id, val] of [["t-b", 30], ["t-a", 30], ["t-d", 80], ["t-c", 80]] as const) {
      await tied.article(id, 90);
      await measure(tied, id, "stayed_pct", val);
    }
    const tiedPayload = tied.inputOf((await tied.asked()).runId).payload;
    expect(tiedPayload.traces.map(({ runId }) => runId)).toEqual(["t-a", "t-b"]);
    expect(tiedPayload.goodExamples.map(({ runId }) => runId)).toEqual(["t-d", "t-c"]);
    const traceIds = new Set(tiedPayload.traces.map(({ runId }) => runId));
    for (const example of tiedPayload.goodExamples) expect(traceIds.has(example.runId)).toBe(false);

    // 3. Human overrides: marked good is never a lesson; marked bad is never a good example.
    const overridden = await rewardFactory({
      improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 } },
    });
    for (const [id, val] of [["h1", 10], ["h2", 20], ["h3", 80], ["h4", 95]] as const) {
      await overridden.article(id, 90);
      await measure(overridden, id, "stayed_pct", val);
    }
    await run(createAnnotation.run(overridden.deps, { runId: "h1", factoryId: "news", verdict: "good", reviewer: "sam" }));
    await run(createAnnotation.run(overridden.deps, { runId: "h4", factoryId: "news", verdict: "bad", reviewer: "sam", note: "Clickbait" }));
    const overPayload = overridden.inputOf((await overridden.asked()).runId).payload;
    expect(overPayload.traces.map(({ runId }) => runId)).toEqual(["h2"]);
    expect(overPayload.goodExamples.map(({ runId }) => runId)).toEqual(["h3"]);
  });

  // @spec INV-GEPA-012
  it("never mixes arms in a reward cohort, and takes whole runs of each part of it, one at least", async () => {
    const test = await rewardFactory({ improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.1, best: 0.25 } } });
    test.db.raw
      .prepare(`INSERT INTO bandit_arms (id, factory_id, slug, status, config_json, trials, successes, reward_sum, updated_at) VALUES ('other', 'news', 'other', 'active', '{}', 0, 0, 0, 'then')`)
      .run();
    const runOn = async (armId: string, runId: string, stayed: number) => {
      await run(test.deps.queueAndon.pushBatch("default", { factoryId: "news", armId, items: [{ runId, title: runId, payloadJson: "{}" }] }));
      const attempt = await run(test.take(runId));
      await run(attempt.startStep("draft"));
      await run(attempt.finishStep("draft", ok({ value: `Text of ${runId}`, thread: {} }), { agents: [{ agent: "writer", instanceId: "claude" }] }));
      await run(attempt.judge("check", 90));
      await run(attempt.finish());
      await measure(test, runId, "stayed_pct", stayed);
    };
    // Of five runs, a tenth is half a run and a quarter is one and a bit.
    for (const [id, val] of [["b1", 10], ["b2", 20], ["b3", 30], ["b4", 40], ["b5", 45]] as const) await runOn("base", id, val);
    for (const [id, val] of [["o1", 60], ["o2", 70], ["o3", 80], ["o4", 90], ["o5", 95]] as const) await runOn("other", id, val);

    const baseRun = await test.asked({ parentArmId: "base" });
    const basePayload = test.inputOf(baseRun.runId).payload;
    expect(basePayload.traces.map(({ runId }) => runId)).toEqual(["b1"]);
    expect(basePayload.goodExamples.map(({ runId }) => runId)).toEqual(["b5"]);
    expect(basePayload.traces[0]?.problem).toContain("median 30");

    await run(cancelRun.run(test.deps, { runId: baseRun.runId }));
    const otherRun = await test.asked({ parentArmId: "other" });
    const otherPayload = test.inputOf(otherRun.runId).payload;
    expect(otherPayload.traces.map(({ runId }) => runId)).toEqual(["o1"]);
    expect(otherPayload.goodExamples.map(({ runId }) => runId)).toEqual(["o5"]);
    expect(otherPayload.traces[0]?.problem).toContain("median 80");
  });

  // @spec INV-GEPA-014
  it("takes no more runs of a kind than it may, and refuses when a person overruled all of one", async () => {
    const test = await news({ enabled: true, maxTraces: 1 }, { reward: rewardFormula, improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 } } });
    for (const [id, stayed] of [["r1", 10], ["r2", 20], ["r3", 80], ["r4", 90]] as const) {
      await test.article(id, 90);
      await measure(test, id, "stayed_pct", stayed);
    }
    const { runId } = await test.asked();
    const { traces, goodExamples } = test.inputOf(runId).payload;
    expect([traces, goodExamples].map((of) => of.map((shown) => shown.runId))).toEqual([["r1"], ["r4"]]);

    await run(cancelRun.run(test.deps, { runId }));
    for (const id of ["r1", "r2"]) await run(createAnnotation.run(test.deps, { runId: id, factoryId: "news", verdict: "good", reviewer: "sam" }));
    expect(await test.refused()).toMatch(/nothing to learn from.*no usable worst and best measured runs/);
  });

  // @spec INV-GEPA-014
  it("learns from runs that a person let be published, and not from one that a person called good since", async () => {
    const test = await rewardFactory({ approvalMode: "needs_human_approve", improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 } } });
    for (const [id, stayed] of [["r1", 10], ["r2", 20], ["r3", 80], ["r4", 90]] as const) {
      await test.reviewed(id, ["draft", "approve"]);
      await measure(test, id, "stayed_pct", stayed);
    }
    const shown = async () => {
      const { runId } = await test.asked();
      await run(cancelRun.run(test.deps, { runId }));
      const { traces, goodExamples } = test.inputOf(runId).payload;
      return [traces, goodExamples].map((of) => of.map((shown) => shown.runId));
    };
    expect(await shown()).toEqual([["r1", "r2"], ["r4", "r3"]]);
    await run(createAnnotation.run(test.deps, { runId: "r1", factoryId: "news", verdict: "good", reviewer: "sam" }));
    expect(await shown()).toEqual([["r2"], ["r4", "r3"]]);
  });

  it("tells a metric that counts at two ages apart by its hours", async () => {
    const at = (from: number, to: number) => ({ metric: "stayed_pct", weight: 1, fullMarkAt: 100, afterHours: { from, to } });
    const test = await rewardFactory({ reward: { scoreWeight: 0, metrics: [at(0, 48), at(160, 200)] } });
    for (const [id, stayed] of [["r1", 10], ["r2", 40], ["r3", 60], ["r4", 90]] as const) {
      await test.article(id, 90);
      await measure(test, id, "stayed_pct", stayed, { lagHours: 24 });
      await measure(test, id, "stayed_pct", stayed + 5, { lagHours: 168 });
    }
    expect(test.inputOf((await test.asked()).runId).payload.traces[0]?.problem).toBe("low measured reward (0.125): stayed_pct (0-48h) 10 (median 50); stayed_pct (160-200h) 15 (median 55)");
  });

  // @spec INV-GEPA-008
  it("enforces per-run and total size limits in reward mode with long text in every field", async () => {
    const longMetric = `m_${"k".repeat(2_000)}`;
    const test = await news(
      { enabled: true, maxTraces: 50 },
      {
        reward: { scoreWeight: 0, metrics: [{ metric: longMetric, weight: 1, fullMarkAt: 100 }] },
        improve: { agents: ["writer"], learnFrom: { by: "reward", minRuns: 4, worst: 0.5, best: 0.5 } },
      },
    );
    const long = "z<".repeat(3_000);
    for (let i = 0; i < 20; i += 1) {
      const id = `lr-${String(i).padStart(2, "0")}`;
      await test.article(id, 85, { text: long, evidence: long });
      if (i < 10) await run(createAnnotation.run(test.deps, { runId: id, factoryId: "news", verdict: "bad", reviewer: "sam", note: long }));
      await measure(test, id, longMetric, i * 5);
    }
    const { payload } = test.inputOf((await test.asked()).runId);
    expect(payload.traces.length).toBeGreaterThan(0);
    expect(payload.goodExamples.length).toBeGreaterThan(0);
    for (const trace of payload.traces) expect(promptChars(trace)).toBeLessThanOrEqual(5_000);
    for (const example of payload.goodExamples) expect(promptChars(example)).toBeLessThanOrEqual(5_000);
    expect(promptChars(payload.traces) + promptChars(payload.goodExamples)).toBeLessThanOrEqual(30_000);
    const bare = reflectionPrompt({ ...payload, traces: [], goodExamples: [] }).length;
    expect(reflectionPrompt(payload).length - bare).toBeLessThanOrEqual(30_200);
  });

  it("collects a candidate arm from a stored proposal payload written before reward learning", async () => {
    const test = await news();
    await test.article("bad", 40);
    const { runId } = await test.asked();
    // Rewrite manifest payload to explicit legacy shape (no learnFrom, no goodExamples[].feedback).
    const row = test.runRow(runId);
    const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(row.manifest_json);
    const legacyManifest = JSON.stringify(manifest);
    test.db.raw.prepare(`UPDATE factory_runs SET manifest_json = ? WHERE id = ?`).run(legacyManifest, runId);
    await test.answer(runId);
    await test.sweep();
    expect(test.arms().find((arm) => arm["id"] === `arm_${runId}`)).toMatchObject({ status: "candidate" });
  });
});
