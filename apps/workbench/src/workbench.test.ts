import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import {
  AnnotationViewConfigSchema as ControlPlaneAnnotationViewConfigSchema,
  defaultAnnotationViewConfig,
} from "@tx-agent-kit/application/control-plane/schemas";
import { annotateQueueSearch } from "./domain/annotate-queue";
import { LIVE_EVENT_NAMES, refreshScopeForEvent, refreshScopeOnStreamConnect } from "./domain/live-events";
import appSource from "./app.ts?raw";
import annotatePageSource from "./pages/annotate-page.ts?raw";
import { resolveApprovalBody } from "./domain/approval";
import * as QueryTags from "./queries/tags";
import { stageResumeRequest } from "./domain/stage-resume";
import { banditTargetFactory } from "./domain/bandit-target";
import { scheduleTriggerToast, webhookTestToast } from "./domain/action-outcome";
import { turnProtocolField } from "./domain/agent-turn";
import { providerFormDraft } from "./domain/provider-form";
import { serializeTypedDraftToJson } from "./domain/typed-draft";
import { attachmentUploadRequest } from "./domain/upload";
import { annotateHotkey } from "./domain/hotkeys";
import apiClientSource from "./lib/api-client.ts?raw";
import providersPageSource from "./pages/providers-page.ts?raw";
import banditsPageSource from "./pages/bandits-page.ts?raw";
import workflowDetailPageSource from "./pages/workflow-detail-page.ts?raw";
import compactHistoryTableSource from "./components/workflows/compact-history-table.ts?raw";
import { buildDagLayout } from "./domain/dag-layout";
import { buildCompactGroups, buildTimelineBars, flattenChildWorkflows } from "./domain/workflow-history";
import { resolvePrimaryMedia } from "./domain/media";
import { computeContextUsage } from "./domain/context-usage";
import { paginateOffsetRows, sortDataTableRows } from "./domain/data-table-utils";
import { AnnotationViewConfigSchema, type WorkflowHierarchyData } from "./domain/types";
import { floorCounts, RUN_STATUSES, spanStageStatus } from "./domain/run-status";
import workflowsPageSource from "./pages/workflows-page.ts?raw";
import factoryFloorSource from "./components/shared/factory-floor-grid.ts?raw";

const parseJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

const sampleHierarchy: WorkflowHierarchyData = {
  run: {
    id: "run_root_1",
    factory_id: "example-editorial",
    queue_id: "default",
    arm_id: "default",
    title: "Sample Workflow",
    status: "running",
    current_stage: "generate",
    priority: "normal",
    manifest_json: "{}",
    timeline_ast_json: null,
    leased_by_worker: "worker-1",
    rubric_score: 88,
    blocker_count: 0,
    human_verdict: null,
    final_artifact_uri: null,
    final_artifact_sha256: null,
    cost_millicents: 1200,
    attempts: 2,
    last_error: null,
    created_at: "2026-12-21T07:00:00Z",
    updated_at: "2026-12-21T07:01:00Z",
    parent_run_id: null,
    parent_stage_id: null,
    root_run_id: "run_root_1",
    depth: 0,
  },
  breadcrumb: [
    { id: "run_root_1", factory_id: "example-editorial", title: "Sample Workflow", status: "running", parent_stage_id: null, depth: 0 },
  ],
  childrenTree: [
    {
      id: "run_child_1",
      factory_id: "example-editorial",
      title: "Child Sub-Workflow",
      status: "passed",
      current_stage: "done",
      parent_run_id: "run_root_1",
      parent_stage_id: "generate",
      root_run_id: "run_root_1",
      depth: 1,
      attempts: 1,
      cost_millicents: 300,
      rubric_score: 92,
      created_at: "2026-12-21T07:00:10Z",
      updated_at: "2026-12-21T07:00:40Z",
      children: [],
    },
  ],
  stagesJson: JSON.stringify([
    { id: "research", kind: "research", dependsOn: [] },
    { id: "generate", kind: "code-agent", dependsOn: ["research"] },
    { id: "render", kind: "render", dependsOn: ["generate"] },
  ]),
  journal: [],
  activities: [
    {
      id: "act_1",
      run_id: "run_root_1",
      stage_id: "generate",
      activity_name: "generate-script",
      activity_kind: "agent",
      attempt: 1,
      status: "failed",
      worker_id: "worker-1",
      session_id: "ses_1",
      child_run_id: null,
      idempotency_key: null,
      scheduled_at: "2026-12-21T07:00:01Z",
      started_at: "2026-12-21T07:00:02Z",
      completed_at: "2026-12-21T07:00:05Z",
      duration_ms: 3000,
      input_json: "{}",
      output_json: null,
      failure_json: '{"error":"retry"}',
      cost_millicents: 400,
      created_at: "2026-12-21T07:00:01Z",
      updated_at: "2026-12-21T07:00:05Z",
    },
    {
      id: "act_2",
      run_id: "run_root_1",
      stage_id: "generate",
      activity_name: "generate-script",
      activity_kind: "agent",
      attempt: 2,
      status: "completed",
      worker_id: "worker-1",
      session_id: "ses_1",
      child_run_id: null,
      idempotency_key: null,
      scheduled_at: "2026-12-21T07:00:06Z",
      started_at: "2026-12-21T07:00:07Z",
      completed_at: "2026-12-21T07:00:15Z",
      duration_ms: 8000,
      input_json: "{}",
      output_json: '{"ok":true}',
      failure_json: null,
      cost_millicents: 800,
      created_at: "2026-12-21T07:00:06Z",
      updated_at: "2026-12-21T07:00:15Z",
    },
  ],
  activitiesByStage: {},
  spans: [],
  events: [],
  sessions: [],
  agentThread: [],
  attachments: [],
  pendingApprovals: [],
};

describe("Factorify Effect UI Workbench domain logic", () => {
  it("groups multi-attempt activities and includes child sub-workflows in Temporal Compact & Timeline views", () => {
    const groups = buildCompactGroups(sampleHierarchy);
    expect(groups.length).toBe(2);
    const gen = groups.find((g) => g.stageId === "generate" && g.category === "agent");
    expect(gen?.totalAttempts).toBe(2);
    expect(gen?.status).toBe("completed");
    expect(gen?.costMillicents).toBe(1200);

    const bars = buildTimelineBars(groups, true);
    expect(bars.length).toBe(2);
    expect(flattenChildWorkflows(sampleHierarchy.childrenTree).length).toBe(1);
  });

  it("computes topological DAG layout with agent stage session mapping", () => {
    const dag = buildDagLayout({
      run: sampleHierarchy.run,
      stagesJson: sampleHierarchy.stagesJson,
      activities: sampleHierarchy.activities,
      spans: [],
      journal: [],
      sessions: [],
    });
    expect(dag.nodes.length).toBe(3);
    expect(dag.edges.length).toBe(2);
    const genNode = dag.nodes.find((n) => n.id === "generate");
    expect(genNode?.sessionId).toBe("ses_1");
    expect(genNode?.isAgentStage).toBe(true);
  });

  it("resolves multi-slide image carousels from core-media-probe arrays", () => {
    const media = resolvePrimaryMedia(sampleHierarchy.run, [], [
      {
        id: "enr_1",
        run_id: "run_root_1",
        factory_id: "example-editorial",
        enricher_id: "core-media-probe",
        schema_version: "1.0.0",
        artifact_sha256: "abc",
        transcript_text: null,
        tags_json: "[]",
        // The shape the studio worker writes: JSON.stringify of MediaItemProbe[].
        items_json: JSON.stringify([
          { index: 0, filename: "slide-1.png", mediaKind: "image", mimeType: "image/png", sizeBytes: 2048, width: 1080, height: 1350, aspectRatioCategory: "4:5", hasVideo: false, hasAudio: false },
          { index: 1, filename: "slide-2.png", mediaKind: "image", mimeType: "image/png", sizeBytes: 4096, width: 1080, height: 1350, aspectRatioCategory: "4:5", hasVideo: false, hasAudio: false },
        ]),
        features_json: "{}",
        embedding_model: null,
        created_at: "2026-12-21T07:00:00Z",
        updated_at: "2026-12-21T07:00:00Z",
      },
    ]);
    expect(media.kind).toBe("carousel");
    expect(media.slides.length).toBe(2);
    expect(media.url).toBe("/v1/artifacts/run_root_1/slide-1.png");
    expect(media.probeSummary).toMatchObject({ sizeBytes: 2048, aspectRatioCategory: "4:5" });
  });

  it("lays out a 7-stage linear DAG compactly so it fits on a desktop page", () => {
    const sevenStages = JSON.stringify([
      { id: "script", kind: "agent", dependsOn: [] },
      { id: "voice", kind: "audio", dependsOn: ["script"] },
      { id: "lipsync", kind: "gpu", dependsOn: ["voice"] },
      { id: "build", kind: "code-agent", dependsOn: ["lipsync"] },
      { id: "render", kind: "render", dependsOn: ["build"] },
      { id: "eval", kind: "eval", dependsOn: ["render"] },
      { id: "publish", kind: "publish", dependsOn: ["eval"] },
    ]);
    const dag = buildDagLayout({
      run: sampleHierarchy.run,
      stagesJson: sevenStages,
      activities: [],
      spans: [],
      journal: [],
      sessions: [],
    });
    expect(dag.nodes.length).toBe(7);
    expect(dag.width).toBeLessThanOrEqual(1120);
  });

  it("computes T3 context window usage, tool counts, streaming state, and compactions", () => {
    const usage = computeContextUsage(
      [
        {
          id: "si_1",
          run_id: "run_root_1",
          session_id: "ses_1",
          stage_id: "generate",
          protocol: "claude-agent-rpc",
          turn_index: 1,
          item_type: "command_execution",
          status: "completed",
          title: "pnpm test",
          detail_text: "all green",
          payload_json: "{}",
          duration_ms: 1400,
          used_tokens: 92_000,
          max_tokens: 200_000,
          cached_tokens: 48_000,
          reasoning_tokens: 4_000,
          created_at: "2026-12-21T07:00:00Z",
          updated_at: "2026-12-21T07:00:02Z",
        },
        {
          id: "si_2",
          run_id: "run_root_1",
          session_id: "ses_1",
          stage_id: "generate",
          protocol: "claude-agent-rpc",
          turn_index: 2,
          item_type: "context_compaction",
          status: "completed",
          title: "Context compacted",
          detail_text: "92k -> 28k",
          payload_json: "{}",
          duration_ms: 200,
          used_tokens: 28_000,
          max_tokens: 200_000,
          cached_tokens: null,
          reasoning_tokens: null,
          created_at: "2026-12-21T07:00:05Z",
          updated_at: "2026-12-21T07:00:05Z",
        },
        {
          id: "si_3",
          run_id: "run_root_1",
          session_id: "ses_1",
          stage_id: "generate",
          protocol: "claude-agent-rpc",
          turn_index: 2,
          item_type: "message_delta",
          status: "inProgress",
          title: "Streaming reply",
          detail_text: "Updating timeline...",
          payload_json: "{}",
          duration_ms: null,
          used_tokens: null,
          max_tokens: null,
          cached_tokens: null,
          reasoning_tokens: null,
          created_at: "2026-12-21T07:00:06Z",
          updated_at: "2026-12-21T07:00:07Z",
        },
      ],
      2,
    );
    expect(usage.usedTokens).toBe(28_000);
    expect(usage.maxTokens).toBe(200_000);
    expect(usage.pct).toBe(14);
    expect(usage.cachedTokens).toBe(48_000);
    expect(usage.toolUses).toBe(1);
    expect(usage.compactionCount).toBe(1);
    expect(usage.streamingCount).toBe(1);
  });

  it("sorts and offset-paginates rows deterministically for the generalisable DataTable", () => {
    const rows = [
      { id: "r1", score: 72, name: "Bravo" },
      { id: "r2", score: 95, name: "Alpha" },
      { id: "r3", score: 84, name: "Charlie" },
    ];
    const cols = [
      { id: "score", sortValue: (r: (typeof rows)[number]) => r.score },
      { id: "name", sortValue: (r: (typeof rows)[number]) => r.name },
    ];
    const desc = sortDataTableRows(rows, cols, "score", "desc");
    expect(desc.map((r) => r.id)).toEqual(["r2", "r3", "r1"]);

    const ascName = sortDataTableRows(rows, cols, "name", "asc");
    expect(ascName.map((r) => r.id)).toEqual(["r2", "r1", "r3"]);

    const pg = paginateOffsetRows(desc, 2, 2);
    expect(pg.page).toBe(2);
    expect(pg.pageCount).toBe(2);
    expect(pg.items.map((r) => r.id)).toEqual(["r1"]);
  });
});

describe("approval decisions sent to the control plane", () => {
  // The workbench sent "approve" and "reject", which the control plane's
  // ApprovalResolveInputSchema (approved | rejected | rewind) refuses with 400, so every Good,
  // Bad, Approve and Reject on a gated run failed and the run stayed suspended.
  it("sends the decision values the control plane accepts", () => {
    expect(resolveApprovalBody({ approvalId: "ap_1", decision: "approve", reviewer: "op" })).toEqual({
      decision: "approved",
      reviewer: "op",
    });
    expect(resolveApprovalBody({ approvalId: "ap_1", decision: "reject", reviewer: "op" }).decision).toBe("rejected");
    expect(resolveApprovalBody({ approvalId: "ap_1", decision: "rewind", reviewer: "op", note: "fix" })).toEqual({
      decision: "rewind",
      reviewer: "op",
      note: "fix",
    });
  });
});

describe("annotate queue navigation", () => {
  it("keeps the factory and unannotated filters when moving to the next run", () => {
    expect(annotateQueueSearch({ factory: "example-short", unannotatedOnly: "false" })).toEqual({
      factory: "example-short",
      unannotatedOnly: "false",
    });
    expect(annotateQueueSearch({})).toEqual({});
  });

  // The N hotkey and auto-advance after a verdict navigated with search: {}, so an operator
  // reviewing one factory's queue drifted into every factory's runs after the first verdict.
  it("every move to the next run in the annotate page goes through annotateQueueSearch", () => {
    const nextRunMoves = annotatePageSource.match(/AnnotateRun\(\{\s*params: \{ runId: \$\.props\.nextRunId \}[^)]*\)/g) ?? [];
    expect(nextRunMoves.length).toBeGreaterThanOrEqual(1);
    for (const move of nextRunMoves) expect(move).toContain("annotateQueueSearch(");
  });
});

describe("live events", () => {
  it("refreshes only what an event can change", () => {
    expect(LIVE_EVENT_NAMES).toContain("annotation.created");
    expect(LIVE_EVENT_NAMES).not.toContain("annotation.recorded");
    expect(refreshScopeForEvent("annotation.created")).toBe("annotate");
    expect(refreshScopeForEvent("worker.registered")).toBe("dashboard");
    expect(refreshScopeForEvent("bandit.updated")).toBe("bandits");
    // agent.stream fires for every streamed chunk; refetching every query each time stalls the UI.
    expect(refreshScopeForEvent("agent.stream")).toBe("run-detail");
    expect(refreshScopeForEvent("run.created")).toBe("all");
  });
});

describe("refresh scopes", () => {
  // "all" left out the providers, schedules, webhooks, benchmarks and factories lists, so their
  // Refresh and Retry buttons, the provider sign-in poll and their live events did nothing.
  it("refreshes every cached query for the all scope", () => {
    const all = QueryTags.tagsForRefreshScope("all");
    const tags = Object.entries(QueryTags).filter(([name]) => name.endsWith("Tag"));
    expect(tags.length).toBeGreaterThan(10);
    for (const [name, tag] of tags) {
      expect(all, name).toContain(tag);
    }
  });
});

describe("stage resume from the run page", () => {
  const draft = { resuming: false, resumeNote: " retry with the new voice ", nodeInputsJson: '{"voiceId":"v2"}' };

  it("sends the DAG tab's note and node inputs from the DAG tab", () => {
    expect(stageResumeRequest({ runId: "run_1", stageId: "voice", draft, source: "dag" })).toEqual({
      runId: "run_1",
      fromStage: "voice",
      invalidateDownstream: true,
      note: "retry with the new voice",
      nodeInputsJson: '{"voiceId":"v2"}',
    });
  });

  // A Compact-tab Resume sent whatever note and node inputs were left typed on the DAG tab.
  it("leaves the DAG tab's draft out of a quick resume", () => {
    expect(stageResumeRequest({ runId: "run_1", stageId: "voice", draft, source: "quick" })).toEqual({
      runId: "run_1",
      fromStage: "voice",
      invalidateDownstream: true,
    });
  });

  // A double click on a Compact-tab Resume sent two destructive resumes.
  it("sends nothing while a resume is already pending", () => {
    expect(stageResumeRequest({ runId: "run_1", stageId: "voice", draft: { ...draft, resuming: true }, source: "quick" })).toBeNull();
    expect(stageResumeRequest({ runId: "run_1", stageId: "voice", draft: { ...draft, resuming: true }, source: "dag" })).toBeNull();
  });

  it("disables both Compact-tab resume buttons while a resume is pending", () => {
    const resumeButtons = compactHistoryTableSource.match(/Button\(h, \{[^}]*\}\)[\s.]*(?:disabled\([^)]*\)[\s.]*)?on\("click", \(\) => opts\.onQuickResumeStage/g) ?? [];
    expect(resumeButtons.length).toBe(2);
    for (const button of resumeButtons) expect(button).toContain(".disabled(opts.resuming)");
  });
});

describe("bandits page target factory", () => {
  const factories = [{ id: "alpha" }, { id: "beta" }];

  // Sample and Create Candidate always used the first factory, so on /bandits?factory=beta a
  // GEPA candidate arm was written onto alpha while the table showed beta.
  it("acts on the factory the page is filtered to", () => {
    expect(banditTargetFactory("beta", factories)).toBe("beta");
    expect(banditTargetFactory(undefined, factories)).toBe("alpha");
    expect(banditTargetFactory(undefined, [])).toBeNull();
  });

  it("every factory-scoped bandit action uses that target", () => {
    expect(banditsPageSource).not.toContain("data.factories[0]");
    expect(banditsPageSource).toContain("banditTargetFactory(");
  });
});

describe("trigger and test outcomes", () => {
  // Trigger Now and Send Test showed a green success toast for every 200, including a skipped
  // schedule (nothing enqueued) and a paused webhook.
  it("only reports success when a run was enqueued", () => {
    expect(scheduleTriggerToast("Daily", { outcome: "triggered", createdRunIds: ["r1", "r2"] })).toEqual({
      tone: "success",
      message: 'Triggered "Daily": 2 runs queued',
    });
    for (const outcome of ["skipped", "buffered", "duplicate"]) {
      expect(scheduleTriggerToast("Daily", { outcome, createdRunIds: [] }).tone, outcome).toBe("warning");
    }
    expect(webhookTestToast({ status: "enqueued", detail: "Enqueued run r1" })).toEqual({ tone: "success", message: "Enqueued run r1" });
    expect(webhookTestToast({ status: "disabled", detail: "Webhook trigger is paused" })).toEqual({
      tone: "warning",
      message: "Webhook trigger is paused",
    });
  });
});

describe("run page agent drawer", () => {
  // Every successful run-page action (compact, approve, signal, save view, add to benchmark)
  // cleared the drawer's unsent prompt and uploaded attachments; only a sent turn should.
  it("only a sent turn clears the drawer composer", () => {
    const handler = (name: string) => {
      const start = workflowDetailPageSource.indexOf(`      ${name}: (`);
      expect(start, name).toBeGreaterThan(-1);
      const next = workflowDetailPageSource.indexOf("\n      Action", start + name.length + 8);
      return workflowDetailPageSource.slice(start, next === -1 ? undefined : next);
    };
    expect(handler("DrawerTurnSent")).toContain('prompt: ""');
    expect(handler("ActionSucceeded")).not.toContain('prompt: ""');
    expect(handler("ActionSucceeded")).not.toContain("attachments: []");
  });
});

describe("agent drawer protocol", () => {
  // The drawer always sent its default claude-agent-rpc, so forking a codex session created a
  // claude session under a codex parent, with the turn index taken from the codex thread.
  it("sends a protocol only when the operator picked one", () => {
    expect(turnProtocolField({ protocol: "claude-agent-rpc", protocolChosen: false })).toEqual({});
    expect(turnProtocolField({ protocol: "pi-rpc", protocolChosen: true })).toEqual({ protocol: "pi-rpc" });
  });

  it("the drawer submit uses that rule", () => {
    expect(workflowDetailPageSource).toContain("...turnProtocolField(d)");
    expect(workflowDetailPageSource).not.toContain("protocol: d.protocol,");
  });
});

// Save sent the hidden draft (empty until the provider was clicked in the list), so saving a new
// key right after the page loaded cleared the provider's model, base URL and home and switched it
// to OAuth; typing in a field before clicking the provider was not shown either.
describe("provider settings form", () => {
  const claude = { providerId: "claude", authMode: "api_key" as const, baseUrl: "https://api.example.com", defaultModel: "sonnet", homePath: "/h" };
  const empty = { draftProviderId: "", authMode: "oauth" as const, baseUrlInput: "", defaultModelInput: "", homePathInput: "" };

  it("starts from the provider's saved values when no draft is live for it", () => {
    expect(providerFormDraft(empty, claude)).toEqual({
      draftProviderId: "claude",
      authMode: "api_key",
      baseUrlInput: "https://api.example.com",
      defaultModelInput: "sonnet",
      homePathInput: "/h",
    });
  });

  it("keeps a live draft for the same provider", () => {
    const live = { ...empty, draftProviderId: "claude", defaultModelInput: "opus" };
    expect(providerFormDraft(live, claude)).toBe(live);
  });

  it("is what Save and every field edit go through", () => {
    for (const handler of ["SaveProvider", "SetAuthMode", "BaseUrlChanged", "DefaultModelChanged", "HomePathChanged"]) {
      const at = providersPageSource.indexOf(`${handler}: (`);
      expect(at, handler).toBeGreaterThan(0);
      expect(providersPageSource.slice(at, at + 600), handler).toContain("formDraft(");
    }
  });
});

describe("attachment upload request", () => {
  it("sends any file name, including ones outside Latin-1", () => {
    const name = "Screenshot 2026-12-21 at 10.00.00\u202fAM 截图 🎬.png";
    const req = attachmentUploadRequest("run 1", { name, type: "image/png" });
    expect(() => new Headers(req.headers)).not.toThrow();
    expect(new URL(req.path, "http://x").searchParams.get("filename")).toBe(name);
    expect(req.path.startsWith("/v1/runs/run%201/attachments?")).toBe(true);
  });

  it("is the request the API client sends", () => {
    expect(apiClientSource).toContain("attachmentUploadRequest(");
    expect(apiClientSource).not.toContain('"X-Filename"');
  });
});

// The workbench read and saved viewConfig.autoAdvanceOnVerdict, a field the server schema does
// not have (it is autoAdvance), so the server default (on) showed as OFF and saving the toggle
// was silently dropped.
describe("annotation view config", () => {
  it("is the control plane's schema, so the workbench cannot drift from its fields", () => {
    expect(AnnotationViewConfigSchema).toBe(ControlPlaneAnnotationViewConfigSchema);
    const decoded = Schema.decodeUnknownSync(AnnotationViewConfigSchema)(defaultAnnotationViewConfig("example-editorial"));
    expect(decoded.autoAdvance).toBe(true);
    expect(annotatePageSource).not.toContain("autoAdvanceOnVerdict");
  });
});

describe("annotate hotkeys", () => {
  const press = { key: "g", repeat: false, metaKey: false, ctrlKey: false, altKey: false, targetTag: "BODY", targetEditable: false };
  it("counts a first press only, never a held key's repeats", () => {
    expect(annotateHotkey(press)).toBe("g");
    expect(annotateHotkey({ ...press, key: "B" })).toBe("b");
    expect(annotateHotkey({ ...press, repeat: true })).toBeNull();
  });
  it("ignores typing in fields and contenteditable areas", () => {
    expect(annotateHotkey({ ...press, targetTag: "TEXTAREA" })).toBeNull();
    expect(annotateHotkey({ ...press, targetTag: "DIV", targetEditable: true })).toBeNull();
  });
  it("is what the annotate page listens with", () => {
    expect(annotatePageSource).toContain("annotateHotkey(");
  });
});

// A dropped event stream reconnected without refreshing anything, so the dashboard, queues and
// approval counts stayed stale for whatever happened while it was down.
describe("event stream reconnect", () => {
  it("refreshes everything on a reconnect, nothing on the first connect", () => {
    expect(refreshScopeOnStreamConnect(false)).toBeNull();
    expect(refreshScopeOnStreamConnect(true)).toBe("all");
  });
  it("is applied when the app sees the stream connect", () => {
    const at = appSource.indexOf("SseConnected: () =>");
    expect(appSource.slice(at, at + 400)).toContain("refreshScopeOnStreamConnect(");
  });
});

// Saving a provider's weekly percentage used to send a made-up reset date (now + 5 days) and
// floor (5), overwriting the real reset time and reserve floor on every save.
describe("provider quota save", () => {
  it("sends only the provider and weekly percentage", () => {
    const at = banditsPageSource.indexOf("SaveQuota: () =>");
    const handler = banditsPageSource.slice(at, banditsPageSource.indexOf("Command.match", at));
    expect(handler).toContain("weeklyRemainingPct: pct");
    expect(handler).not.toContain("weeklyResetAt");
    expect(handler).not.toContain("reserveFloorPct");
  });
});

// Number("") is 0, so clearing a number field in a schedule or arm draft saved 0 (for example a
// zero duration) instead of leaving the factory default in place.
describe("typed payload draft", () => {
  const fields = [
    { key: "durationSec", label: "Duration", type: "number" as const, defaultValue: 30 },
    { key: "topic", label: "Topic", type: "string" as const },
    { key: "loud", label: "Loud", type: "boolean" as const },
  ];
  it("leaves out a cleared number field instead of sending 0", () => {
    expect(parseJson(serializeTypedDraftToJson(fields, { durationSec: "", topic: " ", loud: "true" }))).toEqual({ loud: true });
    expect(parseJson(serializeTypedDraftToJson(fields, { durationSec: "  " }))).toEqual({ loud: false });
  });
  it("keeps typed values and defaults", () => {
    expect(parseJson(serializeTypedDraftToJson(fields, { topic: "Ratios" }))).toEqual({ durationSec: 30, topic: "Ratios", loud: false });
    expect(parseJson(serializeTypedDraftToJson(fields, { durationSec: "0" }))).toEqual({ durationSec: 0, loud: false });
  });

  // The Factory Floor counted runs in 'awaiting_approval' as waiting and the Workflows page
  // offered it as a filter, but a factory run waiting for a human is 'waiting-human-review', so
  // the waiting count was always 0 and the filter always empty.
  it("counts and filters runs by the statuses the control plane writes", () => {
    expect(
      floorCounts([{ status: "waiting-human-review" }, { status: "queued" }, { status: "passed" }]),
    ).toEqual({ queued: 1, running: 0, waiting: 1, shipped: 1, failed: 0 });
    expect(RUN_STATUSES).toContain("waiting-human-review");
    expect(workflowsPageSource).toContain("RUN_STATUSES");
    for (const source of [workflowsPageSource, factoryFloorSource]) expect(source).not.toContain("awaiting_approval");
  });
});

describe("a stage's state from its span", () => {
  it("reads the control plane's ok and error, and never shows a failed stage as running", () => {
    expect(["ok", "passed", "error", "failed", "started"].map(spanStageStatus)).toEqual([
      "completed",
      "completed",
      "failed",
      "failed",
      "running",
    ]);
  });
});
