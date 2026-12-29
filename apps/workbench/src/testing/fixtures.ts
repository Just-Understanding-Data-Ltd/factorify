/** The control plane's answers for the tests; run entries are decoded with the protocol's own schema. */
import { Schema } from "effect";
import type { AnswerOf, controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { defaultWorkflowDetailViewConfig, type Finding } from "@factorify/application/control-plane/schemas";
import { type RunEntry, RunEntrySchema } from "@factorify/sdk/protocol";
import { WorkbenchApiError } from "../lib/errors";
import type { ApprovalRow, BanditArmRow, BanditsPageData, FactoryRow, GepaState, NotificationRow, OutboundDelivery, OutboundWebhookView, OutcomesData, ProviderCredentialView, QueueRow, RunActivityRow, RunRow, Supervision, WebhookTriggerView, WorkerRow, WorkflowHierarchyData, WorkflowScheduleRow, WorkspaceBudget, WorkspaceRow, WorkspaceUsage } from "../lib/types";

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
  load: null,
  ...over,
});

const RUN: Omit<RunRow, "child_count"> = {
  id: "run_1",
  factory_id: "articles",
  queue_id: "default",
  arm_id: "default",
  title: "How tides work",
  status: "passed",
  current_stage: "",
  priority: "normal",
  input_sha256: "ab",
  manifest_json: "{}",
  timeline_ast_json: null,
  leased_by_worker: null,
  lease_expires_at: null,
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
  published_at: null,
  parent_run_id: null,
  parent_stage_id: null,
  root_run_id: "run_1",
  depth: 0,
  not_before: null,
  parent_close_policy: null,
  execution_timeout_sec: null,
};

export const runRow = (over: Partial<RunRow> = {}): RunRow => ({ ...RUN, child_count: 0, ...over });

/** A workspace with one run, which has passed and been judged. */
export const workspaceRow = (workspaceId: string, over: Partial<WorkspaceRow> = {}): WorkspaceRow => ({
  workspaceId,
  runs: 1,
  open: 0,
  waitingForPerson: 0,
  unjudged: 0,
  lastRunAt: "2026-12-21T08:00:00.000Z",
  ...over,
});

/** A budget with a monthly cap of fifty dollars and no other limit. */
export const budget = (workspaceId: string, over: Partial<WorkspaceBudget> = {}): WorkspaceBudget => ({
  workspaceId,
  perRunUsdCap: null,
  monthlyUsdCap: 50,
  maxConcurrentRuns: null,
  createdAt: "2026-12-01T07:00:00.000Z",
  updatedAt: "2026-12-01T07:00:00.000Z",
  ...over,
});

/** What a workspace has spent in December 2026: nothing, with no run under way, unless it is said. */
export const usage = (workspaceId: string, over: Partial<WorkspaceUsage> = {}): WorkspaceUsage => ({
  workspaceId,
  period: { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" },
  spentUsd: 0,
  budget: null,
  remainingUsd: null,
  exhausted: false,
  activeRuns: 0,
  runningRuns: 0,
  byFactory: [],
  ...over,
});

/** An address that is told of every run, and has been sent nothing yet. */
export const outboundWebhook = (over: Partial<OutboundWebhookView> = {}): OutboundWebhookView => ({
  id: "owh-1", name: "Billing", url: "https://billing.example/hooks/factorify", workspaceId: "*", events: ["run.completed", "run.failed"], secretHint: "whsec_ab••••9f", workbenchUrl: null,
  enabled: true, failureCount: 0, lastStatus: null, lastError: null, lastAttemptAt: null, lastSuccessAt: null, pendingDeliveries: 0,
  createdAt: "2026-12-01T07:00:00.000Z", updatedAt: "2026-12-01T07:00:00.000Z", ...over,
});

/** Something that an address was sent, which got through at the first try. */
export const delivery = (over: Partial<OutboundDelivery> = {}): OutboundDelivery => ({
  id: "dlv-1", webhookId: "owh-1", eventType: "run.completed", runId: "run_1", status: "delivered", attempts: 1, nextAttemptAt: null, responseStatus: 200, lastError: null,
  createdAt: "2026-12-21T13:30:00.000Z", finishedAt: "2026-12-21T13:30:01.000Z", ...over,
});

export const factoryRow = (id: string, over: Partial<FactoryRow> = {}): FactoryRow => ({
  id,
  name: id,
  version: "1",
  output_type: "text/markdown",
  default_rubric_id: "",
  approval: { mode: "needs_human_approve", minScore: null, isChosen: false, byCode: { mode: "needs_human_approve", minScore: null } },
  plugin_id: "example",
  updated_at: "2026-12-21T07:00:00Z",
  workflow_name: null,
  workflow_version: null,
  reward_json: null,
  improve_json: null,
  supervisor_json: null,
  agents: [],
  payloadFields: [],
  ...over,
});

export const queueRow = (id: string, over: Partial<QueueRow> = {}): QueueRow => ({
  id, kind: "intake", status: "active", min_concurrency: 1, max_concurrency: 4, cwnd: 4, ssthresh: 8, rtt_ewma_ms: null, consecutive_failures: 0, last_failure_sig: null,
  updated_at: "2026-12-21T07:00:00Z", spend_cap_millicents: null, healthy_streak: 0, shrunk_at: null, last_signal: null, running: 0, adapting: false, limit: 4, ...over,
});

/** Something that waits for a person. */
export const notification = (over: Partial<NotificationRow> = {}): NotificationRow => ({
  id: "alert-1", dedupe_key: "budget", kind: "budget", severity: "warning", title: "Over budget", detail: "Nothing more is started today.",
  from_address: "", acknowledged: 0, factory_id: null, run_id: null, needs_you: 1, created_at: "2026-12-23T01:20:00Z", ...over,
});

/** A supervisor that is away until the next time, and was never started. */
export const supervision = (over: Partial<Supervision> = {}): Supervision => ({
  factoryId: "articles",
  settings: { agent: { name: "supervisor", instanceId: "claude", model: "opus" }, every: "30 minutes", prompt: "Look at the articles made since your last look." },
  isOn: true, nextLookAt: "2026-12-23T03:40:00Z", notStarted: null, doing: null, isEnding: false, stopped: null, launches: [],
  ...over,
});

/** A schedule for seven each morning, that has not started a run. */
export const scheduleRow = (over: Partial<WorkflowScheduleRow> = {}): WorkflowScheduleRow => ({
  id: "sch-1", name: "Tides", factory_id: "articles", queue_id: "default", arm_id: "auto", cron_expr: "0 7 * * *", timezone: "Europe/London", status: "active", overlap_policy: "skip",
  batch_size: 1, priority: "normal", payload_json: "{}", next_run_at: "2026-12-21T07:00:00.000Z", last_run_at: null, last_run_id: null, total_runs: 0, skipped_runs: 0, buffered_pending: 0,
  last_error: null, created_at: "2026-12-21T06:00:00.000Z", updated_at: "2026-12-21T06:00:00.000Z", upcomingRuns: ["2026-12-21T07:00:00.000Z"], lastRuns: [], openRuns: { count: 0, oldest: null }, obstacle: null,
  ...over,
});

/** A webhook that lets every call through, and was not called yet. */
export const webhookView = (over: Partial<WebhookTriggerView> = {}): WebhookTriggerView => ({
  id: "wh-1", name: "Site", factoryId: "articles", queueId: "default", armId: "auto", secretHint: "whse••••85bb", signatureHeader: "x-factorify-signature", idempotencyHeader: "x-delivery-id",
  filterRules: [], payloadMap: [], enabled: true, totalDeliveries: 0, matchedDeliveries: 0, lastDeliveryAt: null, ingestPath: "/v1/webhooks/wh-1/ingest",
  createdAt: "2026-12-01T07:00:00Z", updatedAt: "2026-12-01T07:00:00Z", obstacle: null, ...over,
});

export const nobodySaidAnything: AnswerOf<typeof cp.annotations.listAnnotations> = {
  annotations: [],
  total: 0,
  hasMore: false,
  nextCursor: null,
  alignment: { totalPairs: 0, agreementRate: 0, falsePositiveRate: 0, falseNegativeRate: 0, cohensKappa: 0 },
};

export const armRow = (over: Partial<BanditArmRow> = {}): BanditArmRow => ({
  id: "arm-1",
  factory_id: "articles",
  slug: "dry",
  status: "active",
  parent_arm_id: null,
  optimizer: null,
  config_json: "{}",
  trials: 3,
  successes: 1,
  reward_sum: 1,
  total_cost_millicents: 0,
  updated_at: "2026-12-21T07:00:00Z",
  proposal_json: null,
  role: "baseline",
  ci95: { mean: 0.4, ciLow: 0, ciHigh: 1 },
  isLeader: false,
  recommendedRetire: false,
  onFrontier: false,
  proposal: null,
  ...over,
});

export const banditsData = (arms: ReadonlyArray<BanditArmRow>, gepa: Partial<GepaState> = {}): BanditsPageData => ({
  arms,
  gepa: { enabled: false, howToEnable: null, factories: [], ...gepa },
});

export const providerView = (providerId: string, over: Partial<ProviderCredentialView> = {}): ProviderCredentialView => ({
  providerId,
  displayName: providerId,
  protocol: "openai-compat",
  enabled: true,
  authMode: "api_key",
  hasApiKey: false,
  keyHint: null,
  binaryPath: null,
  homePath: null,
  baseUrl: null,
  defaultModel: null,
  isBuiltin: true,
  oauthStatus: "unknown",
  oauthAccount: null,
  updatedAt: "2026-12-21T07:00:00Z",
  activeOAuthFlow: null,
  ...over,
});

/** A sign-in that waits for the code of its page. */
export const signInFlow = (over: Partial<NonNullable<ProviderCredentialView["activeOAuthFlow"]>> = {}): NonNullable<ProviderCredentialView["activeOAuthFlow"]> => ({
  flowId: "flow-1",
  providerId: "claude",
  status: "awaiting_code",
  authMethod: "claudeai",
  signInUrl: "https://sign-in.test/start",
  userCode: null,
  hasSubmittedCode: false,
  workerId: null,
  detailMessage: null,
  createdAt: "2026-12-21T07:00:00Z",
  updatedAt: "2026-12-21T07:00:00Z",
  ...over,
});

type Remaining = NonNullable<ProviderCredentialView["remaining"]>;

/** A limit of a week of which half is left. */
export const WEEKLY = { name: "Weekly", periodMinutes: 7 * 24 * 60, remainingPct: 50 };

/** What a worker told of an agent's limits, at noon on a Wednesday. */
export const limitsLeft = (limits: Remaining["limits"], over: Partial<Remaining> = {}): Remaining => ({ limits, reportedAt: "2026-12-23T12:00:00Z", isCurrent: true, ...over });

/** A run of the articles factory, added to a suite of its own. */
export const frozenRun: AnswerOf<typeof cp.benchmarks.addBenchmarkCase> = {
  ok: true,
  createdNew: true,
  suite: { id: "suite-1", name: "Golden", factory_id: "articles", description: "", baseline_arm_id: "arm-1", created_at: "2026-12-21T07:00:00Z", updated_at: "2026-12-21T07:00:00Z" },
  addedCase: {
    id: "case-1", suite_id: "suite-1", source_run_id: "run_1", title: "Tides", input_payload_json: "{}", input_sha256: "0123456789abcdef",
    expected_verdict: null, baseline_score: 71, created_at: "2026-12-21T07:00:00Z",
  },
};

/** The gate that is open while a review can be answered. */
const openGate = ({ name, startedAt }: RunEntry): ApprovalRow => ({
  id: `apr_${name}`, run_id: RUN.id, factory_id: RUN.factory_id, gate_id: name, mode: "needs_human_approve", status: "pending",
  decision: null, reviewer: null, note: null, rewind_to_stage: null, created_at: startedAt, resolved_at: null, annotation_id: null,
});

/** The hierarchy of a run of article@1 with these entries. Its reviews are open while it waits for a person, and at no other time. */
export const workflowRunData = (
  entries: ReadonlyArray<RunEntry>,
  over: { readonly run?: Partial<WorkflowHierarchyData["run"]>; readonly findings?: ReadonlyArray<Finding> } = {},
): WorkflowHierarchyData => ({
  ...olderRunData({ manifest_json: '{"workflow":{"name":"article","version":1}}', status: "running", ...over.run }),
  workflowRun: { workflow: { name: "article", version: 1 }, entries, findings: over.findings ?? [] },
  pendingApprovals: over.run?.status === "waiting-human-review" ? entries.filter(({ kind, status }) => kind === "review" && status === "waiting").map(openGate) : [],
});

/** The hierarchy of a finished run from before workflows were code: it has activities and spans, and no entries. */
export const olderRunData = (over: Partial<WorkflowHierarchyData["run"]> = {}, did: Partial<WorkflowHierarchyData> = {}): WorkflowHierarchyData => ({
  run: { ...RUN, pass_threshold: 85, ...over },
  breadcrumb: [],
  childrenTree: [],
  activities: [],
  spans: [],
  events: [],
  sessions: [],
  agentThread: [],
  streamItems: [],
  signals: [],
  workflowViewConfig: defaultWorkflowDetailViewConfig("articles"),
  pendingApprovals: [],
  ...did,
});

/** A worker had run_1 from one time of the day to another, or has it still. */
export const attempt = (number: number, from: string, to: string | null, over: Partial<RunActivityRow> = {}): RunActivityRow => {
  const at = (time: string) => `2026-12-21T${time}:00Z`;
  return {
    id: `att_${number}`, run_id: "run_1", stage_id: "facts", activity_name: "attempt", activity_kind: "attempt", attempt: number,
    status: to === null ? "running" : "completed", worker_id: "studio-1", session_id: null, child_run_id: null, idempotency_key: null,
    scheduled_at: at(from), started_at: at(from), completed_at: to === null ? null : at(to),
    duration_ms: to === null ? null : Date.parse(at(to)) - Date.parse(at(from)),
    input_json: "{}", output_json: null, failure_json: null, cost_millicents: 0, created_at: at(from), updated_at: at(to ?? from), ...over,
  };
};

/** The entries of a run that has done one of them again, and waits for a child run and for a review. */
export const article: ReadonlyArray<RunEntry> = [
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
export const waitingRun = workflowRunData(article, { run: { status: "waiting-human-review" } });

/** What a diagnosis says of a run whose queue is paused. */
export const paused = { code: "queue_paused", text: 'Its queue "default" is paused.', todo: "Resume it: pnpm factorify cp queues.resume --queueId default" };

export const busy = new WorkbenchApiError({ status: 500, message: "Busy", path: "/" });

/** Two factories. The first has fields of its own to fill in. */
export const factories = [
  factoryRow("articles", { name: "Articles", payloadFields: [{ key: "topic", label: "Topic", type: "string" }, { key: "count", label: "Count", type: "number", defaultValue: 3 }, { key: "effort", label: "Effort", type: "enum", options: ["low", "high"] }] }),
  factoryRow("clips", { name: "Clips" }),
];

/** A page of runs, with more after it. */
export const runsPage = {
  runs: [
    runRow({ id: "run_1", title: "Tides", current_stage: "draft-1", rubric_score: 81, human_verdict: "good" }),
    runRow({ id: "run_2", title: "Moons", factory_id: "clips", status: "failed" }),
  ],
  nextCursor: "after-run_2",
  hasMore: true,
  totalCount: 40,
};

type Outcomes = Omit<OutcomesData["range"], "steps" | "end">;
const NO_OUTCOMES: Outcomes = { passed: 0, failed: 0, scores: null, spentMillicents: 0 };
export const scored = (average: number, lowest: number, highest: number, count: number) => ({ average, lowest, highest, count });

/** What came of the runs in a day, from midnight in London in winter. Hours that are not named had none. */
export const outcomesOfDay = (day: string, all: Partial<Outcomes>, hours: Readonly<Record<number, Partial<Outcomes>>> = {}): OutcomesData["range"] => {
  const midnight = Date.parse(`${day}T00:00:00Z`);
  const at = (hour: number) => new Date(midnight + hour * 3_600_000).toISOString();
  return { ...NO_OUTCOMES, ...all, steps: Array.from({ length: 24 }, (_, hour) => ({ start: at(hour), ...NO_OUTCOMES, ...hours[hour] })), end: at(24) };
};

/** The outcomes of a Wednesday until twenty past three, beside those of the day before. */
export const outcomes: OutcomesData = {
  by: "hour",
  until: "2026-12-23T03:20:00.000Z",
  passMarks: [85],
  range: outcomesOfDay(
    "2026-12-23",
    { passed: 9, failed: 3, scores: scored(86.44, 61, 97, 11), spentMillicents: 420_000 },
    { 0: { passed: 5, failed: 3, scores: scored(84.2, 61, 97, 8) }, 1: { passed: 3, scores: scored(92, 92, 92, 1) }, 3: { passed: 1 } },
  ),
  compared: outcomesOfDay(
    "2026-12-22",
    { passed: 10, failed: 1, scores: scored(85.2, 70, 95, 9), spentMillicents: 390_000 },
    { 0: { passed: 4 }, 20: { passed: 6, failed: 2, scores: scored(88, 80, 95, 7) } },
  ),
};
