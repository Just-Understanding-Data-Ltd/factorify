import { describe, expect, it } from "vitest";
import { openTestDb } from "@factorify/testing/testing";
import { listStops, openStop, startFactory, stopFactory, stoppedFactories } from "./factory-stops";
import { factoryStops } from "./schema";

const setup = () => openTestDb(factoryStops).db;

const bySupervisor = { by: "supervisor", runId: "look-1" } as const;

describe("a factory that is stopped", () => {
  it("is stopped until it is started, and says why, by whom and what was changed meanwhile", () => {
    const db = setup();
    expect(openStop(db, "films")).toBeUndefined();
    expect(stopFactory(db, { factoryId: "films", reason: "Captions split a number", ...bySupervisor, at: "10:00" })).toMatchObject({ isNew: true });
    expect(openStop(db, "films")).toMatchObject({ factory_id: "films", reason: "Captions split a number", stopped_by: "supervisor", stopped_by_run: "look-1", stopped_at: "10:00", started_at: null });
    expect([...stoppedFactories(db).keys()]).toEqual(["films"]);

    expect(startFactory(db, { factoryId: "films", ...bySupervisor, changed: "Numbers stay together", at: "10:20" })).toMatchObject({ started: { started_by: "supervisor", started_at: "10:20", changed: "Numbers stay together" } });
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
