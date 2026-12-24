/** Two results side by side: how a reviewer gets there, what they answer, and what becomes of the two. */
import type { Comparison, ComparisonOutcome } from "@factorify/sdk/protocol";
import { CompareEvents, ReviewEvents, standardComparison, standardPage } from "@factorify/sdk/review";
import { compareProps, reviewProps, type TestReview } from "@factorify/sdk/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { CompareWith, CompareWithEvents } from "./components/compare-with";
import { ComparisonResult, ComparisonResultEvents } from "./components/comparison-result";
import { RunComparison, RunComparisonEvents } from "./components/run-comparison";
import { RunReview, RunReviewEvents } from "./components/run-review";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { AnswerComparisonCommand, DecideComparedCommand, OpenComparisonCommand } from "./queries";
import { openComparisonPage, openRun } from "../../lib/routes";
import { anyAnswer, button, choice, escaped } from "../../testing";
import { busy, runRow } from "../../testing/fixtures";

const { text } = Locator;

const run = (id: string, over: Partial<ComparisonOutcome["a"]> = {}): ComparisonOutcome["a"] => ({
  id, status: "waiting-human-review", ended: false, armId: "warm", version: "1.0.0", score: 80, costMillicents: 120_000, createdAt: "2026-12-21T09:00:00.000Z", approvalId: `appr_${id}`, verdict: null, wentOn: false, ...over,
});
const outcome = (over: Partial<ComparisonOutcome> = {}): ComparisonOutcome => ({
  better: "a", reviewer: "operator", answeredAt: "2026-12-22T09:00:00.000Z", a: run("one"), b: run("two", { armId: "cold" }), differences: [], toJudge: 0, ...over,
});

describe("a run whose page shows two at once", () => {
  const blind: TestReview = { run: { title: "Tides", status: "waiting-human-review" }, compareWith: "run_9", settings: { mode: "blind-comparison" } };
  const open = (over: TestReview = {}, others: ReadonlyArray<string> = ["run_9", "run_2"]) =>
    HtmlScene.start(RunReview, { runId: "run_1", place: "1 of 3", others }).loaded("subject", reviewProps({ ...blind, ...over }));
  const paired = (over?: TestReview, others?: ReadonlyArray<string>) => open(over, others).resolve(OpenComparisonCommand, { ok: true, comparisonId: "cmp_1", created: true });
  /** The run is on its own page: what is pressed there counts. */
  const shownAlone = (scene: ReturnType<typeof open>) => scene.childEmit(standardPage.component, "0", ReviewEvents.Skipped()).emitted(RunReviewEvents.WentOn({ runId: "run_9" }));

  it("is put next to another of its title, and shows nothing of itself", () => {
    open()
      .expectHas(OpenComparisonCommand.make({ runId: "run_1", withRunId: "run_9" }).pipe(anyAnswer))
      .expect(Locator.tag("header")).toHaveText(/^Tidesfactory1 of 3/)
      .expect(button("Open the run")).toBeAbsent()
      .expect(text("Your verdict")).toBeAbsent()
      .resolve(OpenComparisonCommand, { ok: true, comparisonId: "cmp_1", created: false })
      .childEmit(RunComparison, "cmp_1", RunComparisonEvents.WentOn())
      // Not to the other of the two, which would open the same comparison again.
      .emitted(RunReviewEvents.WentOn({ runId: "run_2" }));
  });

  it("stays compared once it is answered, though it has no other to be compared with any more", () => {
    paired().loaded("subject", reviewProps({ ...blind, compareWith: null })).expectNone().childEmit(RunComparison, "cmp_1", RunComparisonEvents.WentOn()).emitted(RunReviewEvents.WentOn({ runId: "run_9" }));
  });

  it("says so when there is nothing to go on to", () => {
    paired({}, ["run_9"]).childEmit(RunComparison, "cmp_1", RunComparisonEvents.WentOn()).sent(ToastProvider, toast.info({ id: "review-next", title: "There is no other run to go on to" }));
  });

  it("can be seen by itself", () => {
    shownAlone(paired().click(button("Show one at a time")).expect(button("Open the run")).toExist());
    shownAlone(open().fail(OpenComparisonCommand, busy).sent(ToastProvider, toast.error({ id: "review-err", title: "It can't be compared, so it is shown by itself", description: "Busy" })));
  });

  it("is reviewed by itself when it has no other, and says when one is on its way", () => {
    shownAlone(open({ compareWith: null, stillMaking: 1 }).expectNone().expect(HtmlLocator.role("alert")).toHaveText(/1 more of this title is still being made/));
    open({ compareWith: null }).expect(HtmlLocator.role("alert")).toBeAbsent();
  });

  it("stays by itself once a reviewer has begun on it, and says when the other is there", () => {
    shownAlone(open({ compareWith: null, stillMaking: 1 }).loaded("subject", reviewProps(blind)).expectNone().expect(HtmlLocator.role("alert")).toHaveText(/Another of this title is there now/));
  });

  it("is done with once compared, and the third of its title comes next", () => {
    paired({}, ["run_9", "run_3"]).loaded("subject", reviewProps({ ...blind, compareWith: "run_3" })).props({ runId: "run_1", place: "1 of 2", others: ["run_3"] })
      .childEmit(RunComparison, "cmp_1", RunComparisonEvents.WentOn()).emitted(RunReviewEvents.WentOn({ runId: "run_3" }));
  });

  it("is reviewed by itself where the page shows one at a time", () => {
    shownAlone(open({ settings: { mode: "single" } }).expectNone());
  });
});

describe("two results side by side", () => {
  const { sending: _, ...compared } = compareProps({ a: { show: "One" }, b: { show: "Two" } });
  const comparison = (over: Partial<Comparison> = {}): Comparison => ({ ...compared, outcome: null, ...over });
  const open = (over: Partial<Comparison> = {}) => HtmlScene.start(RunComparison, { comparisonId: "cmp_1" }).loaded("comparison", comparison(over));
  const page = standardComparison.component;
  const answered = CompareEvents.Answered({ better: "a", b: { note: "Odd hands" } });

  it("sends which is better, and then shows which is which", () => {
    open()
      .childEmit(page, answered)
      .expectHas(AnswerComparisonCommand.make({ comparisonId: "cmp_1", better: "a", b: { note: "Odd hands" } }).pipe(anyAnswer))
      .resolve(AnswerComparisonCommand, { ok: true, comparison: comparison({ outcome: outcome() }) })
      .loaded("comparison", comparison({ outcome: outcome() }))
      .childEmit(ComparisonResult, ComparisonResultEvents.Done())
      .emitted(RunComparisonEvents.WentOn());
  });

  it("sends an answer once, and keeps the page when it is not saved", () => {
    const { pending } = open().childEmit(page, answered).keepPending(AnswerComparisonCommand).childEmit(page, answered);
    expect(pending).toHaveLength(1);
    open().childEmit(page, answered).fail(AnswerComparisonCommand, busy).sent(ToastProvider, toast.error({ id: "review-err", title: "Your answer was not saved", description: "Busy" })).childEmit(page, CompareEvents.Skipped()).emitted(RunComparisonEvents.WentOn());
  });

  it("goes on without an answer", () => {
    open().childEmit(page, CompareEvents.Skipped()).emitted(RunComparisonEvents.WentOn());
  });

  it("says why when it can't be read", () => {
    HtmlScene.start(RunComparison, { comparisonId: "cmp_1" }).loadFailed("comparison", busy).expect(text("Busy")).toExist();
  });
});

describe("what two results turned out to be", () => {
  const open = (over: Partial<ComparisonOutcome> = {}, autoAdvance = true) => HtmlScene.start(ComparisonResult, { factoryId: "films", autoAdvance, outcome: outcome(over) });
  const decided = (...decisions: ReadonlyArray<{ readonly runId: string; readonly approvalId: string | null; readonly verdict: "good" | "bad" }>) =>
    DecideComparedCommand.make({ decisions: decisions.map((one) => ({ factoryId: "films", ...one })) }).pipe(anyAnswer);
  const fate = (side: string, name: string) => Locator.inside(HtmlLocator.role("group", { name: `What becomes of ${side}` }), button(name));

  it("says which settings made which, and where they differ", () => {
    open({ differences: [{ name: "settings.agents.writer.model", a: "opus", b: "sonnet" }] })
      .expect(text("A is better")).toExist()
      .expect(Locator.tag("table")).toHaveText(/A \(better\)B.*Settingswarmcold.*settings\.agents\.writer\.modelopussonnet/)
      .click(button("Open B")).expectHas(openRun("two"));
  });

  it("keeps the better one and not the other, with one button that says so", () => {
    open()
      .click(button("Approve A and reject B"))
      .expectHas(decided({ runId: "one", approvalId: "appr_one", verdict: "good" }, { runId: "two", approvalId: "appr_two", verdict: "bad" }))
      .resolve(DecideComparedCommand, { ok: true })
      .sent(ToastProvider, toast.success({ id: "review-compared", title: "Saved" }))
      .emitted(ComparisonResultEvents.Done());
  });

  it("can be decided otherwise, or later", () => {
    open().click(fate("B", "Approve")).click(button("Approve A and approve B")).expectHas(decided({ runId: "one", approvalId: "appr_one", verdict: "good" }, { runId: "two", approvalId: "appr_two", verdict: "good" }));
    open().click(fate("A", "Later")).click(fate("B", "Later")).click(button("Go on")).emitted(ComparisonResultEvents.Done());
  });

  it("leaves the better one for the next comparison while more of the title are to be judged", () => {
    open({ toJudge: 2 }).expect(text("2 more of this title are still to be judged")).toExist().click(button("Reject B")).expectHas(decided({ runId: "two", approvalId: "appr_two", verdict: "bad" }));
  });

  it("decides nothing by itself where there was no difference", () => {
    open({ better: "same" }).expect(text("No difference")).toExist().click(button("Go on")).emitted(ComparisonResultEvents.Done());
  });

  it("approves or rejects what finished runs made, and leaves alone what has been judged", () => {
    const ended = { status: "passed", ended: true, approvalId: null };
    open({ a: run("one", ended), b: run("two", ended) }).click(button("Approve A and reject B")).expectHas(decided({ runId: "one", approvalId: null, verdict: "good" }, { runId: "two", approvalId: null, verdict: "bad" }));
    open({ a: run("one", { ...ended, verdict: "good" }), b: run("two", { ...ended, verdict: "bad" }) }).expect(text("What becomes of A")).toBeAbsent().click(button("Go on")).emitted(ComparisonResultEvents.Done());
  });

  // @spec INV-DUR-033
  it("decides nothing about a run that has gone on since, and says so", () => {
    const says = text("A may be another piece of work by now, as it has gone on since the two were compared. Open it to judge it by itself.");
    const made = run("one", { status: "passed", ended: true, approvalId: null, verdict: "rewind", wentOn: true });
    for (const over of [{}, { verdict: null }]) {
      open({ a: { ...made, ...over } }).expect(text("What becomes of A")).toBeAbsent().expect(says).toExist()
        .click(button("Reject B")).expectHas(decided({ runId: "two", approvalId: "appr_two", verdict: "bad" }));
    }
    open({ a: { ...made, verdict: "good" } }).expect(says).toBeAbsent();
  });

  it("stays when the page does not go on by itself, or not everything was saved", () => {
    open({}, false).click(button("Approve A and reject B")).resolve(DecideComparedCommand, { ok: true }).sent(ToastProvider, toast.success({ id: "review-compared", title: "Saved" }));
    open().click(button("Approve A and reject B")).fail(DecideComparedCommand, busy).sent(ToastProvider, toast.error({ id: "review-err", title: "Not everything was saved", description: "Busy" })).expect(button("Approve A and reject B")).toBeDisabled(false);
  });
});

describe("picking another run to compare with", () => {
  const runs = [
    runRow({ id: "run_1", title: "Tides", status: "waiting-human-review" }),
    runRow({ id: "moons", title: "Moons", status: "passed" }),
    runRow({ id: "going", title: "Tides", status: "running" }),
    runRow({ id: "tides", title: "Tides", status: "waiting-human-review" }),
  ];
  const open = (listed = runs, hasMore = false) =>
    HtmlScene.start(CompareWith, { runId: "run_1", factoryId: "films", title: "Tides" }).loaded("runs", { runs: listed, totalCount: listed.length, hasMore, nextCursor: null });

  it("offers those whose work is there to see, the same title first", () => {
    const scene = open();
    expect(Locator.all(scene.root, Locator.tag("option")).map((option) => Locator.textOf(option).replace(/,.*/, ""))).toEqual(["Pick one", "Tides", "Moons"]);
    scene.expect(button("Compare")).toBeDisabled()
      .change(choice("tides"), "tides").click(button("Compare"))
      .expectHas(OpenComparisonCommand.make({ runId: "run_1", withRunId: "tides" }).pipe(anyAnswer))
      .resolve(OpenComparisonCommand, { ok: true, comparisonId: "cmp_7", created: true })
      .expectHas(openComparisonPage("cmp_7"));
  });

  it("says when it offers only the newest runs", () => {
    const newest = text("Only the newest 4 runs of this factory are looked through.");
    open().expect(newest).toBeAbsent();
    open(runs, true).expect(newest).toExist();
  });

  it("says why two can't be compared, until another is picked", () => {
    const form = HtmlLocator.role("dialog", { name: "Compare with another run" });
    open().change(choice("tides"), "tides").click(button("Compare")).fail(OpenComparisonCommand, busy)
      .expect(form).toHaveText(/These can't be compared\. Busy/).expect(button("Compare")).toBeDisabled(false)
      .change(choice("tides"), "moons").expect(text("These can't be compared. Busy")).toBeAbsent();
  });

  it("stays until there is an answer, which leads to the two", () => {
    open().change(choice("tides"), "tides").click(button("Compare")).keepPending(OpenComparisonCommand).expect(button("Opening...")).toHaveAttribute("aria-disabled", "true")
      .childEmit(...escaped).resolve(OpenComparisonCommand, { ok: true, comparisonId: "cmp_7", created: true }).expectHas(openComparisonPage("cmp_7"));
  });

  it("closes without comparing anything", () => {
    open().click(button("Cancel")).emitted(CompareWithEvents.Closed());
  });

  it("says when there is none, and closes", () => {
    open(runs.slice(0, 1)).expect(text("There is no other run to compare it with")).toExist().childEmit(...escaped).emitted(CompareWithEvents.Closed());
  });
});
