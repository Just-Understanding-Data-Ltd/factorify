import type { BenchmarkComparisonMatrix } from "@factorify/application/control-plane/schemas";
import { Head } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { refresh } from "../../lib/queries";
import { anyAnswer, button, choice } from "../../testing";
import { armRow, banditsData, busy, factories, frozenRun } from "../../testing/fixtures";
import { BenchmarksPage } from "./benchmarks-page";
import { CreateBenchmarkSuiteCommand, PromoteBenchmarkArmCommand, RemoveBenchmarkCaseCommand, RunBenchmarkSuiteCommand } from "./queries";

const { text } = Locator;
const { label } = HtmlLocator;
const at = "2026-12-21T07:00:00Z";
const bandits = banditsData([armRow(), armRow({ id: "arm-2", slug: "warm" })]);

describe("the benchmarks", () => {
  const { suite, addedCase: frozen } = frozenRun;
  const summary = { armId: "arm-1", armSlug: "dry", caseCount: 1, avgScore: 70, deltaVsBaseline: 0, passRate: 0.5, isBaseline: true, isWinner: false };
  const matrix = { baselineArmId: "arm-1", winnerArmId: "arm-2", untriedArms: ["fresh"], cells: [], armSummaries: [summary, { ...summary, armId: "arm-2", armSlug: "warm", avgScore: 75, deltaVsBaseline: 5, isBaseline: false, isWinner: true }] };
  const summaries = ["suite-1", "suite-2"].map((id) => ({ ...suite, id, name: id, caseCount: 1, runCount: 1, lastWinnerArmId: null }));
  const listed = () => HtmlScene.start(BenchmarksPage, {}).loaded("suites", summaries).loaded("bandits", bandits).loaded("factories", factories);
  const open = (shown: BenchmarkComparisonMatrix = matrix) =>
    listed()
      .loaded("detail", { suite, cases: [frozen], runs: [{ id: "replay-1", status: "done", armIds: ["arm-1", "arm-2"], winnerArmId: "arm-2", startedAt: at, completedAt: at, matrix: shown }] });

  it("estimate the arms that are picked, and offer the best one", () => {
    open().click(button("Estimate Scores")).expectHas(RunBenchmarkSuiteCommand.make({ suiteId: "suite-1" }).pipe(anyAnswer));
    open().click(button("warm (active)")).click(button("Estimate Scores")).expectHas(RunBenchmarkSuiteCommand.make({ suiteId: "suite-1", armIds: ["arm-2"] }).pipe(anyAnswer));
    open().expect(text("+5.0")).toExist().click(button("Make Best Arm Active")).expectHas(PromoteBenchmarkArmCommand.make({ suiteId: "suite-1", armId: "arm-2" }).pipe(anyAnswer));
    open().click(button("Remove case")).expectHas(RemoveBenchmarkCaseCommand.make({ suiteId: "suite-1", caseId: "case-1" }).pipe(anyAnswer));
  });

  it("say that a score is an estimate, which arms have none, and nothing from comparisons with made-up numbers", () => {
    open().expect(text("replay-1 · estimated from past results, no arm was run")).toExist().expect(text("Not tried yet, so no score: fresh")).toExist();
    const { untriedArms: _, ...old } = matrix;
    open(old)
      .expect(text("Older comparisons held made-up numbers and are not shown. Estimate the scores again.")).toExist()
      .expect(text("+5.0")).toBeAbsent()
      .expect(button("Make Best Arm Active")).toBeAbsent();
  });

  it("say so when the baseline was not among the arms, and which one took its place", () => {
    open().expect(text("The baseline")).toBeAbsent();
    const missing = { ...matrix, missingBaselineArmId: "arm-2" };
    open(missing).expect(text("The baseline warm was not among the arms compared, so the others are compared with dry instead.")).toExist();
    open({ ...missing, untriedArms: ["warm"] }).expect(text("The baseline warm has no results yet, so the others are compared with dry instead.")).toExist();
    // The control plane no longer has that arm.
    open({ ...matrix, missingBaselineArmId: "arm-gone" }).expect(text("The baseline arm-gone was not among the arms compared, so the others are compared with dry instead.")).toExist();
  });

  // The control plane takes them by status and then by trials, and the page has them by what they earned.
  it("say which arms are compared when none is picked, and count one as one", () => {
    open()
      .expect(text("Arms to Compare (leave unchecked for the 4 tried most, active ones first)")).toExist()
      .expect(text("factory: articles · 1 frozen case")).toExist()
      .expect(button(/^suite-1/)).toHaveText(/articles · 1 case · 1 comparison/);
  });

  it("open on the first suite, and show no other suite's cases while the next one loads", () => {
    expect(Story.head(listed().current)).toEqual([Head.title("Benchmarks · Factorify")]);
    // Picking the suite that is shown already asks for nothing new.
    open().click(button(/^suite-1/)).click(button("Estimate Scores")).expectHas(RunBenchmarkSuiteCommand.make({ suiteId: "suite-1" }).pipe(anyAnswer));
    open().expect(text("Tides")).toExist().click(button(/^suite-2/)).expect(text("Tides")).toBeAbsent();
  });

  it("say why a suite could not be read, and offer to try again", () => {
    listed()
      .loadFailed("detail", busy)
      .expect(text("Busy")).toExist()
      .expect(button(/^suite-2/)).toExist()
      .click(button("Try again"))
      .expectHas(refresh("all"));
  });

  it("say how to begin when there is no suite, and how a run is added to one", () => {
    HtmlScene.start(BenchmarksPage, {}).loaded("suites", []).loaded("bandits", bandits).loaded("factories", factories)
      .expect(text("No suites yet. Click New Suite to make one.")).toExist().expect(button("New Suite")).toExist();
    listed().loaded("detail", { suite, cases: [], runs: [] })
      .expect(text(`No cases frozen yet. Add a run on the command line: factorify cp benchmarks.addCase --suiteId ${suite.id} --runId <run id>`)).toExist();
  });

  it("are made from the form", () => {
    open()
      .click(button("New Suite"))
      .type(label("Suite Name"), "Silver")
      .change(choice("clips"), "clips")
      .click(button("Create Suite"))
      .expectHas(CreateBenchmarkSuiteCommand.make({ name: "Silver", factoryId: "clips", description: "" }).pipe(anyAnswer));
  });

  it("keep their form open, with its words, when the control plane refuses", () => {
    const name = label("Suite Name");
    open()
      .click(button("New Suite"))
      .type(name, "Silver")
      .click(button("Create Suite"))
      .fail(CreateBenchmarkSuiteCommand, busy)
      .sent(ToastProvider, toast.error({ id: "bench-fail", title: "Benchmark action failed", description: "Busy" }))
      .expect(name).toHaveValue("Silver");
  });

  it("are for the first factory each time the form is opened, until another is picked", () => {
    const form = open()
      .click(button("New Suite"))
      .change(choice("clips"), "clips")
      .click(button("Cancel"))
      .click(button("New Suite"))
      .type(label("Suite Name"), "Silver");
    form.expect(choice("clips")).toHaveValue("articles").click(button("Create Suite"))
      .expectHas(CreateBenchmarkSuiteCommand.make({ name: "Silver", factoryId: "articles", description: "" }).pipe(anyAnswer));
    open().loaded("factories", []).click(button("New Suite")).type(label("Suite Name"), "Silver").expect(button("Create Suite")).toBeDisabled();
  });

  // The arms that were picked for one suite were once replayed on the next.
  it("show a new suite once it is made, with none of its arms picked", () => {
    const silver = { ...suite, id: "suite-2", name: "Silver" };
    open()
      .click(button("warm (active)"))
      .click(button("New Suite"))
      .type(label("Suite Name"), "Silver")
      .click(button("Create Suite"))
      .resolve(CreateBenchmarkSuiteCommand, { suite: silver })
      .sent(ToastProvider, toast.success({ id: "bench-suite-suite-2", title: 'Created suite "Silver"' }))
      .expect(button("Create Suite")).toBeAbsent()
      .loaded("detail", { suite: silver, cases: [frozen], runs: [] })
      .click(button("Estimate Scores"))
      .expectHas(RunBenchmarkSuiteCommand.make({ suiteId: "suite-2" }).pipe(anyAnswer));
  });
});
