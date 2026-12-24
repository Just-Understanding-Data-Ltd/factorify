import { Command } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { ShowNode } from "../../components/shared/graph-canvas";
import type { WorkflowHierarchyData } from "../../lib/types";
import { anyAnswer, button } from "../../testing";
import { article, attempt, entry, waitingRun, workflowRunData } from "../../testing/fixtures";
import { EntryGraph, EntryGraphEvents } from "./components/entry-graph-view";
import { showRow, ShowRow } from "./components/history-table";
import { FoldGraphCommand, ResumeRunCommand } from "./queries";
import { WorkflowDetailPage } from "./workflow-detail-page";

const { attr, text } = Locator;
const row = (key: string) => attr("data-entry", key);
const step = (name: string) => attr("data-graph-node", name);
const selected = Locator.make("the row that is selected", (root) => Locator.all(root, attr("data-entry")).filter(({ attrs }) => attrs?.["data-state"] === "selected"));

describe("the graph over the entries of a run", () => {
  const graph = (marked: string | null, folded = false) => HtmlScene.start(EntryGraph, { entries: article, selected: marked }).loaded("folded", folded);
  const picked = Locator.make("the step that is marked", (root) => Locator.all(root, attr("data-graph-node")).filter(({ attrs }) => attrs?.["aria-pressed"] === "true"));
  const name = button("Graph");

  it("draws each entry that still counts, and says which one is picked", () => {
    graph(null).expect(attr("data-graph-node")).toHaveCount(5).expect(picked).toBeAbsent().click(step("draft-1")).emitted(EntryGraphEvents.Picked({ name: "draft-1" }));
  });

  it("has a name, for who cannot see it", () => {
    const steps = HtmlLocator.role("group", { name: "Steps of the run" });
    graph(null).expect(step("draft-1").pipe(Locator.inside(steps))).toExist();
  });

  it("marks the entry that is selected in the list, and none for one that the run forgot", () => {
    graph("draft-1@5").expect(picked).toHaveCount(1).expect(picked).toHaveAttribute("data-graph-node", "draft-1");
    graph("draft-1@3").expect(picked).toBeAbsent();
  });

  it("brings the step that was marked into view, and stays as it is when nothing is", () => {
    const show = (id: string) => ShowNode.make({ id }).pipe(Command.asNoop);
    graph(null).props({ entries: article, selected: "draft-1@5" }).expectHas(show("draft-1")).resolve(ShowNode, undefined)
      .props({ entries: article.slice(1), selected: "draft-1@5" }).expectNone()
      .props({ entries: article, selected: null }).expectNone();
  });

  it("leaves only its name when it is folded away, and opens again", () => {
    graph(null).expect(name).toHaveAttribute("aria-expanded", "true").click(name).expectHas(FoldGraphCommand.make({ folded: true }));
    graph(null, true).expect(attr("data-graph-node")).toBeAbsent().expect(name).toHaveAttribute("aria-expanded", "false").click(name).expectHas(FoldGraphCommand.make({ folded: false }));
  });

  it("can be drawn larger and smaller, to a point", () => {
    const scene = graph(null);
    for (let press = 0; press < 4; press++) scene.click(button("Zoom in"));
    scene.expect(button("Zoom in")).toBeDisabled().click(button("Zoom out")).click(button("Zoom in")).expect(button("Zoom in")).toBeDisabled();
  });
});

describe("the entries of a run", () => {
  const open = (data: WorkflowHierarchyData, props: { readonly tab?: string; readonly stage?: string } = {}) =>
    HtmlScene.start(WorkflowDetailPage, { runId: data.run.id, ...props }).loaded("hierarchy", data);
  const pick = (name: string) => EntryGraphEvents.Picked({ name });
  const tab = (name: string) => attr("data-workflow-tab", name);
  const note = (name: string) => HtmlLocator.label(`Note for ${name}`);
  const rewind = (fromStage: string, said?: string) =>
    ResumeRunCommand.make({ runId: "run_1", fromStage, invalidateDownstream: true, ...(said ? { note: said } : {}) }).pipe(anyAnswer);

  it("stand under the graph, which has no tab of its own", () => {
    open(waitingRun).expect(attr("data-workflow-tab")).toHaveCount(3).expect(row("facts@1")).toExist().expect(selected).toBeAbsent();
    open(workflowRunData([])).expect(text("This run has not started anything yet.")).toExist();
  });

  it("open at the step that is picked in the graph, and bring it into view", () => {
    const scene = open(waitingRun).childEmit(EntryGraph, pick("draft-1"));
    scene.expect(text("The second draft")).toExist().expect(selected).toHaveAttribute("data-entry", "draft-1@5").expectHas(showRow("draft-1@5")).resolve(ShowRow, undefined);
    // What was picked before makes room, so that the one that is asked for stays near the graph.
    scene.childEmit(EntryGraph, pick("facts")).expect(text("facts done")).toExist().expect(text("The second draft")).toBeAbsent().expect(selected).toHaveCount(1);
  });

  it("can be opened several at a time by hand, the last of which is selected until it is closed", () => {
    open(waitingRun)
      .click(row("draft-1@5")).click(row("facts@1"))
      .expect(text("The second draft")).toExist().expect(text("facts done")).toExist().expect(selected).toHaveAttribute("data-entry", "facts@1")
      .click(row("facts@1")).expect(text("facts done")).toBeAbsent().expect(selected).toBeAbsent();
  });

  it("show a step that is picked although the list leaves it out", () => {
    const unfinished = open(waitingRun).click(button("Pending or failed")).expect(row("facts@1")).toBeAbsent();
    unfinished.childEmit(EntryGraph, pick("approve")).expect(selected).toHaveAttribute("data-entry", "approve@10").expect(row("facts@1")).toBeAbsent()
      .resolve(ShowRow, undefined).childEmit(EntryGraph, pick("facts")).expect(selected).toHaveAttribute("data-entry", "facts@1");
  });

  it("are where an old link to the graph leads, open at the step it names", () => {
    open(waitingRun, { tab: "dag" }).expect(tab("compact")).toHaveAttribute("aria-current", "true").expect(row("facts@1")).toExist().expect(selected).toBeAbsent();
    for (const link of [{ tab: "dag", stage: "draft-1" }, { stage: "draft-1" }]) {
      open(waitingRun, link).expect(tab("compact")).toHaveAttribute("aria-current", "true").expect(selected).toHaveAttribute("data-entry", "draft-1@5").expectHas(showRow("draft-1@5"));
    }
    open(waitingRun, { tab: "timeline", stage: "draft-1" }).expect(tab("timeline")).toHaveAttribute("aria-current", "true");
    open(waitingRun, { stage: "gone" }).expect(row("facts@1")).toExist().expect(selected).toBeAbsent().expectNone();
  });

  // What a person had closed would open again each time the page read the run.
  it("open at the step of a link once, and not again as the run goes on", () => {
    const linked = open(waitingRun, { stage: "draft-1" }).resolve(ShowRow, undefined);
    linked.click(row("draft-1@5")).loaded("hierarchy", waitingRun).expect(selected).toBeAbsent().expect(text("The second draft")).toBeAbsent();
  });

  // A step for another worker begins an attempt too, and once looked like one that had failed.
  it("mark the number of an attempt that came after one that failed, and no other", () => {
    const marked = (status: string) => {
      const activities = [attempt(1, "08:00", "08:20", { status }), attempt(2, "09:00", null)];
      return open({ ...workflowRunData([entry("facts", 1, 2), entry("render", 3, null, { attempt: 2 })]), activities }).expect(row("render@3")).toHaveText(/running\s*2/).expect(attr("title", "An attempt before this one failed"));
    };
    for (const wentWell of ["completed", "cancelled"]) marked(wentWell).toBeAbsent();
    for (const failed of ["failed", "timed_out"]) marked(failed).toHaveText("2");
  });

  it("are shown from elsewhere on the page", () => {
    open(waitingRun, { tab: "timeline" }).click(button(/^completed ?draft-1/)).expect(selected).toHaveAttribute("data-entry", "draft-1@5").expect(text("The second draft")).toExist();
  });

  // The note of one step once went with another that was gone back to from the list.
  it("keep what was typed for each, and send it with no other", () => {
    const typed = open(waitingRun).click(row("draft-1@5")).type(note("draft-1"), "Shorter").click(row("facts@1"));
    typed.expect(note("facts")).toHaveValue("").expect(note("draft-1")).toHaveValue("Shorter");
    typed.click(button("Go back to facts")).expectHas(rewind("facts"));

    const back = open(waitingRun).click(row("draft-1@5")).type(note("draft-1"), "Shorter").click(row("draft-1@5")).childEmit(EntryGraph, pick("draft-1")).resolve(ShowRow, undefined);
    back.expect(note("draft-1")).toHaveValue("Shorter").click(button("Go back to draft-1")).expectHas(rewind("draft-1", "Shorter"));
  });
});
