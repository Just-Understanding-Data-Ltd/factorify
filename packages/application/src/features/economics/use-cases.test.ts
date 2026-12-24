/** What the work of a factory costs, of runs that go as they do: workers fail or are killed, people send work back, runs start others. */
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { beforeEach } from "vitest";
import { defaultFactorifyConfig } from "@factorify/config";
import { pruneClosedRunHistory } from "@domains/factory-runs";
import { spendEntries } from "@domains/spend/schema";
import type { EntryOutcome, FinishStepInput, StepUsage } from "@factorify/sdk/protocol";
import { run } from "@factorify/testing/testing";
import { failureCode } from "../../platform/testing";
import { sweepControlPlane } from "../../workflows/maintenance";
import { registerVerticalPlugin } from "../../workflows/plugins";
import { factory, failed, later, ok, reopen, review, NEVER_SLOWS, t, T0, useWorkflowTest, type WorkflowTest } from "../../workflows/run-workflow/testing";
import { createAnnotation } from "../annotations/use-cases";
import { cancelRun } from "../runs/run-control";
import { getEconomics } from "./use-cases";

const DAY = 86_400_000;

const press = Effect.suspend(() =>
  registerVerticalPlugin(t.db, {
    id: "press",
    name: "Press",
    version: "1",
    rubrics: [],
    factories: [
      factory("articles", { unit: { name: "approved article" } }),
      factory("pictures", { unit: { name: "picture" } }),
      factory("ruled", { approvalMode: "auto_approve", autoApproveMinScore: 90, unit: { name: "article" } }),
      factory("trusted", { approvalMode: "review_after", unit: { name: "article" } }),
    ],
    arms: [
      { id: "arm-dry", factoryId: "articles", slug: "dry", status: "active", configJson: "{}" },
      { id: "arm-warm", factoryId: "articles", slug: "warm", status: "retired", configJson: "{}" },
      { id: "arm-pictures", factoryId: "pictures", slug: "only", status: "active", configJson: "{}" },
    ],
  }),
);

useWorkflowTest(() => NEVER_SLOWS);
beforeEach(() => run(press));

const picture = (name: string, factoryId = "pictures") => ({ kind: "child", name, factoryId, title: name, input: { name } }) as const;

type Attempt = Effect.Success<ReturnType<WorkflowTest["take"]>>;

/** A step that costs this much, of a worker that says what it needs, and so is new enough to say what it used. */
const work = (attempt: Attempt, name: string, costMillicents = 0, { outcome = ok(name), ...more }: Partial<FinishStepInput> & { readonly outcome?: EntryOutcome } = {}) =>
  attempt.startStep(name, "step", { needs: [] }).pipe(Effect.andThen(attempt.finishStep(name, outcome, { costMillicents, providerId: "a-shop", ...more })));

const begin = (runId: string, factoryId = "articles") => t.push(runId, factoryId).pipe(Effect.andThen(t.take(runId)));

/** Ask for a review, put the run down for it, and decide. */
const decide = (attempt: Attempt, decision: "approved" | "rejected" | "rewind", rewindToStage?: string) =>
  attempt.ask(review("ok")).pipe(
    Effect.andThen(attempt.waitFor("ok")),
    Effect.andThen(t.decide(attempt.runId, "ok", decision, rewindToStage === undefined ? {} : { rewindToStage })),
  );

const childOf = (runId: string, name: string) => t.entries(runId).pipe(Effect.map((all) => all.filter((entry) => entry.name === name).at(-1)?.childRunId ?? ""));
/** A run at the picture it asks for, and the run that makes that one. */
const withPicture = (parent: Attempt, name = "cover", factoryId = "pictures") =>
  parent.ask(picture(name, factoryId)).pipe(
    Effect.andThen(parent.waitFor(name)),
    Effect.andThen(childOf(parent.runId, name)),
    Effect.flatMap((childRunId) => t.take(childRunId)),
  );

/** Nobody heard of the worker again, and its lease ran out. The run is ready for another. */
const killed = Effect.suspend(() => {
  later(3_600_000);
  return sweepControlPlane(t.deps, new Date()).pipe(
    Effect.andThen(Effect.sync(() => later(defaultFactorifyConfig.retry.maxIntervalSec * 1000))),
    Effect.andThen(t.register("w1")),
  );
});

const ledgerOf = (factoryId: string) =>
  t.db.orm.select().from(spendEntries).all().filter((row) => row.factory_id === factoryId).reduce((all, { millicents }) => all + millicents, 0);

/** What a factory's runs cost. Without days, all that the ledger holds of it is on one of the lines, whatever else a test looks at. */
const costs = (factoryId = "articles", asked: Partial<Parameters<typeof getEconomics.run>[1]> = {}) =>
  getEconomics.run(t.deps, { factoryId, timeZone: "UTC", ...asked }).pipe(
    Effect.tap(({ own, spentMillicents }) =>
      Effect.sync(() => {
        if (Object.keys(asked).length > 0) return;
        const lines = [own.making, own.rework, own.scrap, own.stopped, own.open].map(({ billed }) => billed ?? 0);
        expect([lines.reduce((sum, each) => sum + each, 0), (own.total.billed ?? 0) + (own.open.billed ?? 0), spentMillicents]).toEqual(Array.from({ length: 3 }, () => ledgerOf(factoryId)));
      }),
    ),
  );

describe("what one good unit cost", () => {
  // @spec INV-DUR-075
  it.effect("is what stands of the work and what was done again after a reviewer sent it back", () => Effect.gen(function* () {
    const first = yield* begin("a");
    yield* work(first, "outline", 5);
    yield* work(first, "write", 40);
    yield* decide(first, "rewind", "write");
    const second = yield* t.take("a");
    yield* work(second, "write", 35);
    yield* decide(second, "approved");
    const third = yield* t.take("a");
    yield* work(third, "print", 53);
    expect(yield* third.finish()).toBe("passed");

    expect(yield* costs()).toMatchObject({
      factoryId: "articles",
      unit: "approved article",
      runs: { good: 1, open: 0 },
      units: { made: 1, approvedByPerson: 1 },
      making: { billed: 93, tries: 3 },
      rework: { billed: 40, tries: 1 },
      perUnit: { making: { billed: 93 }, rework: { billed: 40 }, scrap: { billed: 0 }, total: { billed: 133 } },
    });
  }));

  // @spec INV-DUR-075
  it.effect("goes when the run is sent back from its end and fails: everything it cost is scrap, and while it goes on it is open", () => Effect.gen(function* () {
    const first = yield* begin("a");
    yield* work(first, "write", 93);
    yield* first.finish();
    yield* createAnnotation.run(t.deps, { runId: "a", factoryId: "articles", reviewer: "alice", verdict: "bad" });
    yield* t.resume("a", "write");
    expect(yield* costs()).toMatchObject({ runs: { good: 0, open: 1 }, units: { made: 0 }, perUnit: null, total: { billed: 0 }, open: { billed: 93 } });

    const again = yield* t.take("a");
    yield* work(again, "write", 35);
    expect(yield* costs()).toMatchObject({ open: { billed: 128, tries: 2 } });
    yield* again.finish(failed("no_stock"));
    expect(yield* costs()).toMatchObject({ runs: { scrap: 1, open: 0 }, units: { made: 0 }, scrap: { billed: 128 }, total: { billed: 128 }, perUnit: null });

    // It carries on from what it has, and that is what the unit took to make.
    yield* t.resume("a");
    yield* (yield* t.take("a")).finish();
    expect(yield* costs()).toMatchObject({ units: { made: 1 }, making: { billed: 35 }, rework: { billed: 93 }, scrap: { billed: 0 }, perUnit: { total: { billed: 128 } } });
  }));

  // @spec INV-DUR-075
  it.effect("holds the tries that failed, were stopped or were cut off, whenever their cost was told, and says which nobody told of", () => Effect.gen(function* () {
    const fails = yield* begin("a");
    yield* work(fails, "print", 7, { outcome: failed("jam"), retryable: true });
    yield* fails.retry("print", { signature: "jam", message: "jam" });
    later(3_600_000);

    const stops = yield* t.take("a");
    yield* stops.startStep("print", "step", { needs: [] });
    yield* stops.stopStep("print", 3, { durationMs: 10 });
    yield* killed;

    const late = yield* t.take("a");
    yield* late.startStep("print", "step", { needs: [] });
    yield* killed;

    const silent = yield* t.take("a");
    expect(yield* t.code(late.finishStep("print", ok(), { costMillicents: 4 }))).toBe("conflict");
    yield* silent.startStep("print", "step", { needs: [] });
    yield* killed;

    const last = yield* t.take("a");
    yield* work(last, "print", 20);
    yield* last.finish();
    expect(yield* costs()).toMatchObject({
      making: { billed: 20, tries: 1, unpriced: { billed: 0 } },
      rework: { billed: 14, tries: 4, unpriced: { billed: 1, listPrice: 1 } },
      total: { tries: 5, unpriced: { billed: 1 } },
    });
  }));

  // @spec INV-DUR-075
  it.effect("takes each thing that a step bought and noted by itself, so what a later try did not buy again was no rework", () => Effect.gen(function* () {
    const first = yield* begin("a");
    yield* first.startStep("film", "step", { needs: [] });
    yield* work(first, "film##shot-1", 100);
    yield* killed;
    const second = yield* t.take("a");
    yield* second.startStep("film", "step", { needs: [] });
    yield* work(second, "film##shot-2", 100);
    yield* work(second, "film##shot-2-paid", -10);
    yield* second.finishStep("film", ok(), { costMillicents: 6 });
    yield* second.finish();
    expect(yield* costs()).toMatchObject({ making: { billed: 196, tries: 1 }, rework: { billed: null, tries: 1, unpriced: { billed: 1 } }, perUnit: { total: { billed: 196 } } });

    // Cut again from the shots there are.
    yield* t.resume("a", "film");
    const third = yield* t.take("a");
    yield* work(third, "film", 8);
    yield* third.finish();
    expect(yield* costs()).toMatchObject({ making: { billed: 198, tries: 1 }, rework: { billed: 6, tries: 2 }, perUnit: { total: { billed: 204 } } });
  }));

  // @spec INV-DUR-075
  it.effect("has what a step bought before it was sent back as rework once the step bought it anew", () => Effect.gen(function* () {
    /** The step `film`, with a shot that it buys for this much, or with those it has. */
    const film = Effect.fnUntraced(function* (attempt: Attempt, shotMillicents?: number) {
      yield* attempt.startStep("film", "step", { needs: [] });
      if (shotMillicents !== undefined) yield* work(attempt, `film##shot-${attempt.attempt}`, shotMillicents);
      yield* attempt.finishStep("film", ok(), { costMillicents: 1 });
    });
    const first = yield* begin("a");
    yield* film(first, 100);
    yield* decide(first, "rewind", "film");
    const second = yield* t.take("a");
    yield* film(second, 90);
    yield* second.finish();
    expect(yield* costs()).toMatchObject({ making: { billed: 91, tries: 1 }, rework: { billed: 101, tries: 1 }, perUnit: { total: { billed: 192 } } });

    // The same when an operator, or the factory's supervisor, asks for that step again.
    yield* t.resume("a", "film");
    const third = yield* t.take("a");
    yield* film(third, 80);
    // Cut again from the shot that the reviewer liked, which was paid for once.
    yield* decide(third, "rewind", "film");
    const fourth = yield* t.take("a");
    yield* film(fourth);
    yield* fourth.finish();
    expect(yield* costs()).toMatchObject({ making: { billed: 81, tries: 1 }, rework: { billed: 193, tries: 3 }, perUnit: { total: { billed: 274 } } });
  }));

  // @spec INV-DUR-075
  it.effect("has no rework in what a step had bought when it failed, for its next try goes on with that and buys the rest", () => Effect.gen(function* () {
    const first = yield* begin("a");
    yield* first.startStep("film", "step", { needs: [] });
    yield* work(first, "film##shot-1", 100);
    yield* first.finishStep("film", failed("no_stock"), { costMillicents: 1 });
    yield* first.finish(failed("no_stock"));
    yield* t.resume("a");
    const second = yield* t.take("a");
    yield* second.startStep("film", "step", { needs: [] });
    yield* work(second, "film##shot-2", 90);
    yield* second.finishStep("film", ok(), { costMillicents: 2 });
    yield* second.finish();
    expect(yield* costs()).toMatchObject({ making: { billed: 192, tries: 1 }, rework: { billed: 1, tries: 1 } });
  }));

  // @spec INV-DUR-075
  it.effect("is only of what a person has not called bad since, and what nobody has looked at yet is told apart", () => Effect.gen(function* () {
    const say = (runId: string, verdict: "good" | "bad") => createAnnotation.run(t.deps, { runId, factoryId: "trusted", reviewer: "alice", verdict });
    for (const runId of ["a", "b"]) {
      const attempt = yield* begin(runId, "trusted");
      yield* work(attempt, "write", 50);
      yield* attempt.ask(review("ok"));
      expect(yield* attempt.finish()).toBe("passed");
    }
    expect(yield* costs("trusted")).toMatchObject({ units: { made: 2, approvedByPerson: 0, approvedByRule: 0, notJudgedYet: 2 }, perUnit: { total: { billed: 50 } } });
    yield* say("a", "good");
    expect(yield* costs("trusted")).toMatchObject({ units: { made: 2, approvedByPerson: 1, notJudgedYet: 1 } });
    yield* say("b", "bad");
    expect(yield* costs("trusted")).toMatchObject({ runs: { good: 1, scrap: 1 }, units: { made: 1, approvedByPerson: 1, notJudgedYet: 0 }, scrap: { billed: 50 }, perUnit: { scrap: { billed: 50 }, total: { billed: 100 } } });
    // Somebody who thinks again brings it back.
    yield* say("b", "good");
    expect(yield* costs("trusted")).toMatchObject({ runs: { good: 2, scrap: 0 }, units: { made: 2, approvedByPerson: 2 }, perUnit: { total: { billed: 50 } } });
  }));

  // @spec INV-DUR-075
  it.effect("says who approved it: a person, the factory's rule, or nobody because nothing asks", () => Effect.gen(function* () {
    const ruled = yield* begin("r", "ruled");
    yield* ruled.judge("judge", 95);
    yield* ruled.ask(review("ok"));
    yield* ruled.finish();
    yield* (yield* begin("r-2", "ruled")).finish();
    expect(yield* costs("ruled")).toMatchObject({ units: { made: 2, approvedByPerson: 0, approvedByRule: 1, notJudgedYet: 0, noReview: 1 } });
  }));

  // @spec INV-DUR-075
  it.effect("holds what runs cost that were rejected, failed or were cancelled, of which only the last is no scrap", () => Effect.gen(function* () {
    const good = yield* begin("good");
    yield* work(good, "write", 100);
    yield* good.finish();
    const rejected = yield* begin("rejected");
    yield* work(rejected, "write", 30);
    yield* decide(rejected, "rejected");
    const broken = yield* begin("broken");
    yield* work(broken, "write", 20);
    yield* broken.finish(failed("no_stock"));
    const cancelled = yield* begin("cancelled");
    yield* work(cancelled, "write", 7);
    yield* cancelled.ask(review("ok"));
    yield* cancelled.waitFor("ok");
    yield* cancelRun.run(t.deps, { runId: "cancelled" });
    expect(yield* costs()).toMatchObject({
      runs: { good: 1, scrap: 2, stopped: 1 },
      making: { billed: 100 },
      scrap: { billed: 50 },
      stopped: { billed: 7 },
      perUnit: { making: { billed: 100 }, scrap: { billed: 50 }, stopped: { billed: 7 }, total: { billed: 157 } },
    });
  }));

  it.effect("is not told of a factory that does not say what a run makes, and is no number while nothing was made", () => Effect.gen(function* () {
    const plain = yield* begin("a", "fac");
    yield* work(plain, "write", 9);
    yield* plain.finish();
    expect(yield* costs("fac")).toMatchObject({ unit: null, units: null, perUnit: null, making: { billed: 9 } });
    expect(yield* costs()).toMatchObject({ unit: "approved article", units: { made: 0 }, perUnit: null, arms: [], runs: { good: 0 }, total: { billed: 0, tries: 0 } });
    expect(yield* failureCode(getEconomics.run(t.deps, { factoryId: "gone", timeZone: "UTC" }))).toBe("not_found");
  }));
});

describe("what is not known", () => {
  const usage = (over: Partial<StepUsage>): StepUsage => ({ providerId: "claude", authMode: "oauth", ok: true, durationMs: 5, ...over });

  // @spec INV-DUR-075
  it.effect("is told as such and never as free, beside what a subscription covered at its list price", () => Effect.gen(function* () {
    const attempt = yield* begin("a");
    yield* work(attempt, "write", 0, { usage: [usage({ listPriceMillicents: 700 })] });
    yield* work(attempt, "check", 0, { usage: [usage({ providerId: "codex" })] });
    yield* attempt.finish();
    expect(yield* costs()).toMatchObject({
      making: { billed: 0, listPrice: 700, machine: null, tries: 2, unpriced: { billed: 0, listPrice: 1, machine: 2 } },
      perUnit: { total: { billed: 0, listPrice: 700, machine: null } },
    });

    const keyed = yield* begin("b", "pictures");
    yield* work(keyed, "paint", 0, { usage: [usage({ providerId: "codex", authMode: "api_key" })] });
    yield* keyed.finish();
    expect(yield* costs("pictures")).toMatchObject({ making: { billed: null, listPrice: null, unpriced: { billed: 1, listPrice: 1 } }, perUnit: { total: { billed: null } } });
  }));

  // @spec INV-DUR-075
  it.effect("is what the steps of an older worker used, which tells only what was paid", () => Effect.gen(function* () {
    const attempt = yield* begin("a");
    yield* attempt.step("outline");
    yield* attempt.startStep("write");
    yield* attempt.finishStep("write", ok(), { costMillicents: 12 });
    yield* attempt.finish();
    expect(yield* costs()).toMatchObject({ making: { billed: 12, listPrice: 12, tries: 2, unpriced: { billed: 1, listPrice: 2 } } });
  }));
});

describe("runs that start others", () => {
  // @spec INV-DUR-076
  it.effect("cost what the runs below them did too, and each run is counted once by its own factory", () => Effect.gen(function* () {
    const parent = yield* begin("a");
    yield* work(parent, "write", 50);
    const cover = yield* withPicture(parent);
    yield* work(cover, "paint", 30);
    yield* cover.finish();
    const again = yield* t.take("a");
    yield* work(again, "print", 5);
    yield* again.finish();
    const articles = yield* costs();
    expect(articles).toMatchObject({ runs: { good: 1 }, units: { made: 1 }, making: { billed: 85, tries: 3 }, perUnit: { total: { billed: 85 } } });
    expect(articles.own).toMatchObject({ runs: { good: 1 }, making: { billed: 55, tries: 2 }, total: { billed: 55 } });
    expect(yield* costs("pictures")).toMatchObject({ runs: { good: 1 }, units: { made: 1 }, making: { billed: 30 }, perUnit: { total: { billed: 30 } }, own: { total: { billed: 30 } } });
  }));

  // @spec INV-DUR-076
  it.effect("lose what was made for them when they fail, though for the factory that made it that was good", () => Effect.gen(function* () {
    const parent = yield* begin("a");
    const cover = yield* withPicture(parent);
    yield* work(cover, "paint", 30);
    yield* cover.finish();
    expect(yield* costs()).toMatchObject({ runs: { open: 1 }, open: { billed: 30 } });
    yield* (yield* t.take("a")).finish(failed("no_stock"));
    expect(yield* costs()).toMatchObject({ runs: { scrap: 1 }, scrap: { billed: 30 }, own: { scrap: { billed: 0, tries: 0 } }, perUnit: null });
    expect(yield* costs("pictures")).toMatchObject({ runs: { good: 1 }, making: { billed: 30 }, perUnit: { total: { billed: 30 } } });
  }));

  // @spec INV-DUR-076
  it.effect("had work done again when a run below them failed and another took its place", () => Effect.gen(function* () {
    const parent = yield* begin("a");
    const cover = yield* withPicture(parent);
    yield* work(cover, "paint", 30);
    yield* cover.finish(failed("smudged"));
    const other = yield* withPicture(yield* t.take("a"), "other");
    yield* work(other, "paint", 20);
    yield* other.finish();
    yield* (yield* t.take("a")).finish();
    expect(yield* costs()).toMatchObject({ units: { made: 1 }, making: { billed: 20 }, rework: { billed: 30 }, scrap: { billed: 0 }, perUnit: { total: { billed: 50 } } });
    expect(yield* costs("pictures")).toMatchObject({ runs: { good: 1, scrap: 1 }, making: { billed: 20 }, scrap: { billed: 30 }, perUnit: { total: { billed: 50 } } });
  }));

  // @spec INV-DUR-076
  it.effect("had a good one done again when they were sent back past it, which then is none of what its factory made", () => Effect.gen(function* () {
    const parent = yield* begin("a");
    yield* work(parent, "write", 10);
    const cover = yield* withPicture(parent);
    yield* work(cover, "paint", 30);
    yield* cover.finish();
    yield* decide(yield* t.take("a"), "rewind", "write");
    const again = yield* t.take("a");
    yield* work(again, "write", 11);
    const next = yield* withPicture(again);
    expect(next.runId).not.toBe(cover.runId);
    yield* work(next, "paint", 31);
    yield* next.finish();
    yield* (yield* t.take("a")).finish();
    expect(yield* costs()).toMatchObject({ units: { made: 1 }, making: { billed: 42 }, rework: { billed: 40 }, own: { making: { billed: 11 }, rework: { billed: 10 } } });
    expect(yield* costs("pictures")).toMatchObject({ runs: { good: 1, replaced: 1 }, units: { made: 1 }, making: { billed: 31 }, rework: { billed: 30 }, perUnit: { total: { billed: 61 } } });
  }));

  // @spec INV-DUR-076
  it.effect("keep one that goes on where it had failed, with what it had done by then", () => Effect.gen(function* () {
    const parent = yield* begin("a");
    const cover = yield* withPicture(parent);
    yield* work(cover, "sketch", 3);
    yield* work(cover, "paint", 30, { outcome: failed("smudged") });
    yield* cover.finish(failed("smudged"));
    yield* (yield* t.take("a")).finish(failed("child_failed"));
    yield* t.resume("a");
    const goesOn = yield* withPicture(yield* t.take("a"));
    expect(goesOn.runId).toBe(cover.runId);
    yield* work(goesOn, "paint", 31);
    yield* goesOn.finish();
    yield* (yield* t.take("a")).finish();
    expect(yield* costs()).toMatchObject({ units: { made: 1 }, making: { billed: 34 }, rework: { billed: 30 } });
    expect(yield* costs("pictures")).toMatchObject({ runs: { good: 1, replaced: 0 }, making: { billed: 34 }, rework: { billed: 30 } });
  }));

  // @spec INV-DUR-076
  it.effect("make one unit together with runs of the same factory that they start, and leave out one that still goes on", () => Effect.gen(function* () {
    const parent = yield* begin("a");
    yield* work(parent, "write", 1);
    const part = yield* withPicture(parent, "part", "articles");
    yield* work(part, "write", 2);
    const cover = yield* withPicture(part);
    yield* work(cover, "paint", 4);
    yield* cover.finish();
    yield* (yield* t.take(part.runId)).finish();
    const last = yield* t.take("a");
    yield* last.ask({ ...picture("poster"), parentClosePolicy: "abandon" });
    yield* last.finish();
    yield* work(yield* t.take(yield* childOf("a", "poster")), "paint", 8);
    expect(yield* costs()).toMatchObject({
      runs: { good: 1, open: 0 },
      units: { made: 1 },
      making: { billed: 7 },
      open: { billed: 8 },
      perUnit: { total: { billed: 7 } },
      own: { runs: { good: 2 }, making: { billed: 3 }, open: { billed: 0 } },
    });
    expect(yield* costs("pictures")).toMatchObject({ runs: { good: 1, open: 1 }, making: { billed: 4 }, open: { billed: 8 } });
  }));
});

// The journal of a closed run is deleted after 90 days, and its events are not.
// @spec INV-DUR-075
it.effect("tells the same of runs whose history was deleted", () => Effect.gen(function* () {
  const first = yield* begin("a");
  yield* work(first, "write", 40);
  yield* first.ask(picture("cover"));
  yield* first.waitFor("cover");
  const cover = yield* t.take((yield* t.entries("a")).at(-1)?.childRunId ?? "");
  yield* work(cover, "paint", 9);
  yield* cover.finish();
  yield* decide(yield* t.take("a"), "rewind", "write");
  const second = yield* t.take("a");
  yield* work(second, "write", 35, { usage: [{ providerId: "claude", authMode: "oauth", ok: true, listPriceMillicents: 600, durationMs: 5 }] });
  yield* second.finish();
  const before = [yield* costs(), yield* costs("pictures")];
  expect(before).toMatchObject([
    { units: { made: 1 }, making: { billed: 35, listPrice: 635 }, rework: { billed: 49 } },
    { units: { made: 0 }, runs: { replaced: 1 }, rework: { billed: 9 } },
  ]);

  later(91 * DAY);
  yield* pruneClosedRunHistory(t.db.orm, { now: new Date(), retainDays: 90, batchSize: 50 });
  expect([yield* t.entries("a"), yield* t.entries(cover.runId)]).toEqual([[], []]);
  expect([yield* costs(), yield* costs("pictures")]).toEqual(before);
}));

describe("which runs", () => {
  const made = Effect.fnUntraced(function* (runId: string, cost: number, armId?: string) {
    yield* t.deps.queueAndon.pushBatch("default", { factoryId: "articles", items: [{ runId, title: runId, payloadJson: "{}" }], ...(armId === undefined ? {} : { armId }) });
    const attempt = yield* t.take(runId);
    yield* work(attempt, "write", cost);
    yield* attempt.finish();
  });
  const billed = (answer: Effect.Success<ReturnType<typeof costs>>) => [answer.total.billed, answer.own.total.billed, answer.spentMillicents];

  // @spec INV-DUR-077
  it.effect("are those that started in the days asked for, where these begin and end in that time zone, with all that they cost since", () => Effect.gen(function* () {
    // Noon in London on the 1st of June is T0 and an hour.
    yield* made("noon", 1);
    later(11 * 3_600_000 + 30 * 60_000);
    // Half past eleven in the evening in UTC, and the next day in London.
    const late = yield* begin("late");
    yield* work(late, "write", 10);
    yield* decide(late, "rewind", "write");
    later(DAY);
    const again = yield* t.take("late");
    yield* work(again, "write", 100);
    yield* again.finish();

    const on = (from: string | undefined, to: string | undefined, timeZone = "UTC") => costs("articles", { timeZone, ...(from ? { from } : {}), ...(to ? { to } : {}) }).pipe(Effect.map(billed));
    expect(new Date(T0).toISOString().slice(0, 10)).toBe("2026-06-01");
    expect(yield* on("2026-06-01", "2026-06-01")).toEqual([111, 111, 11]);
    expect(yield* on("2026-06-02", "2026-06-02")).toEqual([0, 0, 100]);
    expect(yield* on("2026-06-01", "2026-06-01", "Europe/London")).toEqual([1, 1, 1]);
    expect(yield* on("2026-06-02", undefined, "Europe/London")).toEqual([110, 110, 110]);
    expect(yield* on(undefined, "2026-06-01")).toEqual([111, 111, 11]);
    expect(yield* on(undefined, undefined)).toEqual([111, 111, 111]);

    expect(yield* failureCode(costs("articles", { from: "2026-06-02", to: "2026-06-01" }))).toBe("bad_request");
    expect(yield* failureCode(costs("articles", { timeZone: "Mars/Olympus" }))).toBe("bad_request");
  }));

  // @spec INV-DUR-077
  it.effect("are not the others that the same run started on another day", () => Effect.gen(function* () {
    const cover = yield* withPicture(yield* begin("a"));
    yield* work(cover, "paint", 3);
    yield* cover.finish();
    later(DAY);
    const poster = yield* withPicture(yield* t.take("a"), "poster");
    yield* work(poster, "paint", 4);
    yield* poster.finish();
    expect(billed(yield* costs("pictures", { to: "2026-06-01" }))).toEqual([3, 3, 3]);
    expect(billed(yield* costs("pictures", { from: "2026-06-02" }))).toEqual([4, 4, 4]);
    expect(yield* costs()).toMatchObject({ runs: { open: 1 }, open: { billed: 7 } });
  }));

  // @spec INV-DUR-077
  it.effect("are told arm by arm, whichever of its two names a run has, or are those of one", () => Effect.gen(function* () {
    yield* made("a", 10, "arm-dry");
    yield* made("b", 20, "dry");
    yield* made("c", 40, "warm");
    // As it stood in a run of long ago.
    t.db.raw.exec(`UPDATE factory_runs SET arm_id = 'dry' WHERE id = 'b'`);
    const all = yield* costs();
    expect(all).toMatchObject({ units: { made: 3 }, total: { billed: 70 } });
    expect(all.arms).toMatchObject([
      { armId: "arm-dry", units: { made: 2 }, total: { billed: 30 }, perUnit: { total: { billed: 15 } } },
      { armId: "arm-warm", units: { made: 1 }, total: { billed: 40 }, perUnit: { total: { billed: 40 } } },
    ]);
    for (const armId of ["arm-dry", "dry"]) {
      const one = yield* costs("articles", { armId });
      expect([...billed(one), one.arms.map((arm) => arm.armId)]).toEqual([30, 30, 30, ["arm-dry"]]);
    }
    expect(yield* failureCode(costs("articles", { armId: "arm-pictures" }))).toBe("not_found");
  }));
});

// Far more runs than are read at a time, some of which start others.
it.effect("adds up any number of runs", () => Effect.gen(function* () {
  yield* reopen(NEVER_SLOWS);
  yield* press;
  const at = new Date(T0).toISOString();
  t.db.raw
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
       INSERT INTO factory_runs (id, factory_id, queue_id, title, input_sha256, manifest_json, status, created_at, updated_at, parent_run_id, parent_stage_id, root_run_id, depth)
       SELECT 'r' || i, IIF(i % 3 = 0, 'pictures', 'articles'), 'default', 'r' || i, 'sha' || i, '{}', 'passed', ?, ?, IIF(i % 3 = 0, 'r' || (i - 1), NULL), IIF(i % 3 = 0, 'cover', NULL), IIF(i % 3 = 0, 'r' || (i - 1), NULL), IIF(i % 3 = 0, 1, 0) FROM n`,
    )
    .run(at, at);
  t.db.raw
    .prepare(
      `INSERT INTO spend_entries (id, run_id, queue_id, factory_id, provider_id, cost_kind, millicents, created_at)
       SELECT 'spd_' || id || '_a1_write', id, 'default', factory_id, 'a-shop', 'billed', 10, ? FROM factory_runs`,
    )
    .run(at);
  expect(yield* costs()).toMatchObject({ runs: { good: 800 }, units: { made: 800, noReview: 800 }, total: { billed: 12_000, tries: 1_200 }, own: { total: { billed: 8_000 } }, perUnit: { total: { billed: 15 } } });
  expect(yield* costs("pictures")).toMatchObject({ units: { made: 400 }, total: { billed: 4_000 }, perUnit: { total: { billed: 10 } } });
}));
