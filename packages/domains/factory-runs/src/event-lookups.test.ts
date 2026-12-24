/** The log only grows, and a busy factory writes millions of events. What asks about a run must not get slower with it. */
import { Effect } from "effect";
import { expect, it } from "vitest";
import { plansOf } from "@factorify/testing/testing";
import { makeFactoryEventLog } from "./factory-event-log";
import { firstDivergence } from "./run-divergence";
import { attemptsUsed, lastSentBack } from "./run-progress";
import { lastRecordedFor } from "./run-reward";
import { timeOutExpiredRuns } from "./run-timeouts";
import { insertRuns, openDurableWorkflowDb } from "./testing";

const at = "2026-12-24T10:00:00.000Z";
const formula = { scoreWeight: 1, metrics: [{ metric: "hold", weight: 1 }] };

// @spec INV-DISPATCH-102
it.each<[string, (db: ReturnType<typeof openDurableWorkflowDb>["db"]) => void]>([
  ["the last event of a kind", (db) => Effect.runSync(makeFactoryEventLog(db).list({ runId: "r1", eventTypes: ["run_passed"], limit: 1 }))],
  ["where it went another way", (db) => firstDivergence(db, "r1")],
  ["how many tries it used", (db) => attemptsUsed(db, "r1", { at })],
  ["whether its time is up", (db) => Effect.runSync(timeOutExpiredRuns(db, { now: new Date(at), batchSize: 9 }))],
  ["when it last earned something", (db) => lastRecordedFor(db, formula, ["r1", "r2", "r3"].map((id) => ({ id, title: id, humanVerdict: null, passedAt: at, reward: 1, score: 80, metrics: [] })))],
])("reads the events of a run by the run, not all of a kind: %s", (_, read) => {
  const { db, raw } = openDurableWorkflowDb();
  insertRuns(db, { id: "r1" });
  const lookups = plansOf(raw, () => read(db)).filter((plan) => plan.includes("idx_events_"));
  expect(lookups).not.toHaveLength(0);
  expect(lookups.filter((plan) => !plan.includes("idx_events_run (run_id=?"))).toEqual([]);
});

// @spec INV-DISPATCH-102
it("looks for what a person said of a run in the reviews of that run, not in all there were", () => {
  const { db, raw } = openDurableWorkflowDb();
  const plans = plansOf(raw, () => lastSentBack(db, "r1"));
  expect(plans.filter((plan) => plan.includes("approval_gates"))).toEqual(["SEARCH approval_gates USING INDEX idx_approvals_run (run_id=?)"]);
});
