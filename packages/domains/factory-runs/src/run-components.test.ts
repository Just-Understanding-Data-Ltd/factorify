import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { SUPERVISOR_FACTORY_ID } from "./built-in";
import { appendFactoryEvent } from "./factory-event-log";
import { makeFactoryEventEnvelope } from "./instrumentation";
import { makeRunComponents } from "./run-components";
import { runActivities, runSpans } from "./schema";
import { createRunActivitiesFactory, createRunSpansFactory, insertRuns, openDurableWorkflowDb } from "./testing";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A time of 23 December 2026, such as 09:05. */
const at = (clock: string): string => `2026-12-23T${clock}:00.000Z`;
const ms = (clock: string): number => Date.parse(at(clock));

/** A control plane with a run each of two factories that nobody has heard of, and one of Factorify's own. */
const open = () => {
  const opened = openDurableWorkflowDb();
  insertRuns(opened.db, { id: "kite-1", factory_id: "kites", workspace_id: "north" }, { id: "kite-2", factory_id: "kites" }, { id: "lantern-1", factory_id: "lanterns" }, { id: "own", factory_id: SUPERVISOR_FACTORY_ID });
  return { ...opened, components: makeRunComponents(opened.db) };
};

let spans = 0;
/** A span that ended at a time, of a step or, with `under`, of a part of one. */
const span = (
  db: ControlPlaneSqlite,
  runId: string,
  kind: string,
  ended: string,
  { tookMs = MINUTE, status = "ok", under, said = {} }: { readonly tookMs?: number; readonly status?: string; readonly under?: string; readonly said?: Readonly<Record<string, string | number>> } = {},
): void => {
  spans += 1;
  db.insert(runSpans)
    .values(createRunSpansFactory({ id: `spn_${spans}`, span_id: `s${spans}`, parent_span_id: under ?? null, run_id: runId, stage_id: "draw", stage_kind: kind, status, started_at: new Date(ms(ended) - tookMs).toISOString(), ended_at: at(ended), duration_ms: tookMs, metadata_json: JSON.stringify(said) }))
    .run();
};

let activities = 0;
const activity = (db: ControlPlaneSqlite, runId: string, row: Partial<typeof runActivities.$inferInsert>): void => {
  activities += 1;
  db.insert(runActivities).values(createRunActivitiesFactory({ id: `act_${activities}`, run_id: runId, stage_id: "draw", activity_name: "attempt", activity_kind: "attempt", ...row })).run();
};

/** A try of a step, as the control plane writes down its beginning and its end. */
const tryStep = (
  db: ControlPlaneSqlite,
  runId: string,
  factoryId: string,
  step: string,
  opts: { readonly ended: string; readonly resources?: ReadonlyArray<string>; readonly durationMs?: number; readonly costMillicents?: number; readonly stopped?: boolean },
): void => {
  const { ended, resources, durationMs, costMillicents = 0, stopped = false } = opts;
  const event = { actor: "worker:w1", runId, factoryId, stageId: step };
  appendFactoryEvent(db, makeFactoryEventEnvelope({ ...event, eventType: "run_stage_started", occurredAt: at("08:00"), payload: { kind: "step", attempt: 1, ...(resources ? { resources: JSON.stringify(resources) } : {}) } }));
  appendFactoryEvent(db, makeFactoryEventEnvelope({ ...event, eventType: stopped ? "run_stage_stopped" : "run_stage_completed", occurredAt: at(ended), payload: { attempt: 1, ok: true, ...(durationMs === undefined ? {} : { durationMs }), costMillicents } }));
};

const morning = { from: ms("09:00"), until: ms("13:00"), now: ms("13:00") };

describe("how the components of the work did", () => {
  it.effect("finds each kind by what its record calls it, for every factory and for all, and leaves out Factorify's own", () => Effect.gen(function* () {
    const { db, components } = open();
    span(db, "kite-1", "step", "09:30", { tookMs: 10 * MINUTE, said: { providerId: "painter" } });
    span(db, "kite-1", "contact-sheet", "09:25", { under: "s1", tookMs: 2 * MINUTE, said: { program: "sheets" } });
    span(db, "lantern-1", "glow-check", "10:10", { under: "s9", tookMs: MINUTE, said: { model: "small" } });
    span(db, "own", "step", "10:00");
    // Before the time and after it.
    span(db, "kite-1", "contact-sheet", "08:59", { under: "s1" });
    span(db, "kite-1", "contact-sheet", "13:00", { under: "s1" });

    const { all, factories } = yield* components.between(morning);
    expect(factories.map(({ factoryId }) => factoryId)).toEqual(["kites", "lanterns"]);
    expect(factories[0]?.components).toEqual([
      { kind: "step", source: "span", within: "run", program: "painter", model: null, ended: 1, endedPerHour: 0.25, cacheHits: 0, failed: 0, retries: 0, took: { count: 1, medianMs: 10 * MINUTE, p90Ms: 10 * MINUTE }, waited: null, totalMs: 10 * MINUTE, failures: [] },
      { kind: "contact-sheet", source: "span", within: "step", program: "sheets", model: null, ended: 1, endedPerHour: 0.25, cacheHits: 0, failed: 0, retries: 0, took: { count: 1, medianMs: 2 * MINUTE, p90Ms: 2 * MINUTE }, waited: null, totalMs: 2 * MINUTE, failures: [] },
    ]);
    expect(factories[1]?.components).toMatchObject([{ kind: "glow-check", within: "step", program: null, model: "small", ended: 1 }]);
    expect(all.components.map(({ kind }) => kind)).toEqual(["step", "contact-sheet", "glow-check"]);
  }));

  it.effect("counts what kept work answered apart, and a later try and a failure with its cause among those that ended", () => Effect.gen(function* () {
    const { db, components } = open();
    span(db, "kite-1", "render", "09:10", { under: "s1", tookMs: 4 * MINUTE, said: { waitedMs: 30_000 } });
    span(db, "kite-1", "render", "09:20", { under: "s1", tookMs: 3, said: { cached: 1 } });
    span(db, "kite-1", "render", "09:40", { under: "s1", tookMs: MINUTE, status: "error", said: { errorSignature: "renderer_crashed" } });
    span(db, "kite-1", "render", "09:50", { under: "s1", tookMs: 6 * MINUTE, said: { attempt: 2, waitedMs: 90_000 } });
    span(db, "kite-2", "render", "11:00", { under: "s2", tookMs: MINUTE, status: "error" });

    const { factories: [kites] } = yield* components.between(morning);
    expect(kites?.components).toEqual([
      {
        kind: "render",
        source: "span",
        within: "step",
        program: null,
        model: null,
        ended: 4,
        endedPerHour: 1,
        cacheHits: 1,
        failed: 2,
        retries: 1,
        took: { count: 4, medianMs: 2.5 * MINUTE, p90Ms: 6 * MINUTE },
        waited: { count: 2, medianMs: MINUTE, p90Ms: 90_000 },
        totalMs: 12 * MINUTE,
        failures: [{ cause: null, count: 1 }, { cause: "renderer_crashed", count: 1 }],
      },
    ]);
  }));

  it.effect("reads the activities of a run where they ended, with how long each waited, and a later attempt as a retry", () => Effect.gen(function* () {
    const { db, components } = open();
    // Scheduled before the hour, begun in the next one, and over in the one after.
    activity(db, "kite-1", { activity_kind: "child_workflow", activity_name: "subworkflow:strings", status: "completed", scheduled_at: at("08:50"), started_at: at("09:20"), completed_at: at("10:05"), duration_ms: 45 * MINUTE });
    activity(db, "kite-1", { status: "failed", attempt: 1, scheduled_at: at("09:00"), started_at: at("09:00"), completed_at: at("09:10"), duration_ms: 10 * MINUTE, failure_json: JSON.stringify({ errorSignature: "no_wind" }) });
    activity(db, "kite-1", { status: "completed", attempt: 2, scheduled_at: at("09:15"), started_at: at("09:15"), completed_at: at("09:35"), duration_ms: 20 * MINUTE });
    activity(db, "kite-1", { status: "timed_out", attempt: 3, scheduled_at: at("09:40"), started_at: at("09:40"), completed_at: at("09:45"), duration_ms: null });
    // Still under way, and called off: neither says how the work did.
    activity(db, "kite-1", { status: "running", scheduled_at: at("12:00"), started_at: at("12:00") });
    activity(db, "kite-1", { status: "cancelled", attempt: 4, scheduled_at: at("12:10"), started_at: at("12:10"), completed_at: at("12:20"), duration_ms: 10 * MINUTE });

    const { factories: [kites] } = yield* components.between(morning);
    expect(kites?.components).toEqual([
      { kind: "child_workflow", source: "activity", within: "run", program: null, model: null, ended: 1, endedPerHour: 0.25, cacheHits: 0, failed: 0, retries: 0, took: { count: 1, medianMs: 45 * MINUTE, p90Ms: 45 * MINUTE }, waited: { count: 1, medianMs: 30 * MINUTE, p90Ms: 30 * MINUTE }, totalMs: 45 * MINUTE, failures: [] },
      // An attempt begins the instant that it is written down, which says nothing of a wait.
      { kind: "attempt", source: "activity", within: "run", program: null, model: null, ended: 4, endedPerHour: 1, cacheHits: 0, failed: 2, retries: 3, took: { count: 3, medianMs: 10 * MINUTE, p90Ms: 20 * MINUTE }, waited: null, totalMs: 40 * MINUTE, failures: [{ cause: null, count: 1 }, { cause: "no_wind", count: 1 }] },
    ]);
    // In the hour in which nothing ended there is nothing, and no rate for a time that has yet to begin.
    expect((yield* components.between({ from: ms("11:00"), until: ms("12:00"), now: ms("13:00") })).factories).toEqual([]);
    expect((yield* components.between({ from: ms("09:00"), until: ms("10:00"), now: ms("09:00") })).all.components[0]).toMatchObject({ kind: "attempt", ended: 3, endedPerHour: null });
    // Until half past nine, half an hour of the time has gone by.
    expect((yield* components.between({ from: ms("09:00"), until: ms("09:30"), now: ms("09:30") })).all.components).toMatchObject([{ kind: "attempt", ended: 1, endedPerHour: 2 }]);
  }));

  it.effect("tells one factory or one workspace alone when asked", () => Effect.gen(function* () {
    const { db, components } = open();
    span(db, "kite-1", "render", "09:10", { under: "s1" });
    span(db, "kite-2", "render", "09:20", { under: "s2" });
    span(db, "lantern-1", "render", "09:30", { under: "s3" });
    const ended = (asked: object) => Effect.map(components.between({ ...morning, ...asked }), ({ all, factories }) => [all.components[0]?.ended, factories.map(({ factoryId }) => factoryId)]);
    expect(yield* ended({})).toEqual([3, ["kites", "lanterns"]]);
    expect(yield* ended({ factoryId: "lanterns" })).toEqual([1, ["lanterns"]]);
    expect(yield* ended({ workspaceId: "north" })).toEqual([1, ["kites"]]);
  }));

  it.effect("adds up the time of the tries that had the GPU and what the steps cost, and knows no GPU time where no step said what it takes", () => Effect.gen(function* () {
    const { db, components } = open();
    tryStep(db, "kite-1", "kites", "film", { ended: "09:30", resources: ["gpu"], durationMs: 20 * MINUTE, costMillicents: 700 });
    tryStep(db, "kite-1", "kites", "write", { ended: "09:40", resources: ["provider"], durationMs: 5 * MINUTE, costMillicents: 300 });
    tryStep(db, "kite-2", "kites", "film", { ended: "10:10", resources: ["general", "gpu"], durationMs: 10 * MINUTE, stopped: true, costMillicents: 50 });
    // Nobody measured it, so it adds nothing.
    tryStep(db, "kite-2", "kites", "film-again", { ended: "10:20", resources: ["gpu"] });
    // An older worker says nothing of what a step takes.
    tryStep(db, "lantern-1", "lanterns", "light", { ended: "09:50", durationMs: 8 * MINUTE, costMillicents: 20 });
    // After the time.
    tryStep(db, "kite-1", "kites", "film-late", { ended: "13:30", resources: ["gpu"], durationMs: HOUR, costMillicents: 9000 });

    const { all, factories } = yield* components.between(morning);
    expect(factories.map(({ factoryId, gpuMs, spentMillicents }) => ({ factoryId, gpuMs, spentMillicents }))).toEqual([
      { factoryId: "kites", gpuMs: 30 * MINUTE, spentMillicents: 1050 },
      { factoryId: "lanterns", gpuMs: null, spentMillicents: 20 },
    ]);
    expect(all).toMatchObject({ gpuMs: 30 * MINUTE, spentMillicents: 1070 });
    // A step that takes no GPU is known to have taken none.
    expect((yield* components.between({ ...morning, from: ms("09:35"), until: ms("09:45") })).all).toMatchObject({ gpuMs: 0, spentMillicents: 300 });
    expect((yield* components.between({ ...morning, from: ms("11:00") })).all).toEqual({ gpuMs: null, spentMillicents: 0, components: [] });
  }));
});
