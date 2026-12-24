import { counted } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { ChoiceCard } from "@wb/components/shared/choice-card";
import { PageHeader } from "@wb/components/shared/page-title";
import { chosenFactory } from "@wb/lib/factory-choice";
import { Busy } from "@wb/lib/field-schemas";
import { QueryView } from "@wb/components/shared/query-view";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@wb/components/ui/card";
import { FormDialog } from "@wb/components/ui/dialog";
import { Input } from "@wb/components/ui/input";
import { LabelledField } from "@wb/components/ui/labelled-field";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { inPercent } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { BadgeCheckIcon, ArrowRightIcon, PlusIcon, Trash2Icon } from "@wb/lib/icons";
import { cn, toggled } from "@wb/lib/utils";
import { BanditsQuery } from "@wb/features/bandits/queries";
import {
  BenchmarkDetailQuery,
  BenchmarksListQuery,
  CreateBenchmarkSuiteCommand,
  PromoteBenchmarkArmCommand,
  RemoveBenchmarkCaseCommand,
  RunBenchmarkSuiteCommand,
} from "@wb/features/benchmarks/queries";
import { FactoriesQuery, refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded, loadedOr } from "@wb/lib/results";
import { openRun, WorkbenchRoute } from "@wb/lib/routes";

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
    busy: Busy,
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
    bandits: { query: BanditsQuery, args: () => ({}) },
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
          PageHeader(h, {
            title: "Benchmarks",
            text: "Keep past runs as cases and compare arms on them. The scores are estimates from past results: no arm is run.",
            onRefresh: BenchMsg.Refresh(),
            actions: [
              Button(h, { size: "xs" })
                .on("click", () => BenchMsg.OpenCreate())
                .children(Icon(h, PlusIcon, { class: "size-3.5" }), "New Suite"),
            ],
          }),

          h.div.class("grid grid-cols-1 lg:grid-cols-12 gap-4 items-start").children(
            ChoiceCard(h, {
              title: "Benchmark Suites",
              choices: suites.map((s) => ({
                id: s.id,
                name: s.name,
                about: `${s.factory_id} · ${counted(s.caseCount, "case")} · ${counted(s.runCount, "comparison")}`,
                badge: s.lastWinnerArmId
                  ? Badge(h, { variant: "outline", class: "text-[10px] font-mono border-emerald-500/35 text-emerald-300" }).children("Scored")
                  : null,
              })),
              chosenId: activeSuiteId,
              onChoose: (suiteId) => BenchMsg.SelectSuite({ suiteId }),
              empty: "No suites yet. Click New Suite to make one.",
            }),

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
                      const missing = latestRun?.matrix.missingBaselineArmId;
                      const missingName = suiteArms.find(({ id }) => id === missing)?.slug ?? missing;
                      const insteadOfIt = latestRun?.matrix.armSummaries.find(({ isBaseline }) => isBaseline)?.armSlug;

                      return h.div.class("space-y-4").children(
                        Card(h, { size: "sm", class: "bg-zinc-950/85 border-border/70" }).children(
                          CardHeader(h, { class: "pb-2" }).children(
                            h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                              h.div.children(
                                CardTitle(h, { class: "text-base" }).children(detail.suite.name),
                                CardDescription(h, { class: "text-xs font-mono" }).children(
                                  `factory: ${detail.suite.factory_id} · ${counted(detail.cases.length, "frozen case")}`,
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
                                    "Arms to Compare (leave unchecked for the 4 tried most, active ones first)",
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
                                    `No cases frozen yet. Add a run on the command line: factorify cp benchmarks.addCase --suiteId ${detail.suite.id} --runId <run id>`,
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
                                missingName === undefined
                                  ? null
                                  : h.p.class("text-xs text-amber-300").children(
                                      `The baseline ${missingName} ${untried.includes(missingName) ? "has no results yet" : "was not among the arms compared"}, so the others are compared with ${insteadOfIt} instead.`,
                                    ),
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
                                          h.td.class("py-2 px-2").children(`${inPercent(arm.passRate)}%`),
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

          model.createOpen &&
            FormDialog(
              h,
              {
                title: "Create Benchmark Suite",
                text: "Group past runs to compare arms on.",
                onClose: BenchMsg.CloseCreate(),
                onSubmit: BenchMsg.SubmitCreate(),
                send: "Create Suite",
                canSend: model.name.trim() !== "" && factory !== undefined,
                busy: model.busy,
              },
              h.div.class("space-y-5").children(
                LabelledField(h, { label: "Suite Name" }, Input(h, { props: { value: model.name }, onUpdate: BenchMsg.NameChanged }).attr("placeholder", "Our twenty best runs")),
                LabelledField(
                  h,
                  { label: "Factory" },
                  NativeSelect(h, { class: "w-full", value: factory?.id ?? "", onChange: BenchMsg.FactoryChanged }).children(nativeSelectOptions(h, factories.map(({ id, name }) => ({ value: id, label: `${name} (${id})` })))),
                ),
                LabelledField(h, { label: "Description" }, Input(h, { props: { value: model.description }, onUpdate: BenchMsg.DescChanged }).attr("placeholder", "What it shows about an arm")),
              ),
            ),
        );
      },
    }),
});
