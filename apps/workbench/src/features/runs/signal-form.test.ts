/** The form that sends a signal to a run, on its page. */
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import type { WorkflowHierarchyData, WorkflowSignalRow } from "../../lib/types";
import { anyAnswer, button, escaped } from "../../testing";
import { article, busy, entry, waitingRun, workflowRunData } from "../../testing/fixtures";
import { SendWorkflowSignalCommand } from "./queries";
import { WorkflowDetailPage } from "./workflow-detail-page";

const { inside, text } = Locator;
const { label, role } = HtmlLocator;
const form = role("dialog", { name: "Send a signal" });

describe("the form that sends a signal", () => {
  const open = (data: WorkflowHierarchyData) => HtmlScene.start(WorkflowDetailPage, { runId: data.run.id }).loaded("hierarchy", data).click(button("Send a signal"));
  const asleep = workflowRunData([entry("reply", 1, null, { kind: "signal", status: "waiting" })], { run: { status: "sleeping" } });
  const signal: WorkflowSignalRow = {
    id: "sig_1", run_id: "run_1", stage_id: null, signal_name: "reply", status: "consumed", payload_json: '{"answer":"no"}', sender: "operator", note: null, approval_id: null,
    created_at: "2026-12-21T07:00:00Z", delivered_at: "2026-12-21T07:00:00Z", consumed_at: "2026-12-21T07:00:01Z", request_id: null,
  };

  it("has the signal that the run waits for filled in, and sends what is typed for it", () => {
    open(asleep)
      .expect(form).toHaveText(/This run waits for\s*reply/)
      .expect(label("Signal")).toHaveValue("reply")
      .type(label("What to tell the run, as JSON"), '{"answer":"yes"}')
      .type(label("Note (optional)"), "Said on the phone")
      .click(button("Send"))
      .expectHas(SendWorkflowSignalCommand.make({ runId: "run_1", signalName: "reply", payloadJson: '{"answer":"yes"}', note: "Said on the phone", wakeRun: true }).pipe(anyAnswer))
      .keepPending(SendWorkflowSignalCommand).expect(button("Sending...")).toHaveAttribute("aria-disabled", "true").childEmit(...escaped).expect(form).toExist()
      .resolve(SendWorkflowSignalCommand, { ok: true, signal, matchedWaiter: true, resolvedApprovalId: null, nextRunStatus: "queued", duplicate: false })
      .sent(ToastProvider, toast.success({ id: 'wf-Sent the signal "reply"', title: 'Sent the signal "reply"' }));
  });

  it("keeps what was typed when it could not be sent, and says why", () => {
    const told = label("What to tell the run, as JSON");
    open(asleep).type(told, '{"answer":"yes"}').click(button("Send")).fail(SendWorkflowSignalCommand, busy)
      .expect(role("alert")).toHaveText("It was not sent. Busy").expect(told).toHaveValue('{"answer":"yes"}').expect(button("Send")).toBeDisabled(false)
      .type(told, '{"answer":"no"}').expect(role("alert")).toBeAbsent().childEmit(...escaped).expect(form).toBeAbsent();
  });

  it("says when what was typed is no JSON, and does not send it", () => {
    open(asleep).type(label("What to tell the run, as JSON"), "yes").expect(form).toHaveText(/This is not JSON/).expect(button("Send")).toBeDisabled();
  });

  it("has the approval that a review waits for filled in", () => {
    open(waitingRun).type(label("Signal"), "other").click(button("Your approval")).expect(label("Signal")).toHaveValue("human_approval").expect(button("Your approval")).toHaveAttribute("aria-pressed", "true");
    // It would be refused: the review is asked for again once a worker has the run.
    open(workflowRunData(article, { run: { status: "queued" } })).expect(form).toExist().expect(button("Your approval")).toBeAbsent();
  });

  it("lists the signals so far, and says nothing of them where there are none", () => {
    const soFar = text("Signals so far");
    open(asleep).expect(soFar).toBeAbsent();
    open({ ...asleep, signals: [signal] }).expect(inside(form, soFar)).toExist().expect(form).toHaveText(/reply.*\{"answer":"no"\}/);
  });
});
