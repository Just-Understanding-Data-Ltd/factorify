import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { Effect, Schema } from "effect";
import { type RunEntry, RunEntrySchema } from "@tx-agent-kit/sdk/protocol";
import type { FactoryRow, RunDetailData, WorkflowHierarchyData } from "./domain/types";
import { entry, stageRunData, worker, workflowRunData } from "./testing/fixtures";
import { openWorkbench } from "./testing/views";

type Workbench = Awaited<ReturnType<typeof openWorkbench>>;
let workbench: Workbench;
let WorkflowDetailPage: typeof import("./pages/workflow-detail-page").WorkflowDetailPage;
let AnnotateDetailPanel: typeof import("./pages/annotate-page").AnnotateDetailPanel;
let FactoriesCard: typeof import("./components/shared/factories-card").FactoriesCard;
let FactoryShape: typeof import("./components/shared/factories-card").FactoryShape;
let ResumeRunCommand: typeof import("./queries").ResumeRunCommand;
let SendWorkflowSignalCommand: typeof import("./queries").SendWorkflowSignalCommand;

let client: typeof import("./lib/api-client");

beforeAll(async () => {
  workbench = await openWorkbench();
  ({ WorkflowDetailPage } = await workbench.ssrLoadModule("/src/pages/workflow-detail-page.ts"));
  ({ AnnotateDetailPanel } = await workbench.ssrLoadModule("/src/pages/annotate-page.ts"));
  ({ FactoriesCard, FactoryShape } = await workbench.ssrLoadModule("/src/components/shared/factories-card.ts"));
  ({ ResumeRunCommand, SendWorkflowSignalCommand } = await workbench.ssrLoadModule("/src/queries/index.ts"));
  const { ControlPlaneClient, ControlPlaneClientLive } = await workbench.ssrLoadModule("/src/lib/api-client.ts");
  client = { ControlPlaneClient, ControlPlaneClientLive };
}, 60_000);
afterAll(() => workbench.close());

const { attr, inside, text } = Locator;
const { role } = HtmlLocator;
const row = (key: string) => attr("data-entry", key);
const button = (name: string | RegExp) => role("button", { name });

const open = (data: WorkflowHierarchyData, props: { readonly tab?: string; readonly stage?: string } = {}) =>
  HtmlScene.start(WorkflowDetailPage, { runId: data.run.id, ...props }).loaded("hierarchy", data);

/** What a command's answer turns into; a scene compares only what was asked. */
const Answered = UiSchema.TaggedEnum({ Answered: {} });
const answered = () => Answered.Answered();

/** The request to go back to an entry of run_1, with or without a note. */
const rewind = (fromStage: string, note?: string) =>
  ResumeRunCommand.make({ runId: "run_1", fromStage, invalidateDownstream: true, ...(note ? { note } : {}) }).pipe(Command.match({ onSuccess: answered, onFailure: answered }));

/** The answer to a review that sends run_1 back to an entry. */
const reviewRewind = (rewindToStage: string) =>
  SendWorkflowSignalCommand.make({
    runId: "run_1",
    signalName: "human_approval",
    payloadJson: JSON.stringify({ decision: "rewind", reviewer: "operator", rewindToStage }, null, 2),
    wakeRun: true,
  }).pipe(Command.match({ onSuccess: answered, onFailure: answered }));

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

describe("the page of a typed workflow's run", () => {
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

  it("offers the finished entries, not stages, to a reviewer who sends the run back", () => {
    const rewindTo = HtmlLocator.label("Rewind to");
    const scene = open(waiting).click(button(/Signal/));
    scene.expect(Locator.tag("option").pipe(inside(rewindTo))).toHaveCount(4);
    scene
      .change(rewindTo, "facts")
      .click(button(/^(Send|Deliver)/))
      .expectHas(reviewRewind("facts"));
  });

  it("takes in what the run did since, as the page refetches", () => {
    const scene = open(workflowRunData([entry("facts", 1, null)]));
    scene.expect(row("draft@3")).toBeAbsent();
    scene.loaded("hierarchy", workflowRunData([entry("facts", 1, 2), entry("draft", 3, null)])).expect(row("draft@3")).toExist();
  });
});

describe("the page of a JSON-stage run", () => {
  it("still draws its stages and shows nothing of entries", () => {
    const data = stageRunData(["outline", "write", "judge"], { manifest_json: "{}", status: "sleeping", current_stage: "write" });
    open(data, { tab: "dag" }).expect(attr("data-graph-node")).toHaveCount(3).expect(attr("data-run-waits")).toBeAbsent();
    open(data).expect(attr("data-entry")).toBeAbsent().expect(text("article@1")).toBeAbsent();
  });
});

describe("the factories card", () => {
  const factory = (id: string, over: Partial<FactoryRow>): FactoryRow => ({ id, name: id, version: "1", output_type: "text/markdown", stages_json: "[]", ...over });
  const card = (rows: ReadonlyArray<FactoryRow>) =>
    HtmlScene.start(
      Html.component({ name: "Card", model: Schema.Struct({}), message: Answered }).make({
        init: () => ({}),
        update: ($) => $,
        view: (h) => FactoriesCard(h, { factories: rows }),
      }),
      {},
    );

  it("names a factory's workflow and version, or lists its stages", () => {
    card([
      factory("articles", { workflow_name: "article", workflow_version: 2 }),
      factory("clips", { stages_json: '[{"id":"cut"},{"id":"render"}]' }),
    ])
      .expect(attr("data-factory", "articles")).toHaveText(/workflow article@2/)
      .expect(attr("data-factory", "clips")).toHaveText(/cut.*render/);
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
    Effect.runPromise(client.ControlPlaneClient.use(use).pipe(Effect.provide(client.ControlPlaneClientLive)));

  it("reads a typed workflow's entries, and the workers that could run it, with the run", async () => {
    const asked = serve(waiting);
    const data = await read((api) => api.getWorkflowHierarchy({ runId: "run_1" }));
    expect(data.workflowRun).toEqual(waiting.workflowRun);
    expect([...asked].sort()).toEqual(["/v1/runs/run_1/entries", "/v1/runs/run_1/hierarchy", "/v1/workers"]);
    const { latest } = await read((api) => api.getLatestWorkflowRun("articles"));
    expect(latest?.entries).toEqual(article);
  });

  it("reads what a reviewer is asked to look at with the run they annotate", async () => {
    const { enrichments, toReview: _, ...detail } = reviewed;
    const entries = [entry("approve", 1, null, { kind: "review", status: "waiting", show: { score: 91 } })];
    vi.stubGlobal("fetch", (url: string) =>
      Promise.resolve(Response.json(url.endsWith("/entries") ? { entries } : url.endsWith("/enrichments") ? { enrichments } : detail)),
    );
    expect((await read((api) => api.getRunDetail("run_1"))).toReview).toEqual([{ name: "approve", text: '{"score":91}' }]);
  });

  it("asks for no entries of a JSON-stage run", async () => {
    const asked = serve(stageRunData(["write"]));
    const data = await read((api) => api.getWorkflowHierarchy({ runId: "run_1" }));
    expect(data.workflowRun).toBeUndefined();
    expect(asked).toEqual(["/v1/runs/run_1/hierarchy"]);
    expect(await read((api) => api.getLatestWorkflowRun("clips"))).toEqual({ latest: null });
  });
});
