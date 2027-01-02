import { describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { factoryEvents, runActivities, runSpans } from "@domains/factory-runs/schema";
import { createFactoryEventsFactory, createRunActivitiesFactory, createRunSpansFactory, insertRuns } from "@domains/factory-runs/testing";
import { execute, openUseCaseTestDeps } from "../../platform/testing";
import { getDiagnostics, getThroughput } from "./use-cases";

const LONDON = { timeZone: "Europe/London" };
const today = { to: "2026-12-23", ...LONDON };
const MINUTE = 60_000;

const at = (clock: string, day = "23"): string => `2026-12-${day}T${clock}:00.000Z`;

/** A line of the log as the control plane writes one of a run or of a step. */
const line = (
  run_id: string,
  factory_id: string,
  event_type: string,
  occurred_at: string,
  opts: { readonly payload?: object; readonly stage_id?: string | null } = {},
) =>
  createFactoryEventsFactory({
    event_type,
    occurred_at,
    source: "control-plane",
    run_id,
    factory_id,
    stage_id: opts.stage_id ?? null,
    payload_json: JSON.stringify(opts.payload ?? {}),
  });

/**
 * A control plane at twenty to two in the afternoon of 23 December, with two factories that nobody has heard of. A kite
 * began before ten and passed after eleven, with a step on the GPU that was tried twice, and a lantern failed at its
 * second attempt. The day before, a kite passed quickly.
 */
const open = Effect.gen(function* () {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(at("13:40")) });
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
  const { db, deps } = yield* openUseCaseTestDeps();
  insertRuns(db.orm, { id: "kite", factory_id: "kites", status: "passed" }, { id: "kite-before", factory_id: "kites", status: "passed" }, { id: "lantern", factory_id: "lanterns", status: "failed" }, { id: "waits", factory_id: "lanterns", status: "queued", updated_at: at("13:00") });
  db.orm
    .insert(factoryEvents)
    .values([
      line("kite", "kites", "run_created", at("09:40")),
      line("kite", "kites", "run_claimed", at("09:50"), { payload: { toStatus: "running" } }),
      line("kite", "kites", "run_stage_started", at("09:50"), { payload: { kind: "step", attempt: 1, resources: JSON.stringify(["gpu"]) }, stage_id: "film" }),
      line("kite", "kites", "run_stage_completed", at("10:20"), { payload: { attempt: 1, ok: false, durationMs: 30 * MINUTE, costMillicents: 400, errorSignature: "out_of_memory" }, stage_id: "film" }),
      line("kite", "kites", "run_stage_completed", at("11:05"), { payload: { attempt: 1, ok: true, durationMs: 40 * MINUTE, costMillicents: 600 }, stage_id: "film" }),
      line("kite", "kites", "run_passed", at("11:10"), { payload: { toStatus: "passed" } }),
      line("lantern", "lanterns", "run_created", at("09:00")),
      line("lantern", "lanterns", "run_claimed", at("09:05"), { payload: { toStatus: "running" } }),
      line("lantern", "lanterns", "run_failed", at("09:35"), { payload: { toStatus: "failed", errorSignature: "no_oil" }, stage_id: "light" }),
      line("kite-before", "kites", "run_created", at("09:00", "22")),
      line("kite-before", "kites", "run_claimed", at("09:05", "22"), { payload: { toStatus: "running" } }),
      line("kite-before", "kites", "run_stage_started", at("09:05", "22"), { payload: { kind: "step", attempt: 1, resources: JSON.stringify(["gpu"]) }, stage_id: "film" }),
      line("kite-before", "kites", "run_stage_completed", at("09:15", "22"), { payload: { attempt: 1, ok: true, durationMs: 10 * MINUTE, costMillicents: 250 }, stage_id: "film" }),
      line("kite-before", "kites", "run_passed", at("09:20", "22"), { payload: { toStatus: "passed" } }),
    ])
    .run();
  const span = (id: string, run_id: string, stage_kind: string, timing: { readonly ended_at: string; readonly duration_ms: number }, more: Partial<typeof runSpans.$inferInsert> = {}) =>
    createRunSpansFactory({
      id,
      span_id: id,
      run_id,
      stage_id: "film",
      stage_kind,
      status: "ok",
      started_at: new Date(Date.parse(timing.ended_at) - timing.duration_ms).toISOString(),
      ended_at: timing.ended_at,
      duration_ms: timing.duration_ms,
      ...more,
    });
  db.orm
    .insert(runSpans)
    .values([
      span("s1", "kite", "render", { ended_at: at("10:19"), duration_ms: 20 * MINUTE }, { parent_span_id: "step-1", status: "error", metadata_json: JSON.stringify({ program: "renderer", errorSignature: "out_of_memory", waitedMs: 2 * MINUTE }) }),
      span("s2", "kite", "render", { ended_at: at("11:04"), duration_ms: 30 * MINUTE }, { parent_span_id: "step-2", metadata_json: JSON.stringify({ program: "renderer", attempt: 2, waitedMs: 4 * MINUTE }) }),
      span("s3", "kite", "likeness-check", { ended_at: at("11:05"), duration_ms: 5 }, { parent_span_id: "step-2", metadata_json: JSON.stringify({ cached: 1 }) }),
      span("s4", "kite-before", "render", { ended_at: at("09:14", "22"), duration_ms: 8 * MINUTE }, { parent_span_id: "step-0", metadata_json: JSON.stringify({ program: "renderer" }) }),
    ])
    .run();
  const attempt = (id: string, attemptNo: number, status: string, spanWindow: readonly [string, string], failure?: object) => {
    const [started, ended] = spanWindow;
    return createRunActivitiesFactory({ id, run_id: "lantern", stage_id: "light", activity_name: "attempt", activity_kind: "attempt", attempt: attemptNo, status, scheduled_at: started, started_at: started, completed_at: ended, duration_ms: Date.parse(ended) - Date.parse(started), failure_json: failure === undefined ? null : JSON.stringify(failure) });
  };
  db.orm.insert(runActivities).values([attempt("a1", 1, "failed", [at("09:05"), at("09:15")], { errorSignature: "no_oil" }), attempt("a2", 2, "failed", [at("09:20"), at("09:35")], { errorSignature: "no_oil" })]).run();
  type Asked = Partial<typeof getDiagnostics.input.Type>;
  return {
    diagnostics: (input: Asked = {}) => getDiagnostics.run(deps, { ...today, ...input }),
    throughput: (input: Asked = {}) => getThroughput.run(deps, { ...today, ...input }),
    refused: (input: object) => execute(deps, "analytics.diagnostics", { ...today, ...input }).pipe(Effect.flip, Effect.map(({ code, message }) => `${code}: ${message}`)),
  };
});

describe("where the work of each factory goes and where it fails", () => {
  it.live("tells the runs as analytics.throughput does, hour by hour, so that no run is counted in another way", () => Effect.scoped(Effect.gen(function* () {
    const { diagnostics, throughput } = yield* open;
    const asked = { compareFrom: "2026-12-22", compareTo: "2026-12-22" };
    const [told, flow] = [yield* diagnostics(asked), yield* throughput(asked)];
    expect(told).toMatchObject(flow);
    expect(told).toMatchObject({
      by: "hour",
      all: { now: { queued: 1 }, range: { started: 2, finished: 1, passed: 1, failed: 1, steps: { length: 24 } } },
      factories: [
        // It began before ten and passed after eleven: it counts where each happened, and is measured whole.
        { factoryId: "kites", range: { started: 1, passed: 1, took: { medianMs: 90 * MINUTE }, waited: { medianMs: 10 * MINUTE }, workflowSteps: [{ step: "film", ended: 2, failed: 1, totalMs: 70 * MINUTE }] } },
        { factoryId: "lanterns", now: { queued: 1 }, range: { failed: 1, took: null, failures: [{ step: "light", cause: "no_oil", count: 1 }] } },
      ],
    });
    expect(told).toHaveProperty("factories.0.range.steps.9", expect.objectContaining({ started: 1, passed: 0 }));
    // An hour in which nothing happened is there, with nothing counted and nothing measured.
    expect(told).toHaveProperty("factories.0.range.steps.10", { start: at("10:00"), started: 0, finished: 0, finishedPerHour: 0, passed: 0, failed: 0, calledOff: 0, took: null, waited: null });
    expect(told).toHaveProperty("factories.0.range.steps.11", expect.objectContaining({ started: 0, passed: 1 }));
  })));

  it.live("adds the time on the GPU, what a passed run cost and each component by its kind, for every factory and for all", () => Effect.scoped(Effect.gen(function* () {
    const { diagnostics } = yield* open;
    const { all, factories: [kites, lanterns] } = yield* diagnostics();
    expect(kites?.range).toMatchObject({ gpuMs: 70 * MINUTE, spentMillicents: 1000, costPerPassedMillicents: 1000 });
    expect(kites?.range.components).toEqual([
      {
        kind: "render",
        source: "span",
        within: "step",
        program: "renderer",
        model: null,
        ended: 2,
        endedPerHour: 2 / (13 + 40 / 60),
        cacheHits: 0,
        failed: 1,
        retries: 1,
        took: { count: 2, medianMs: 25 * MINUTE, p90Ms: 30 * MINUTE },
        waited: { count: 2, medianMs: 3 * MINUTE, p90Ms: 4 * MINUTE },
        totalMs: 50 * MINUTE,
        failures: [{ cause: "out_of_memory", count: 1 }],
      },
      // Kept work answered it, so it is in no number but that one.
      { kind: "likeness-check", source: "span", within: "step", program: null, model: null, ended: 0, endedPerHour: 0, cacheHits: 1, failed: 0, retries: 0, took: null, waited: null, totalMs: null, failures: [] },
    ]);
    // No step of it said what it takes of its worker, and none of its runs passed: neither is told as 0.
    expect(lanterns?.range).toMatchObject({ gpuMs: null, spentMillicents: 0, costPerPassedMillicents: null });
    expect(lanterns?.range.components).toMatchObject([{ kind: "attempt", source: "activity", within: "run", ended: 2, failed: 2, retries: 1, waited: null, failures: [{ cause: "no_oil", count: 2 }] }]);
    expect(all.range).toMatchObject({ gpuMs: 70 * MINUTE, spentMillicents: 1000, costPerPassedMillicents: 1000, components: [{ kind: "render" }, { kind: "attempt" }, { kind: "likeness-check" }] });
    expect(all.compared).toBeNull();
  })));

  it.live("holds a day against as much of the day before, and tells a factory without work in either as one with none", () => Effect.scoped(Effect.gen(function* () {
    const { diagnostics } = yield* open;
    const { all, factories: [kites, lanterns] } = yield* diagnostics({ compareFrom: "2026-12-22", compareTo: "2026-12-22" });
    expect(kites?.compared).toMatchObject({ passed: 1, gpuMs: 10 * MINUTE, spentMillicents: 250, costPerPassedMillicents: 250, components: [{ kind: "render", ended: 1, failed: 0, took: { medianMs: 8 * MINUTE } }] });
    expect(lanterns?.compared).toMatchObject({ passed: 0, gpuMs: null, spentMillicents: 0, costPerPassedMillicents: null, components: [] });
    expect(all.compared).toMatchObject({ gpuMs: 10 * MINUTE, costPerPassedMillicents: 250 });
    expect(yield* diagnostics({ factoryId: "lanterns" })).toMatchObject({ all: { range: { components: [{ kind: "attempt" }] } }, factories: [{ factoryId: "lanterns" }] });
  })));

  it.live("refuses what analytics.throughput refuses", () => Effect.scoped(Effect.gen(function* () {
    const { refused: refusal } = yield* open;
    expect(yield* refusal({ timeZone: "Europe/Atlantis" })).toBe('bad_request: No time zone is called "Europe/Atlantis". Give one such as Europe/London.');
    expect(yield* refusal({ from: "2026-12-01", by: "hour" })).toBe("bad_request: By the hour, ask for at most 7 days.");
  })));
});
