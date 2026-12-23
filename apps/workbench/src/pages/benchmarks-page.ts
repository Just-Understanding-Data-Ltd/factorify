import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { TextField, SelectField, FormActions } from "@wb/components/ui/form-field";
import { PageTitle, RefreshButton } from "@wb/components/shared/page-title";
import { chosenFactory, factoryChoices } from "@wb/domain/factory-choice";
import { QueryView } from "@wb/components/shell/query-view";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@wb/components/ui/card";
import { FormModal } from "@wb/components/ui/form-modal";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { Icon } from "@wb/lib/icon";
import { BadgeCheckIcon, ArrowRightIcon, PlusIcon, SparklesIcon, Trash2Icon } from "@wb/lib/icons";
import { cn, toggled } from "@wb/lib/utils";
import {
  BanditsQuery,
  BenchmarkDetailQuery,
  BenchmarksListQuery,
  CreateBenchmarkSuiteCommand,
  FactoriesQuery,
  PromoteBenchmarkArmCommand,
  RemoveBenchmarkCaseCommand,
  RunBenchmarkSuiteCommand,
  answeredBy,
  lastLoaded,
  refresh,
  loadedOr,
} from "@wb/queries";
import { openRun, WorkbenchRoute } from "@wb/routes";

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
  SuiteCreated: { suiteId: Schema.String, name: Schema.String },
  Refresh: {},
  Done: { message: Schema.String },
  Failed: { error: Schema.String },
});

const ends = answeredBy((error) => BenchMsg.Failed({ error }));

/** The suite whose cases are shown: the one that was picked, else the first. */
const shownSuiteId = (picked: string, suites: ReadonlyArray<{ readonly id: string }>) => picked || suites[0]?.id;

export const BenchmarksPage = Html.component({
  name: "BenchmarksPage",
  props: WorkbenchRoute.cases.Benchmarks.fields.search,
  model: Schema.Struct({
    selectedSuiteId: Schema.String,
    selectedArmIds: Schema.Array(Schema.String),
    createOpen: Schema.Boolean,
    name: Schema.String,
    /** Empty until one is picked. */
    factoryId: Schema.String,
    description: Schema.String,
    busy: Schema.Boolean,
  }),
  message: BenchMsg,
  queries: {
    suites: { query: BenchmarksListQuery, args: () => ({}) },
    detail: {
      query: BenchmarkDetailQuery,
      args: ({ model, queries }) => {
        const suiteId = shownSuiteId(model.selectedSuiteId, loadedOr(queries.suites, []));
        return suiteId ? { suiteId } : undefined;
      },
      // One suite's cases must never show under another's name.
      dropPrevious: true,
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
  head: () => [Head.title("Benchmarks · Factorify")],
  update: ($, message) =>
    BenchMsg.match(message, {
      SelectSuite: ({ suiteId }) => $.evolve({ selectedSuiteId: suiteId, selectedArmIds: [] }),
      ToggleArm: ({ armId }) => $.evolve({ selectedArmIds: toggled($.model.selectedArmIds, armId) }),
      RunReplay: ({ suiteId }) =>
        $.evolve({ busy: true }).run(
          RunBenchmarkSuiteCommand.make({
            suiteId,
            ...($.model.selectedArmIds.length > 0 ? { armIds: [...$.model.selectedArmIds] } : {}),
          }).pipe(ends((r) => BenchMsg.Done({ message: r.matrix.winnerArmId ? "Scores estimated" : "No score: none of these arms has past results" }))),
        ),
      PromoteArm: ({ suiteId, armId }) =>
        $.evolve({ busy: true }).run(
          PromoteBenchmarkArmCommand.make({ suiteId, armId }).pipe(ends(() => BenchMsg.Done({ message: `Arm "${armId}" is active` }))),
        ),
      RemoveCase: ({ suiteId, caseId }) =>
        $.evolve({ busy: true }).run(
          RemoveBenchmarkCaseCommand.make({ suiteId, caseId }).pipe(ends(() => BenchMsg.Done({ message: "Removed benchmark case" }))),
        ),
      OpenRun: ({ runId }) => $.run(openRun(runId)),
      OpenCreate: () => $.evolve({ createOpen: true, name: "", factoryId: "", description: "" }),
      CloseCreate: () => $.evolve({ createOpen: false }),
      NameChanged: ({ value }) => $.evolve({ name: value }),
      FactoryChanged: ({ value }) => $.evolve({ factoryId: value }),
      DescChanged: ({ value }) => $.evolve({ description: value }),
      SubmitCreate: () => {
        const factory = chosenFactory($.model.factoryId, lastLoaded($.queries.factories) ?? []);
        if (!$.model.name.trim() || !factory) return $;
        return $.evolve({ busy: true }).run(
          CreateBenchmarkSuiteCommand.make({
            name: $.model.name.trim(),
            factoryId: factory.id,
            description: $.model.description.trim(),
          }).pipe(ends(({ suite }) => BenchMsg.SuiteCreated({ suiteId: suite.id, name: suite.name }))),
        );
      },
      SuiteCreated: ({ suiteId, name }) =>
        $.send(ToastProvider, toast.success({ id: `bench-suite-${suiteId}`, title: `Created suite "${name}"` })).evolve({
          busy: false,
          createOpen: false,
          selectedSuiteId: suiteId,
          selectedArmIds: [],
        }),
      Refresh: () => $.run(refresh("all")),
      Done: ({ message: text }) =>
        $.send(ToastProvider, toast.success({ id: `bench-${text}`, title: text })).evolve({ busy: false }),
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
        const activeSuiteId = shownSuiteId(model.selectedSuiteId, suites);
        const allArms = loadedOr(h.queries.bandits, null)?.arms ?? [];
        const factories = lastLoaded(h.queries.factories) ?? [];
        const factory = chosenFactory(model.factoryId, factories);

        return h.div.class("space-y-5").children(
          h.div.class("flex flex-wrap items-center justify-between gap-3").children(
            PageTitle(h, {
              title: "Benchmarks",
              text: "Keep past runs as cases and compare arms on them. The scores are estimates from past results: no arm is run.",
              icon: SparklesIcon,
            }),
            h.div.class("flex items-center gap-2").children(
              RefreshButton(h, BenchMsg.Refresh()),
              Button(h, { size: "xs" })
                .on("click", () => BenchMsg.OpenCreate())
                .children(Icon(h, PlusIcon, { class: "size-3.5" }), "New Suite"),
            ),
          ),

          h.div.class("grid grid-cols-1 lg:grid-cols-12 gap-4 items-start").children(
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
                              `${s.factory_id} · ${s.caseCount} cases · ${s.runCount} comparisons`,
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

            h.div.class("lg:col-span-8 space-y-4").children(
              !activeSuiteId
                ? Card(h, { size: "sm", class: "bg-zinc-950/80 border-border/70" }).children(
                    CardContent(h, { class: "py-10 text-center text-xs text-muted-foreground" }).children(
                      "Select or create a benchmark suite to compare arms on past runs.",
                    ),
                  )
                : QueryView(h, h.queries.detail, {
                    errorTitle: "Unable to load this benchmark suite",
                    onRetry: BenchMsg.Refresh(),
                    render: (detail) => {
                      const suiteArms = allArms.filter((a) => a.factory_id === detail.suite.factory_id);
                      const latestRun = detail.runs.find(({ matrix }) => matrix.untriedArms !== undefined);
                      const untried = latestRun?.matrix.untriedArms ?? [];
                      const winnerArmId = latestRun?.winnerArmId;

                      return h.div.class("space-y-4").children(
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
                                .children(Icon(h, ArrowRightIcon, { class: "size-3.5" }), "Estimate Scores"),
                            ),
                          ),
                          CardContent(h, { class: "space-y-3" }).children(
                            suiteArms.length > 0
                              ? h.div.class("space-y-1.5").children(
                                  h.div.class("text-[11px] font-semibold uppercase tracking-wider text-muted-foreground").children(
                                    "Arms to Compare (leave unchecked for the first 4)",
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

                        latestRun
                          ? Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
                              CardHeader(h, { class: "pb-2" }).children(
                                h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                                  h.div.children(
                                    CardTitle(h, { class: "text-sm" }).children("Side-by-Side Arm Comparison"),
                                    CardDescription(h, { class: "text-[11px] font-mono" }).children(
                                      `${latestRun.id} · estimated from past results, no arm was run`,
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
                                          "Make Best Arm Active",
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
                                        h.th.class("py-2 px-2").children("Est. Score"),
                                        h.th.class("py-2 px-2").children("Delta vs Base"),
                                        h.th.class("py-2 px-2").children("Est. Pass Rate"),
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
                                                  }).children("Best")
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
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                                untried.length > 0
                                  ? h.p.class("text-xs text-muted-foreground").children(`Not tried yet, so no score: ${untried.join(", ")}`)
                                  : null,
                              ),
                            )
                          : detail.runs.length > 0
                            ? h.p.class("text-xs text-muted-foreground").children("Older comparisons held made-up numbers and are not shown. Estimate the scores again.")
                            : null,
                      );
                    },
                  }),
            ),
          ),

          FormModal(h, {
            open: model.createOpen,
            title: "Create Benchmark Suite",
            subtitle: "Group past runs to compare arms on.",
            icon: SparklesIcon,
            onClose: BenchMsg.CloseCreate(),
            body: h.div.class("space-y-3").children(
              TextField(h, { label: "Suite Name", value: model.name, onChange: BenchMsg.NameChanged, placeholder: "e.g. Golden 20 Production Runs" }),
              SelectField(h, { label: "Factory", value: factory?.id ?? "", onChange: BenchMsg.FactoryChanged, options: factoryChoices(factories) }),
              TextField(h, { label: "Description", value: model.description, onChange: BenchMsg.DescChanged, placeholder: "What regression or quality bar this suite measures" }),
            ),
            footer: FormActions(h, { onCancel: BenchMsg.CloseCreate(), onSubmit: BenchMsg.SubmitCreate(), submit: "Create Suite", disabled: model.busy || !model.name.trim() || !factory }),
          }),
        );
      },
    }),
});
