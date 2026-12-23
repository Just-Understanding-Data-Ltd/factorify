/** External refs end-to-end on real SQLite: publishRef atomicity, refs.* use cases, metrics by ref, rewind superseding, and journal pruning survival. */
import { pruneClosedRunHistory } from "@factorify/factory-runs";
import { Effect, Result } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "@factorify/testing/testing";
import { registerVerticalPlugin } from "../plugins";
import { factory, ok, openWorkflowTest, type WorkflowTest } from "../run-workflow/testing";
import { findRef, listRefs, recordRef } from "./refs";
import { listRunMetrics, recordRunMetric } from "./run-telemetry";
import { resumeRun } from "./runs";

const open: Array<WorkflowTest> = [];
afterEach(() => {
  for (const test of open.splice(0)) test.close();
});

const setup = async () => {
  const test = await run(openWorkflowTest());
  open.push(test);
  await run(
    registerVerticalPlugin(test.db, {
      id: "pub",
      name: "Publisher",
      version: "1",
      rubrics: [{ id: "pub-rubric", name: "R", version: "1", passThreshold: 80, criteriaJson: "[]" }],
      factories: [
        factory("pub", {
          defaultRubricId: "pub-rubric",
          approvalMode: "auto_approve",
          reward: {
            scoreWeight: 0,
            metrics: [{ metric: "views", weight: 1, fullMarkAt: 100, afterHours: { from: 20, to: 30 } }],
          },
        }),
      ],
      arms: [{ id: "arm-1", factoryId: "pub", slug: "arm-1", status: "active", configJson: "{}" }],
    }),
  );
  return test;
};

describe("external refs", () => {
  // @spec INV-WF-066
  it("saves refs published in finishStep in the same transaction as the step outcome, and rolls back on cross-run conflict", async () => {
    const test = await setup();

    // Run 1 publishes two refs in one step.
    await run(test.push("run-1", "pub"));
    const a1 = await run(test.take("run-1"));
    await run(a1.startStep("deliver"));
    await run(
      a1.finishStep("deliver", ok("published"), {
        refs: [
          { system: "cms", kind: "article", externalId: "art-1", url: "https://example.test/art-1", publishedAt: "2026-06-01T10:00:00.000Z" },
          { system: "feed", kind: "item", externalId: "feed-1", publishedAt: "2026-06-01T10:05:00.000Z" },
        ],
      }),
    );
    await run(a1.finish());

    const found = await run(findRef.run(test.deps, { system: "cms", kind: "article", externalId: "art-1" }));
    expect(found.ref).toMatchObject({
      run_id: "run-1",
      factory_id: "pub",
      step_name: "deliver",
      system: "cms",
      kind: "article",
      external_id: "art-1",
      url: "https://example.test/art-1",
      published_at: "2026-06-01T10:00:00.000Z",
      superseded_at: null,
    });

    // Run 2 tries to finish a step with a new ref AND a conflicting ref owned by run-1.
    // Neither the step outcome nor the first non-conflicting ref may be committed.
    await run(test.push("run-2", "pub"));
    const a2 = await run(test.take("run-2"));
    await run(a2.startStep("deliver"));
    const conflict = await run(
      Effect.result(
        a2.finishStep("deliver", ok("duplicate"), {
          refs: [
            { system: "cms", kind: "article", externalId: "art-2-uncommitted", publishedAt: "2026-06-01T12:00:00.000Z" },
            { system: "cms", kind: "article", externalId: "art-1", publishedAt: "2026-06-01T12:00:00.000Z" },
          ],
        }),
      ),
    );
    expect(Result.isFailure(conflict)).toBe(true);
    if (Result.isFailure(conflict)) {
      expect(conflict.failure.code).toBe("conflict");
      expect(conflict.failure.message).toContain("run-1");
    }
    // Neither art-2-uncommitted nor the step outcome was committed.
    const uncommitted = await run(Effect.result(findRef.run(test.deps, { system: "cms", kind: "article", externalId: "art-2-uncommitted" })));
    expect(Result.isFailure(uncommitted)).toBe(true);
    const stepRow = test.db.raw.prepare(`SELECT status, finished_seq FROM workflow_journal WHERE run_id = 'run-2' AND activity_name = 'deliver'`).get();
    expect(stepRow).toMatchObject({ finished_seq: null });
  });

  // @spec INV-WF-065
  it("supports refs.record (idempotent for same run, conflict naming first run for another), refs.list filters, and refs.find", async () => {
    const test = await setup();
    await run(test.push("run-a", "pub"));
    await run(test.push("run-b", "pub"));

    const first = await run(
      recordRef.run(test.deps, {
        runId: "run-a",
        system: "cms",
        kind: "article",
        externalId: "manual-1",
        url: "https://example.test/manual-1",
        publishedAt: "2026-06-01T08:00:00.000Z",
      }),
    );
    expect(first).toMatchObject({ ok: true, created: true });

    // Same ref for same run changes nothing and emits no duplicate event.
    const eventsBefore = Number(test.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'external_ref_recorded'`).get()?.["n"]);
    const repeat = await run(
      recordRef.run(test.deps, {
        runId: "run-a",
        system: "cms",
        kind: "article",
        externalId: "manual-1",
        publishedAt: "2026-06-05T00:00:00.000Z",
      }),
    );
    expect(repeat).toMatchObject({ ok: true, created: false });
    expect(repeat.ref.published_at).toBe("2026-06-01T08:00:00.000Z");
    const eventsAfter = Number(test.db.raw.prepare(`SELECT COUNT(*) AS n FROM factory_events WHERE event_type = 'external_ref_recorded'`).get()?.["n"]);
    expect(eventsAfter).toBe(eventsBefore);

    // Same ref for another run conflicts and names run-a.
    const conflict = await run(
      Effect.result(
        recordRef.run(test.deps, {
          runId: "run-b",
          system: "cms",
          kind: "article",
          externalId: "manual-1",
          publishedAt: "2026-06-01T09:00:00.000Z",
        }),
      ),
    );
    expect(Result.isFailure(conflict)).toBe(true);
    if (Result.isFailure(conflict)) {
      expect(conflict.failure.code).toBe("conflict");
      expect(conflict.failure.message).toContain("run-a");
    }

    // Second ref on run-b in a different system and time.
    await run(
      recordRef.run(test.deps, {
        runId: "run-b",
        system: "mailer",
        kind: "campaign",
        externalId: "camp-1",
        publishedAt: "2026-06-03T12:00:00.000Z",
      }),
    );

    expect((await run(listRefs.run(test.deps, { runId: "run-a", limit: 10 }))).refs.map((r) => r.external_id)).toEqual(["manual-1"]);
    expect((await run(listRefs.run(test.deps, { factoryId: "pub", limit: 10 }))).refs.map((r) => r.external_id)).toEqual(["camp-1", "manual-1"]);
    expect((await run(listRefs.run(test.deps, { system: "mailer", limit: 10 }))).refs.map((r) => r.external_id)).toEqual(["camp-1"]);
    expect((await run(listRefs.run(test.deps, { publishedAfter: "2026-06-02T00:00:00.000Z", limit: 10 }))).refs.map((r) => r.external_id)).toEqual(["camp-1"]);
    expect((await run(listRefs.run(test.deps, { publishedBefore: "2026-06-02T00:00:00.000Z", limit: 10 }))).refs.map((r) => r.external_id)).toEqual(["manual-1"]);
  });

  // @spec INV-WF-067
  it("records metrics by ref, derives lagHours from publishedAt and observedAt unless given, and validates runId vs ref", async () => {
    const test = await setup();
    await run(test.push("run-m", "pub"));
    const a = await run(test.take("run-m"));
    await run(a.startStep("deliver"));
    await run(
      a.finishStep("deliver", ok("ok"), {
        refs: [{ system: "cms", kind: "article", externalId: "m-1", publishedAt: "2026-06-01T10:00:00.000Z" }],
      }),
    );
    await run(a.finish());

    // Derived lagHours: 24 hours after publishedAt (inside afterHours [20, 30] -> settles arm reward!).
    const derived = await run(
      recordRunMetric.run(test.deps, {
        ref: { system: "cms", kind: "article", externalId: "m-1" },
        metricKey: "views",
        value: 50,
        unit: "count",
        source: "api",
        observedAt: "2026-06-02T10:00:00.000Z",
      }),
    );
    expect(derived).toMatchObject({ ok: true, runId: "run-m", lagHours: 24 });

    // Explicit lagHours overrides derived lagHours.
    const explicit = await run(
      recordRunMetric.run(test.deps, {
        ref: { system: "cms", kind: "article", externalId: "m-1" },
        metricKey: "views",
        value: 80,
        unit: "count",
        source: "api",
        observedAt: "2026-06-05T10:00:00.000Z",
        lagHours: 25,
      }),
    );
    expect(explicit).toMatchObject({ ok: true, runId: "run-m", lagHours: 25 });

    const { metrics } = await run(listRunMetrics.run(test.deps, { runId: "run-m" }));
    expect(metrics.map((m) => m.lag_hours)).toEqual([24, 25]);
    // Reward settled to 0.8 (80 / fullMarkAt 100, inside afterHours [20, 30]).
    expect(Number(test.db.raw.prepare(`SELECT arm_reward FROM factory_runs WHERE id = 'run-m'`).get()?.["arm_reward"])).toBeCloseTo(0.8);

    // Neither or both runId and ref -> 400 bad_request.
    const neither = await run(
      Effect.result(recordRunMetric.run(test.deps, { metricKey: "views", value: 1, unit: "count", source: "manual" })),
    );
    expect(Result.isFailure(neither) && neither.failure.code).toBe("bad_request");
    const both = await run(
      Effect.result(
        recordRunMetric.run(test.deps, {
          runId: "run-m",
          ref: { system: "cms", kind: "article", externalId: "m-1" },
          metricKey: "views",
          value: 1,
          unit: "count",
          source: "manual",
        }),
      ),
    );
    expect(Result.isFailure(both) && both.failure.code).toBe("bad_request");
  });

  // @spec INV-WF-068
  it("supersedes refs when rewound past the publishing step and refuses to credit their metrics to new work", async () => {
    const test = await setup();
    await run(test.push("run-rw", "pub"));
    const a1 = await run(test.take("run-rw"));
    await run(a1.step("draft", "v1"));
    await run(a1.startStep("deliver"));
    await run(
      a1.finishStep("deliver", ok("v1-live"), {
        refs: [{ system: "cms", kind: "article", externalId: "old-post", publishedAt: "2026-06-01T10:00:00.000Z" }],
      }),
    );
    await run(a1.step("notify", "notified"));
    await run(a1.finish());

    // Rewind to `notify` (AFTER `deliver`) leaves `old-post` active!
    await run(resumeRun.run(test.deps, { runId: "run-rw", fromStage: "notify" }));
    expect((await run(findRef.run(test.deps, { system: "cms", kind: "article", externalId: "old-post" }))).ref.superseded_at).toBeNull();
    const a2 = await run(test.take("run-rw"));
    await run(a2.step("notify", "notified-2"));
    await run(a2.finish());

    // Now rewind to `draft` (PAST `deliver`): `old-post` stays in DB but is marked superseded!
    await run(resumeRun.run(test.deps, { runId: "run-rw", fromStage: "draft" }));
    const oldRef = await run(findRef.run(test.deps, { system: "cms", kind: "article", externalId: "old-post" }));
    expect(oldRef.ref.superseded_at).not.toBeNull();

    // New attempt publishes a new external item.
    const a3 = await run(test.take("run-rw"));
    await run(a3.step("draft", "v2"));
    await run(a3.startStep("deliver"));
    await run(
      a3.finishStep("deliver", ok("v2-live"), {
        refs: [{ system: "cms", kind: "article", externalId: "new-post", publishedAt: "2026-06-02T10:00:00.000Z" }],
      }),
    );
    await run(a3.finish());

    // Attempting to credit metrics from the superseded old ref is refused with conflict!
    const refused = await run(
      Effect.result(
        recordRunMetric.run(test.deps, {
          ref: { system: "cms", kind: "article", externalId: "old-post" },
          metricKey: "views",
          value: 99,
          unit: "count",
          source: "api",
          observedAt: "2026-06-03T10:00:00.000Z",
        }),
      ),
    );
    expect(Result.isFailure(refused)).toBe(true);
    if (Result.isFailure(refused)) {
      expect(refused.failure.code).toBe("conflict");
      expect(refused.failure.message).toMatch(/superseded/i);
    }

    // Metrics on the new active ref succeed.
    const accepted = await run(
      recordRunMetric.run(test.deps, {
        ref: { system: "cms", kind: "article", externalId: "new-post" },
        metricKey: "views",
        value: 60,
        unit: "count",
        source: "api",
        observedAt: "2026-06-03T10:00:00.000Z",
      }),
    );
    expect(accepted).toMatchObject({ ok: true, runId: "run-rw", lagHours: 24 });
    expect((await run(listRunMetrics.run(test.deps, { runId: "run-rw" }))).metrics).toHaveLength(1);
  });

  // @spec INV-WF-069
  it("refs outlive closed-run journal pruning and still accept late metrics", async () => {
    const test = await setup();
    await run(test.push("run-old", "pub"));
    const a = await run(test.take("run-old"));
    await run(a.startStep("deliver"));
    await run(
      a.finishStep("deliver", ok("live"), {
        refs: [{ system: "cms", kind: "article", externalId: "durable-1", publishedAt: "2026-06-01T10:00:00.000Z" }],
      }),
    );
    await run(a.finish());

    const pruned = await run(pruneClosedRunHistory(test.db.orm, { now: new Date(Date.now() + 100 * 86_400_000), retainDays: 30, batchSize: 50 }));
    expect(pruned.deleted.workflow_journal).toBeGreaterThan(0);

    // Ref is still intact after journal pruning.
    const found = await run(findRef.run(test.deps, { system: "cms", kind: "article", externalId: "durable-1" }));
    expect(found.ref.run_id).toBe("run-old");
    expect((await run(listRefs.run(test.deps, { runId: "run-old", limit: 10 }))).refs).toHaveLength(1);

    // Late metric recorded via ref still resolves the run and computes lagHours.
    const late = await run(
      recordRunMetric.run(test.deps, {
        ref: { system: "cms", kind: "article", externalId: "durable-1" },
        metricKey: "views",
        value: 75,
        unit: "count",
        source: "api",
        observedAt: "2026-06-02T14:00:00.000Z",
      }),
    );
    expect(late).toMatchObject({ ok: true, runId: "run-old", lagHours: 28 });
  });

  // @spec INV-WF-065, INV-WF-066
  it("rejects invalid publishedAt timestamps and does not commit refs on a failed step", async () => {
    const test = await setup();
    await run(test.push("run-fail", "pub"));

    const invalidDate = await run(
      Effect.result(
        recordRef.run(test.deps, {
          runId: "run-fail",
          system: "cms",
          kind: "article",
          externalId: "bad-date",
          publishedAt: "not-a-timestamp",
        }),
      ),
    );
    expect(Result.isFailure(invalidDate) && invalidDate.failure.code).toBe("bad_request");

    const attempt = await run(test.take("run-fail"));
    await run(attempt.startStep("deliver"));
    await run(
      attempt.finishStep("deliver", { ok: false, error: { signature: "boom", message: "failed after publish" } }, {
        refs: [{ system: "cms", kind: "article", externalId: "never-saved", publishedAt: "2026-06-01T10:00:00.000Z" }],
      }),
    );
    const missing = await run(Effect.result(findRef.run(test.deps, { system: "cms", kind: "article", externalId: "never-saved" })));
    expect(Result.isFailure(missing) && missing.failure.code).toBe("not_found");
  });
});
