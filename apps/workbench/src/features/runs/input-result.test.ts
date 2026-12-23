/** What a run was given and what came of it, on its page. */
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import type { RunRow } from "../../lib/types";
import { button } from "../../testing";
import { workflowRunData } from "../../testing/fixtures";
import { WorkflowDetailPage } from "./workflow-detail-page";

const panel = Locator.attr("aria-label", "Input and result");

describe("the input and the result of a run", () => {
  const open = (run: Partial<RunRow>) => HtmlScene.start(WorkflowDetailPage, { runId: "run_1" }).loaded("hierarchy", workflowRunData([], { run }));

  it("stay folded until a person asks for them", () => {
    const fold = button("Input and result");
    open({ manifest_json: '{"topic":"tides"}', rubric_score: 91 })
      .expect(panel).toHaveText(/^Input and result$/)
      .click(fold).expect(panel).toHaveText(/Input\s*\{\s*"topic": "tides"\s*\}\s*Result.*"rubricScore": 91/)
      .click(fold).expect(panel).toHaveText(/^Input and result$/);
  });

  it("say what went wrong with a run that failed", () => {
    open({ status: "failed", last_error: "the disk is full" }).click(button("Input and result")).expect(panel).toHaveText(/Failure.*the disk is full/);
  });
});
