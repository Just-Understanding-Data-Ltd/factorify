import { describe, expect, it } from "@effect/vitest";
import { eq, getTableColumns } from "drizzle-orm";
import { Effect } from "effect";
import { factoryRuns } from "@domains/factory-runs/schema";
import { spendEntries } from "@domains/spend/schema";
import { inTransaction, refuse } from "@factorify/runtime";
import { rowBuilder } from "@factorify/testing";
import { openTestDb } from "@factorify/testing/testing";
import { QueueSchema } from "./api";
import { queueRefusal, queueSpendLeft, spentToday } from "./control-plane-queues";
import { clearQueueFailures, countQueueFailure, ensureIntakeQueue, findQueue, listQueues, setQueueStatus, upsertQueue } from "./queue-rows";
import { queues } from "./schema";

const AT = "2026-06-01T12:00:00.000Z";
const LATER = "2026-06-01T12:05:00.000Z";
const MIDNIGHT = "2026-06-01T00:00:00.000Z";

const open = () => openTestDb(queues, factoryRuns, spendEntries).db;
const aRun = rowBuilder(factoryRuns);
const anEntry = rowBuilder(spendEntries);

it("declares every column of a queue but the one that nothing reads", () => {
  const { priority_policy: _unread, ...read } = getTableColumns(queues);
  expect(Object.keys(QueueSchema.fields).sort()).toEqual(Object.keys(read).sort());
});

describe("a queue that a run needs", () => {
  it("is made with the same numbers for whoever asks, and only its largest limit can be given", () => {
    const db = open();
    ensureIntakeQueue(db, { id: "new", updatedAt: AT });
    ensureIntakeQueue(db, { id: "one", maxConcurrency: 1, updatedAt: AT });
    expect(findQueue(db, "new")).toMatchObject({
      kind: "intake", status: "active", min_concurrency: 1, max_concurrency: 3, cwnd: 1, ssthresh: 3, consecutive_failures: 0, spend_cap_millicents: null, updated_at: AT,
    });
    expect(findQueue(db, "one")).toMatchObject({ min_concurrency: 1, max_concurrency: 1, cwnd: 1, ssthresh: 1 });
  });

  it("is left alone when it is there", () => {
    const db = open();
    db.insert(queues).values({ id: "q", kind: "resource", status: "paused", max_concurrency: 9, cwnd: 5, ssthresh: 6, updated_at: AT }).run();
    const before = findQueue(db, "q");
    ensureIntakeQueue(db, { id: "q", maxConcurrency: 1, updatedAt: LATER });
    expect(findQueue(db, "q")).toEqual(before);
  });

  it.effect("joins the caller's transaction: it is not there when a check before it refuses, nor when a later write fails", () => Effect.gen(function* () {
    const db = open();
    const push = (runId: string, refused: boolean) =>
      inTransaction(db, (tx) => {
        if (refused) return refuse("bad_request", "No such factory");
        ensureIntakeQueue(tx, { id: "typo", updatedAt: AT });
        tx.insert(factoryRuns).values(aRun({ id: runId, queue_id: "typo" })).run();
        return runId;
      });
    db.insert(factoryRuns).values(aRun({ id: "taken", queue_id: "other" })).run();
    expect(yield* Effect.flip(push("new", true))).toMatchObject({ code: "bad_request" });
    expect(findQueue(db, "typo")).toBeUndefined();
    expect(yield* Effect.flip(push("taken", false))).toMatchObject({ code: "conflict" });
    expect(findQueue(db, "typo")).toBeUndefined();
    expect(yield* push("new", false)).toBe("new");
    expect(findQueue(db, "typo")?.max_concurrency).toBe(3);
  }));
});

describe("the settings of a queue", () => {
  it("start a queue that is not there, and change no status or present limit of one that is", () => {
    const db = open();
    const made = upsertQueue(db, { id: "q", kind: "resource", maxConcurrency: 8, spendCapMillicents: 500 }, AT);
    expect(made).toMatchObject({ kind: "resource", status: "active", min_concurrency: 1, max_concurrency: 8, cwnd: 1, ssthresh: 8, spend_cap_millicents: 500, updated_at: AT });

    const kept = { status: "draining", cwnd: 4, ssthresh: 6, min_concurrency: 2, consecutive_failures: 5, last_failure_sig: "render:boom", healthy_streak: 3 };
    db.update(queues).set(kept).run();
    // A cap of 0 admits nothing, and null is no cap.
    expect(upsertQueue(db, { id: "q", kind: "intake", maxConcurrency: 2, spendCapMillicents: 0 }, LATER)).toEqual({
      ...made, ...kept, kind: "intake", max_concurrency: 2, spend_cap_millicents: 0, updated_at: LATER,
    });
    expect(upsertQueue(db, { id: "q", kind: "intake", maxConcurrency: 2, spendCapMillicents: null }, LATER)?.spend_cap_millicents).toBeNull();
  });

  it("stay as they are when they are left out, and start as every queue's", () => {
    const db = open();
    expect(upsertQueue(db, { id: "new" }, AT)).toMatchObject({ kind: "intake", max_concurrency: 3, ssthresh: 3, spend_cap_millicents: null });
    const made = upsertQueue(db, { id: "q", kind: "resource", maxConcurrency: 8, spendCapMillicents: 500 }, AT);
    expect(upsertQueue(db, { id: "q" }, LATER)).toEqual({ ...made, updated_at: LATER });
    expect(upsertQueue(db, { id: "q", maxConcurrency: 9 }, LATER)).toEqual({ ...made, max_concurrency: 9, updated_at: LATER });
  });

  it("change the status of the queue with that very id, and say when there is none", () => {
    const db = open();
    for (const id of ["a_b", "axb"]) ensureIntakeQueue(db, { id, updatedAt: AT });
    expect(setQueueStatus(db, "a_b", "paused", LATER)).toBe(true);
    expect(setQueueStatus(db, "a%", "paused", LATER)).toBe(false);
    expect(listQueues(db).map(({ id, status, updated_at }) => [id, status, updated_at])).toEqual([["a_b", "paused", LATER], ["axb", "active", AT]]);
  });
});

describe("the list of queues", () => {
  it("goes by kind and then id, and counts each queue's own running and queued runs", () => {
    const db = open();
    expect(listQueues(db)).toEqual([]);
    for (const [id, kind] of [["b", "resource"], ["ü", "intake"], ["a", "intake"]] as const) {
      upsertQueue(db, { id, kind, maxConcurrency: 1, spendCapMillicents: null }, AT);
    }
    for (const [queue_id, status] of [["ü", "running"], ["ü", "queued"], ["ü", "queued"], ["b", "running"], ["b", "passed"], ["gone", "queued"]] as const) {
      db.insert(factoryRuns).values(aRun({ queue_id, status })).run();
    }
    expect(listQueues(db).map(({ id, running, queued }) => [id, running, queued])).toEqual([["a", 0, 0], ["ü", 1, 2], ["b", 1, 0]]);
  });
});

describe("the failures of a queue", () => {
  // @spec INV-DISPATCH-037
  it("count while they are the same, and begin again with another one or after a run that passed", () => {
    const db = open();
    ensureIntakeQueue(db, { id: "q", updatedAt: AT });
    const fail = (signature: string) => countQueueFailure(db, { queueId: "q", signature, at: LATER });
    expect(["render:boom", "render:boom", "render:BOOM", "render:boom", "render:boom"].map(fail)).toEqual([1, 2, 1, 1, 2]);
    expect(findQueue(db, "q")).toMatchObject({ status: "active", consecutive_failures: 2, last_failure_sig: "render:boom", updated_at: LATER });
    clearQueueFailures(db, "q", AT);
    expect(findQueue(db, "q")).toMatchObject({ consecutive_failures: 0, last_failure_sig: null, updated_at: AT });
    expect(fail("render:boom")).toBe(1);
  });

  it("slow no other queue, and one that passes ends only its own", () => {
    const db = open();
    for (const id of ["q", "other"]) ensureIntakeQueue(db, { id, updatedAt: AT });
    const untouched = findQueue(db, "other");
    countQueueFailure(db, { queueId: "q", signature: "render:boom", at: LATER });
    expect(findQueue(db, "other")).toEqual(untouched);
    clearQueueFailures(db, "other", LATER);
    expect(findQueue(db, "q")).toMatchObject({ consecutive_failures: 1, last_failure_sig: "render:boom" });
  });

  it("are one for a queue that is gone, which is not made again", () => {
    const db = open();
    expect(countQueueFailure(db, { queueId: "gone", signature: "render:boom", at: AT })).toBe(1);
    expect(listQueues(db)).toEqual([]);
  });
});

describe("what was spent today", () => {
  it("is what was billed since midnight, and nothing over no entries", () => {
    const db = open();
    const spent = () => spentToday(db, { dayStartIso: MIDNIGHT, perRunCapMillicents: null });
    expect(spent()).toBe(0);
    for (const entry of [
      { millicents: 5, created_at: MIDNIGHT },
      { millicents: 7, created_at: AT, queue_id: null },
      { millicents: 100, created_at: "2026-05-31T23:59:59.999Z" },
      { millicents: 100, created_at: AT, cost_kind: "subscription-equivalent" },
    ]) {
      db.insert(spendEntries).values(anEntry({ cost_kind: "billed", ...entry })).run();
    }
    expect(spent()).toBe(12);
  });

  // @spec INV-DISPATCH-031
  it("says what is left of a queue's own cap today, and nothing for one without a cap", () => {
    const db = open();
    for (const id of ["q", "other"]) ensureIntakeQueue(db, { id, updatedAt: AT });
    expect(queueSpendLeft(db, "q", MIDNIGHT)).toBeUndefined();
    db.update(queues).set({ spend_cap_millicents: 100 }).run();
    for (const entry of [{ queue_id: "q" }, { queue_id: "other" }, { queue_id: "q", created_at: "2026-05-31T23:59:59.999Z" }, { queue_id: "q", cost_kind: "subscription-equivalent" }]) {
      db.insert(spendEntries).values(anEntry({ cost_kind: "billed", created_at: AT, millicents: 120, ...entry })).run();
    }
    db.update(queues).set({ spend_cap_millicents: 150 }).where(eq(queues.id, "other")).run();
    expect(["q", "other"].map((id) => queueSpendLeft(db, id, MIDNIGHT))).toEqual([-20, 30]);
  });

  // @spec INV-DISPATCH-031
  it("counts what the running runs may still bill under the cap of a run, and nothing for them without one", () => {
    const db = open();
    ensureIntakeQueue(db, { id: "q", updatedAt: AT });
    db.update(queues).set({ spend_cap_millicents: 100 }).run();
    for (const [status, cost_millicents] of [["running", 30], ["running", 130], ["queued", 0]] as const) {
      db.insert(factoryRuns).values(aRun({ queue_id: "q", status, cost_millicents })).run();
    }
    const spent = (perRunCapMillicents: number | null) => spentToday(db, { dayStartIso: MIDNIGHT, perRunCapMillicents });
    expect([null, 0, 100, 200].map(spent)).toEqual([0, 0, 70, 240]);
    // The queue's own cap counts them in the same way.
    const refusal = (perRunCapMillicents: number | null) =>
      queueRefusal(db, "q", { dayStartIso: MIDNIGHT, perRunCapMillicents, rules: { adaptive: false, repeatedFailures: 3 } });
    expect([100, 200].map(refusal)).toEqual([undefined, { reason: "spent", spentMillicents: 240, capMillicents: 100 }]);
  });
});
