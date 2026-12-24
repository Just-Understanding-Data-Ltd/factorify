import { defaultWorkflowDetailViewConfig } from "@factorify/application/control-plane/schemas";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { navigatePush, WorkbenchRoute } from "../../lib/routes";
import type { WorkflowHierarchyData } from "../../lib/types";
import { anyAnswer, button } from "../../testing";
import { article, entry, olderRunData, waitingRun, workflowRunData } from "../../testing/fixtures";
import { ResumeRunCommand, SendWorkflowSignalCommand } from "./queries";
import { WorkflowDetailPage } from "./workflow-detail-page";

const { attr, inside, tag, text } = Locator;
const { role } = HtmlLocator;
const row = (key: string) => attr("data-entry", key);

const open = (data: WorkflowHierarchyData, props: { readonly tab?: string; readonly stage?: string } = {}) =>
  HtmlScene.start(WorkflowDetailPage, { runId: data.run.id, ...props }).loaded("hierarchy", data);

/** What names the machinery underneath, in a text, a hint or a placeholder. */
const machinery = Locator.make("the words of the machinery", (root) =>
  Locator.elements(root).filter((node) =>
    [Locator.textOf(node), node.attrs?.["title"], node.attrs?.["placeholder"], node.attrs?.["aria-label"]].some((words) =>
      /\bstages?\b|\bDAG\b|effect\/workflow|Durable/i.test(String(words ?? "")),
    ),
  ),
);

/** The request to go back to an entry of run_1, with or without a note. */
const rewind = (fromStage: string, note?: string) =>
  ResumeRunCommand.make({ runId: "run_1", fromStage, invalidateDownstream: true, ...(note ? { note } : {}) }).pipe(anyAnswer);

/** The answer to a review that sends run_1 back to an entry. */
const reviewRewind = (rewindToStage: string) =>
  SendWorkflowSignalCommand.make({
    runId: "run_1",
    signalName: "human_approval",
    payloadJson: JSON.stringify({ decision: "rewind", reviewer: "operator", rewindToStage }, null, 2),
    wakeRun: true,
  }).pipe(anyAnswer);

describe("a run's page", () => {
  it("names the workflow, and lists each entry with who did it and what came of it", () => {
    open(waitingRun)
      .expect(text("article@1")).toExist()
      .expect(row("draft-1@5")).toHaveText(/draft-1.*step.*studio-2/)
      .expect(row("facts@1")).toHaveText(/\$0\.12/)
      .expect(row("judge-1@7")).toHaveText(/62, 2 blockers/)
      .click(row("draft-1@5"))
      .expect(text("The second draft")).toExist()
      .expect(attr("href", /draft\.md/)).toHaveText(/draft\.md.*2\.0 KB/);
  });

  // @spec INV-WF-082
  it("says that a changed workflow left out something its run had finished", () => {
    const notice = attr("data-run-diverged", "true");
    open({ ...waitingRun, diverged: { name: "charge-card", insteadOf: "charge", at: "2026-06-01T12:00:00.000Z" } }).expect(notice).toHaveText(/it started "charge-card" and did not ask for "charge"/);
    open(waitingRun).expect(notice).toBeAbsent();
  });

  it("shows whom a step asked, on which instance and with which model and settings", () => {
    const agents = [
      { agent: "writer", instanceId: "claude-work", model: "opus", reasoning: "high", options: { fastMode: true, contextWindow: "1m" } },
      { instanceId: "codex" },
    ] as const;
    open(workflowRunData([entry("write", 1, 2, { agents })]))
      .expect(row("write@1")).toHaveText(/writer.*opus.*codex.*default model/)
      .click(row("write@1"))
      .expect(attr("data-agent-choice", "writer")).toHaveText(/writer.*claude-work.*opus.*reasoning high.*fastMode on.*contextWindow 1m/)
      .expect(attr("data-agent-choice", "")).toHaveText(/Unnamed agent.*codex.*default model/);
  });

  it("lists how each criterion did under an eval that was judged by criterion", () => {
    const criteria = [
      { id: "true", score: 100, passed: true, evidence: "All sourced" },
      { id: "clear", score: 40, passed: false, evidence: "Too many terms" },
    ];
    const evals = [
      entry("eval-1", 1, 2, { kind: "eval", score: 80, blockers: 0, outcome: { ok: true, value: { score: 80, blockers: 0, note: "", passed: true, criteria } } }),
      entry("eval-2", 3, 4, { kind: "eval", score: 90, blockers: 0, outcome: { ok: true, value: { score: 90, blockers: 0, note: "", passed: true } } }),
    ];
    open(workflowRunData(evals))
      .click(row("eval-1@1"))
      .expect(attr("data-criterion", "true")).toHaveText(/Passed 100.*true.*All sourced/)
      .expect(attr("data-criterion", "clear")).toHaveText(/Failed 40.*clear.*Too many terms/)
      .click(row("eval-1@1"))
      .click(row("eval-2@3"))
      .expect(attr("data-criterion")).toBeAbsent();
  });

  it("shows why an entry failed", () => {
    const failed = entry("render", 1, 2, { status: "failed", outcome: { ok: false, error: { signature: "exit_1", message: "ffmpeg failed" } } });
    open(workflowRunData([failed], { run: { status: "failed" } }))
      .click(row("render@1"))
      .expect(text("Error: exit_1")).toExist()
      .expect(text("ffmpeg failed")).toExist();
  });

  it("keeps what was forgotten in a list of its own, closed at first", () => {
    open(waitingRun)
      .expect(row("draft-1@3")).toBeAbsent()
      .click(button(/^Forgotten .*\(1\)$/))
      .click(row("draft-1@3"))
      .expect(text("The first draft")).toExist()
      .expect(button("Go back to draft-1")).toBeAbsent();
  });

  it("goes back to the entry a person picks", () => {
    const rewound = open(waitingRun).click(row("draft-1@5")).click(button("Go back to draft-1"));
    rewound.expectHas(rewind("draft-1"));
    open(waitingRun).click(row("approve@10")).expect(button(/^Go back to/)).toBeAbsent();
  });

  it("says what going back does again, so that a person can tell what it costs", () => {
    const entries = [entry("music", 1, 2, { status: "failed" }), entry("cut", 3, 4), entry("cut##job", 3, 4), entry("caption", 5, 6)];
    const saysOf = (status: string, key: string) => open(workflowRunData(entries, { run: { status } })).click(row(key));
    saysOf("failed", "caption@5").expect(text("Does this entry again, and music.")).toExist();
    saysOf("failed", "music@1").expect(text("Does this entry again, and cut and caption.")).toExist();
    saysOf("passed", "caption@5").expect(text("Does this entry again.")).toExist();
  });

  // A double click used to send the run back twice.
  it("sends no second rewind while one is under way", () => {
    open(waitingRun)
      .click(row("draft-1@5"))
      .click(button("Go back to draft-1"))
      .keepPending(rewind("draft-1"))
      .expect(button("Going back...")).toBeDisabled()
      .expectExact(rewind("draft-1"));
  });

  it("speaks of steps and child runs, never of stages or of what workflows are built on", () => {
    const shown = open(workflowRunData(article, { run: { status: "sleeping", current_stage: "approve" } }));
    for (const tab of ["compact", "timeline", "history"]) shown.click(attr("data-workflow-tab", tab)).expect(machinery).toBeAbsent();
    shown.click(button("Send a signal")).expect(role("dialog", { name: "Send a signal" })).toExist().expect(machinery).toBeAbsent();
    open(waitingRun).click(button("Change what this page shows")).expect(role("dialog", { name: "What this page shows" })).toExist().expect(machinery).toBeAbsent();
  });

  // A path that ends in a word every object knows once showed the source of a function.
  it("shows the fields of the manifest that the view names, and none for a path that leads nowhere", () => {
    const customMetadataFields = [
      { label: "Topic", jsonPath: "payload.topic" },
      { label: "Tone", jsonPath: "payload.tone" },
      { label: "Maker", jsonPath: "payload.constructor" },
      { label: "Reader", jsonPath: "payload.reader" },
    ];
    const run = { manifest_json: '{"workflow":{"name":"article","version":1},"payload":{"topic":"Tides","tone":{"dry":true},"reader":null}}' };
    open({ ...workflowRunData([], { run }), workflowViewConfig: { ...defaultWorkflowDetailViewConfig("articles"), customMetadataFields } })
      .expect(text("TopicTides")).toExist()
      .expect(text('{"dry":true}')).toExist()
      .expect(text("Maker")).toBeAbsent()
      .expect(text("Reader")).toBeAbsent();
  });

  it("offers the finished entries to a reviewer who sends the run back", () => {
    const rewindTo = HtmlLocator.label("Or send the run back to");
    const scene = open(waitingRun).click(button("Send a signal"));
    scene.expect(Locator.tag("option").pipe(inside(rewindTo))).toHaveCount(4);
    scene
      .change(rewindTo, "facts")
      .click(button("Send"))
      .expectHas(reviewRewind("facts"));
  });

  it("takes in what the run did since, as the page refetches", () => {
    const scene = open(workflowRunData([entry("facts", 1, null)]));
    scene.expect(row("draft@3")).toBeAbsent();
    scene.loaded("hierarchy", workflowRunData([entry("facts", 1, 2), entry("draft", 3, null)])).expect(row("draft@3")).toExist();
  });
});

describe("the page of a run from before workflows were code", () => {
  const activity: WorkflowHierarchyData["activities"][number] = {
    id: "act_1",
    run_id: "run_1",
    stage_id: "write",
    activity_name: "write",
    activity_kind: "agent",
    attempt: 1,
    status: "completed",
    worker_id: "studio-1",
    session_id: null,
    child_run_id: null,
    idempotency_key: null,
    scheduled_at: "2026-12-21T07:00:00Z",
    started_at: "2026-12-21T07:00:00Z",
    completed_at: "2026-12-21T07:00:05Z",
    duration_ms: 5000,
    input_json: "{}",
    output_json: '{"words":900}',
    failure_json: null,
    cost_millicents: 0,
    created_at: "2026-12-21T07:00:00Z",
    updated_at: "2026-12-21T07:00:05Z",
  };
  const span: WorkflowHierarchyData["spans"][number] = {
    id: "sp_1",
    trace_id: "t",
    span_id: "s",
    parent_span_id: null,
    run_id: "run_1",
    stage_id: "judge",
    stage_kind: "eval",
    started_at: "2026-12-21T07:00:06Z",
    ended_at: "2026-12-21T07:00:08Z",
    duration_ms: 2000,
    status: "ok",
    worker_id: "studio-1",
    session_id: null,
    cost_millicents: 0,
    metadata_json: "{}",
  };
  const older = olderRunData({ current_stage: "judge" }, { activities: [activity], spans: [span] });

  it("shows its activities and spans, also when an old link asks for a graph", () => {
    open(older, { tab: "dag" })
      .expect(attr("data-workflow-tab")).toHaveCount(3)
      .expect(attr("data-workflow-tab", "compact")).toHaveText(/Activities.*2/)
      .expect(text("write")).toExist()
      .expect(text("judge")).toExist();
  });

  it("marks what was tried again after it failed, and not what only had more than one attempt", () => {
    const tried = (status: string) => open(olderRunData({}, { activities: [{ ...activity, status }, { ...activity, id: "act_2", attempt: 2 }] })).expect(attr("title", "An attempt before this one failed"));
    tried("completed").toBeAbsent();
    tried("failed").toHaveText("2");
  });

  it("offers nothing that would carry on with it", () => {
    open(older)
      .click(button("Details of write"))
      .expect(tag("pre")).toHaveCount(2)
      .expect(button(/Resume|Go back|signal|Spawn/)).toBeAbsent()
      .expect(machinery).toBeAbsent();
  });

  it("opens the child run that an activity started, from the list and from the timeline", () => {
    const withChild = olderRunData({}, { activities: [{ ...activity, activity_kind: "child_workflow", child_run_id: "run_2" }] });
    const child = navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId: "run_2" }, search: {} }));
    open(withChild).click(button("Open the child run")).expectHas(child);
    open(withChild, { tab: "timeline" }).click(button(/^completedwrite/)).expectHas(child);
  });

  it("finds its events by type, step, actor or payload, and says so when there are none", () => {
    const event: WorkflowHierarchyData["events"][number] = {
      event_id: "e1", schema_version: "1", event_type: "run.created", occurred_at: "2026-12-21T07:00:00Z", source: "cp", actor: "operator", trace_id: null,
      run_id: "run_1", factory_id: null, queue_id: null, stage_id: "write", worker_id: null, session_id: null, payload_json: '{"topic":"Tides"}',
    };
    const passed = { ...event, event_id: "e2", event_type: "run.passed", occurred_at: "2026-12-21T07:01:00Z", actor: "studio-1", stage_id: null, payload_json: "{}" };
    // The control plane answers the newest first.
    const data = olderRunData({}, { events: [passed, event] });
    const history = open(data, { tab: "history" });
    const shown = tag("tbody");
    history.expect(shown).toHaveText(/run\.created.*run\.passed/).click(button("Oldest first")).expect(shown).toHaveText(/run\.passed.*run\.created/);
    history.expect(text("Only the newest 2 events of this run are listed.")).toBeAbsent();
    open({ ...data, moreEvents: true }, { tab: "history" }).expect(text("Only the newest 2 events of this run are listed.")).toExist();
    const search = (words: string) => history.type(HtmlLocator.placeholder("Search the events"), words);
    for (const words of ["CREATED", "write", "operator", " tides "]) search(words).expect(text("run.created")).toExist().expect(text("run.passed")).toBeAbsent();
    search("nothing").expect(text("No event matches.")).toExist();
    open(olderRunData(), { tab: "history" }).expect(text("This run has recorded no events.")).toExist();
  });
});
