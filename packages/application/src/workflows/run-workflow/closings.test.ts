/** How the work of a run was approved, as it is kept when the run ends. */
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { runClosings } from "@domains/factory-runs/schema";
import { run } from "@factorify/testing/testing";
import { applyApproval, setApproval } from "../../features/factories/use-cases";
import { cancelRun } from "../../features/runs/run-control";
import { registerVerticalPlugin } from "../plugins";
import { factory, failed, t, useWorkflowTest } from "./testing";

useWorkflowTest();
beforeEach(() =>
  run(registerVerticalPlugin(t.db, { id: "more", name: "More", version: "1", rubrics: [], arms: [], factories: [factory("after", { approvalMode: "review_after", unit: { name: "article" } })] })),
);

const closings = (runId: string) =>
  t.db.orm.select().from(runClosings).all().filter((row) => row.run_id === runId).map(({ closing, status, approved_by }) => `${closing} ${status} ${approved_by}`);
const review = (name: string) => ({ kind: "review", name }) as const;

describe("how the work of a run was approved", () => {
  // @spec INV-DUR-074
  it("is by a person, by the factory's rule, by nobody yet, or without any review", () => run(Effect.gen(function* () {
    const byPerson = yield* t.begin("person", "fac");
    yield* byPerson.ask(review("ok"));
    yield* byPerson.waitFor("ok");
    yield* t.decide("person", "ok", "approved");
    expect(yield* (yield* t.take("person")).finish()).toBe("passed");

    const byRule = yield* t.begin("rule", "auto");
    yield* byRule.judge("judge", 95);
    yield* byRule.ask(review("ok"));
    yield* byRule.finish();

    // Below the pass mark, with a blocker, and passed all the same: nobody has looked at it.
    const later = yield* t.begin("later", "after");
    yield* later.judge("judge", 20, 1);
    yield* later.ask(review("ok"));
    yield* later.finish();
    yield* (yield* t.begin("later-without", "after")).finish();

    yield* (yield* t.begin("without", "fac")).finish();

    expect(["person", "rule", "later", "later-without", "without"].flatMap(closings)).toEqual([
      "1 passed person",
      "1 passed rule",
      "1 passed nobody_yet",
      "1 passed nobody_yet",
      "1 passed no_review",
    ]);
  })));

  // @spec INV-DUR-074
  it("is what was so at the last review, whoever approves the factory's work by the end", () => run(Effect.gen(function* () {
    const choose = (factoryId: string, mode: "auto_approve" | "review_after") => setApproval.run(t.deps, { factoryId, mode });
    const early = yield* t.begin("early", "after");
    yield* early.judge("judge", 20);
    yield* early.ask(review("ok"));
    yield* choose("after", "auto_approve");
    yield* early.finish();

    const ruled = yield* t.begin("ruled", "auto");
    yield* ruled.judge("judge", 95);
    yield* ruled.ask(review("ok"));
    yield* choose("auto", "review_after");
    yield* ruled.finish();
    const both = yield* t.begin("both", "auto");
    yield* both.ask(review("first"));
    yield* choose("auto", "auto_approve");
    yield* both.ask(review("second"));
    yield* both.finish();

    // Held for a person, and let go when nobody is asked any more.
    const held = yield* t.begin("held", "fac");
    yield* held.ask(review("ok"));
    yield* held.waitFor("ok");
    yield* choose("fac", "review_after");
    yield* applyApproval.run(t.deps, { factoryId: "fac" });
    yield* (yield* t.take("held")).finish();

    expect(["early", "ruled", "both", "held"].flatMap(closings)).toEqual(["1 passed nobody_yet", "1 passed rule", "1 passed rule", "1 passed nobody_yet"]);
  })));

  // @spec INV-DUR-074
  it("is not said of work that did not pass, and is found anew when a run that was sent back passes again", () => run(Effect.gen(function* () {
    const rejected = yield* t.begin("rejected", "fac");
    yield* rejected.ask(review("ok"));
    yield* rejected.waitFor("ok");
    yield* t.decide("rejected", "ok", "rejected");
    yield* (yield* t.begin("failed", "fac")).finish(failed("no_stock"));
    yield* t.push("cancelled");
    yield* cancelRun.run(t.deps, { runId: "cancelled" });
    expect(["rejected", "failed", "cancelled"].flatMap(closings)).toEqual(["1 rejected null", "1 failed null", "1 cancelled null"]);

    const first = yield* t.begin("twice", "fac");
    yield* first.ask(review("ok"));
    yield* first.waitFor("ok");
    yield* t.decide("twice", "ok", "approved");
    yield* (yield* t.take("twice")).finish();
    yield* t.resume("twice", "write");
    yield* (yield* t.take("twice")).finish();
    expect(closings("twice")).toEqual(["1 passed person", "2 passed no_review"]);
  })));
});
