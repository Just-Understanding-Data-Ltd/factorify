import { describe, expect, it } from "vitest";
import { usualRange } from "../../lib/date-range";
import { componentsInWords, type Diagnostics, daysToDiagnose, factoriesInWords } from "./diagnostics";

const MINUTE = 60_000;
const NOTHING = { started: 0, finished: 0, finishedPerHour: 0, passed: 0, failed: 0, calledOff: 0, took: null, waited: null };
const NO_WORK = { gpuMs: null, spentMillicents: 0, costPerPassedMillicents: null, components: [] };
const period = { ...NOTHING, ...NO_WORK, steps: [], end: "2026-12-24T00:00:00.000Z" };
const NOBODY_WAITS = { queued: 0, running: 0, asleep: 0, waitingForPerson: 0, longestQueuedSince: null };

const render = {
  kind: "render",
  source: "span" as const,
  within: "step" as const,
  program: "renderer",
  model: null,
  ended: 4,
  endedPerHour: 0.5,
  cacheHits: 3,
  failed: 1,
  retries: 1,
  took: { count: 4, medianMs: 2 * MINUTE, p90Ms: 5 * MINUTE },
  waited: null,
  totalMs: 9 * MINUTE,
  failures: [{ cause: "out_of_memory", count: 1 }],
};

const kites = {
  factoryId: "kites",
  now: { ...NOBODY_WAITS, queued: 3, waitingForPerson: 2 },
  range: {
    ...period,
    started: 5,
    finished: 4,
    finishedPerHour: 0.25,
    passed: 2,
    failed: 2,
    took: { count: 2, medianMs: 90 * MINUTE, p90Ms: 120 * MINUTE },
    waited: { count: 2, medianMs: 10 * MINUTE, p90Ms: 30 * MINUTE },
    gpuMs: 70 * MINUTE,
    spentMillicents: 1_000_000,
    costPerPassedMillicents: 500_000,
    components: [render],
    workflowSteps: [{ step: "film", ended: 6, failed: 1, took: { count: 6, medianMs: 10 * MINUTE, p90Ms: 20 * MINUTE }, totalMs: 70 * MINUTE }],
    failures: [{ step: "film", ending: "failed" as const, cause: "out_of_memory", count: 2, lastAt: "2026-12-23T10:00:00.000Z" }],
  },
  compared: { ...period, failed: 1, took: { count: 1, medianMs: 60 * MINUTE, p90Ms: 60 * MINUTE }, workflowSteps: [], failures: [] },
};

const diagnostics: Diagnostics = {
  by: "hour",
  until: "2026-12-23T13:40:00.000Z",
  all: { now: kites.now, range: { ...period, components: [render] }, compared: null },
  factories: [kites, { factoryId: "lanterns", now: NOBODY_WAITS, range: { ...period, workflowSteps: [], failures: [] }, compared: null }],
};

describe("where the work goes, in words", () => {
  it("tells each factory in figures, with how it changed, where its time goes and where it fails", () => {
    const [first, second] = factoriesInWords(diagnostics);
    expect(first?.figures.map(({ label, value }) => `${label}: ${value}`)).toEqual([
      "Started: 5",
      "Finished: 4 (0.25/h)",
      "Failed: 2, +100%",
      "A run took: 1h 30m (p90 2h 0m), +50%",
      "Of that it waited: 10m 0s (p90 30m 0s)",
      "Queued now: 3",
      "Waits for a person: 2",
      "On the GPU: 1h 10m",
      "A passed run cost: $5.00",
    ]);
    expect(first).toMatchObject({ slowest: "Most time goes to the step film: 1h 10m in 6 tries, 1 failed", failure: "Fails most at film of out_of_memory: 2" });
    // What nobody recorded is no nought.
    expect(second?.figures.map(({ value }) => value)).toEqual(["0", "0 (0/h)", "0", "-", "-", "0", "0", "-", "-"]);
    expect(second).toMatchObject({ slowest: null, failure: null });
  });

  it("tells each component by its kind and whoever did it, with what kept work answered apart", () => {
    expect(componentsInWords(diagnostics)).toEqual([
      { key: "span step render · renderer", name: "render · renderer", where: "a part of a step", cells: ["4 (0.5/h)", "3", "1", "1", "2m 0s (p90 5m 0s)", "-", "9m 0s"] },
    ]);
  });

  it("asks about a quarter at most, and not about all time", () => {
    const today = "2026-12-23";
    expect(daysToDiagnose(usualRange("today", "before", today))).toEqual({ from: today, to: today });
    expect(daysToDiagnose({ name: null, from: "2026-09-23", to: today, compare: "none" })).toEqual({ from: "2026-09-23", to: today });
    expect(daysToDiagnose({ name: null, from: "2026-09-22", to: today, compare: "none" })).toBeNull();
    expect(daysToDiagnose({ name: null, from: null, to: today, compare: "none" })).toBeNull();
  });
});
