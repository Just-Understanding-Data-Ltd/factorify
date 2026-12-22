import { afterEach, describe, expect, it, vi } from "vitest";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { Effect, Schema } from "effect";
import { type RunEntry, RunEntrySchema } from "@tx-agent-kit/sdk/protocol";
import type { FactoryRow, RunDetailData, WorkflowHierarchyData } from "./domain/types";
import { Answered, anyAnswer, button } from "./testing";
import { entry, factoryRow, olderRunData, runRow, worker, workflowRunData } from "./testing/fixtures";
import { ControlPlaneClient, ControlPlaneClientLive } from "./lib/api-client";
import { FactoriesCard, FactoryShape } from "./components/shared/factories-card";
import { WorkbenchApiError } from "./domain/errors";
import { currentStep } from "./domain/run-status";
import { AddRunToBenchmarkCommand, ResumeRunCommand, SaveAnnotationViewCommand, SendWorkflowSignalCommand, SubmitVerdictCommand } from "./queries";
import { WorkflowDetailPage } from "./pages/workflow-detail-page";
import { AnnotateDetailPanel } from "./pages/annotate-page";
import { navigatePush, WorkbenchRoute } from "./routes";

const { attr, inside, text } = Locator;
const row = (key: string) => attr("data-entry", key);

const open = (data: WorkflowHierarchyData, props: { readonly tab?: string; readonly stage?: string } = {}) =>
  HtmlScene.start(WorkflowDetailPage, { runId: data.run.id, ...props }).loaded("hierarchy", data);

const approval = {
  id: "approval_1", run_id: "run_1", factory_id: "articles", gate_id: "approve", mode: "human", status: "pending",
  decision: null, reviewer: null, note: null, created_at: "2026-01-01T00:00:00.000Z",
};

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
const reviewed: RunDetailData = {
  run: { ...waiting.run, status: "waiting-human-review" },
  childCount: 0,
  artifacts: [],
  sessions: [],
  spans: [],
  events: [],
  activities: [],
  messages: [],
  enrichments: [],
  toReview: [],
  viewConfig: {
    id: "v",
    factoryId: "articles",
    presetName: "Default",
    tableColumns: [],
    defaultFilters: { unannotatedOnly: true },
    viewerPanels: [],
    verdictActions: [],
    visibleCriterionIds: [],
    quickTags: [],
    autoPlay: false,
    autoAdvance: false,
    mobileCompactMode: false,
  },
};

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
      .expect(panel).toHaveText(/The child run clip \(run_2\).*A review: approve/)
      .expect(text("No online worker runs article@1")).toBeAbsent();
    open(workflowRunData([], { run: { status: "queued" }, workers: [worker("studio-1", { workflows_json: "[]" })] }))
      .expect(panel).toHaveText(/No online worker runs article@1/);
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
    HtmlScene.start(AnnotateDetailPanel, { runId: "run_1", nextRunId: null, queueCount: 1 })
      .loaded("detail", { ...reviewed, toReview: [{ name: "approve", text: "The draft to approve" }] })
      .expect(text("The draft to approve")).toExist();
  });

  // Sent without its approval, the verdict was only written down: the run left the queue and never went on.
  it("sends no verdict on a run that waits for one until it knows which approval to answer", () => {
    const annotate = () =>
      HtmlScene.start(AnnotateDetailPanel, { runId: "run_1", nextRunId: null, queueCount: 1 }).loaded("detail", { ...reviewed, toReview: [] });
    const sent = (scene: ReturnType<typeof annotate>) =>
      scene.click(button(/^Good/)).pending.map(({ command }) => command.name).includes(SubmitVerdictCommand.key);
    expect(sent(annotate().keepPending("approvals"))).toBe(false);
    expect(sent(annotate().loaded("approvals", []))).toBe(false);
    expect(sent(annotate().loaded("approvals", [approval]))).toBe(true);
  });

  it("keeps the note a reviewer is writing when they save how the page looks", () => {
    const note = HtmlLocator.placeholder("Optional feedback for rubric calibration & GEPA...");
    HtmlScene.start(AnnotateDetailPanel, { runId: "run_1", nextRunId: null, queueCount: 1 })
      .loaded("detail", { ...reviewed, toReview: [] })
      .loaded("approvals", [approval])
      .type(note, "Too long")
      .click(button("Customize"))
      .click(button("Save Layout"))
      .resolve(SaveAnnotationViewCommand, { ok: true })
      .expect(note).toHaveValue("Too long");
  });

  it("does not offer the next run when there is none", () => {
    HtmlScene.start(AnnotateDetailPanel, { runId: "run_1", nextRunId: null, queueCount: 1 })
      .loaded("detail", { ...reviewed, toReview: [] })
      .expect(button(/^Skip/)).toBeDisabled();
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
    const history = open(olderRunData({}, { events: [event, { ...event, event_id: "e2", event_type: "run.passed", actor: "studio-1", stage_id: null, payload_json: "{}" }] }), { tab: "history" });
    const search = (words: string) => history.type(HtmlLocator.placeholder("Filter event type, step, actor, or payload..."), words);
    for (const words of ["CREATED", "write", "operator", " tides "]) search(words).expect(text("run.created")).toExist().expect(text("run.passed")).toBeAbsent();
    search("nothing").expect(text("No raw instrumentation events recorded for this workflow.")).toExist();
  });

  it("shows the thread of the step that is opened, and every message when that step has none", () => {
    const message: WorkflowHierarchyData["agentThread"][number] = {
      id: "m1", session_id: "s1", run_id: "run_1", stage_id: "write", turn_index: 0, role: "assistant", mode: "normal", content_text: "A draft",
      attachments_json: "[]", metadata_json: "{}", created_at: "2026-12-21T07:00:00Z",
    };
    const data = olderRunData({}, { agentThread: [message, { ...message, id: "m2", session_id: "s2", stage_id: "judge", content_text: "A score" }] });
    const thread = (stage: string) => HtmlScene.start(WorkflowDetailPage, { runId: "run_1", session: "none", stage }).loaded("hierarchy", data);
    thread("judge").expect(text("A score")).toExist().expect(text("A draft")).toBeAbsent();
    thread("render").expect(text("A score")).toExist().expect(text("A draft")).toExist();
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
      factoryRow("clips", { workflow_name: null, workflow_version: null }),
    ])
      .expect(attr("data-factory", "articles")).toHaveText(/workflow article@2/)
      .expect(attr("data-factory", "clips")).toHaveText(/No workflow, so it can take no runs/);
  });

  it("draws a workflow's latest run, which opens on a click, and says so when there is none", () => {
    const shape = () => HtmlScene.start(FactoryShape, { factoryId: "articles" });
    shape()
      .loaded("shape", { latest: { run: waiting.run, entries: article } })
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
    const answers = new Map<string, object>([
      ["/v1/runs/run_1/hierarchy", hierarchy],
      ["/v1/runs/run_1/entries", { entries }],
      ["/v1/workers", { workers: workflowRun?.workers ?? [] }],
      ["/v1/runs", { runs: [hierarchy.run], nextCursor: null, hasMore: false, totalCount: 1 }],
    ]);
    vi.stubGlobal("fetch", (url: string) => {
      const [path = ""] = url.split("?");
      asked.push(path);
      const answer = answers.get(path);
      return Promise.resolve(answer ? Response.json(answer) : Response.json({ error: "Not found" }, { status: 404 }));
    });
    return asked;
  };
  const read = <A, E>(use: (api: import("./lib/api-client").ControlPlaneClientShape) => Effect.Effect<A, E>) =>
    Effect.runPromise(ControlPlaneClient.use(use).pipe(Effect.provide(ControlPlaneClientLive)));

  it("reads a run's entries, and the workers that could run it, with the run", async () => {
    const asked = serve(waiting);
    const data = await read((api) => api.getWorkflowHierarchy({ runId: "run_1" }));
    expect(data.workflowRun).toEqual(waiting.workflowRun);
    expect([...asked].sort()).toEqual(["/v1/runs/run_1/entries", "/v1/runs/run_1/hierarchy", "/v1/workers"]);
    const { latest } = await read((api) => api.getLatestWorkflowRun("articles"));
    expect(latest?.entries).toEqual(article);
  });

  it("reads the answers of a control plane that still sends stages and of one that no longer does", async () => {
    const run = { ...olderRunData(), stagesJson: '[{"id":"write"}]', journal: [], activitiesByStage: {} };
    const factory = { id: "clips", name: "Clips", version: "1", output_type: "video/mp4", workflow_name: null, workflow_version: null };
    for (const [hierarchy, row] of [[run, { ...factory, stages_json: "[]" }], [olderRunData(), factory]] as const) {
      vi.stubGlobal("fetch", (url: string) => Promise.resolve(Response.json(url.includes("/factories") ? { factories: [row] } : hierarchy)));
      expect(await read((api) => api.getWorkflowHierarchy({ runId: "run_1" }))).toEqual(olderRunData());
      expect(await read((api) => api.listFactories())).toEqual([factory]);
    }
  });

  it("reads what a reviewer is asked to look at with the run they annotate", async () => {
    const { enrichments, toReview: _, ...detail } = reviewed;
    const entries = [entry("approve", 1, null, { kind: "review", status: "waiting", show: { score: 91 } })];
    vi.stubGlobal("fetch", (url: string) =>
      Promise.resolve(Response.json(url.endsWith("/entries") ? { entries } : url.endsWith("/enrichments") ? { enrichments } : detail)),
    );
    expect((await read((api) => api.getRunDetail("run_1"))).toReview).toEqual([{ name: "approve", text: '{"score":91}' }]);
  });

  it("asks for no entries of a run from before workflows were code", async () => {
    const asked = serve(olderRunData());
    const data = await read((api) => api.getWorkflowHierarchy({ runId: "run_1" }));
    expect(data.workflowRun).toBeUndefined();
    expect(asked).toEqual(["/v1/runs/run_1/hierarchy"]);
    expect(await read((api) => api.getLatestWorkflowRun("clips"))).toEqual({ latest: null });
  });
});
