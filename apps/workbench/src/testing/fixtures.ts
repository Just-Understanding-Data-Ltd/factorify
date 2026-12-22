/** Runs of typed workflows as the control plane answers them, decoded with the protocol's own schema. */
import { Schema } from "effect";
import { type RunEntry, RunEntrySchema } from "@tx-agent-kit/sdk/protocol";
import type { RunRow, WorkerRow, WorkflowHierarchyData } from "../domain/types";

type EntryJson = typeof RunEntrySchema.Encoded;
const decodeEntry = Schema.decodeSync(RunEntrySchema);

/** A finished step that started and finished at these places in the run's counter, or one with `over` changed. */
export const entry = (name: string, startedSeq: number, finishedSeq: number | null, over: Partial<EntryJson> = {}): RunEntry =>
  decodeEntry({
    name,
    kind: "step",
    status: finishedSeq === null ? "running" : "completed",
    startedSeq,
    finishedSeq,
    startedAt: new Date(Date.UTC(2026, 11, 21, 7, 0, startedSeq)).toISOString(),
    finishedAt: finishedSeq === null ? null : new Date(Date.UTC(2026, 11, 21, 7, 0, finishedSeq)).toISOString(),
    attempt: 1,
    workerId: "studio-1",
    durationMs: finishedSeq === null ? null : (finishedSeq - startedSeq) * 1000,
    costMillicents: null,
    score: null,
    blockers: null,
    outcome: finishedSeq === null ? null : { ok: true, value: `${name} done` },
    artifact: null,
    wakeAt: null,
    childRunId: null,
    ...over,
  });

/** `count` steps, each starting once the one before has finished. */
export const inTurn = (count: number): ReadonlyArray<RunEntry> =>
  Array.from({ length: count }, (_, index) => entry(`step-${index + 1}`, index * 2 + 1, index * 2 + 2));

/** `count` steps that all run at once, taking the counter from `after` on. */
export const atOnce = (prefix: string, count: number, after: number): ReadonlyArray<RunEntry> =>
  Array.from({ length: count }, (_, index) => entry(`${prefix}-${index + 1}`, after + index + 1, after + count + index + 1));

export const worker = (id: string, over: Partial<WorkerRow> = {}): WorkerRow => ({
  worker_id: id,
  host_slug: id,
  name: id,
  status: "online",
  capabilities_json: "[]",
  max_concurrency: 2,
  in_flight: 0,
  cwnd: 2,
  rtt_ewma_ms: null,
  ram_free_gb: null,
  swap_used_mb: null,
  disk_free_gb: null,
  version: null,
  registered_at: "2026-12-21T07:00:00Z",
  last_heartbeat_at: "2026-12-21T07:00:00Z",
  workflows_json: '["article@1"]',
  ...over,
});

const run = (over: Partial<RunRow>): RunRow => ({
  id: "run_1",
  factory_id: "articles",
  queue_id: "default",
  arm_id: "default",
  title: "How tides work",
  status: "running",
  current_stage: "",
  priority: "normal",
  manifest_json: '{"workflow":{"name":"article","version":1}}',
  timeline_ast_json: null,
  leased_by_worker: null,
  rubric_score: null,
  blocker_count: null,
  human_verdict: null,
  final_artifact_uri: null,
  final_artifact_sha256: null,
  cost_millicents: 0,
  attempts: 1,
  last_error: null,
  created_at: "2026-12-21T07:00:00Z",
  updated_at: "2026-12-21T07:01:00Z",
  parent_run_id: null,
  parent_stage_id: null,
  root_run_id: "run_1",
  depth: 0,
  ...over,
});

/** The hierarchy of a run of article@1 with these entries. */
export const workflowRunData = (
  entries: ReadonlyArray<RunEntry>,
  over: { readonly run?: Partial<RunRow>; readonly workers?: ReadonlyArray<WorkerRow> } = {},
): WorkflowHierarchyData => ({
  ...stageRunData([], over.run),
  workflowRun: { workflow: { name: "article", version: 1 }, entries, workers: over.workers ?? [worker("studio-1")] },
});

/** The hierarchy of a run of JSON stages, by their ids. */
export const stageRunData = (stages: ReadonlyArray<string>, over: Partial<RunRow> = { manifest_json: "{}" }): WorkflowHierarchyData => ({
  run: run(over),
  breadcrumb: [],
  childrenTree: [],
  stagesJson: JSON.stringify(stages.map((id) => ({ id, kind: "agent" }))),
  journal: [],
  activities: [],
  activitiesByStage: {},
  spans: [],
  events: [],
  sessions: [],
  agentThread: [],
  attachments: [],
  pendingApprovals: [],
});
