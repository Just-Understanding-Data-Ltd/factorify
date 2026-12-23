/** What runs make in other systems, from a step or by hand, and what is measured of it later. */
import { pruneClosedRunHistory } from "@domains/factory-runs";
import type { ExternalRefKey, PublishedRef } from "@factorify/sdk/protocol";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { execute } from "../../platform/testing";
import { failed, later, ok, t, useWorkflowTest } from "../../workflows/run-workflow/testing";
import { listRunMetrics, recordRunMetric } from "../run-telemetry/use-cases";
import { findRef, listRefs, recordRef } from "./use-cases";

useWorkflowTest();

const HOUR_MS = 3_600_000;
const ARTICLE = { system: "cms", kind: "article", externalId: "art-1", url: "https://example.test/art-1", publishedAt: "2026-06-01T10:00:00.000Z" };
const ITEM = { system: "feed", kind: "item", externalId: "feed-1", publishedAt: "2026-06-01T10:05:00.000Z" };
const TAKEN = 'External ref cms/article/art-1 already belongs to run "r1"';

/** Take up a run, publish these in its second step of three, and end it. */
const deliver = Effect.fnUntraced(function* (runId: string, ...refs: ReadonlyArray<PublishedRef>) {
  const run = yield* t.take(runId);
  yield* run.step("write");
  yield* run.startStep("deliver");
  const reply = yield* run.finishStep("deliver", ok("live"), { refs });
  if (reply.next === "continue" && reply.outcome?.ok) yield* run.step("tell");
  yield* run.finish();
  return reply;
});
const published = (runId: string, ...refs: ReadonlyArray<PublishedRef>) => Effect.andThen(t.push(runId), deliver(runId, ...refs));
const find = (key: ExternalRefKey) => Effect.map(findRef.run(t.deps, key), ({ ref }) => ref);
const announced = (runId: string) => t.eventsOf(runId, "external_ref_recorded");

const measure = (of: { readonly runId?: string; readonly ref?: ExternalRefKey }, value: number, more: { readonly observedAt?: string; readonly lagHours?: number } = {}) =>
  recordRunMetric.run(t.deps, { ...of, metricKey: "views", value, unit: "count", source: "api", ...more });
/** The factory's runs earn by their views alone, as they were about a day after the run published. */
const earnByViews = Effect.sync(() => {
  const reward = { scoreWeight: 0, metrics: [{ metric: "views", weight: 1, fullMarkAt: 100, afterHours: { from: 20, to: 30 } }] };
  t.db.raw.prepare(`UPDATE factories SET reward_json = ? WHERE id = 'fac'`).run(JSON.stringify(reward));
});
const earned = () => t.db.raw.prepare(`SELECT arm_reward FROM factory_runs WHERE id = 'r1'`).get()?.["arm_reward"];
const lagsOf = (runId: string) => Effect.map(listRunMetrics.run(t.deps, { runId }), ({ metrics }) => metrics.map(({ lag_hours }) => lag_hours));

describe("what a step publishes", () => {
  // @spec INV-WF-066
  it("is kept with the step's outcome and told of, once", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("deliver");
    yield* run.finishStep("deliver", ok("live"), { refs: [ARTICLE, ITEM] });
    // The worker never got the answer, and asks again.
    yield* run.finishStep("deliver", ok("live"), { refs: [ARTICLE, ITEM] });

    const { id, ...kept } = yield* find(ARTICLE);
    expect(kept).toEqual({
      run_id: "r1",
      factory_id: "fac",
      step_name: "deliver",
      system: "cms",
      kind: "article",
      external_id: "art-1",
      url: "https://example.test/art-1",
      published_at: "2026-06-01T10:00:00.000Z",
      superseded_at: null,
      created_at: "2026-06-01T12:00:00.000Z",
    });
    expect(announced("r1")).toMatchObject([
      { stageId: "deliver", refId: id, system: "cms", kind: "article", externalId: "art-1", publishedAt: "2026-06-01T10:00:00.000Z" },
      { externalId: "feed-1" },
    ]);
  })));

  // @spec INV-WF-066
  it("fails the step for good when another run has some of it, and then none of it is kept", () => Effect.runPromise(Effect.gen(function* () {
    yield* published("r1", ARTICLE);
    const conflict = { ok: false, error: { signature: "external_ref_conflict", message: TAKEN } } as const;
    expect(yield* published("r2", ITEM, ARTICLE)).toEqual({ next: "continue", outcome: conflict });
    expect(yield* t.code(find(ITEM))).toBe("not_found");
    expect((yield* find(ARTICLE)).run_id).toBe("r1");
    expect(yield* t.journal("r2")).toEqual(["write:completed", "deliver:failed"]);
    expect(t.eventsOf("r2", "run_stage_completed")).toMatchObject([{ ok: true }, { ok: false, errorSignature: "external_ref_conflict" }]);
    expect(announced("r2")).toEqual([]);
  })));

  // @spec INV-WF-066
  it("is saved with the step's outcome or neither is, so that a worker which asks again saves both", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("deliver");
    t.db.raw.exec(`CREATE TRIGGER no_refs BEFORE INSERT ON run_external_refs BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(yield* t.code(run.finishStep("deliver", ok("live"), { refs: [ARTICLE] }))).toBe("db_error");
    expect(yield* t.journal("r1")).toEqual(["deliver:running"]);
    t.db.raw.exec(`DROP TRIGGER no_refs`);
    yield* run.finishStep("deliver", ok("live"), { refs: [ARTICLE] });
    expect((yield* find(ARTICLE)).run_id).toBe("r1");
  })));

  // @spec INV-WF-066
  it("is not kept of a step that failed", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    const run = yield* t.take("r1");
    yield* run.startStep("deliver");
    yield* run.finishStep("deliver", failed("boom"), { refs: [ARTICLE] });
    expect(yield* t.code(find(ARTICLE))).toBe("not_found");
  })));
});

describe("refs.record", () => {
  // @spec INV-WF-065
  it("records what somebody posted by hand, once, and refuses what is another run's", () => Effect.runPromise(Effect.gen(function* () {
    yield* t.push("r1");
    yield* t.push("r2");
    const record = (runId: string, more: object = {}) => execute(t.deps, "refs.record", { runId, ...ARTICLE, ...more });
    const { output, httpStatus } = yield* record("r1", { externalId: " art-1 ", url: "" });
    expect(output).toMatchObject({ ok: true, created: true, ref: { run_id: "r1", step_name: null, external_id: "art-1", url: null } });
    expect(httpStatus).toBe(201);

    const again = yield* record("r1", { publishedAt: "2026-06-05T00:00:00Z" });
    expect(again.httpStatus).toBe(200);
    expect(again.output).toMatchObject({ created: false, ref: { published_at: "2026-06-01T10:00:00.000Z" } });
    expect(announced("r1")).toHaveLength(1);

    expect(yield* Effect.flip(record("r2"))).toMatchObject({ code: "conflict", message: TAKEN });
    expect(yield* t.code(record("missing"))).toBe("not_found");
    for (const wrong of [{ publishedAt: "yesterday" }, { system: " " }]) expect(yield* t.code(record("r1", wrong))).toBe("bad_request");
  })));

  // @spec INV-WF-065
  it("tells apart what has one id under another kind or in another system", () => Effect.runPromise(Effect.gen(function* () {
    const alike = [ARTICLE, { ...ARTICLE, kind: "comment" }, { ...ARTICLE, system: "shop" }];
    for (const [at, ref] of alike.entries()) yield* published(`r${at}`, ref);
    expect((yield* Effect.forEach(alike, find)).map(({ run_id }) => run_id)).toEqual(["r0", "r1", "r2"]);
  })));

  // @spec INV-WF-068
  it("sets aside what a person posted with the step that is said to have made it, which the run must have", () => Effect.runPromise(Effect.gen(function* () {
    yield* published("r1");
    const record = (stepName: string) => execute(t.deps, "refs.record", { runId: "r1", ...ARTICLE, stepName });
    for (const unknown of ["Deliver", "deliver ", "delivery"]) {
      expect(yield* Effect.flip(record(unknown))).toMatchObject({ code: "bad_request", message: `Run "r1" has no step called "${unknown}"` });
    }
    yield* record("deliver");
    yield* t.resume("r1", "tell");
    expect(yield* find(ARTICLE)).toMatchObject({ step_name: "deliver", superseded_at: null });
    yield* t.resume("r1", "deliver");
    expect((yield* find(ARTICLE)).superseded_at).not.toBeNull();
  })));
});

describe("refs.list", () => {
  it("shows what was published last first, a page at a time, and reads a time however it is written", () => Effect.runPromise(Effect.gen(function* () {
    yield* published("r1", ARTICLE, ITEM);
    yield* published("r2", { ...ITEM, externalId: "feed-2", publishedAt: "2026-06-01T14:00:00+02:00" });
    const page = (cursor?: string) => listRefs.run(t.deps, { cursor, limit: 2 });
    const first = yield* page();
    expect(first.refs.map(({ external_id }) => external_id)).toEqual(["feed-2", "feed-1"]);
    const second = yield* page(first.nextCursor ?? "");
    expect([first.hasMore, second.refs.map(({ external_id }) => external_id), second.hasMore, second.nextCursor]).toEqual([true, ["art-1"], false, null]);

    const { output } = yield* execute(t.deps, "refs.list", { system: "feed", publishedBefore: "2026-06-01T13:59:00+02:00" });
    expect(output).toMatchObject({ refs: [{ external_id: "feed-1" }], hasMore: false });
    expect(yield* t.code(execute(t.deps, "refs.list", { publishedAfter: "soon" }))).toBe("bad_request");
  })));
});

describe("a metric of what a run published", () => {
  // @spec INV-WF-067
  it("is one of the run, measured from when it was published unless it says otherwise", () => Effect.runPromise(Effect.gen(function* () {
    yield* earnByViews;
    yield* published("r1", ARTICLE);
    later(96 * HOUR_MS);
    const { id, ...answer } = yield* measure({ ref: ARTICLE }, 50, { observedAt: "2026-06-02T10:00:00.000Z" });
    expect(answer).toEqual({ ok: true, runId: "r1", lagHours: 24 });
    expect(earned()).toBeCloseTo(0.5);
    expect(t.eventsOf("r1", "metric_recorded")).toMatchObject([{ metricId: id, refSystem: "cms", refKind: "article", refExternalId: "art-1" }]);
    expect(yield* measure({ ref: ARTICLE }, 80, { observedAt: "2026-06-05T10:00:00.000Z", lagHours: 25 })).toMatchObject({ lagHours: 25 });
    expect(earned()).toBeCloseTo(0.8);
    // Now, when it does not say when.
    expect(yield* measure({ ref: ARTICLE }, 1)).toMatchObject({ lagHours: 98 });
    later(1);
    expect((yield* measure({ runId: "r1" }, 1)).lagHours).toBeUndefined();
    expect(yield* lagsOf("r1")).toEqual([24, 25, 98, null]);
  })));

  // @spec INV-WF-067
  it("names the run either way, but not both and not neither", () => Effect.runPromise(Effect.gen(function* () {
    yield* published("r1", ARTICLE);
    expect(yield* t.code(measure({}, 1))).toBe("bad_request");
    expect(yield* t.code(measure({ runId: "r1", ref: ARTICLE }, 1))).toBe("bad_request");
    expect(yield* t.code(measure({ ref: ITEM }, 1))).toBe("not_found");
    expect(yield* lagsOf("r1")).toEqual([]);
  })));

  // @spec INV-WF-067
  it("is refused when it was measured before that was published, or has yet to be, give or take what clocks differ", () => Effect.runPromise(Effect.gen(function* () {
    yield* published("r1", ARTICLE);
    const refusalOf = (of: Parameters<typeof measure>[0], observedAt: string) => Effect.map(Effect.flip(measure(of, 1, { observedAt })), ({ code, message }) => `${code}: ${message}`);
    expect(yield* refusalOf({ ref: ARTICLE }, "2026-06-01T09:54:00.000Z")).toBe(
      "bad_request: It was measured at 2026-06-01T09:54:00.000Z, before cms/article/art-1 was published at 2026-06-01T10:00:00.000Z",
    );
    expect(yield* refusalOf({ runId: "r1" }, "2062-06-01T10:00:00.000Z")).toBe("bad_request: Nothing can have been measured at 2062-06-01T10:00:00.000Z yet: it is 2026-06-01T12:00:00.000Z");
    expect(yield* lagsOf("r1")).toEqual([]);
    yield* measure({ ref: ARTICLE }, 1, { observedAt: "2026-06-01T09:57:00.000Z" });
    yield* measure({ ref: ARTICLE }, 1, { observedAt: "2026-06-01T12:03:00.000Z" });
    expect(yield* lagsOf("r1")).toEqual([-0.05, 2.05]);
  })));

  // @spec INV-WF-068
  it("does not count for the work that replaced what it is about, until that work publishes the same again", () => Effect.runPromise(Effect.gen(function* () {
    yield* published("r1", ARTICLE);
    yield* recordRef.run(t.deps, { runId: "r1", ...ITEM });
    // Sent back to a step after it, the run has still published it.
    yield* t.resume("r1", "tell");
    expect((yield* find(ARTICLE)).superseded_at).toBeNull();
    const told = yield* t.take("r1");
    yield* told.step("tell");
    yield* told.finish();

    yield* t.resume("r1", "deliver");
    expect((yield* find(ARTICLE)).superseded_at).toBe("2026-06-01T12:00:00.000Z");
    expect(yield* Effect.flip(measure({ ref: ARTICLE }, 99))).toMatchObject({
      code: "conflict",
      message: 'Run "r1" was sent back after it had published cms/article/art-1, so a metric of that does not count for what the run made since',
    });
    // The hand that recorded it had posted the work that is now replaced.
    expect(yield* t.code(measure({ ref: ITEM }, 99))).toBe("conflict");

    later(HOUR_MS);
    yield* deliver("r1", { ...ARTICLE, publishedAt: "2026-06-01T13:00:00.000Z" });
    expect(yield* find(ARTICLE)).toMatchObject({ superseded_at: null, published_at: "2026-06-01T13:00:00.000Z" });
    expect(announced("r1")).toHaveLength(3);
    later(24 * HOUR_MS);
    expect(yield* measure({ ref: ARTICLE }, 60)).toMatchObject({ runId: "r1", lagHours: 24 });
  })));

  // @spec INV-WF-045
  it("goes on counting while all that the run published stands, though a later step is done again", () => Effect.runPromise(Effect.gen(function* () {
    yield* earnByViews;
    yield* published("r1", ARTICLE);
    later(22 * HOUR_MS);
    yield* measure({ ref: ARTICLE }, 5);
    expect(earned()).toBeCloseTo(0.05);

    /** Send the run back to this step, and do it and those after it again. */
    const again = Effect.fnUntraced(function* (...steps: ReadonlyArray<string>) {
      later(HOUR_MS);
      yield* t.resume("r1", steps[0]);
      const run = yield* t.take("r1");
      for (const step of steps) yield* run.step(step);
      yield* run.finish();
      return earned();
    });
    expect(yield* again("tell")).toBeCloseTo(0.05);
    // Something that nobody knows the step of was perhaps made by what is done again now.
    yield* recordRef.run(t.deps, { runId: "r1", ...ITEM });
    expect(yield* again("tell")).toBe(1);
    yield* measure({ ref: ARTICLE }, 6);
    expect(earned()).toBeCloseTo(0.06);
    expect(yield* again("deliver", "tell")).toBe(1);
  })));

  // @spec INV-WF-069
  it("still finds its run when the run's history was deleted", () => Effect.runPromise(Effect.gen(function* () {
    yield* published("r1", ARTICLE);
    later(100 * 24 * HOUR_MS);
    const { deleted } = yield* pruneClosedRunHistory(t.db.orm, { now: new Date(), retainDays: 30, batchSize: 50 });
    expect(deleted.workflow_journal).toBeGreaterThan(0);
    expect((yield* listRefs.run(t.deps, { runId: "r1", limit: 10 })).refs).toHaveLength(1);
    expect(yield* measure({ ref: ARTICLE }, 75, { observedAt: "2026-06-02T14:00:00.000Z" })).toMatchObject({ runId: "r1", lagHours: 28 });
  })));
});
