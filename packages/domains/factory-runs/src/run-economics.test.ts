/** What older runs cost, of which less was kept, and how the rows are looked up. How runs of today are split is tested where they are carried out. */
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { tellEconomics, TotalsSum } from "@domains/spend";
import { spendEntries, stepUsage } from "@domains/spend/schema";
import { createSpendEntriesFactory } from "@domains/spend/testing";
import { openTestDb, plansOf } from "@factorify/testing/testing";
import { readEconomics } from "./run-economics";
import { entryKey } from "./run-entries";
import { billedOfFactory } from "./run-spend";
import { approvalGates, factoryEvents, factoryRuns, runClosings } from "./schema";
import { createApprovalGatesFactory, createFactoryEventsFactory, insertRuns, type RunRow } from "./testing";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

const setup = (...rows: ReadonlyArray<RunRow>) => {
  const { raw, db } = openTestDb(factoryRuns, factoryEvents, approvalGates, runClosings, spendEntries, stepUsage);
  insertRuns(db, ...rows.map((row) => ({ status: "passed", root_run_id: row.id, ...row })));
  let minute = 0;
  return {
    raw,
    db,
    /** One more event of a step of `r1`, as the control plane writes it. */
    event: (event_type: string, payload: object, more: Partial<typeof factoryEvents.$inferInsert> = {}) => {
      minute += 1;
      db.insert(factoryEvents)
        .values(createFactoryEventsFactory({ run_id: "r1", event_type, stage_id: "write", source: "control-plane", occurred_at: at(minute), payload_json: JSON.stringify(payload), ...more }))
        .run();
    },
    paid: (id: string, millicents: number, more: Partial<typeof spendEntries.$inferInsert> = {}) => {
      db.insert(spendEntries).values(createSpendEntriesFactory({ id, run_id: "r1", factory_id: "f1", cost_kind: "billed", created_at: at(0), millicents, ...more })).run();
    },
    read: () =>
      readEconomics(db, { factoryId: "f1" }).pipe(
        Effect.map(({ own, byArm }) => ({ ...tellEconomics(TotalsSum.combineAll(byArm.values()), true), own: tellEconomics(own, true) })),
      ),
  };
};

describe("what an older run cost", () => {
  // @spec INV-DUR-075
  it.effect("is of the last try that had begun, when the end of a step does not say which one it is of", () => Effect.gen(function* () {
    const { event, paid, read } = setup({ id: "r1" });
    event("run_stage_started", { attempt: 1 });
    event("run_stage_completed", { ok: false });
    event("run_stage_started", { attempt: 2 });
    event("run_stage_completed", { ok: true });
    paid("spd_r1_a1_write", 7);
    paid("spd_r1_a2_write", 20);
    expect(yield* read()).toMatchObject({ making: { billed: 20, tries: 1 }, rework: { billed: 7, tries: 1 } });
  }));

  // @spec INV-DUR-075
  it.effect("is of the attempt that was claimed last, when a step does not say which one it is in", () => Effect.gen(function* () {
    const { event, paid, read } = setup({ id: "r1" });
    event("run_claimed", { attempt: 1 }, { stage_id: null });
    event("run_stage_started", {});
    event("run_stage_completed", { ok: false });
    event("run_claimed", { attempt: 2 });
    event("run_stage_started", {});
    event("run_stage_completed", { ok: true });
    event("run_stage_started", {}, { stage_id: "print" });
    event("run_stage_completed", { ok: true }, { stage_id: "print" });
    // Of this one only the end is known.
    event("run_stage_completed", { ok: false }, { stage_id: "bind" });
    paid("spd_r1_a1_write", 7);
    paid("spd_r1_a2_write", 20);
    paid("spd_r1_a2_bind", 3);
    expect(yield* read()).toMatchObject({ making: { billed: 20, tries: 2, unpriced: { billed: 1, listPrice: 2 } }, rework: { billed: 10, tries: 2 } });
  }));

  // @spec INV-DUR-075
  it.effect("is what the last good try of a step cost, also when nothing says that the work of the one before was thrown away", () => Effect.gen(function* () {
    const { event, paid, read } = setup({ id: "r1" });
    for (const attempt of [1, 2, 3]) {
      event("run_claimed", { attempt }, { stage_id: null });
      event("run_stage_started", {});
      event("run_stage_completed", { ok: attempt !== 2 });
    }
    paid("spd_r1_a1_write", 7);
    paid("spd_r1_a2_write", 1);
    paid("spd_r1_a3_write", 20);
    // And of two that no event tells of.
    paid("spd_r1_a1_print", 4);
    paid("spd_r1_a2_print", 5);
    expect(yield* read()).toMatchObject({ making: { billed: 25, tries: 2 }, rework: { billed: 12, tries: 3 } });
  }));

  // @spec INV-DUR-075
  it.effect("is all that was paid, also when no event tells of the step or the entry names none", () => Effect.gen(function* () {
    const { paid, read } = setup({ id: "r1" });
    paid("spd_r1_a1_write", 5);
    paid("an-older-entry", 3);
    // Another run's entry by its name, and this one's by its row.
    paid("spd_r2_a1_write", 2);
    // What a subscription would have cost is no cash.
    paid("spd_r1_a2_write", 1000, { cost_kind: "subscription-equivalent" });
    expect(yield* read()).toMatchObject({ making: { billed: 10, tries: 1 }, total: { billed: 10 }, own: { total: { billed: 10 } } });
  }));

  // @spec INV-DUR-075
  it.effect("is not split by what a program outside reported", () => Effect.gen(function* () {
    const { event, paid, read } = setup({ id: "r1" });
    event("run_stage_started", { attempt: 1 });
    event("run_stage_completed", { attempt: 1, ok: true });
    event("run_stage_completed", { attempt: 1, ok: false }, { source: "a-program" });
    event("run_reset", { attempt: 1, invalidatedJournalKeys: [entryKey("r1", "write")] }, { source: "a-program" });
    paid("spd_r1_a1_write", 5);
    expect(yield* read()).toMatchObject({ making: { billed: 5 }, rework: { billed: 0, tries: 0 } });
  }));

  // @spec INV-DUR-075
  it.effect("was approved by whoever judged it since, or else by its review if it had one", () => Effect.gen(function* () {
    const { db, read } = setup({ id: "judged", human_verdict: "good" }, { id: "sent-back-once", human_verdict: "rewind" }, { id: "reviewed" }, { id: "plain" }, { id: "bad", human_verdict: "bad" });
    const gate = (run_id: string, decision: string) => db.insert(approvalGates).values(createApprovalGatesFactory({ run_id, status: "resolved", decision })).run();
    gate("judged", "approved");
    gate("reviewed", "rewind");
    gate("reviewed", "approved");
    gate("sent-back-once", "approved");
    gate("plain", "rejected");
    expect(yield* read()).toMatchObject({ runs: { good: 4, scrap: 1 }, units: { made: 4, approvedByPerson: 1, approvedByRule: 2, notJudgedYet: 0, noReview: 1 } });
  }));

  // @spec INV-DUR-076
  it.effect("was done again when the run above it was sent back past it later, also if no event names it", () => Effect.gen(function* () {
    const child = (id: string, minute: number): RunRow => ({ id, parent_run_id: "r1", root_run_id: "r1", parent_stage_id: "cover", created_at: at(minute), factory_id: "f2" });
    const { event, paid, read } = setup({ id: "r1" }, child("first", 1), child("second", 9));
    event("run_reset", { attempt: 1, invalidatedJournalKeys: [entryKey("r1", "cover")] }, { occurred_at: at(5) });
    paid("spd_first_a1_paint", 30, { run_id: "first", factory_id: "f2" });
    paid("spd_second_a1_paint", 31, { run_id: "second", factory_id: "f2" });
    expect(yield* read()).toMatchObject({ making: { billed: 31 }, rework: { billed: 30 }, own: { total: { billed: 0 } } });
  }));
});

describe("what the runs of one workspace cost", () => {
  // @spec INV-DISPATCH-119
  it.effect("is asked of those runs only, with the runs that they started, and what was paid for them", () => Effect.gen(function* () {
    const child = (id: string, parent: string, workspace_id: string | null): RunRow => ({ id, parent_run_id: parent, root_run_id: parent, parent_stage_id: "cover", factory_id: "f2", workspace_id });
    const { db, paid } = setup({ id: "north", workspace_id: "north" }, { id: "south", workspace_id: "south" }, { id: "free" }, child("north-cover", "north", "north"), child("free-cover", "free", null));
    paid("spd_north_a1_write", 10, { run_id: "north" });
    paid("spd_south_a1_write", 200, { run_id: "south" });
    paid("spd_free_a1_write", 3000, { run_id: "free" });
    paid("spd_north-cover_a1_paint", 5, { run_id: "north-cover", factory_id: "f2" });
    paid("spd_free-cover_a1_paint", 40_000, { run_id: "free-cover", factory_id: "f2" });
    const read = (workspaceId?: string) =>
      readEconomics(db, { factoryId: "f1", workspaceId }).pipe(
        Effect.map(({ own, byArm }) => ({ ...tellEconomics(TotalsSum.combineAll(byArm.values()), true), own: tellEconomics(own, true) })),
      );
    expect(yield* read("north")).toMatchObject({ runs: { good: 1 }, making: { billed: 15 }, own: { total: { billed: 10 } } });
    expect(yield* read("south")).toMatchObject({ runs: { good: 1 }, making: { billed: 200 }, own: { total: { billed: 200 } } });
    expect(yield* read("nobody")).toMatchObject({ runs: { good: 0 }, making: { billed: 0 } });
    expect(yield* read()).toMatchObject({ runs: { good: 3 }, making: { billed: 43_215 } });
    const billed = (workspaceId?: string) => billedOfFactory(db, { factoryId: "f1", workspaceId });
    expect([billed("north"), billed("south"), billed("nobody"), billed()]).toEqual([10, 200, 0, 3210]);
  }));
});

// @spec INV-DISPATCH-102
it("looks up what belongs to each run, and never reads all of the log or of the ledger", () => {
  // With one run or a few SQLite would look its events up by the run by itself.
  const { raw, db } = setup(...Array.from({ length: 20 }, (_, n) => ({ id: `r${n}` })));
  const plans = plansOf(raw, () => {
    Effect.runSync(readEconomics(db, { factoryId: "f1" }));
    billedOfFactory(db, { factoryId: "f1", from: at(0), until: at(9) });
  });
  expect(plans.filter((plan) => plan.startsWith("SCAN"))).toEqual([]);
  expect([...new Set(plans.filter((plan) => plan.includes("factory_events")))]).toEqual(["SEARCH factory_events USING INDEX idx_events_run (run_id=?)"]);
  expect(plans).toEqual(
    expect.arrayContaining([
      "SEARCH spend_entries USING INDEX idx_spend_run (run_id=?)",
      "SEARCH spend_entries USING INDEX idx_spend_factory (factory_id=? AND created_at>? AND created_at<?)",
    ]),
  );
});
