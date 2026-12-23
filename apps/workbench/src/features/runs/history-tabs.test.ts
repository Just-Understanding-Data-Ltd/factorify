/** The tabs beside the entries of a run: when each part of it ran, and all that happened. */
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import type { FactoryEventRow, WorkflowHierarchyData } from "../../lib/types";
import { button } from "../../testing";
import { busy, entry, workflowRunData } from "../../testing/fixtures";
import { WorkflowDetailPage } from "./workflow-detail-page";

const { attr, text } = Locator;
const page = (tab: string) => HtmlScene.start(WorkflowDetailPage, { runId: "run_1", tab });

describe("the timeline of a run", () => {
  const open = (data: WorkflowHierarchyData) => page("timeline").loaded("hierarchy", data);

  it("says how long each part took, and nothing yet of one that is not over", () => {
    open(workflowRunData([entry("facts", 1, 3), entry("draft", 4, null)]))
      .expect(button(/facts/)).toHaveText(/facts2\.0s$/)
      .expect(button(/draft/)).toHaveText(/draft-$/);
  });

  it("can leave out the time in which nothing ran", () => {
    const gaps = button("Leave out the gaps");
    open(workflowRunData([entry("facts", 1, 2)])).expect(gaps).toHaveAttribute("aria-pressed", "false").click(gaps).expect(gaps).toHaveAttribute("aria-pressed", "true");
  });
});

describe("the events of a run", () => {
  const event: FactoryEventRow = {
    event_id: "e1", schema_version: "1", event_type: "run_created", occurred_at: "2026-12-21T07:00:00Z", source: "control-plane", actor: "operator", trace_id: null,
    run_id: "run_1", factory_id: null, queue_id: null, stage_id: null, worker_id: null, session_id: null, payload_json: '{"topic":"tides"}',
  };

  it("have a tab of their own, and each can be opened from the keyboard", () => {
    const [details, topic] = [button("Details of run_created"), Locator.tag("pre")];
    page("history").loaded("hierarchy", { ...workflowRunData([]), events: [event] })
      .expect(attr("data-workflow-tab", "history")).toHaveText("Events 1")
      .expect(details).toHaveAttribute("aria-expanded", "false")
      .click(details).expect(details).toHaveAttribute("aria-expanded", "true").expect(topic).toExist()
      .click(details).expect(topic).toBeAbsent();
  });
});

it("a run that cannot be read is said to be just that, with the reason", () => {
  page("timeline").loadFailed("hierarchy", busy).expect(text("This run can't be shown")).toExist().expect(text("Busy")).toExist();
});
