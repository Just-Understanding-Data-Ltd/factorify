import { describe, expect, it } from "vitest";
import { createFactoryEventsFactory, insertRuns } from "@domains/factory-runs/testing";
import { factoryEvents, factoryRuns } from "@domains/factory-runs/schema";
import { openTestDb } from "@factorify/testing/testing";
import { eq } from "drizzle-orm";
import { isHeldBy, listStops, noteChange, openStop, startFactory, stopFactory, stoppedFactories, tryAgainWith } from "./factory-stops";
import { factoryStops } from "./schema";

const setup = () => openTestDb(factoryStops, factoryRuns, factoryEvents).db;

const bySupervisor = { by: "supervisor", runId: "look-1" } as const;

describe("a factory that is stopped", () => {
  it("is stopped until it is started, and says why and by whom", () => {
    const db = setup();
    expect(openStop(db, "films")).toBeUndefined();
    expect(stopFactory(db, { factoryId: "films", reason: "Captions split a number", ...bySupervisor, at: "10:00" })).toMatchObject({ isNew: true });
    expect(openStop(db, "films")).toMatchObject({ factory_id: "films", reason: "Captions split a number", stopped_by: "supervisor", stopped_by_run: "look-1", stopped_at: "10:00", started_at: null });
    expect([...stoppedFactories(db).keys()]).toEqual(["films"]);

    expect(startFactory(db, { factoryId: "films", ...bySupervisor, at: "10:20" })).toMatchObject({ started: { started_by: "supervisor", started_at: "10:20", changed: null } });
    expect(openStop(db, "films")).toBeUndefined();
    expect(stoppedFactories(db).size).toBe(0);
    expect(startFactory(db, { factoryId: "films", by: "operator", at: "10:21" })).toEqual({ refused: "not_stopped" });
  });

  it("is stopped once, and another factory not at all", () => {
    const db = setup();
    stopFactory(db, { factoryId: "films", reason: "One", ...bySupervisor, at: "10:00" });
    expect(stopFactory(db, { factoryId: "films", reason: "Two", ...bySupervisor, runId: "look-2", at: "10:05" })).toMatchObject({ isNew: false, stop: { reason: "Two", stopped_at: "10:00", stopped_by_run: "look-2" } });
    expect(listStops(db, "films", 10)).toHaveLength(1);
    expect(openStop(db, "other")).toBeUndefined();
  });

  // @spec INV-DISPATCH-096
  it("is started again by nobody but a person once a person stopped it", () => {
    const db = setup();
    stopFactory(db, { factoryId: "films", reason: "I want to look first", by: "operator", at: "10:00" });
    expect(stopFactory(db, { factoryId: "films", reason: "Captions", ...bySupervisor, at: "10:01" })).toMatchObject({ isNew: false, stop: { reason: "I want to look first", stopped_by: "operator" } });
    expect(startFactory(db, { factoryId: "films", ...bySupervisor, at: "10:02" })).toEqual({ refused: "stopped_by_person" });
    expect(openStop(db, "films")).toBeDefined();
    expect(startFactory(db, { factoryId: "films", by: "operator", at: "10:03" })).toMatchObject({ started: { started_by: "operator" } });
  });

  // @spec INV-DISPATCH-096
  it("is the person's from when they stop what the supervisor had stopped", () => {
    const db = setup();
    stopFactory(db, { factoryId: "films", reason: "Captions", ...bySupervisor, at: "10:00" });
    expect(stopFactory(db, { factoryId: "films", reason: "Leave it off tonight", by: "operator", at: "10:05" })).toMatchObject({ isNew: false, stop: { reason: "Leave it off tonight", stopped_by: "operator", stopped_by_run: null, stopped_at: "10:00" } });
    expect(startFactory(db, { factoryId: "films", ...bySupervisor, at: "10:06" })).toEqual({ refused: "stopped_by_person" });
  });

  it("tells of its stops, the newest first", () => {
    const db = setup();
    for (const [stopped, started] of [["10:00", "10:10"], ["11:00", "11:10"], ["12:00", undefined]] as const) {
      stopFactory(db, { factoryId: "films", reason: `At ${stopped}`, by: "operator", at: stopped });
      if (started !== undefined) startFactory(db, { factoryId: "films", by: "operator", at: started });
    }
    expect(listStops(db, "films", 2).map(({ reason, started_at }) => [reason, started_at])).toEqual([["At 12:00", null], ["At 11:00", "11:10"]]);
  });
});

describe("the code of a stopped factory that was changed", () => {
  const changed = () => {
    const db = setup();
    insertRuns(db, { id: "film-1", factory_id: "films", status: "queued" }, { id: "film-2", factory_id: "films", status: "queued" });
    stopFactory(db, { factoryId: "films", reason: "Captions split a number", ...bySupervisor, at: "10:00" });
    const turns = (runId: string, status: string) => db.update(factoryRuns).set({ status }).where(eq(factoryRuns.id, runId)).run();
    const start = (at = "10:30") => startFactory(db, { factoryId: "films", ...bySupervisor, at });
    return { db, turns, start };
  };

  it("is told with the stop, one change below the other, and no change is of a factory that runs", () => {
    const { db } = changed();
    expect(noteChange(db, "films", "Numbers stay together")).toBe(true);
    expect(noteChange(db, "films", "Dates as well")).toBe(true);
    expect(openStop(db, "films")?.changed).toBe("Numbers stay together\nDates as well");
    expect(noteChange(db, "other", "Nothing")).toBe(false);
    // Whoever stopped it sees what was done meanwhile.
    stopFactory(db, { factoryId: "films", reason: "Not tonight", by: "operator", at: "10:10" });
    expect(openStop(db, "films")?.changed).toBe("Numbers stay together\nDates as well");
  });

  // @spec INV-DISPATCH-097
  it("has to hold in a run that is made again before its supervisor may start it, and every later change in another", () => {
    const { db, turns, start } = changed();
    noteChange(db, "films", "Numbers stay together");
    expect(start()).toEqual({ refused: "not_tried" });
    tryAgainWith(db, "films", "film-1");
    for (const status of ["queued", "running", "sleeping"]) {
      turns("film-1", status);
      expect(start(), status).toEqual({ refused: "still_tried", trial: { runId: "film-1", status } });
    }
    for (const status of ["failed", "rejected", "cancelled"]) {
      turns("film-1", status);
      expect(start(), status).toEqual({ refused: "did_not_hold", trial: { runId: "film-1", status } });
    }
    turns("film-1", "passed");
    noteChange(db, "films", "Dates as well");
    expect(start()).toEqual({ refused: "not_tried" });
    tryAgainWith(db, "films", "film-2");
    turns("film-2", "waiting-human-review");
    expect(start("10:40")).toMatchObject({ started: { started_at: "10:40", changed: "Numbers stay together\nDates as well" } });
  });

  // @spec INV-DISPATCH-097
  // @spec INV-DISPATCH-097
  it("counts with the stop as well when it was changed first and stopped after that, by the same launch", () => {
    const db = setup();
    const event = (event_type: string, run_id: string, occurred_at: string, payload = {}) =>
      db.insert(factoryEvents).values(createFactoryEventsFactory({ event_type, factory_id: "films", run_id, occurred_at, actor: "supervisor", payload_json: JSON.stringify(payload) })).run();
    event("supervisor_change_loaded", "look-0", "08:00", { changed: "Long ago", commit: null });
    event("supervisor_change_loaded", "look-1", "09:00", { changed: "Captions are wider.", commit: "0123456789abcdef" });
    event("run_reset", "one", "09:01");
    event("supervisor_change_loaded", "look-1", "09:10", { changed: "Numbers stay together", commit: null });
    insertRuns(db, { id: "two", factory_id: "films", status: "queued" });
    event("run_reset", "two", "09:11");
    const { stop } = stopFactory(db, { factoryId: "films", reason: "Nothing gets better", ...bySupervisor, at: "10:00" });
    expect(stop).toMatchObject({ changed: "Captions are wider (commit 0123456789ab)\nNumbers stay together", trial_run_id: "two" });
    expect(openStop(db, "films")).toEqual(stop);
    expect(startFactory(db, { factoryId: "films", ...bySupervisor, at: "10:01" })).toMatchObject({ refused: "still_tried" });
  });

  it("is no matter to a person, who starts it when they like", () => {
    const { db } = changed();
    noteChange(db, "films", "Numbers stay together");
    expect(startFactory(db, { factoryId: "films", by: "operator", at: "10:20" })).toMatchObject({ started: { started_by: "operator", changed: "Numbers stay together" } });
  });

  // @spec INV-DISPATCH-098
  it("lets the run through that is made again, and what that starts, for as long as the stop is its supervisor's", () => {
    const { db } = changed();
    const run = { id: "film-1", factory_id: "films", root_run_id: "film-1" };
    const held = (of: Partial<typeof run> = {}) => {
      const stop = openStop(db, "films");
      return stop !== undefined && isHeldBy(stop, { ...run, ...of });
    };
    expect(held()).toBe(true);
    tryAgainWith(db, "films", "film-1");
    expect([held(), held({ id: "clip-1" }), held({ id: "film-2", root_run_id: "film-2" })]).toEqual([false, false, true]);
    expect(stoppedFactories(db).get("films")?.trial_run_id).toBe("film-1");
    stopFactory(db, { factoryId: "films", reason: "Leave it", by: "operator", at: "10:20" });
    expect(held()).toBe(true);
    // None is made again in a factory that a person stopped, or that runs.
    tryAgainWith(db, "films", "film-2");
    expect(held({ id: "film-2", root_run_id: "film-2" })).toBe(true);
    tryAgainWith(db, "other", "film-2");
    expect(openStop(db, "other")).toBeUndefined();
  });
});
