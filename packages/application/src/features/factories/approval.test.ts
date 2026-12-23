import { PROPOSAL_FACTORY_ID } from "@factorify/optimizer/proposal";
import type { VerticalFactorySpec } from "@factorify/sdk/factory-settings";
import type { Wait } from "@factorify/sdk/protocol";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { execute, failureCode } from "../../platform/testing";
import { registerVerticalPlugin } from "../../workflows/plugins";
import { factory, later, ok, t, useWorkflowTest } from "../../workflows/run-workflow/testing";
import { applyApproval, listFactories, resetApproval, setApproval } from "./use-cases";

useWorkflowTest();

type Choice = Parameters<typeof setApproval.run>[1];
const choose = (mode: Choice["mode"], minScore?: number) => setApproval.run(t.deps, { factoryId: "fac", mode, minScore });
const apply = applyApproval.run;
const approvalOf = (id = "fac") => listFactories.run(t.deps, {}).pipe(Effect.map(({ factories }) => factories.find((each) => each.id === id)?.approval));
/** What happens at every start: the vertical is loaded again, as its code is by then. */
const restart = (over: Partial<VerticalFactorySpec> = {}) => registerVerticalPlugin(t.db, { id: "test", name: "Test", version: "2", rubrics: [], arms: [], factories: [factory("fac", over)] });

const look: Wait = { kind: "review", name: "look" };
const nobodyAsked = "Nobody was asked. A person approves or rejects this factory's work once it is done.";
/** A run that was written, scored if a score is given, and is held for a person. */
const waiting = Effect.fnUntraced(function* (runId: string, score?: number) {
  const run = yield* t.begin(runId);
  if (score !== undefined) yield* run.judge("judge", score);
  yield* run.ask(look);
  expect(yield* run.waitFor("look")).toBe("waiting-human-review");
});
const statuses = (...runIds: ReadonlyArray<string>) => runIds.map((runId) => t.runRow(runId).status);
const pending = () => t.deps.workflow.listPendingApprovals().pipe(Effect.map((gates) => gates.map(({ run_id }) => run_id).sort()));

describe("who approves a factory's work", () => {
  // @spec INV-WF-107
  it("is what its code says until a person chooses, and then what they chose, whatever is loaded", () => Effect.runPromise(Effect.gen(function* () {
    const byCode = { mode: "needs_human_approve", minScore: null } as const;
    expect(yield* approvalOf()).toEqual({ ...byCode, isChosen: false, byCode });
    expect(yield* choose("review_after")).toMatchObject({ ok: true, factoryId: "fac", approval: { mode: "review_after", isChosen: true } });
    yield* restart({ approvalMode: "auto_approve", autoApproveMinScore: 95 });
    const later = { mode: "auto_approve", minScore: 95 } as const;
    expect(yield* approvalOf()).toEqual({ mode: "review_after", minScore: null, isChosen: true, byCode: later });
    expect((yield* resetApproval.run(t.deps, { factoryId: "fac" })).approval).toEqual({ ...later, isChosen: false, byCode: later });
    expect(yield* approvalOf()).toEqual({ ...later, isChosen: false, byCode: later });
    // Another factory's is its own.
    expect(yield* approvalOf("auto")).toMatchObject({ mode: "auto_approve", minScore: 90, isChosen: false });
  })));

  it("has a score only where work passes by itself from one, and none when none is given", () => Effect.runPromise(Effect.gen(function* () {
    yield* restart({ approvalMode: "auto_approve", autoApproveMinScore: 95 });
    expect((yield* choose("auto_approve", 70)).approval).toMatchObject({ minScore: 70 });
    // Not the 95 of the code, which goes with what the code chose.
    expect((yield* choose("auto_approve")).approval).toMatchObject({ mode: "auto_approve", minScore: null, isChosen: true });
    expect(yield* failureCode(choose("review_after", 70))).toBe("bad_request");
    expect(yield* failureCode(execute(t.deps, "factories.setApproval", { factoryId: "fac", mode: "auto_approve", minScore: 101 }))).toBe("bad_request");
    expect(yield* approvalOf()).toMatchObject({ mode: "auto_approve", minScore: null });
  })));

  it("is chosen for a factory that people work with", () => Effect.runPromise(Effect.gen(function* () {
    for (const factoryId of ["nobody", PROPOSAL_FACTORY_ID]) {
      expect(yield* failureCode(setApproval.run(t.deps, { factoryId, mode: "review_after" })), factoryId).toBe("not_found");
      expect(yield* failureCode(resetApproval.run(t.deps, { factoryId })), factoryId).toBe("not_found");
      expect(yield* failureCode(apply(t.deps, { factoryId })), factoryId).toBe("not_found");
    }
  })));

  it("is on record with who changed it to what", () => Effect.runPromise(Effect.gen(function* () {
    for (const change of [choose("auto_approve", 85), resetApproval.run(t.deps, { factoryId: "fac" }), apply(t.deps, { factoryId: "fac" })]) {
      later(1000);
      yield* change;
    }
    const recorded = yield* t.deps.auditLog.page({ limit: 3 });
    expect(recorded.map(({ actor, action, resource_id }) => [actor, action, resource_id]).slice(0, 3)).toEqual(
      ["approval-rule.applied", "approval-rule.reset", "approval-rule.updated"].map((action) => ["operator", action, "fac"]),
    );
    const events = t.db.raw.prepare(`SELECT json_extract(payload_json, '$.mode') AS mode, json_extract(payload_json, '$.minScore') AS score FROM factory_events WHERE event_type = 'approval_rule_updated' ORDER BY rowid`).all();
    expect(events.map((event) => ({ ...event }))).toEqual([{ mode: "auto_approve", score: 85 }, { mode: "needs_human_approve", score: null }]);
  })));
});

describe("a run under way", () => {
  // @spec INV-WF-107
  it("goes by what a person chose from its next review on, and when it ends", () => Effect.runPromise(Effect.gen(function* () {
    const run = yield* t.begin("r1");
    yield* choose("review_after");
    expect(yield* run.ask(look)).toEqual({ state: "ready", outcome: ok({ by: "system:auto_approve", note: nobodyAsked, automatic: true }) });
    yield* run.judge("judge", 10, 1);
    expect(yield* run.finish()).toBe("passed");

    yield* choose("needs_human_approve");
    const next = yield* t.begin("r2");
    yield* next.judge("judge", 10);
    expect(yield* next.finish()).toBe("failed");
  })));
});

describe("the runs that wait for a person already", () => {
  // @spec INV-WF-108
  it("go on waiting when the rule changes, until they are let go", () => Effect.runPromise(Effect.gen(function* () {
    yield* waiting("r1", 90);
    yield* waiting("r2", 20);
    expect(yield* choose("review_after")).toMatchObject({ waiting: 2 });
    expect(statuses("r1", "r2")).toEqual(["waiting-human-review", "waiting-human-review"]);

    expect(yield* apply(t.deps, { factoryId: "fac" })).toEqual({ ok: true, factoryId: "fac", wentOn: 2, waiting: 0 });
    expect([statuses("r1", "r2"), yield* pending()]).toEqual([["queued", "queued"], []]);
    // It gets the answer it would have had, had it asked now, and ends for a person to judge.
    for (const runId of ["r1", "r2"]) {
      const run = yield* t.take(runId);
      expect(yield* run.ask(look)).toEqual({ state: "ready", outcome: ok({ by: "system:auto_approve", note: nobodyAsked, automatic: true }) });
      expect(yield* run.finish()).toBe("passed");
      expect(t.runRow(runId).human_verdict).toBeNull();
    }
    expect(yield* apply(t.deps, { factoryId: "fac" })).toMatchObject({ wentOn: 0, waiting: 0 });
  })));

  // @spec INV-WF-108
  it("are let go only where the rule passes their work", () => Effect.runPromise(Effect.gen(function* () {
    yield* waiting("good", 85);
    yield* waiting("poor", 70);
    yield* waiting("unscored");
    // A person is to look at all of them: nothing is let go.
    expect(yield* apply(t.deps, { factoryId: "fac" })).toMatchObject({ wentOn: 0, waiting: 3 });
    yield* choose("auto_approve", 80);
    expect(yield* apply(t.deps, { factoryId: "fac" })).toMatchObject({ wentOn: 1, waiting: 2 });
    expect(statuses("good", "poor", "unscored")).toEqual(["queued", "waiting-human-review", "waiting-human-review"]);
    expect(yield* pending()).toEqual(["poor", "unscored"]);
    // Those that wait can still be decided.
    yield* t.decide("poor", "look", "approved");
    expect(statuses("poor")).toEqual(["queued"]);
  })));

  // @spec INV-WF-108
  it("are let go with every review they hold, also while a worker still has them, and nobody else's are", () => Effect.runPromise(Effect.gen(function* () {
    const held = yield* t.begin("held");
    yield* held.ask(look);
    yield* held.ask({ kind: "review", name: "sound" });
    yield* held.waitFor("look", "sound");
    const other = yield* t.begin("other", "auto");
    yield* other.judge("judge", 50);
    yield* other.ask(look);
    yield* other.waitFor("look");
    const busy = yield* t.begin("busy");
    yield* busy.ask(look);

    expect(yield* choose("review_after")).toMatchObject({ waiting: 2 });
    expect(yield* apply(t.deps, { factoryId: "fac" })).toMatchObject({ wentOn: 2, waiting: 0 });
    expect(statuses("held", "other", "busy")).toEqual(["queued", "waiting-human-review", "running"]);
    expect(yield* pending()).toEqual(["other"]);
    expect(yield* busy.waitFor("look")).toBe("queued");
    const again = yield* t.take("held");
    for (const name of ["look", "sound"]) expect(yield* again.ask({ kind: "review", name })).toMatchObject({ state: "ready", outcome: { ok: true } });
  })));
});
