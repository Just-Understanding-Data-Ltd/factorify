import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { lastSentBackBy, madeWithin, runsByStatus, runsUnderWay } from "./run-news";
import { terminateRun } from "./run-cancellation";
import { startEntry } from "./run-entries";
import { applyRunReset, planRunReset } from "./run-reset";
import { transitionRun } from "./run-state-machine";
import { holdAtReview, insertRuns, openDurableWorkflowDb } from "./testing";

const at = (time: string) => `2026-12-23T${time}:00.000Z`;
const manifest_json = '{"workflow":{"name":"article","version":1}}';

const setup = () => {
  const { db } = openDurableWorkflowDb();
  const add = (id: string, status = "running", factory_id = "films") => insertRuns(db, { id, title: `Film ${id}`, status, factory_id, manifest_json, created_at: at("09:00"), updated_at: at("09:00") });
  const end = (runId: string, time: string, to: "passed" | "failed" = "passed") =>
    transitionRun(db, { runId, from: ["running"], to, kind: "complete", actor: "worker:w1", at: at(time), ...(to === "failed" ? { set: { last_error: "No captions" } } : {}) });
  const made = (since: string, until: string) => madeWithin(db, "films", { since: at(since), until: at(until) }).map(({ id }) => id);
  return { db, add, end, made };
};

describe("what was made within a time", () => {
  it("is every run that ended in it, the newest first, and none twice in times that follow each other", () => {
    const { db, add, end, made } = setup();
    for (const id of ["a", "b", "c"]) add(id);
    add("other", "running", "news");
    end("a", "10:00");
    end("b", "10:30", "failed");
    end("other", "10:15");
    end("c", "10:31");
    expect(made("09:59", "10:30")).toEqual(["b", "a"]);
    expect(made("10:30", "11:00")).toEqual(["c"]);
    expect(made("11:00", "12:00")).toEqual([]);
    expect(madeWithin(db, "films", { since: at("10:29"), until: at("10:30") })).toEqual([{ id: "b", title: "Film b", status: "failed", score: null, error: "No captions", at: at("10:30") }]);
  });

  it.effect("has a run that came to a person, and not one that was sent back since", () => Effect.gen(function* () {
    const { db, add, end, made } = setup();
    for (const id of ["held", "again"]) add(id);
    holdAtReview(db, { runId: "held", gateId: "look", factoryId: "films", at: at("10:10") });
    end("again", "10:20", "failed");
    expect(made("10:00", "11:00")).toEqual(["again", "held"]);
    const planned = planRunReset(db, { runId: "again", invalidateDownstream: true });
    if (planned.ok) applyRunReset(db, planned.plan, { mode: "resume", actor: "supervisor", at: at("10:25") });
    expect(made("10:00", "11:00")).toEqual(["held"]);
    // It ends later, but the look at its review is told of once.
    yield* terminateRun(db, { runId: "held", actor: "operator", reason: "No", at: at("11:30") });
    expect(made("10:00", "11:00")).toEqual([]);
    expect(made("11:00", "12:00")).toEqual(["held"]);
  }));
});

it("tells which step each run under way is at and since when, and how many wait", () => {
  const { db, add } = setup();
  for (const [id, status] of [["a", "running"], ["b", "sleeping"], ["c", "queued"], ["d", "queued"], ["e", "waiting-human-review"], ["f", "passed"]] as const) add(id, status);
  startEntry(db, { runId: "a", name: "shoot", kind: "step", attempt: 1, workerId: "w1", at: at("10:05") });
  insertRuns(db, { id: "z", title: "Film z", status: "running", factory_id: "films", current_stage: "shoot", created_at: at("09:30"), updated_at: at("09:31") });
  startEntry(db, { runId: "z", name: "shoot", kind: "step", attempt: 1, workerId: "w1", at: at("10:07") });
  expect(runsUnderWay(db, "films", 9)).toEqual([
    { id: "a", title: "Film a", step: "", since: at("09:00") },
    { id: "b", title: "Film b", step: "", since: at("09:00") },
    { id: "z", title: "Film z", step: "shoot", since: at("10:07") },
  ]);
  expect(runsUnderWay(db, "films", 1)).toHaveLength(1);
  expect(Object.fromEntries(runsByStatus(db, "films"))).toEqual({ running: 2, sleeping: 1, queued: 2, "waiting-human-review": 1, passed: 1 });
});

it("knows the run that somebody sent back last", () => {
  const { db, add, end } = setup();
  const sendBack = (runId: string, actor: string, time: string) => {
    const planned = planRunReset(db, { runId, invalidateDownstream: true });
    if (planned.ok) applyRunReset(db, planned.plan, { mode: "resume", actor, at: at(time) });
  };
  for (const id of ["a", "b"]) {
    add(id);
    end(id, "10:00", "failed");
  }
  expect(lastSentBackBy(db, "films", "supervisor")).toBeUndefined();
  sendBack("a", "supervisor", "10:10");
  sendBack("b", "operator", "10:20");
  expect(lastSentBackBy(db, "films", "supervisor")).toBe("a");
  expect(lastSentBackBy(db, "news", "supervisor")).toBeUndefined();
});
