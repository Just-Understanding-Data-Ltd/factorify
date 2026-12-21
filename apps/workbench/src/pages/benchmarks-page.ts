import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@wb/components/ui/card";
import { FormModal } from "@wb/components/ui/form-modal";
import { Input } from "@wb/components/ui/input";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { formatWorkbenchError } from "@wb/domain/errors";
import { fmtDuration, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BadgeCheckIcon, ArrowRightIcon, PlusIcon, RefreshCcwIcon, SparklesIcon, Trash2Icon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";
import {
  BanditsQuery,
  BenchmarkDetailQuery,
  BenchmarksListQuery,
  CreateBenchmarkSuiteCommand,
  FactoriesQuery,
  PromoteBenchmarkArmCommand,
  RefreshTagsCommand,
  RemoveBenchmarkCaseCommand,
  RunBenchmarkSuiteCommand,
} from "@wb/queries";
import { navigatePush, WorkbenchRoute } from "@wb/routes";

const BenchMsg = UiSchema.TaggedEnum({
  SelectSuite: { suiteId: Schema.String },
  ToggleArm: { armId: Schema.String },
  RunReplay: { suiteId: Schema.String },
  PromoteArm: { suiteId: Schema.String, armId: Schema.String },
  RemoveCase: { suiteId: Schema.String, caseId: Schema.String },
  OpenRun: { runId: Schema.String },
  OpenCreate: {},
  CloseCreate: {},
  NameChanged: { value: Schema.String },
  FactoryChanged: { value: Schema.String },
  DescChanged: { value: Schema.String },
  SubmitCreate: {},
  Refresh: {},
  Done: { message: Schema.String, selectSuiteId: Schema.optional(Schema.String) },
  Failed: { error: Schema.String },
});

const SELECT_CLS =
  "h-8 w-full rounded-md border border-input bg-zinc-900 px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring";

export const BenchmarksPage = Html.component({
  name: "OfflineBenchmarksPage",
  props: Schema.Struct({ suiteId: Schema.optional(Schema.String) }),
  model: Schema.Struct({
    selectedSuiteId: Schema.String,
    selectedArmIds: Schema.Array(Schema.String),
    createOpen: Schema.Boolean,
    name: Schema.String,
    factoryId: Schema.String,
    description: Schema.String,
    busy: Schema.Boolean,
  }),
  message: BenchMsg,
  queries: {
    suites: { query: BenchmarksListQuery, args: () => ({}) },
    detail: {
      query: BenchmarkDetailQuery,
      args: ({ model }) => ({ suiteId: model.selectedSuiteId }),
    },
    bandits: { query: BanditsQuery, args: () => ({ factoryId: undefined }) },
    factories: { query: FactoriesQuery, args: () => ({}) },
  },
}).make({
  init: ($) => ({
    selectedSuiteId: $.props.suiteId ?? "",
    selectedArmIds: [],
    createOpen: false,
    name: "",
    factoryId: "",
    description: "",
    busy: false,
  }),
  update: ($, message) =>
    BenchMsg.match(message, {
      SelectSuite: ({ suiteId }) => $.evolve({ selectedSuiteId: suiteId, selectedArmIds: [] }),
      ToggleArm: ({ armId }) => {
        const cur = $.model.selectedArmIds;
        const next = cur.includes(armId) ? cur.filter((x) => x !== armId) : [...cur, armId];
        return $.evolve({ selectedArmIds: next });
      },
      RunReplay: ({ suiteId }) =>
        $.evolve({ busy: true }).run(
          RunBenchmarkSuiteCommand.make({
            suiteId,
            ...($.model.selectedArmIds.length > 0 ? { armIds: [...$.model.selectedArmIds] } : {}),
          }).pipe(
            Command.match({
              onSuccess: (r) =>
                BenchMsg.Done({
                  message: `Offline replay completed (winner: ${r.matrix.winnerArmId ?? "n/a"})`,
                  selectSuiteId: suiteId,
                }),
              onFailure: (e) => BenchMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      PromoteArm: ({ suiteId, armId }) =>
        $.evolve({ busy: true }).run(
          PromoteBenchmarkArmCommand.make({ suiteId, armId }).pipe(
            Command.match({
              onSuccess: () => BenchMsg.Done({ message: `Promoted arm "${armId}" to live Bandit rotation` }),
              onFailure: (e) => BenchMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      RemoveCase: ({ suiteId, caseId }) =>
        $.evolve({ busy: true }).run(
          RemoveBenchmarkCaseCommand.make({ suiteId, caseId }).pipe(
            Command.match({
              onSuccess: () => BenchMsg.Done({ message: "Removed benchmark case" }),
              onFailure: (e) => BenchMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      OpenRun: ({ runId }) => $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: {} }))),
      OpenCreate: () => {
        const facs = $.queries.factories._tag === "Success" ? $.queries.factories.value : [];
        return $.evolve({
          createOpen: true,
          name: "",
          factoryId: facs[0]?.id ?? "example-editorial",
          description: "",
        });
      },
      CloseCreate: () => $.evolve({ createOpen: false }),
      NameChanged: ({ value }) => $.evolve({ name: value }),
      FactoryChanged: ({ value }) => $.evolve({ factoryId: value }),
      DescChanged: ({ value }) => $.evolve({ description: value }),
      SubmitCreate: () => {
        if (!$.model.name.trim()) {
          return $.send(ToastProvider, toast.error({ id: "b-err", title: "Suite name is required" }));
        }
        return $.evolve({ busy: true, createOpen: false }).run(
          CreateBenchmarkSuiteCommand.make({
            name: $.model.name.trim(),
            factoryId: $.model.factoryId.trim() || "example-editorial",
            description: $.model.description.trim(),
          }).pipe(
            Command.match({
              onSuccess: (r) => BenchMsg.Done({ message: `Created suite "${r.suite.name}"`, selectSuiteId: r.suite.id }),
              onFailure: (e) => BenchMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "all" }).pipe(Command.asNoop)),
      Done: ({ message: text, selectSuiteId }) =>
        $.send(ToastProvider, toast.success({ id: `bench-${text}`, title: text })).evolve({
          busy: false,
          ...(selectSuiteId ? { selectedSuiteId: selectSuiteId } : {}),
        }),
      Failed: ({ error }) =>
        $.send(ToastProvider, toast.error({ id: "bench-fail", title: "Benchmark action failed", description: error })).evolve({
          busy: false,
        }),
    }),
  view: (h, model) =>
    QueryView(h, h.queries.suites, {
      errorTitle: "Unable to load benchmark suites",
      onRetry: BenchMsg.Refresh(),
      render: (suites) => {
        const activeSuiteId = model.selectedSuiteId || suites[0]?.id || "";
        const detail = h.queries.detail._tag === "Success" ? h.queries.detail.value : null;
        const allArms = h.queries.bandits._tag === "Success" ? h.queries.bandits.value.arms : [];
        const factories = h.queries.factories._tag === "Success" ? h.queries.factories.value : [];
        const suiteArms = detail ? allArms.filter((a) => a.factory_id === detail.suite.factory_id) : [];
        const latestRun = detail?.runs[0] ?? null;
        const winnerArmId = latestRun?.winnerArmId ?? null;

        return h.div.class("space-y-5").children(
          h.div.class("flex flex-wrap items-center justify-between gap-3").children(
            h.div.children(
              h.h1.class("text-xl font-semibold tracking-tight flex items-center gap-2").children(
                Icon(h, SparklesIcon, { class: "size-5 text-sky-400" }),
                "Offline Replay Benchmarks",
              ),
              h.p.class("text-xs text-muted-foreground mt-0.5").children(
                "Freeze historical production runs, replay arms side-by-side in isolation, and promote proven winners without polluting live bandits.",
              ),
            ),
            h.div.class("flex items-center gap-2").children(
              Button(h, { variant: "outline", size: "xs" })
                .on("click", () => BenchMsg.Refresh())
                .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" }), "Refresh"),
              Button(h, { size: "xs" })
                .on("click", () => BenchMsg.OpenCreate())
                .children(Icon(h, PlusIcon, { class: "size-3.5" }), "New Suite"),
            ),
          ),

          h.div.class("grid grid-cols-1 lg:grid-cols-12 gap-4 items-start").children(
            // Left: Suites List
            Card(h, { size: "sm", class: "lg:col-span-4 bg-zinc-950/85 border-border/70" }).children(
              CardHeader(h, { class: "pb-2" }).children(
                CardTitle(h, { class: "text-xs font-semibold uppercase tracking-wider text-muted-foreground" }).children(
                  `Benchmark Suites (${suites.length})`,
                ),
              ),
              CardContent(h, { class: "p-2 space-y-1" }).children(
                suites.length === 0
                  ? h.div.class("px-3 py-6 text-center text-xs text-muted-foreground").children(
                      'No suites yet. Open any workflow run and click "Benchmark", or click New Suite.',
                    )
                  : suites.map((s) => {
                      const sel = s.id === activeSuiteId;
                      return h.button
                        .key(s.id)
                        .attr("type", "button")
                        .class(
                          cn(
                            "w-full text-left rounded-lg px-3 py-2.5 transition-colors flex items-center justify-between gap-2",
                            sel ? "bg-accent text-accent-foreground ring-1 ring-border" : "hover:bg-muted/50",
                          ),
                        )
                        .on("click", () => BenchMsg.SelectSuite({ suiteId: s.id }))
                        .children(
                          h.div.class("min-w-0").children(
                            h.div.class("text-sm font-medium truncate").children(s.name),
                            h.div.class("text-[11px] font-mono text-muted-foreground truncate").children(
                              `${s.factory_id} · ${s.caseCount} cases · ${s.runCount} replays`,
                            ),
                          ),
                          s.lastWinnerArmId
                            ? Badge(h, { variant: "outline", class: "text-[10px] font-mono border-emerald-500/35 text-emerald-300" }).children(
                                "Scored",
                              )
                            : null,
                        );
                    }),
              ),
            ),

            // Right: Selected Suite Detail & Side-by-Side Arm Comparison Matrix
            h.div.class("lg:col-span-8 space-y-4").children(
              !activeSuiteId
                ? Card(h, { size: "sm", class: "bg-zinc-950/80 border-border/70" }).children(
                    CardContent(h, { class: "py-10 text-center text-xs text-muted-foreground" }).children(
                      "Select or create a benchmark suite to replay frozen runs across bandit arms.",
                    ),
                  )
                : !detail || detail.suite.id !== activeSuiteId
                  ? Card(h, { size: "sm", class: "bg-zinc-950/80 border-border/70" }).children(
                      CardContent(h, { class: "py-8 text-center text-xs text-muted-foreground" }).children(
                        "Click a suite on the left to inspect its frozen cases and replay matrix.",
                      ),
                    )
                  : h.div.class("space-y-4").children(
                      Card(h, { size: "sm", class: "bg-zinc-950/85 border-border/70" }).children(
                        CardHeader(h, { class: "pb-2" }).children(
                          h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                            h.div.children(
                              CardTitle(h, { class: "text-base" }).children(detail.suite.name),
                              CardDescription(h, { class: "text-xs font-mono" }).children(
                                `factory: ${detail.suite.factory_id} · ${detail.cases.length} frozen cases`,
                              ),
                            ),
                            Button(h, { size: "xs" })
                              .prop("disabled", model.busy || detail.cases.length === 0)
                              .on("click", () => BenchMsg.RunReplay({ suiteId: detail.suite.id }))
                              .children(Icon(h, ArrowRightIcon, { class: "size-3.5" }), "Run Offline Replay"),
                          ),
                        ),
                        CardContent(h, { class: "space-y-3" }).children(
                          // Arm picker chips
                          suiteArms.length > 0
                            ? h.div.class("space-y-1.5").children(
                                h.div.class("text-[11px] font-semibold uppercase tracking-wider text-muted-foreground").children(
                                  "Arms to Compare (leave unchecked for top 4)",
                                ),
                                h.div.class("flex flex-wrap gap-1.5").children(
                                  suiteArms.map((arm) => {
                                    const picked = model.selectedArmIds.includes(arm.id);
                                    return h.button
                                      .key(arm.id)
                                      .attr("type", "button")
                                      .class(
                                        cn(
                                          "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-mono transition-colors",
                                          picked
                                            ? "border-sky-500/60 bg-sky-500/15 text-sky-200"
                                            : "border-border/70 bg-zinc-900/60 text-muted-foreground hover:text-foreground",
                                        ),
                                      )
                                      .on("click", () => BenchMsg.ToggleArm({ armId: arm.id }))
                                      .children(arm.slug, ` (${arm.status})`);
                                  }),
                                ),
                              )
                            : null,

                          // Frozen Cases
                          h.div.class("space-y-1.5").children(
                            h.div.class("text-[11px] font-semibold uppercase tracking-wider text-muted-foreground").children(
                              `Frozen Historical Cases (${detail.cases.length})`,
                            ),
                            detail.cases.length === 0
                              ? h.div.class("text-xs text-muted-foreground py-2").children(
                                  'No cases frozen yet. Open any workflow run and click "Benchmark" in the header.',
                                )
                              : h.div.class("divide-y divide-border/50 rounded-md border border-border/60 bg-zinc-900/30").children(
                                  detail.cases.map((c) =>
                                    h.div.key(c.id).class("px-3 py-2 flex items-center justify-between gap-2 text-xs").children(
                                      h.div.class("min-w-0").children(
                                        h.button
                                          .attr("type", "button")
                                          .class("font-medium text-sky-400 hover:underline truncate block text-left")
                                          .on("click", () => BenchMsg.OpenRun({ runId: c.source_run_id }))
                                          .children(c.title),
                                        h.div.class("text-[10px] font-mono text-muted-foreground").children(
                                          `run: ${c.source_run_id} · sha: ${c.input_sha256.slice(0, 12)}${c.baseline_score !== null ? ` · orig: ${c.baseline_score.toFixed(1)}` : ""}`,
                                        ),
                                      ),
                                      Button(h, { variant: "ghost", size: "icon-xs" })
                                        .attr("aria-label", "Remove case")
                                        .on("click", () => BenchMsg.RemoveCase({ suiteId: detail.suite.id, caseId: c.id }))
                                        .children(Icon(h, Trash2Icon, { class: "size-3 text-muted-foreground" })),
                                    ),
                                  ),
                                ),
                          ),
                        ),
                      ),

                      // Latest Side-by-Side Comparison Matrix
                      latestRun
                        ? Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
                            CardHeader(h, { class: "pb-2" }).children(
                              h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                                h.div.children(
                                  CardTitle(h, { class: "text-sm" }).children("Side-by-Side Arm Comparison"),
                                  CardDescription(h, { class: "text-[11px] font-mono" }).children(
                                    `replay ${latestRun.id} · isolated offline scoring (live bandit stats untouched)`,
                                  ),
                                ),
                                winnerArmId
                                  ? Button(h, { variant: "default", size: "xs" })
                                      .prop("disabled", model.busy)
                                      .on("click", () =>
                                        BenchMsg.PromoteArm({
                                          suiteId: detail.suite.id,
                                          armId: winnerArmId,
                                        }),
                                      )
                                      .children(
                                        Icon(h, BadgeCheckIcon, { class: "size-3.5" }),
                                        "Promote Winner to Live Bandit",
                                      )
                                  : null,
                              ),
                            ),
                            CardContent(h, { class: "space-y-3" }).children(
                              h.div.class("overflow-x-auto").children(
                                h.table.class("w-full text-xs border-collapse").children(
                                  h.thead.children(
                                    h.tr.class("border-b border-border/60 text-left text-[10px] uppercase tracking-wider text-muted-foreground").children(
                                      h.th.class("py-2 pr-3").children("Arm"),
                                      h.th.class("py-2 px-2").children("Avg Score"),
                                      h.th.class("py-2 px-2").children("Delta vs Base"),
                                      h.th.class("py-2 px-2").children("Pass Rate"),
                                      h.th.class("py-2 px-2").children("Est. Cost"),
                                      h.th.class("py-2 pl-2").children("Avg Latency"),
                                    ),
                                  ),
                                  h.tbody.class("divide-y divide-border/40 font-mono").children(
                                    latestRun.matrix.armSummaries.map((arm) =>
                                      h.tr.key(arm.armId).class("hover:bg-muted/20").children(
                                        h.td.class("py-2 pr-3 font-sans").children(
                                          h.div.class("flex items-center gap-1.5").children(
                                            h.span.class("font-medium text-foreground").children(arm.armSlug),
                                            arm.isWinner
                                              ? Badge(h, {
                                                  variant: "outline",
                                                  class: "h-4 px-1 text-[9px] bg-emerald-500/15 text-emerald-300 border-emerald-500/40",
                                                }).children("Winner")
                                              : null,
                                            arm.isBaseline
                                              ? Badge(h, { variant: "secondary", class: "h-4 px-1 text-[9px]" }).children(
                                                  "Baseline",
                                                )
                                              : null,
                                          ),
                                        ),
                                        h.td.class("py-2 px-2 text-foreground").children(`${arm.avgScore.toFixed(1)}/100`),
                                        h.td
                                          .class(
                                            cn(
                                              "py-2 px-2",
                                              arm.deltaVsBaseline > 0
                                                ? "text-emerald-400"
                                                : arm.deltaVsBaseline < 0
                                                  ? "text-rose-400"
                                                  : "text-muted-foreground",
                                            ),
                                          )
                                          .children(`${arm.deltaVsBaseline >= 0 ? "+" : ""}${arm.deltaVsBaseline.toFixed(1)}`),
                                        h.td.class("py-2 px-2").children(`${Math.round(arm.passRate * 100)}%`),
                                        h.td.class("py-2 px-2").children(fmtUsd(arm.totalCostMillicents)),
                                        h.td.class("py-2 pl-2 text-muted-foreground").children(fmtDuration(arm.avgDurationMs)),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          )
                        : null,
                    ),
            ),
          ),

          FormModal(h, {
            open: model.createOpen,
            title: "Create Benchmark Suite",
            subtitle: "Group frozen production runs to evaluate candidate arms offline.",
            icon: SparklesIcon,
            onClose: BenchMsg.CloseCreate(),
            body: h.div.class("space-y-3").children(
              h.div.class("space-y-1").children(
                h.label.class("text-[11px] font-medium text-muted-foreground").children("Suite Name"),
                Input(h, {
                  class: "h-8 text-xs bg-zinc-900",
                  props: { value: model.name },
                  onUpdate: ({ value }) => BenchMsg.NameChanged({ value }),
                }).attr("placeholder", "e.g. Golden 20 Production Runs"),
              ),
              h.div.class("space-y-1").children(
                h.label.class("text-[11px] font-medium text-muted-foreground").children("Factory"),
                h.select
                  .class(SELECT_CLS)
                  .prop("value", model.factoryId)
                  .on("change", ({ value }) => BenchMsg.FactoryChanged({ value }))
                  .children(
                    factories.map((f) => h.option.key(f.id).attr("value", f.id).children(`${f.name} (${f.id})`)),
                  ),
              ),
              h.div.class("space-y-1").children(
                h.label.class("text-[11px] font-medium text-muted-foreground").children("Description"),
                Input(h, {
                  class: "h-8 text-xs bg-zinc-900",
                  props: { value: model.description },
                  onUpdate: ({ value }) => BenchMsg.DescChanged({ value }),
                }).attr("placeholder", "What regression or quality bar this suite measures"),
              ),
            ),
            footer: h.div.class("flex justify-end gap-2").children(
              Button(h, { variant: "ghost", size: "xs" })
                .on("click", () => BenchMsg.CloseCreate())
                .children("Cancel"),
              Button(h, { size: "xs" })
                .prop("disabled", model.busy || !model.name.trim())
                .on("click", () => BenchMsg.SubmitCreate())
                .children("Create Suite"),
            ),
          }),
        );
      },
    }),
});
