import { expect, it } from "vitest";
import { entryOutcome, findEntry, finishEntry, markAwaited, startEntry } from "./run-entries";
import { transitionRun } from "./run-state-machine";
import { ringDueTimers, wakeEarly } from "./run-waits";
import { openDurableWorkflowDb, runState, seedRun } from "./testing";

const AT = "2026-12-21T10:00:00.000Z";

it("wakes a run before its timer is due, whatever else it waited for before", () => {
  const { raw, db } = openDurableWorkflowDb();
  seedRun(raw, { id: "r1" });
  const timer = (name: string) => startEntry(db, { runId: "r1", name, kind: "timer", attempt: 1, workerId: "w1", at: AT, wait: { kind: "timer", name, durationMs: 60_000 }, wakeAt: "2026-12-21T10:01:00.000Z" });
  finishEntry(db, timer("wait-1"), { outcome: { ok: true, value: null }, at: AT });
  timer("wait-2");
  const wake = () => wakeEarly(db, "r1", { actor: "operator", reason: "asked", at: "2026-12-21T10:00:30.000Z" }).map(({ eventType, actor }) => [eventType, actor]);

  markAwaited(db, "r1", ["wait-2"]);
  transitionRun(db, { runId: "r1", from: ["running"], to: "sleeping", kind: "sleep", actor: "worker:w1", at: AT });
  expect(wake()).toEqual([["run_transitioned", "operator"]]);
  expect(runState(raw, "r1").status).toBe("queued");
  const rung = findEntry(db, "r1", "wait-2");
  expect(rung && entryOutcome(rung)).toEqual({ ok: true, value: null });
  // There is nothing left to wake it from.
  expect(wake()).toEqual([]);
});

// @spec INV-DUR-021
it("has a timer end no later than its whole time from now, when the clock that it was started by was ahead", () => {
  const { raw, db } = openDurableWorkflowDb();
  seedRun(raw, { id: "r1" });
  const at = (time: string) => `2026-12-21T${time}.000Z`;
  const timer = (name: string, from: string, wakeAt: string) => startEntry(db, { runId: "r1", name, kind: "timer", attempt: 1, workerId: "w1", at: from, wait: { kind: "timer", name, durationMs: 60_000 }, wakeAt });
  timer("tomorrow", "2026-12-22T10:00:00.000Z", "2026-12-22T10:01:00.000Z");
  timer("today", at("10:00:00"), at("10:01:00"));
  const sweep = (time: string) => {
    ringDueTimers(db, at(time));
    return ["tomorrow", "today"].map((name) => findEntry(db, "r1", name)).map((entry) => [entry?.status, entry?.wake_at]);
  };
  expect(sweep("10:00:30")).toEqual([["sleeping", at("10:01:30")], ["sleeping", at("10:01:00")]]);
  // Each sweep leaves it where the first one put it.
  expect(sweep("10:01:00")).toEqual([["sleeping", at("10:01:30")], ["completed", at("10:01:00")]]);
  expect(sweep("10:01:30")).toEqual([["completed", at("10:01:30")], ["completed", at("10:01:00")]]);
});

it("lets a timer ring that the worker has only just asked for, so that the run does not go to sleep on it", () => {
  const { raw, db } = openDurableWorkflowDb();
  seedRun(raw, { id: "r1" });
  startEntry(db, { runId: "r1", name: "wait-1", kind: "timer", attempt: 1, workerId: "w1", at: AT, wait: { kind: "timer", name: "wait-1", durationMs: 60_000 }, wakeAt: "2026-12-21T10:01:00.000Z" });
  expect(wakeEarly(db, "r1", { actor: "operator", reason: "asked", at: AT })).toEqual([]);
  expect(runState(raw, "r1").status).toBe("running");
  expect(findEntry(db, "r1", "wait-1")?.status).toBe("completed");
});
