import { factoryEvents, factoryRuns, workflowJournal } from "@domains/factory-runs/schema";
import { createFactoryEventsFactory, createWorkflowJournalFactory, insertRuns, type RunRow } from "@domains/factory-runs/testing";
import { openTestDb, plansOf } from "@factorify/testing/testing";
import { SUPERVISOR_FACTORY_ID } from "@factorify/supervisor/launch";
import type { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { stopFactory } from "./factory-stops";
import { asksWithin, changesTried, lastLooks, launchInput, listLaunches, lookedUntil, trialsOfChanges } from "./launches";
import { factoryStops } from "./schema";

const at = (time: string) => `2026-12-23T${time}:00.000Z`;
const payload = (factoryId: string) => ({ factoryId, factoryName: "Films", supervisor: { agent: { name: "keeper" }, every: "30 minutes", prompt: "Look at the captions." } });

const setup = () => {
  const { db, raw } = openTestDb(factoryRuns, workflowJournal, factoryEvents, factoryStops);
  const launch = (id: string, time: string, over: RunRow = {}, of = "films") =>
    insertRuns(db, { id, factory_id: SUPERVISOR_FACTORY_ID, status: "passed", created_at: at(time), manifest_json: JSON.stringify({ payload: payload(of) }), ...over });
  const entry = (run_id: string, activity_name: string, seq: number, result: Schema.Json, status = "completed") =>
    db.insert(workflowJournal).values(createWorkflowJournalFactory({ run_id, activity_name, kind: "step", status, started_seq: seq, finished_seq: seq + 1, result_json: JSON.stringify(result) })).run();
  const look = (runId: string, n: number, until: string, found = `Up to ${until}`) => entry(runId, `look-${n}`, 2 * n, { ok: true, value: { until: at(until), found } });
  const event = (event_type: string, time: string, said: Schema.JsonObject = {}, over: Partial<typeof factoryEvents.$inferInsert> = {}) =>
    db.insert(factoryEvents).values(createFactoryEventsFactory({ event_type, factory_id: "films", occurred_at: at(time), payload_json: JSON.stringify(said), actor: "operator", ...over })).run();
  return { db, raw, launch, entry, look, event };
};

describe("the launches of a factory's supervisor", () => {
  it("are listed the newest first, without those for other factories and other runs", () => {
    const { db, launch } = setup();
    launch("l1", "10:00");
    launch("l2", "10:30", { status: "running" });
    launch("other", "10:40", {}, "news");
    insertRuns(db, { id: "film", factory_id: "films", created_at: at("10:50") });
    expect(listLaunches(db, "films", 9).map(({ id, status }) => [id, status])).toEqual([["l2", "running"], ["l1", "passed"]]);
    expect(listLaunches(db, "films", 1).map(({ id }) => id)).toEqual(["l2"]);
  });

  it("say what they were started with, which no other run does", () => {
    const run = { factory_id: SUPERVISOR_FACTORY_ID, manifest_json: JSON.stringify({ payload: payload("films") }) };
    expect(launchInput(run)).toMatchObject({ factoryId: "films", supervisor: { every: "30 minutes" } });
    expect(launchInput({ ...run, factory_id: "films" })).toBeUndefined();
    expect(launchInput({ ...run, manifest_json: "{}" })).toBeUndefined();
  });

  it("have looked up to where their last look began that came to its end, however the launch ended", () => {
    const { db, launch, look, entry } = setup();
    expect(lookedUntil(db, "films", at("23:00"))).toBeUndefined();
    launch("l1", "10:00");
    look("l1", 1, "10:01");
    launch("l2", "10:30", { status: "cancelled" });
    look("l2", 1, "10:31");
    look("l2", 2, "10:45");
    // What a look noted is no look, and one that failed saw nothing.
    entry("l2", "look-3##files", 8, { ok: true, value: { until: at("12:00"), found: "A note" } });
    entry("l2", "look-4", 9, { ok: false, error: { signature: "timeout", message: "It took too long" } }, "failed");
    launch("l3", "11:00", { status: "failed" });
    launch("other", "11:30", {}, "news");
    look("other", 1, "11:31");
    expect(lookedUntil(db, "films", at("23:00"))).toBe(at("10:45"));
    // By a clock that said 10:40 since, the second look of the second launch has yet to be.
    expect(lookedUntil(db, "films", at("10:40"))).toBe(at("10:31"));
    expect(lookedUntil(db, "films", at("10:20"))).toBe(at("10:01"));
    expect(lastLooks(db, "films", 2)).toEqual([
      { launchId: "l2", step: "look-2", until: at("10:45"), found: "Up to 10:45" },
      { launchId: "l2", step: "look-1", until: at("10:31"), found: "Up to 10:31" },
    ]);
  });

  it("have looked up to when the last one began that passed, once retention has deleted what they did", () => {
    const { db, launch } = setup();
    launch("l1", "10:00", { history_pruned_at: at("12:00") });
    launch("l2", "10:30", { history_pruned_at: at("12:00") });
    launch("l3", "11:00", { status: "failed", history_pruned_at: at("12:00") });
    expect(lookedUntil(db, "films", at("10:20"))).toBe(at("10:00"));
    expect(lookedUntil(db, "films", at("23:00"))).toBe(at("10:30"));
  });
});

it("tells when a person asked for a look and what they wrote", () => {
  const { db, event } = setup();
  event("supervisor_asked", "10:00", { message: "Too early" });
  event("supervisor_asked", "10:10");
  event("supervisor_asked", "10:20", { message: "Look at the captions of Tides" });
  event("supervisor_asked", "10:21", { message: "Another factory's" }, { factory_id: "news" });
  expect(asksWithin(db, "films", { since: at("10:00"), until: at("10:20") })).toEqual([{ at: at("10:10") }, { at: at("10:20"), message: "Look at the captions of Tides" }]);
});

describe("the changes that a supervisor has tried", () => {
  const loaded = "supervisor_change_loaded";

  it("are those of its launch, and those since it stopped the factory if that was earlier", () => {
    const { db, event } = setup();
    event(loaded, "10:00", {}, { run_id: "l1" });
    event(loaded, "10:30", {}, { run_id: "l2" });
    event(loaded, "10:31", {}, { run_id: "l2", factory_id: "news" });
    expect(changesTried(db, "films", "l2")).toBe(1);
    stopFactory(db, { factoryId: "films", reason: "Captions", by: "supervisor", runId: "l1", at: at("09:50") });
    expect(changesTried(db, "films", "l2")).toBe(2);
    // The stop of a person says nothing of what it tried.
    stopFactory(db, { factoryId: "films", reason: "Not now", by: "operator", at: at("10:40") });
    expect(changesTried(db, "films", "l2")).toBe(1);
  });

  it("start again from none once a person asks for a look or starts the factory, whatever the clock said then", () => {
    const { db, event } = setup();
    const tried = () => changesTried(db, "films", "l1");
    const load = (time: string) => event(loaded, time, {}, { run_id: "l1" });
    load("10:00");
    load("10:10");
    event("factory_started", "10:15", {}, { actor: "supervisor" });
    expect(tried()).toBe(2);
    event("supervisor_asked", "23:00");
    expect(tried()).toBe(0);
    load("10:20");
    expect(tried()).toBe(1);
    event("factory_started", "10:25");
    expect(tried()).toBe(0);
  });
});

describe("the runs that are to show whether a change holds", () => {
  it("are those that supervisors sent back since the last change of their factory, each kept from whom that change went by", () => {
    const { db, event } = setup();
    const by = (actor: string, run_id: string, factory_id = "films") => ({ actor, run_id, factory_id });
    event("supervisor_change_loaded", "10:00", { behind: '["laptop-1"]' });
    event("run_reset", "10:01", {}, by("supervisor", "one"));
    event("run_reset", "10:02", {}, by("operator", "two"));
    event("supervisor_change_loaded", "10:03", { behind: '["laptop-2"]' }, { factory_id: "news" });
    event("run_reset", "10:04", {}, by("supervisor", "story", "news"));
    expect([...trialsOfChanges(db, at("10:00"))]).toEqual([["one", ["laptop-1"]], ["story", ["laptop-2"]]]);
    event("supervisor_change_loaded", "10:05", { behind: "[]" });
    expect([...trialsOfChanges(db, at("10:00"))]).toEqual([["story", ["laptop-2"]]]);
    expect([...trialsOfChanges(db, at("10:04"))]).toEqual([]);
  });

  // Every claim asks for them.
  it("are not looked for in all that ever happened", () => {
    const { db, raw, event } = setup();
    event("supervisor_change_loaded", "10:00", { behind: "[]" });
    for (const plan of plansOf(raw, () => trialsOfChanges(db, at("09:00")))) expect(plan).toContain("idx_events_type (event_type=? AND occurred_at>?)");
  });
});

// @spec INV-DISPATCH-102
it("looks for the last looks in the journals of the launches, not in all that was ever finished", () => {
  const { db, raw } = setup();
  const plans = plansOf(raw, () => lastLooks(db, "films", 1));
  expect(plans.filter((plan) => plan.includes("workflow_journal"))).toEqual([expect.stringContaining("(run_id=?")]);
});
