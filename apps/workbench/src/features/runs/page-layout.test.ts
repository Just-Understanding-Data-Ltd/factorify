/** What a run's page shows, as a person sets it for every run of a factory. */
import { defaultWorkflowDetailViewConfig } from "@factorify/application/control-plane/schemas";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import type { WorkflowHierarchyData } from "../../lib/types";
import { anyAnswer, button, escaped } from "../../testing";
import { busy, waitingRun } from "../../testing/fixtures";
import { ResetWorkflowViewCommand, SaveWorkflowViewCommand } from "./queries";
import { WorkflowDetailPage } from "./workflow-detail-page";

const { inside } = Locator;
const { label, role } = HtmlLocator;

describe("what a run's page shows", () => {
  const dialog = role("dialog", { name: "What this page shows" });
  const open = (over: Partial<WorkflowHierarchyData>) =>
    HtmlScene.start(WorkflowDetailPage, { runId: "run_1" }).loaded("hierarchy", { ...waitingRun, ...over }).click(button("Change what this page shows"));
  const answer = { ok: true, factoryId: "articles", config: waitingRun.workflowViewConfig } as const;

  it("is set for every run of the factory, which it calls by its name", () => {
    open({ factoryName: "Long reads" }).expect(dialog).toHaveText(/every run of "Long reads"/);
    open({}).expect(dialog).toHaveText(/every run of "articles"/);
  });

  it("is saved with what a person changed of it, and keeps what else it says", () => {
    const saved = { ...defaultWorkflowDetailViewConfig("articles"), sections: [{ id: "relationships", enabled: false }] } as const;
    open({ workflowViewConfig: saved })
      .change(inside(dialog, label("Input and result")), { checked: false })
      .type(label("More to show at the top, from the input"), "Topic = payload.topic\nno path")
      .click(button("Save"))
      .expectHas(
        SaveWorkflowViewCommand.make({
          ...saved,
          factoryId: "articles",
          sections: [...saved.sections, { id: "input_results", enabled: false }],
          customMetadataFields: [{ label: "Topic", jsonPath: "payload.topic" }],
        }).pipe(anyAnswer),
      )
      .resolve(SaveWorkflowViewCommand, answer)
      .sent(ToastProvider, toast.success({ id: "wf-Saved what this page shows", title: "Saved what this page shows" }))
      .expect(dialog).toBeAbsent();
  });

  it("stays as it was typed when it could not be saved, and says why", () => {
    const more = label("More to show at the top, from the input");
    open({}).type(more, "Topic = payload.topic").click(button("Save")).keepPending(SaveWorkflowViewCommand).expect(button("Saving...")).toHaveAttribute("aria-disabled", "true")
      .childEmit(...escaped).fail(SaveWorkflowViewCommand, busy)
      .expect(role("alert")).toHaveText("It was not saved. Busy").expect(more).toHaveValue("Topic = payload.topic")
      .type(more, "Topic = topic").expect(role("alert")).toBeAbsent().childEmit(...escaped).expect(dialog).toBeAbsent();
  });

  it("can be put back to the default", () => {
    open({}).click(button("Back to the default")).expectHas(ResetWorkflowViewCommand.make({ factoryId: "articles" }).pipe(anyAnswer)).resolve(ResetWorkflowViewCommand, answer).expect(dialog).toBeAbsent();
  });
});
