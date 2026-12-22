import { Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { FactoriesCard } from "@wb/components/shared/factories-card";
import { FactoryFloorGrid } from "@wb/components/shared/factory-floor-grid";
import { QueryView } from "@wb/components/shell/query-view";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@wb/components/ui/alert";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { currentStep } from "@wb/domain/run-status";
import type { DashboardSnapshotData } from "@wb/domain/types";
import { formatWorkbenchError } from "@wb/domain/errors";
import { fmtDuration, fmtShortTime, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { AlertCircleIcon, ArrowRightIcon, GitBranchIcon, PlusIcon, RefreshCcwIcon } from "@wb/lib/icons";
import {
  AckAlertCommand,
  BackupDbCommand,
  CreateQueueCommand,
  DashboardQuery,
  DrainWorkerCommand,
  QueueActionCommand,
  RefreshTagsCommand,
} from "@wb/queries";
import { navigatePush, WorkbenchRoute } from "@wb/routes";

const DashboardMsg = UiSchema.TaggedEnum({
  Refresh: {},
  GoWorkflows: {},
  GoQueue: {},
  GoRun: { runId: Schema.String },
  ToggleNewQueue: {},
  QueueIdChanged: { value: Schema.String },
  QueueKindChanged: { value: Schema.String },
  QueueConcChanged: { value: Schema.String },
  SubmitNewQueue: {},
  QueueAction: { queueId: Schema.String, action: Schema.Literals(["pause", "resume", "drain"]) },
  DrainWorker: { workerId: Schema.String },
  AckAlert: { alertId: Schema.String },
  BackupDb: {},
  ActionSucceeded: { message: Schema.String },
  ActionFailed: { message: Schema.String },
});

const renderHourlyBars = <Msg>(
  h: Html.H<Msg>,
  series: ReadonlyArray<{ readonly hour: string; readonly total: number; readonly passed: number; readonly failed: number }>,
) => {
  const slice = series.slice(-16);
  const maxVal = Math.max(1, ...slice.map((s) => s.total));
  return h.div.class("flex items-end gap-1.5 h-28 pt-2").children(
    slice.length === 0
      ? h.div.class("text-xs text-muted-foreground m-auto").children("No hourly run series yet")
      : slice.map((pt) => {
          const pct = Math.max(8, Math.round((pt.total / maxVal) * 100));
          const passPct = pt.total > 0 ? Math.round((pt.passed / pt.total) * 100) : 0;
          return h.div
            .key(pt.hour)
            .attr("title", `${pt.hour}: ${pt.total} runs (${pt.passed} passed, ${pt.failed} failed)`)
            .class("flex-1 flex flex-col items-center justify-end gap-1 h-full")
            .children(
              h.div
                .class("w-full rounded-t bg-zinc-800 overflow-hidden flex flex-col justify-end")
                .style({ height: `${pct}%` })
                .children(h.div.class("w-full bg-emerald-500/80").style({ height: `${passPct}%` })),
              h.span.class("text-[9px] font-mono text-muted-foreground").children(pt.hour.slice(11, 13)),
            );
        }),
  );
};

const renderDashboardContent = (
  h: Html.H<typeof DashboardMsg.Type>,
  data: DashboardSnapshotData,
  model: {
    readonly showNewQueue: boolean;
    readonly queueIdDraft: string;
    readonly queueKindDraft: string;
    readonly queueConcDraft: string;
    readonly busy: boolean;
  },
) => {
  const activeAlerts = data.alerts.filter((a) => a.acknowledged === 0);
  const onlineWorkers = data.workers.filter((w) => w.status === "online").length;
  const humanApprovalCount = data.analytics?.bucketCounts?.["human-approval"] ?? data.analytics?.bucketCounts?.humanApproval ?? data.approvals.length;
  const totalRuns = data.analytics?.bucketCounts?.all ?? data.totalRuns;
  const spendEnforced = data.config?.spend.enforced ?? false;
  const enrichEnabled = data.config?.enrichment.enabled ?? false;
  const pacingEnabled = data.config?.providerPacing.enabled ?? false;

  return h.div.class("space-y-5").children(
    h.div.class("flex flex-wrap items-center justify-between gap-3").children(
      h.div.class("space-y-0.5").children(
        h.h1.class("text-xl font-semibold tracking-tight").children("Dashboard"),
        h.p.class("text-xs text-muted-foreground").children(
          "Fleet health, adaptive queues, worker saturation, and workflow run throughput.",
        ),
      ),
      h.div.class("flex flex-wrap items-center gap-2").children(
        Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(
          spendEnforced ? "Spend Caps: ON" : "Spend Caps: OFF (config.toml)",
        ),
        Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(
          enrichEnabled ? "Enrichment: ON (Workers)" : "Enrichment: Optional (OFF)",
        ),
        Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(
          pacingEnabled ? "Provider Pacing: ON" : "Provider Pacing: Optional",
        ),
        Button(h, { variant: "outline", size: "xs" })
          .disabled(model.busy)
          .on("click", () => DashboardMsg.BackupDb())
          .children("Backup DB"),
        Button(h, { variant: "outline", size: "xs" })
          .on("click", () => DashboardMsg.Refresh())
          .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" }), "Refresh"),
      ),
    ),

    activeAlerts.length > 0
      ? h.div.class("space-y-2").children(
          activeAlerts.map((a) =>
            Alert(h, { variant: "destructive" })
              .key(a.id)
              .children(
                Icon(h, AlertCircleIcon),
                AlertTitle(h).children(a.title),
                AlertDescription(h).children(
                  h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                    h.span.children(a.detail),
                    Button(h, { variant: "outline", size: "xs" })
                      .on("click", () => DashboardMsg.AckAlert({ alertId: a.id }))
                      .children("Acknowledge"),
                  ),
                ),
              ),
          ),
        )
      : null,

    FactoryFloorGrid(h, {
      runs: data.recentRuns,
      totalRuns,
      onSelectRun: (runId) => DashboardMsg.GoRun({ runId }),
      onViewAll: DashboardMsg.GoWorkflows(),
    }),

    h.div.class("grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3").children(
      Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
        CardContent(h, { class: "space-y-2" }).children(
          h.div.class("flex items-center justify-between text-xs text-muted-foreground").children(
            h.span.children("Total Runs"),
            Icon(h, GitBranchIcon, { class: "size-3.5 opacity-60" }),
          ),
          h.div.class("text-2xl font-semibold font-mono tracking-tight").children(String(totalRuns)),
          Button(h, { variant: "link", size: "xs", class: "px-0 h-auto text-sky-400" })
            .attrs({ "data-view-runs": "true" })
            .on("click", () => DashboardMsg.GoWorkflows())
            .children("View Runs", Icon(h, ArrowRightIcon, { class: "size-3" })),
        ),
      ),

      Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
        CardContent(h, { class: "space-y-2" }).children(
          h.div.class("flex items-center justify-between text-xs text-muted-foreground").children(
            h.span.children("Human Approval"),
            Badge(h, { variant: "secondary", class: "text-[10px] font-mono bg-amber-500/15 text-amber-300" }).children(
              "Needs Review",
            ),
          ),
          h.div.class("text-2xl font-semibold font-mono tracking-tight text-amber-300").children(
            String(humanApprovalCount),
          ),
          Button(h, { variant: "link", size: "xs", class: "px-0 h-auto text-amber-300" })
            .on("click", () => DashboardMsg.GoQueue())
            .children("Open Queue", Icon(h, ArrowRightIcon, { class: "size-3" })),
        ),
      ),

      Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
        CardContent(h, { class: "space-y-2" }).children(
          h.div.class("text-xs text-muted-foreground").children("Online Workers"),
          h.div.class("text-2xl font-semibold font-mono tracking-tight text-emerald-400").children(
            `${onlineWorkers} / ${data.workers.length}`,
          ),
          h.div.class("text-[11px] font-mono text-muted-foreground").children(
            data.runtime
              ? `p95 ${data.runtime.p95LatencyMs.toFixed(1)}ms · ${data.runtime.error5xxCount} 5xx`
              : "Runtime healthy",
          ),
        ),
      ),

      Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
        CardContent(h, { class: "space-y-2" }).children(
          h.div.class("text-xs text-muted-foreground").children("Daily UTC Spend"),
          h.div.class("text-2xl font-semibold font-mono tracking-tight").children(
            fmtUsd(data.spendTodayMillicents),
          ),
          h.div.class("text-[11px] font-mono text-muted-foreground").children(
            spendEnforced
              ? `Cap: ${fmtUsd(data.config?.spend.dailyUtcMaxMillicents)}`
              : "Uncapped (caps off by default)",
          ),
        ),
      ),
    ),

    h.div.class("grid grid-cols-1 lg:grid-cols-2 gap-4").children(
      Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
        CardHeader(h).children(CardTitle(h, { class: "text-sm" }).children("Hourly Run Throughput")),
        CardContent(h).children(renderHourlyBars(h, data.analytics?.hourlyThroughput ?? [])),
      ),
      Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
        CardHeader(h).children(CardTitle(h, { class: "text-sm" }).children("Rubric Score Distribution")),
        CardContent(h, { class: "space-y-2" }).children(
          (data.analytics?.scoreBuckets ?? []).length === 0
            ? h.div.class("text-xs text-muted-foreground py-6 text-center").children("No scored runs yet")
            : (data.analytics?.scoreBuckets ?? []).map((b) => {
                const val = b.cnt ?? b.count ?? 0;
                const maxB = Math.max(1, ...(data.analytics?.scoreBuckets ?? []).map((x) => x.cnt ?? x.count ?? 0));
                const wPct = Math.max(6, Math.round((val / maxB) * 100));
                return h.div.key(b.bucket).class("grid grid-cols-[72px_1fr_36px] items-center gap-2 text-xs").children(
                  h.span.class("font-mono text-muted-foreground").children(b.bucket),
                  h.div.class("h-4 rounded bg-zinc-900 overflow-hidden").children(
                    h.div.class("h-full bg-sky-500/80 rounded").style({ width: `${wPct}%` }),
                  ),
                  h.span.class("font-mono text-right").children(String(val)),
                );
              }),
        ),
      ),
    ),

    h.div.class("grid grid-cols-1 lg:grid-cols-2 gap-4").children(
      Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
        CardHeader(h).children(
          h.div.class("flex items-center justify-between gap-2").children(
            CardTitle(h, { class: "text-sm" }).children(`Adaptive Queues (${data.queues.length})`),
            Button(h, { variant: "outline", size: "xs" })
              .on("click", () => DashboardMsg.ToggleNewQueue())
              .children(Icon(h, PlusIcon, { class: "size-3" }), "New Queue"),
          ),
        ),
        CardContent(h, { class: "space-y-3" }).children(
          model.showNewQueue
            ? h.div.class("rounded-lg border border-border bg-muted/20 p-3 space-y-2").children(
                h.div.class("text-[11px] text-muted-foreground").children(
                  "Creates the queue without a spend cap and appends [[queues]] to config.toml automatically.",
                ),
                h.div.class("flex flex-wrap items-center gap-2").children(
                  Input(h, {
                    class: "h-8 flex-1 min-w-[140px] text-xs font-mono",
                    props: { value: model.queueIdDraft },
                    onUpdate: ({ value }) => DashboardMsg.QueueIdChanged({ value }),
                  }).attr("placeholder", "queue-id (e.g. gpu-render)"),
                  NativeSelect(h, {
                    size: "sm",
                    class: "w-28 text-xs",
                    value: model.queueKindDraft,
                    onChange: ({ value }) => DashboardMsg.QueueKindChanged({ value }),
                  }).children(
                    NativeSelectOption(h).attr("value", "intake").children("intake"),
                    NativeSelectOption(h).attr("value", "resource").children("resource"),
                  ),
                  Input(h, {
                    class: "h-8 w-20 text-xs font-mono",
                    props: { value: model.queueConcDraft },
                    onUpdate: ({ value }) => DashboardMsg.QueueConcChanged({ value }),
                  }).attrs({ type: "number", min: "1", max: "64" }),
                  Button(h, { size: "sm" })
                    .disabled(model.busy || !model.queueIdDraft.trim())
                    .on("click", () => DashboardMsg.SubmitNewQueue())
                    .children("Create"),
                ),
              )
            : null,
          h.div.class("space-y-2").children(
            data.queues.map((q) =>
              h.div
                .key(q.id)
                .class("rounded-lg border border-border/60 bg-zinc-900/50 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs")
                .children(
                  h.div.class("flex flex-wrap items-center gap-2").children(
                    h.span.class("font-mono font-medium").children(q.id),
                    Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(q.kind),
                    StatusBadge(h, q.status),
                    h.span.class("font-mono text-[11px] text-muted-foreground").children(
                      `cwnd ${q.cwnd}/${q.max_concurrency} · cap: ${fmtUsd(q.spend_cap_millicents)}`,
                    ),
                  ),
                  h.div.class("flex items-center gap-1").children(
                    q.status === "paused"
                      ? Button(h, { variant: "outline", size: "xs" })
                          .on("click", () => DashboardMsg.QueueAction({ queueId: q.id, action: "resume" }))
                          .children("Resume")
                      : Button(h, { variant: "outline", size: "xs" })
                          .on("click", () => DashboardMsg.QueueAction({ queueId: q.id, action: "pause" }))
                          .children("Pause"),
                  ),
                ),
            ),
          ),
        ),
      ),

      Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
        CardHeader(h).children(CardTitle(h, { class: "text-sm" }).children(`Registered Workers (${data.workers.length})`)),
        CardContent(h, { class: "space-y-2" }).children(
          data.workers.length === 0
            ? h.div.class("text-xs text-muted-foreground py-4 text-center").children("No workers registered yet")
            : data.workers.map((w) =>
                h.div
                  .key(w.worker_id)
                  .class("rounded-lg border border-border/60 bg-zinc-900/50 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs")
                  .children(
                    h.div.class("space-y-0.5 min-w-0").children(
                      h.div.class("flex flex-wrap items-center gap-2").children(
                        h.span.class("font-mono font-medium").children(w.worker_id),
                        StatusBadge(h, w.status),
                        h.span.class("font-mono text-[11px] text-muted-foreground").children(
                          `in-flight ${w.in_flight}/${w.cwnd}`,
                        ),
                      ),
                      h.div.class("font-mono text-[10px] text-muted-foreground").children(
                        `${w.host_slug} · RAM ${w.ram_free_gb?.toFixed(1) ?? "-"} GB · Disk ${w.disk_free_gb?.toFixed(0) ?? "-"} GB · hb ${fmtShortTime(w.last_heartbeat_at)}`,
                      ),
                    ),
                    w.status === "online"
                      ? Button(h, { variant: "outline", size: "xs" })
                          .on("click", () => DashboardMsg.DrainWorker({ workerId: w.worker_id }))
                          .children("Drain")
                      : null,
                  ),
              ),
        ),
      ),
    ),

    FactoriesCard(h, { factories: data.factories }),

    Card(h, { size: "sm", class: "bg-zinc-950/90" }).children(
      CardHeader(h).children(
        h.div.class("flex items-center justify-between gap-2").children(
          CardTitle(h, { class: "text-sm" }).children("Recent Workflow Runs"),
          Button(h, { variant: "outline", size: "xs" })
            .on("click", () => DashboardMsg.GoWorkflows())
            .children("View All Workflows", Icon(h, ArrowRightIcon, { class: "size-3" })),
        ),
      ),
      CardContent(h).children(
        Table(h).children(
          TableHeader(h).children(
            TableRow(h).children(
              TableHead(h).children("Run ID"),
              TableHead(h).children("Title"),
              TableHead(h).children("Factory"),
              TableHead(h).children("Step"),
              TableHead(h).children("Status"),
              TableHead(h).children("Duration"),
            ),
          ),
          TableBody(h).children(
            data.recentRuns.map((r) =>
              TableRow(h, { class: "cursor-pointer" })
                .key(r.id)
                .on("click", () => DashboardMsg.GoRun({ runId: r.id }))
                .children(
                  TableCell(h, { class: "font-mono text-xs text-sky-400" }).children(r.id),
                  TableCell(h, { class: "text-xs max-w-[240px] truncate" }).children(r.title),
                  TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(r.factory_id),
                  TableCell(h, { class: "font-mono text-xs" }).children(currentStep(r) ?? "-"),
                  TableCell(h).children(StatusBadge(h, r.status)),
                  TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(
                    fmtDuration(Math.max(0, Date.parse(r.updated_at) - Date.parse(r.created_at))),
                  ),
                ),
            ),
          ),
        ),
      ),
    ),
  );
};

export const DashboardPage = Html.component({
  name: "DashboardPage",
  props: Schema.Struct({}),
  model: Schema.Struct({
    showNewQueue: Schema.Boolean,
    queueIdDraft: Schema.String,
    queueKindDraft: Schema.String,
    queueConcDraft: Schema.String,
    busy: Schema.Boolean,
  }),
  message: DashboardMsg,
  queries: {
    snapshot: { query: DashboardQuery, args: () => ({}) },
  },
}).make({
  init: () => ({
    showNewQueue: false,
    queueIdDraft: "",
    queueKindDraft: "intake",
    queueConcDraft: "3",
    busy: false,
  }),
  head: () => [Head.title("Dashboard | Factorify")],
  update: ($, message) =>
    DashboardMsg.match(message, {
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "dashboard" }).pipe(Command.asNoop)),
      GoWorkflows: () => $.run(navigatePush(WorkbenchRoute.Workflows({ search: {} }))),
      GoQueue: () => $.run(navigatePush(WorkbenchRoute.Queue({ search: { bucket: "human-approval" } }))),
      GoRun: ({ runId }) => $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: {} }))),
      ToggleNewQueue: () => $.evolve({ showNewQueue: !$.model.showNewQueue }),
      QueueIdChanged: ({ value }) => $.evolve({ queueIdDraft: value }),
      QueueKindChanged: ({ value }) => $.evolve({ queueKindDraft: value }),
      QueueConcChanged: ({ value }) => $.evolve({ queueConcDraft: value }),
      SubmitNewQueue: () => {
        const id = $.model.queueIdDraft.trim();
        const kind = $.model.queueKindDraft === "resource" ? "resource" : "intake";
        const maxConcurrency = Math.max(1, Number($.model.queueConcDraft) || 3);
        return $.evolve({ busy: true }).run(
          CreateQueueCommand.make({ id, kind, maxConcurrency, priorityPolicy: "priority" }).pipe(
            Command.match({
              onSuccess: () => DashboardMsg.ActionSucceeded({ message: `Queue "${id}" created (uncapped) and synced to config.toml` }),
              onFailure: (e) => DashboardMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      QueueAction: ({ queueId, action }) =>
        $.evolve({ busy: true }).run(
          QueueActionCommand.make({ queueId, action }).pipe(
            Command.match({
              onSuccess: () => DashboardMsg.ActionSucceeded({ message: `Queue "${queueId}" -> ${action}` }),
              onFailure: (e) => DashboardMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      DrainWorker: ({ workerId }) =>
        $.evolve({ busy: true }).run(
          DrainWorkerCommand.make({ workerId }).pipe(
            Command.match({
              onSuccess: () => DashboardMsg.ActionSucceeded({ message: `Worker "${workerId}" draining` }),
              onFailure: (e) => DashboardMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      AckAlert: ({ alertId }) =>
        $.evolve({ busy: true }).run(
          AckAlertCommand.make({ alertId }).pipe(
            Command.match({
              onSuccess: () => DashboardMsg.ActionSucceeded({ message: "Alert acknowledged" }),
              onFailure: (e) => DashboardMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      BackupDb: () =>
        $.evolve({ busy: true }).run(
          BackupDbCommand.make({}).pipe(
            Command.match({
              onSuccess: () => DashboardMsg.ActionSucceeded({ message: "SQLite WAL backup completed" }),
              onFailure: (e) => DashboardMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      ActionSucceeded: ({ message: text }) =>
        $.send(ToastProvider, toast.success({ id: `dash-${text}`, title: text })).evolve({
          busy: false,
          showNewQueue: false,
          queueIdDraft: "",
        }),
      ActionFailed: ({ message: text }) =>
        $.send(ToastProvider, toast.error({ id: "dash-err", title: "Action failed", description: text })).evolve({
          busy: false,
        }),
    }),
  view: (h, model) =>
    QueryView(h, h.queries.snapshot, {
      errorTitle: "Unable to load dashboard",
      onRetry: DashboardMsg.Refresh(),
      render: (data) => renderDashboardContent(h, data, model),
    }),
});
