import type { RewardFormula } from "@factorify/sdk/factory-settings";
import { openTestDb } from "@factorify/testing/testing";
import { describe, expect, it } from "vitest";
import { lastRecordedFor, measuredRuns } from "./run-reward";
import { factoryEvents, factoryRuns, runMetrics } from "./schema";
import { createFactoryEventsFactory, createRunMetricsFactory, insertRuns, type RunRow } from "./testing";

const formula: RewardFormula = { scoreWeight: 1, metrics: [{ metric: "hold", weight: 1, afterHours: { from: 0, to: 48 } }] };
const at = (hour: number): string => new Date(Date.UTC(2026, 5, 1, hour)).toISOString();

const open = () => {
  const { db } = openTestDb(factoryRuns, runMetrics, factoryEvents);
  /** What was measured of a run, so many hours after it passed. */
  const measure = (runId: string, value: number, lagHours = 1, metricKey = "hold"): string => {
    const row = createRunMetricsFactory({ run_id: runId, metric_key: metricKey, value, unit: "ratio", observed_at: at(1), lag_hours: lagHours });
    db.insert(runMetrics).values(row).run();
    return row.id;
  };
  /** Runs of the arm `base` that passed with a score of 80, each an hour after the one before. */
  const passed = (...runs: ReadonlyArray<RunRow & { readonly id: string }>) =>
    runs.forEach((run, hour) => insertRuns(db, { arm_id: "base", status: "passed", rubric_score: 80, published_at: at(hour), ...run }));
  const event = (event_type: string, run_id: string, hour: number, payload: object, source = "control-plane") =>
    db.insert(factoryEvents).values(createFactoryEventsFactory({ event_type, run_id, source, occurred_at: at(hour), payload_json: JSON.stringify(payload) })).run();
  const found = (limit = 10, of = formula) => measuredRuns(db, { factoryId: "f1", arm: { id: "base", slug: "first" }, formula: of, limit });
  return { db, measure, passed, event, found };
};

describe("the runs of an arm that can be compared by what they earned", () => {
  it("are its latest that passed, each with what it earned", () => {
    const { passed, measure, found } = open();
    passed({ id: "old" }, { id: "by-slug", arm_id: "first", title: "A film", human_verdict: "good" });
    measure("old", 0.4);
    const id = measure("by-slug", 0.6);
    expect(found()).toMatchObject([
      { id: "by-slug", title: "A film", score: 80, humanVerdict: "good", passedAt: at(1), reward: 0.7, metrics: [{ measurement: { id, value: 0.6 } }] },
      { id: "old", humanVerdict: null, passedAt: at(0), metrics: [{ measurement: { value: 0.4 } }] },
    ]);
  });

  // @spec INV-GEPA-011, INV-GEPA-012
  it("leave out what is not measured in full, and what is of another arm or did not pass", () => {
    const { passed, measure, event, found } = open();
    passed({ id: "whole" }, { id: "failed", status: "failed" }, { id: "other-arm", arm_id: "other" }, { id: "other-factory", factory_id: "f2" }, { id: "unscored", rubric_score: null }, { id: "late" }, { id: "redone" }, { id: "redone-later" }, { id: "unmeasured" });
    for (const id of ["whole", "failed", "other-arm", "other-factory", "unscored", "redone", "redone-later"]) measure(id, 0.5);
    measure("late", 0.5, 72);
    measure("unmeasured", 0.5, 1, "another");
    event("run_requeued", "redone", 2, { replacedWork: true });
    event("run_requeued", "redone-later", 3, { replacedWork: true });
    // Only the control plane knows this of a run.
    event("agent_message_recorded", "whole", 9, { replacedWork: true }, "studio-worker");
    expect(found().map(({ id }) => id)).toEqual(["whole"]);
    // Nobody has to have scored a run whose score does not count.
    expect(found(10, { ...formula, scoreWeight: 0 }).map(({ id }) => id)).toEqual(["unscored", "whole"]);
  });

  it("are looked for further back when the latest cannot be compared", () => {
    const { passed, measure, found } = open();
    // They all passed at the same moment, and no run may come twice or be passed over for that.
    passed(...["c", "f", "a", "d", "b", "e"].map((id) => ({ id, published_at: at(0) })));
    for (const id of ["a", "b", "c"]) measure(id, 0.5);
    for (const id of ["d", "e", "f"]) measure(id, 0.5, 72);
    expect(found(2).map(({ id }) => id)).toEqual(["c", "b"]);
    expect(found(4).map(({ id }) => id)).toEqual(["c", "b", "a"]);
  });
});

// @spec INV-GEPA-009
it("knows when something was last recorded that these runs earn by", () => {
  const { db, passed, measure, event, found } = open();
  passed({ id: "a" }, { id: "b" });
  const [metricId] = [measure("a", 0.5), measure("b", 0.5)];
  const last = (of = formula) => lastRecordedFor(db, of, found());
  expect(last()).toBeUndefined();

  event("metric_recorded", "a", 1, { metricId, metricKey: "hold" });
  expect(last()).toBe(at(1));
  // One that no reward goes by is no news, and neither is another run's or another kind of event.
  event("metric_recorded", "a", 9, { metricId: "too-late", metricKey: "hold" });
  event("metric_recorded", "a", 9, { metricId, metricKey: "views" });
  event("metric_recorded", "elsewhere", 9, { metricKey: "hold" });
  event("run_passed", "a", 9, { metricKey: "hold" });
  expect(last()).toBe(at(1));
  // An event from before names no measurement.
  event("metric_recorded", "b", 2, { metricKey: "hold" });
  expect(last()).toBe(at(2));
  // A score is news only where it counts.
  event("metric_recorded", "b", 3, { metricId: "met_score", metricKey: "score" });
  expect([last(), last({ ...formula, scoreWeight: 0 })]).toEqual([at(3), at(2)]);
});
