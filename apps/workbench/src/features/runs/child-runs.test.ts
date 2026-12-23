/** The runs that a run started, on its page. */
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { openRun } from "../../lib/routes";
import type { WorkflowHierarchyData } from "../../lib/types";
import { button } from "../../testing";
import { olderRunData, runRow, workflowRunData } from "../../testing/fixtures";
import { WorkflowDetailPage } from "./workflow-detail-page";

const { attr, inside, tag } = Locator;
const panel = attr("aria-label", "Child runs");
const rows = inside(panel, inside(tag("tbody"), tag("tr")));

describe("the child runs of a run", () => {
  const open = (data: WorkflowHierarchyData) => HtmlScene.start(WorkflowDetailPage, { runId: data.run.id }).loaded("hierarchy", data);
  const cover = { ...runRow({ id: "run_3", title: "The cover of it", parent_stage_id: "cover", depth: 2, status: "running" }), children: [] };
  const film = { ...runRow({ id: "run_2", title: "Tides at night", parent_stage_id: "clip", depth: 1, rubric_score: 91, cost_millicents: 41_000 }), children: [cover] };
  const parent = { ...workflowRunData([]), childrenTree: [film] };

  it("are listed by their titles, each above the ones that it started itself", () => {
    open(parent)
      .expect(button("Child runs 2")).toExist()
      .expect(rows).toHaveCount(2)
      .expect(panel).toHaveText(/Tides at night\s*passed\s*clip\s*\$0\.41\s*91.*The cover of it\s*running\s*cover/)
      .click(button("The cover of it")).expectHas(openRun("run_3"));
  });

  it("stay folded or open as a person left them", () => {
    const fold = button("Child runs 2");
    open(parent).click(fold).expect(rows).toBeAbsent().click(fold).expect(rows).toHaveCount(2);
  });

  it("take no room on the page of a run that started none", () => {
    for (const data of [workflowRunData([]), olderRunData()]) open(data).expect(panel).toBeAbsent().expect(button(/child runs/i)).toBeAbsent();
  });
});
