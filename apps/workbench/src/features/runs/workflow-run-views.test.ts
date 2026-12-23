import { afterEach, describe, expect, it, vi } from "vitest";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { Effect, Schema } from "effect";
import { defaultWorkflowDetailViewConfig } from "@factorify/application/control-plane/schemas";
import { type RunEntry, RunEntrySchema } from "@factorify/sdk/protocol";
import type { FactoryRow, WorkflowHierarchyData } from "../../lib/types";
import { Answered, anyAnswer, button, inWorkbench } from "../../testing";
import { entry, factoryRow, frozenRun, olderRunData, runRow, workflowRunData } from "../../testing/fixtures";
import { getLatestWorkflowRun, getWorkflowHierarchy, listFactories } from "../../lib/api-client";
import { FactoriesCard, FactoryShape } from "../dashboard/components/factories-card";
import { toast, ToastProvider } from "../../components/ui/sonner";
import { WorkbenchApiError } from "../../lib/errors";
import { currentStep } from "../../lib/run-status";
import { AddRunToBenchmarkCommand } from "../benchmarks/queries";
import { ResumeRunCommand, SaveWorkflowViewCommand, SendWorkflowSignalCommand } from "./queries";
import { WorkflowDetailPage } from "./workflow-detail-page";
import { navigatePush, WorkbenchRoute } from "../../lib/routes";

const { attr, inside, tag, text } = Locator;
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

/** What a diagnosis says of a run whose queue is paused. */
const paused = { code: "queue_paused", text: 'Its queue "default" is paused.', todo: "Resume it: pnpm factorify cp queues.resume --queueId default" };

const article: ReadonlyArray<RunEntry> = [
  entry("facts", 1, 2, { costMillicents: 12_000 }),
  entry("draft-1", 3, 4, { status: "forgotten", outcome: { ok: true, value: "The first draft" } }),
  entry("draft-1", 5, 6, {
    attempt: 2,
    workerId: "studio-2",
    outcome: { ok: true, value: "The second draft" },
    artifact: { uri: "file:///data/runs/run_1/draft.md", sha256: "ab", bytes: 2048, mimeType: "text/markdown" },
  }),
  entry("judge-1", 7, 8, { score: 62, blockers: 2 }),
  entry("clip", 9, null, { kind: "child", status: "waiting", childRunId: "run_2" }),
  entry("approve", 10, null, { kind: "review", status: "waiting" }),
];
const waiting = workflowRunData(article, { run: { status: "sleeping" } });

describe("a run's page", () => {
  it("names the workflow, and lists each entry with who did it and what came of it", () => {
    open(waiting)
      .expect(text("article@1")).toExist()
      .expect(row("draft-1@5")).toHaveText(/draft-1.*step.*studio-2/)
      .expect(row("facts@1")).toHaveText(/\$0\.12/)
      .expect(row("judge-1@7")).toHaveText(/62 · 2 blockers/)
      .click(row("draft-1@5"))
      .expect(text("The second draft")).toExist()
      .expect(attr("href", /draft\.md/)).toHaveText(/draft\.md · text\/markdown · 2/);
  });

  // @spec INV-WF-082
  it("says that a changed workflow left out something its run had finished", () => {
    const events = ["receipt", "charge-card"].map((stage_id, i) => ({
      event_id: `evt_${i}`,
      schema_version: "1.0.0",
      event_type: "replay_diverged",
      occurred_at: `2026-06-01T12:0${1 - i}:00.000Z`,
      source: "control-plane",
      actor: "worker:studio-1",
      trace_id: null,
      run_id: "run_1",
      factory_id: null,
      queue_id: null,
      stage_id,
      worker_id: "studio-1",
      session_id: null,
      payload_json: '{"attempt":2,"insteadOf":"charge"}',
    }));
    const notice = attr("data-run-diverged", "true");
    open({ ...waiting, events }).expect(notice).toHaveText(/it started "charge-card" and did not ask for "charge"/);
    open(waiting).expect(notice).toBeAbsent();
  });

  it("shows what the run earned its arm, once it has", () => {
    open(workflowRunData(article, { run: { status: "passed", rubric_score: 80, arm_reward: 0.625 } })).expect(text("Arm Reward")).toExist().expect(text("0.63")).toExist();
    open(waiting).expect(text("Arm Reward")).toBeAbsent();
  });

  it("shows whom a step asked, on which instance and with which model and settings", () => {
    const agents = [
      { agent: "writer", instanceId: "claude-work", model: "opus", reasoning: "high", options: { fastMode: true, contextWindow: "1m" } },
      { instanceId: "codex" },
    ] as const;
    open(workflowRunData([entry("write", 1, 2, { agents })]))
      .expect(row("write@1")).toHaveText(/writer · opus, codex · default model/)
      .click(row("write@1"))
      .expect(attr("data-agent-choice", "writer")).toHaveText(/writer.*claude-work.*opus.*reasoning high.*fastMode on.*contextWindow 1m/)
      .expect(attr("data-agent-choice", "")).toHaveText(/unnamed agent.*codex.*default model/);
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
      .expect(attr("data-criterion", "true")).toHaveText(/passed 100.*true.*All sourced/)
      .expect(attr("data-criterion", "clear")).toHaveText(/failed 40.*clear.*Too many terms/)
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
    open(waiting)
      .expect(row("draft-1@3")).toBeAbsent()
      .click(button(/^Forgotten .*\(1\)$/))
      .click(row("draft-1@3"))
      .expect(text("The first draft")).toExist()
      .expect(button("Rewind to draft-1")).toBeAbsent();
  });

  it("says what the run waits for", () => {
    const panel = attr("data-run-waits");
    open(waiting)
      .expect(panel).toHaveText(/The child run clip \(run_2\).*A review: approve/);
    open(workflowRunData([], { run: { status: "queued" }, findings: [paused] })).expect(panel).toHaveText(/Its queue "default" is paused\. Resume it/);
    open(workflowRunData([], { run: { status: "running" } })).expect(panel).toBeAbsent();
  });

  it("goes back to the entry a person picks", () => {
    const rewound = open(waiting).click(row("draft-1@5")).click(button("Rewind to draft-1"));
    rewound.expectHas(rewind("draft-1"));
    open(waiting).click(row("approve@10")).expect(button(/^Rewind to/)).toBeAbsent();
  });

  it("draws the entries so far, and opens the one that is picked", () => {
    const node = attr("data-graph-node");
    const scene = open(waiting, { tab: "dag" });
    scene.expect(node).toHaveCount(5);
    scene
      .click(attr("data-graph-node", "draft-1"))
      .type(HtmlLocator.label("Note for draft-1"), "Shorter")
      .click(button("Rewind to draft-1"))
      .expectHas(rewind("draft-1", "Shorter"));
  });

  // Rewinding from the list used to send whatever note was left typed on the graph.
  it("sends the note typed on the graph only from the graph", () => {
    open(waiting, { tab: "dag" })
      .click(attr("data-graph-node", "draft-1"))
      .type(HtmlLocator.label("Note for draft-1"), "Shorter")
      .click(attr("data-workflow-tab", "compact"))
      .click(row("draft-1@5"))
      .click(button("Rewind to draft-1"))
      .expectHas(rewind("draft-1"));
  });

  // A double click used to send the run back twice.
  it("sends no second rewind while one is under way", () => {
    open(waiting)
      .click(row("draft-1@5"))
      .click(button("Rewind to draft-1"))
      .keepPending(rewind("draft-1"))
      .expect(button("Rewinding...")).toBeDisabled()
      .expectExact(rewind("draft-1"));
  });

  // Any action that ended made the button ready again, and a second press sent the turn twice.
  it("does not offer to send a turn again while it is being sent, whatever else ends", () => {
    const prompt = HtmlLocator.placeholder("Write to the agent, or drop images and videos here...");
    HtmlScene.start(WorkflowDetailPage, { runId: "run_1", session: "s1", stage: "draft-1" })
      .loaded("hierarchy", waiting)
      .click(button("Benchmark"))
      .keepPending(AddRunToBenchmarkCommand)
      .type(prompt, "Shorter")
      .click(button("Resume"))
      .keepPending(ResumeRunCommand)
      .fail(AddRunToBenchmarkCommand, new WorkbenchApiError({ status: 500, message: "No such suite", path: "/" }))
      .expect(button("Sending...")).toBeDisabled();
  });

  // Every action that went well once cleared what was typed for the agent.
  it("keeps what is typed for the agent until the turn is sent, whatever else ends", () => {
    const prompt = HtmlLocator.placeholder("Write to the agent, or drop images and videos here...");
    const added = 'Added run to "Golden" benchmark suite';
    const sent = "Sent to the agent. The run carries on from there.";
    HtmlScene.start(WorkflowDetailPage, { runId: "run_1", session: "s1", stage: "draft-1" })
      .loaded("hierarchy", waiting)
      .type(prompt, "Shorter")
      .click(button("Benchmark"))
      .resolve(AddRunToBenchmarkCommand, frozenRun)
      .sent(ToastProvider, toast.success({ id: `wf-${added}`, title: added }))
      .expect(prompt).toHaveValue("Shorter")
      .click(button("Resume"))
      // Without a protocol, because nobody picked one: the thread goes on with its own.
      .expectHas(ResumeRunCommand.make({ runId: "run_1", fromStage: "draft-1", invalidateDownstream: true, mode: "resume", prompt: "Shorter", sessionId: "s1" }).pipe(anyAnswer))
      .resolve(ResumeRunCommand, {
        ok: true, runId: "run_1", fromStage: "draft-1", status: "queued", mode: "resume",
        sessionId: "s1", parentSessionId: null, nativeSessionId: null, messageId: "msg_1", attachmentCount: 0,
      })
      .sent(ToastProvider, toast.success({ id: "wf-turn-s1", title: sent }))
      .expect(prompt).toHaveValue("");
  });

  // @spec INV-DUR-050
  it("says why a run whose history was deleted cannot be resumed, where the button would be", () => {
    const at = (history_pruned_at: string | null) =>
      HtmlScene.start(WorkflowDetailPage, { runId: "run_1", session: "s1", stage: "draft-1" }).loaded("hierarchy", workflowRunData([], { run: { status: "failed", history_pruned_at } }));
    const why = text("The history of this run was deleted, so it cannot be resumed. Queue its input again as a new run.");
    at("2026-12-21T07:00:00Z").expect(button("Resume")).toBeAbsent().expect(why).toExist();
    at(null).expect(button("Resume")).toExist().expect(why).toBeAbsent();
  });

  it("speaks of steps and child runs, never of stages or of what workflows are built on", () => {
    const shown = open(workflowRunData(article, { run: { status: "sleeping", current_stage: "approve" } }));
    for (const tab of ["compact", "timeline", "history", "dag"]) shown.click(attr("data-workflow-tab", tab)).expect(machinery).toBeAbsent();
    shown.click(button(/^Signal/)).expect(attr("data-signal-modal")).toExist().expect(machinery).toBeAbsent();
    open(waiting).click(button(/^Customize/)).expect(attr("data-customize-wf-view-modal")).toExist().expect(machinery).toBeAbsent();
  });

  it("shows a reviewer what the workflow asks them to look at, beside the wait and in the entry", () => {
    const review = (show: Schema.Json) => workflowRunData([entry("approve", 1, null, { kind: "review", status: "waiting", show })]);
    open(review("The draft to approve"))
      .expect(attr("data-run-waits")).toHaveText(/A review: approve.*To review.*The draft to approve/)
      .click(row("approve@1"))
      .expect(row("approve@1")).toExist();
    open(review({ score: 91 })).expect(attr("data-run-waits")).toHaveText(/"score": 91/);
  });

  it("offers to hide only the sections that can be hidden, and keeps what else a saved view says", () => {
    const view = defaultWorkflowDetailViewConfig("articles");
    const saved = { ...view, sections: [{ id: "history_tabs", enabled: false, defaultExpanded: true }] } as const;
    open({ ...waiting, workflowViewConfig: saved })
      .click(button(/^Customize/))
      .expect(HtmlLocator.label("Custom Panels")).toBeAbsent()
      .expect(HtmlLocator.label("History & Graph Tabs")).toBeAbsent()
      .change(HtmlLocator.label("Input and Results"), { checked: false })
      .click(button("Save View"))
      .expectHas(
        SaveWorkflowViewCommand.make({
          ...saved,
          factoryId: "articles",
          sections: [...saved.sections, { id: "input_results", enabled: false, defaultExpanded: true }],
        }).pipe(anyAnswer),
      );
  });

  // A path that ends in a word every object knows once showed the source of a function.
  it("shows the fields of the manifest that the view names, and none for a path that leads nowhere", () => {
    const customMetadataFields = [
      { key: "a", label: "Topic", jsonPath: "payload.topic" },
      { key: "b", label: "Tone", jsonPath: "payload.tone" },
      { key: "c", label: "Maker", jsonPath: "payload.constructor" },
      { key: "d", label: "Reader", jsonPath: "payload.reader" },
    ];
    const run = { manifest_json: '{"workflow":{"name":"article","version":1},"payload":{"topic":"Tides","tone":{"dry":true},"reader":null}}' };
    open({ ...workflowRunData([], { run }), workflowViewConfig: { ...defaultWorkflowDetailViewConfig("articles"), customMetadataFields } })
      .expect(text("TopicTides")).toExist()
      .expect(text('{"dry":true}')).toExist()
      .expect(text("Maker")).toBeAbsent()
      .expect(text("Reader")).toBeAbsent();
  });

  it("offers the finished entries to a reviewer who sends the run back", () => {
    const rewindTo = HtmlLocator.label("Rewind to");
    const scene = open(waiting).click(button(/Signal/));
    scene.expect(Locator.tag("option").pipe(inside(rewindTo))).toHaveCount(4);
    scene
      .change(rewindTo, "facts")
      .click(button(/^(Send|Deliver)/))
      .expectHas(reviewRewind("facts"));
  });

  it("shows the child runs of a run that has any, until a person closes them", () => {
    const [panel, tab] = [button(/child$/), button(/^Parent & Child Runs\s*\d+$/)];
    const child = text("run_child_1");
    const parent = open({ ...workflowRunData([]), childrenTree: [{ ...runRow({ id: "run_child_1", parent_run_id: "run_1" }), children: [] }] });
    parent.expect(child).toExist().click(panel).expect(child).toBeAbsent().click(panel).expect(child).toExist().click(tab).expect(child).toBeAbsent();

    open(workflowRunData([])).expect(panel).toBeAbsent().click(tab).expect(text("This run has started no child runs.")).toExist().click(tab).expect(panel).toBeAbsent();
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

  it("shows its activities and spans, and no graph even when a link asks for one", () => {
    open(older, { tab: "dag" })
      .expect(attr("data-workflow-tab")).toHaveCount(3)
      .expect(attr("data-workflow-tab", "compact")).toHaveText(/Activities.*2/)
      .expect(attr("data-graph-node")).toBeAbsent()
      .expect(text("write")).toExist()
      .expect(text("judge")).toExist();
  });

  it("offers nothing that would carry on with it", () => {
    open(older)
      .click(text("write · studio-1"))
      .expect(text("Step: write")).toExist()
      .expect(button(/Resume|Rewind|Signal|Spawn/)).toBeAbsent()
      .expect(machinery).toBeAbsent();
  });

  it("opens the child run that an activity started, from the list and from the timeline", () => {
    const withChild = olderRunData({}, { activities: [{ ...activity, activity_kind: "child_workflow", child_run_id: "run_2" }] });
    const child = navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId: "run_2" }, search: {} }));
    open(withChild).click(button("Child Run")).expectHas(child);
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
    const search = (words: string) => history.type(HtmlLocator.placeholder("Filter event type, step, actor, or payload..."), words);
    for (const words of ["CREATED", "write", "operator", " tides "]) search(words).expect(text("run.created")).toExist().expect(text("run.passed")).toBeAbsent();
    search("nothing").expect(text("No event matches.")).toExist();
    open(olderRunData(), { tab: "history" }).expect(text("This run has recorded no events.")).toExist();
  });

  const message: WorkflowHierarchyData["agentThread"][number] = {
    id: "m1", session_id: "s1", run_id: "run_1", stage_id: "write", turn_index: 0, role: "assistant", mode: "normal", content_text: "A draft",
    attachments_json: "[]", metadata_json: "{}", created_at: "2026-12-21T07:00:00Z",
  };

  it("shows the thread of the step that is opened, and every message when that step has none", () => {
    const data = olderRunData({}, { agentThread: [message, { ...message, id: "m2", session_id: "s2", stage_id: "judge", content_text: "A score" }] });
    const thread = (stage: string) => HtmlScene.start(WorkflowDetailPage, { runId: "run_1", session: "none", stage }).loaded("hierarchy", data);
    thread("judge").expect(text("A score")).toExist().expect(text("A draft")).toBeAbsent();
    thread("render").expect(text("A score")).toExist().expect(text("A draft")).toExist();
  });

  it("still shows where an old conversation was marked as compacted, and takes no token figures from it", () => {
    const usage = {
      id: "i1", run_id: "run_1", session_id: "s1", stage_id: "write", protocol: "claude-agent-rpc", turn_index: 0, item_type: "token_usage", status: "completed", title: "", detail_text: "",
      payload_json: "{}", duration_ms: null, used_tokens: 92_000, max_tokens: 200_000, cached_tokens: null, reasoning_tokens: null,
      created_at: "2026-12-21T07:00:00Z", updated_at: "2026-12-21T07:00:00Z",
    };
    const compaction = { ...usage, id: "i2", item_type: "context_compaction", title: "Context compacted", used_tokens: 28_000, max_tokens: 100_000 };
    HtmlScene.start(WorkflowDetailPage, { runId: "run_1", session: "s1" })
      .loaded("hierarchy", olderRunData({}, { streamItems: [usage, compaction] }))
      .expect(text("Context compacted")).toExist()
      .expect(text("92k / 200k (46%)")).toExist();
  });

  it("says that an agent did not report its token usage, and makes up no figure", () => {
    HtmlScene.start(WorkflowDetailPage, { runId: "run_1", session: "s1" })
      .loaded("hierarchy", olderRunData({}, { agentThread: [message] }))
      .expect(attr("data-t3-context-bar", "true")).toHaveText("claude-agent-rpcToken usage not reported");
  });
});

describe("where a run is, in a list", () => {
  it("is its step, and nothing before the first one", () => {
    expect(["draft-1", "approve", "", "queued"].map((current_stage) => currentStep({ current_stage }))).toEqual(["draft-1", "approve", null, null]);
  });
});

describe("the factories card", () => {
  const card = (rows: ReadonlyArray<FactoryRow>) =>
    HtmlScene.start(
      Html.component({ name: "Card", model: Schema.Struct({}), message: Answered }).make({
        init: () => ({}),
        update: ($) => $,
        view: (h) => FactoriesCard(h, { factories: rows }),
      }),
      {},
    );

  it("names a factory's workflow and version, or says that it has none", () => {
    card([
      factoryRow("articles", { workflow_name: "article", workflow_version: 2 }),
      factoryRow("clips"),
    ])
      .expect(attr("data-factory", "articles")).toHaveText(/workflow article@2/)
      .expect(attr("data-factory", "clips")).toHaveText(/No workflow, so it can take no runs/);
  });

  it("draws a workflow's latest run, which opens on a click, and says so when there is none", () => {
    const shape = () => HtmlScene.start(FactoryShape, { factoryId: "articles" });
    shape()
      .loaded("shape", { latest: { run: runRow(waiting.run), entries: article } })
      .expect(attr("data-graph-node")).toHaveCount(5)
      .expect(button("How tides work")).toExist();
    shape().loaded("shape", { latest: null }).expect(text("No runs yet. The first one will show its shape.")).toExist();
  });
});

describe("the control plane client", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Answers each route as the control plane would, and keeps the routes asked for. */
  const serve = ({ workflowRun, ...hierarchy }: WorkflowHierarchyData) => {
    const asked: Array<string> = [];
    const entries = Schema.encodeSync(Schema.Array(RunEntrySchema))(workflowRun?.entries ?? []);
    const { id, title, factory_id: factoryId, queue_id: queueId, status, attempts } = hierarchy.run;
    const diagnosed = { id, title, factoryId, queueId, status, step: "", workflow: "article@1", attempts };
    const answers = new Map<string, object>([
      ["/v1/runs/run_1/hierarchy", hierarchy],
      ["/v1/runs/run_1/entries", { entries }],
      ["/v1/runs/run_1/diagnosis", { run: diagnosed, findings: workflowRun?.findings ?? [] }],
      ["/v1/runs", { runs: [runRow(hierarchy.run)], nextCursor: null, hasMore: false, totalCount: 1 }],
    ]);
    vi.stubGlobal("fetch", (url: string) => {
      const [path = ""] = url.split("?");
      asked.push(path);
      const answer = answers.get(path);
      return Promise.resolve(answer ? Response.json(answer) : Response.json({ error: "Not found" }, { status: 404 }));
    });
    return asked;
  };

  it("reads a run's entries with the run, and what keeps it from starting while it is queued", async () => {
    const asked = serve(waiting);
    const data = await Effect.runPromise(getWorkflowHierarchy({ runId: "run_1" }));
    expect(data.workflowRun).toEqual(waiting.workflowRun);
    expect([...asked].sort()).toEqual(["/v1/runs/run_1/entries", "/v1/runs/run_1/hierarchy"]);
    const { latest } = await Effect.runPromise(getLatestWorkflowRun("articles"));
    expect(latest?.entries).toEqual(article);

    const queued = workflowRunData([], { run: { status: "queued" }, findings: [paused] });
    serve(queued);
    expect((await Effect.runPromise(getWorkflowHierarchy({ runId: "run_1" }))).workflowRun).toEqual(queued.workflowRun);
  });

  it("reads the answers of a control plane that still sends stages and of one that no longer does", async () => {
    const run = { ...olderRunData(), stagesJson: '[{"id":"write"}]' };
    const factory = factoryRow("clips");
    for (const [hierarchy, row] of [[run, { ...factory, stages_json: "[]" }], [olderRunData(), factory]] as const) {
      vi.stubGlobal("fetch", (url: string) => Promise.resolve(Response.json(url.includes("/factories") ? { factories: [row], rubrics: [] } : hierarchy)));
      expect(await Effect.runPromise(getWorkflowHierarchy({ runId: "run_1" }))).toEqual(olderRunData());
      expect(await Effect.runPromise(listFactories())).toEqual([factory]);
    }
  });

  // A header takes only Latin-1, so a file with another name could not be uploaded.
  it("uploads files one after the other, whatever their names are, and stops at the first that is refused", () => {
    serve(waiting);
    const others = fetch;
    const uploaded: Array<string> = [];
    vi.stubGlobal("fetch", (url: string) => {
      const { pathname, searchParams } = new URL(url, "http://workbench");
      if (pathname !== "/v1/runs/run_1/attachments") return others(url);
      const filename = searchParams.get("filename") ?? "";
      uploaded.push(filename);
      const attachment = { artifactId: `a${uploaded.length}`, mimeType: "image/png", filename, mediaUrl: "/f.png", bytes: 1, sha256: "ab" };
      return Promise.resolve(filename === "bad.png" ? Response.json({ error: "Too large" }, { status: 413 }) : Response.json({ attachment }));
    });
    const pick = (...names: ReadonlyArray<string>) => ({ files: names.map((name) => new File(["x"], name, { type: "image/png" })) });
    const attached = (nth: number) => Locator.make(`attachment ${nth}`, (root) => Locator.all(root, HtmlLocator.role("button", { name: /^Remove / })).slice(nth - 1, nth));
    return inWorkbench("/workflows/run_1?stage=draft-1&session=none", (play) =>
      Effect.gen(function* () {
        yield* play.change(attr("type", "file"), pick("\u622a\u56fe.png", "b.png"));
        yield* play.expect(attached(1)).toHaveAttribute("aria-label", "Remove \u622a\u56fe.png");
        yield* play.expect(attached(2)).toHaveAttribute("aria-label", "Remove b.png");
        yield* play.change(attr("type", "file"), pick("bad.png", "c.png"));
        yield* play.expect(text("Too large")).toExist();
        expect(uploaded).toEqual(["\u622a\u56fe.png", "b.png", "bad.png"]);
      }),
    );
  });

  it("asks for no entries of a run from before workflows were code", async () => {
    const asked = serve(olderRunData());
    const data = await Effect.runPromise(getWorkflowHierarchy({ runId: "run_1" }));
    expect(data.workflowRun).toBeUndefined();
    expect(asked).toEqual(["/v1/runs/run_1/hierarchy"]);
    expect(await Effect.runPromise(getLatestWorkflowRun("clips"))).toEqual({ latest: null });
  });
});
