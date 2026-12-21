import { Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TABLE_URL_SEARCH_FIELDS } from "@wb/domain/table-url-state";
import { banditTargetFactory } from "@wb/domain/bandit-target";
import { Input } from "@wb/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@wb/components/ui/table";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { formatWorkbenchError } from "@wb/domain/errors";
import type { BanditArmRow } from "@wb/domain/types";
import {
  BanditsQuery,
  DecayBanditsCommand,
  RefreshTagsCommand,
  SampleBanditCommand,
  TriggerGepaCommand,
  UpsertProviderQuotaCommand,
} from "@wb/queries";
import { navigatePush, navigateReplace, WorkbenchRoute } from "@wb/routes";

const BanditsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  SampleArm: { factoryId: Schema.String, pacingEnabled: Schema.Boolean },
  ApplyDecay: {},
  ArmSearchChanged: { value: Schema.String },
  ArmSortChanged: { key: Schema.String, dir: Schema.Literals(["asc", "desc"]) },
  ArmPageChanged: { page: Schema.Number },
  ArmPageSizeChanged: { pageSize: Schema.Number },
  ProviderIdChanged: { value: Schema.String },
  WeeklyPctChanged: { value: Schema.String },
  SaveQuota: {},
  GepaSlugChanged: { value: Schema.String },
  GepaSummaryChanged: { value: Schema.String },
  SubmitGepa: { factoryId: Schema.String },
  ActionSucceeded: { message: Schema.String },
  ActionFailed: { message: Schema.String },
});

const armAlpha = (a: BanditArmRow): number => 1 + Math.max(0, a.reward_sum ?? 0);
const armBeta = (a: BanditArmRow): number => 1 + Math.max(0, (a.trials ?? 0) - (a.reward_sum ?? 0));
const armMean = (a: BanditArmRow): number => {
  if (a.ci95 && Number.isFinite(a.ci95.mean)) return a.ci95.mean;
  const al = armAlpha(a);
  const be = armBeta(a);
  return al / Math.max(1, al + be);
};

export const BanditsPage = Html.component({
  name: "BanditsPage",
  props: Schema.Struct({
    ...TABLE_URL_SEARCH_FIELDS,
    factory: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    providerDraft: Schema.String,
    weeklyPctDraft: Schema.String,
    gepaSlug: Schema.String,
    gepaSummary: Schema.String,
    busy: Schema.Boolean,
  }),
  message: BanditsMsg,
  queries: {
    data: {
      query: BanditsQuery,
      args: ({ props }) => (props.factory ? { factoryId: props.factory } : {}),
    },
  },
}).make({
  init: () => ({

    providerDraft: "claude",
    weeklyPctDraft: "75",
    gepaSlug: "gepa-candidate-v2",
    gepaSummary: "Tighten opening hook pacing based on recent annotations",
    busy: false,
  }),
  head: () => [Head.title("Bandits & GEPA · Factorify")],
  update: ($, message) =>
    BanditsMsg.match(message, {
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "bandits" }).pipe(Command.asNoop)),
      ArmSearchChanged: ({ value }) =>
        $.run(navigateReplace(WorkbenchRoute.Bandits({ search: mergeUrlSearch($.props, { q: value, page: null }) }))),
      ArmSortChanged: ({ key, dir }) =>
        $.run(navigateReplace(WorkbenchRoute.Bandits({ search: mergeUrlSearch($.props, { sort: key, dir, page: null }) }))),
      ArmPageChanged: ({ page }) =>
        $.run(navigatePush(WorkbenchRoute.Bandits({ search: mergeUrlSearch($.props, { page }) }))),
      ArmPageSizeChanged: ({ pageSize }) =>
        $.run(navigateReplace(WorkbenchRoute.Bandits({ search: mergeUrlSearch($.props, { pageSize, page: null }) }))),
      SampleArm: ({ factoryId, pacingEnabled }) =>
        $.evolve({ busy: true }).run(
          SampleBanditCommand.make({ factoryId, pacingEnabled }).pipe(
            Command.match({
              onSuccess: () =>
                BanditsMsg.ActionSucceeded({
                  message: pacingEnabled ? "Sampled quota-paced arm" : "Sampled Thompson arm",
                }),
              onFailure: (e) => BanditsMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      ApplyDecay: () =>
        $.evolve({ busy: true }).run(
          DecayBanditsCommand.make($.props.factory ? { factoryId: $.props.factory } : {}).pipe(
            Command.match({
              onSuccess: () => BanditsMsg.ActionSucceeded({ message: "Applied 0.95x weekly drift decay" }),
              onFailure: (e) => BanditsMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      ProviderIdChanged: ({ value }) => $.evolve({ providerDraft: value }),
      WeeklyPctChanged: ({ value }) => $.evolve({ weeklyPctDraft: value }),
      SaveQuota: () => {
        const pct = Number($.model.weeklyPctDraft);
        if (!$.model.providerDraft.trim() || !Number.isFinite(pct)) return $;
        // Only the weekly percentage is edited here; the server keeps the stored
        // reset time, window and reserve floor.
        return $.evolve({ busy: true }).run(
          UpsertProviderQuotaCommand.make({
            providerId: $.model.providerDraft.trim(),
            weeklyRemainingPct: pct,
          }).pipe(
            Command.match({
              onSuccess: () =>
                BanditsMsg.ActionSucceeded({ message: `Saved quota for ${$.model.providerDraft.trim()}` }),
              onFailure: (e) => BanditsMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      GepaSlugChanged: ({ value }) => $.evolve({ gepaSlug: value }),
      GepaSummaryChanged: ({ value }) => $.evolve({ gepaSummary: value }),
      SubmitGepa: ({ factoryId }) =>
        $.evolve({ busy: true }).run(
          TriggerGepaCommand.make({
            factoryId,
            slug: $.model.gepaSlug.trim() || "gepa-candidate",
            mutationSummary: $.model.gepaSummary.trim() || "Manual GEPA candidate mutation",
          }).pipe(
            Command.match({
              onSuccess: () =>
                BanditsMsg.ActionSucceeded({ message: `Created GEPA candidate "${$.model.gepaSlug}"` }),
              onFailure: (e) => BanditsMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      ActionSucceeded: ({ message: text }) =>
        $.send(ToastProvider, toast.success({ id: `ban-${text}`, title: text })).evolve({ busy: false }),
      ActionFailed: ({ message: text }) =>
        $.send(ToastProvider, toast.error({ id: "ban-err", title: "Bandit action failed", description: text })).evolve({
          busy: false,
        }),
    }),
  view: (h, model) =>
    QueryView(h, h.queries.data, {
      errorTitle: "Unable to load Bandits & GEPA studio",
      onRetry: BanditsMsg.Refresh(),
      render: (data) => {
        const targetFactoryId = banditTargetFactory(h.props.factory, data.factories);
        const kappa = Number(data.alignment?.cohensKappa ?? data.alignment?.kappa ?? 0);
        const pairs = Number(data.alignment?.totalPairs ?? data.alignment?.sampleCount ?? 0);
        const agreementPct = Math.round(Number(data.alignment?.agreementRate ?? 0) * 100);

        const tableUrl = readTableUrlState(h.props, { sortKey: "mean", sortDir: "desc", pageSize: 25 });
        const q = tableUrl.q.trim().toLowerCase();
        const filteredArms = q
          ? data.arms.filter(
              (a) =>
                a.slug.toLowerCase().includes(q) ||
                a.factory_id.toLowerCase().includes(q) ||
                a.status.toLowerCase().includes(q) ||
                (a.role ?? "").toLowerCase().includes(q),
            )
          : data.arms;

        const armColumns: ReadonlyArray<DataTableColumn<BanditArmRow, typeof BanditsMsg.Type>> = [
          {
            id: "slug",
            header: "Arm",
            sortValue: (a) => a.slug,
            render: (a) =>
              h.div.class("flex items-center gap-1.5").children(
                h.span.class("font-mono text-xs font-medium text-foreground").children(a.slug),
                a.isLeader
                  ? Badge(h, { variant: "secondary", class: "text-[10px] font-mono bg-emerald-500/15 text-emerald-300" }).children("leader")
                  : null,
                a.recommendedRetire
                  ? Badge(h, { variant: "outline", class: "text-[10px] font-mono border-rose-500/40 text-rose-300" }).children("retire?")
                  : null,
              ),
          },
          {
            id: "factory",
            header: "Factory",
            sortValue: (a) => a.factory_id,
            render: (a) => Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(a.factory_id),
          },
          {
            id: "role",
            header: "Role",
            sortValue: (a) => a.role ?? "baseline",
            cellClass: "font-mono text-xs text-muted-foreground",
            render: (a) => a.role ?? "baseline",
          },
          {
            id: "status",
            header: "Status",
            sortValue: (a) => a.status,
            render: (a) => StatusBadge(h, a.status),
          },
          {
            id: "trials",
            header: "Trials",
            sortValue: (a) => a.trials ?? 0,
            cellClass: "font-mono text-xs",
            render: (a) => String(a.trials ?? 0),
          },
          {
            id: "beta",
            header: "Beta (a, b)",
            sortValue: (a) => armAlpha(a),
            cellClass: "font-mono text-xs text-muted-foreground",
            render: (a) => `(${armAlpha(a).toFixed(1)}, ${armBeta(a).toFixed(1)})`,
          },
          {
            id: "mean",
            header: "Mean / 95% CI",
            align: "right",
            sortValue: (a) => armMean(a),
            cellClass: "font-mono text-xs",
            render: (a) => {
              const mean = armMean(a);
              const lo = a.ci95?.ciLow ?? 0;
              const hi = a.ci95?.ciHigh ?? 1;
              return `${(mean * 100).toFixed(1)}% [${(lo * 100).toFixed(0)}-${(hi * 100).toFixed(0)}%]`;
            },
          },
        ];

        return h.div.class("space-y-5").children(
          h.div.class("flex flex-wrap items-center justify-between gap-2").children(
            h.div.class("space-y-0.5").children(
              h.h1.class("text-xl font-semibold tracking-tight").children("Bandits, Provider Pacing & GEPA"),
              h.p.class("text-xs text-muted-foreground").children(
                `Two-level Thompson Sampling with opt-in weekly quota pacing. Human-vs-AI kappa: ${kappa.toFixed(2)} (${pairs} paired annotations, ${agreementPct}% agreement).`,
              ),
            ),
            h.div.class("flex flex-wrap items-center gap-2").children(
              Button(h, { variant: "outline", size: "xs" })
                .disabled(model.busy || targetFactoryId === null)
                .on("click", () => BanditsMsg.SampleArm({ factoryId: targetFactoryId ?? "", pacingEnabled: false }))
                .children("Sample Thompson"),
              Button(h, { size: "xs" })
                .disabled(model.busy || targetFactoryId === null)
                .on("click", () => BanditsMsg.SampleArm({ factoryId: targetFactoryId ?? "", pacingEnabled: true }))
                .children("Sample Quota-Paced"),
              Button(h, { variant: "outline", size: "xs" })
                .disabled(model.busy)
                .on("click", () => BanditsMsg.ApplyDecay())
                .children("Apply 0.95x Decay"),
            ),
          ),

          DataTable(h, {
            rows: filteredArms,
            rowKey: (a) => a.id,
            columns: armColumns,
            search: {
              value: tableUrl.q,
              placeholder: "Filter workflow & model arms by slug, factory, role...",
              onInput: (value) => BanditsMsg.ArmSearchChanged({ value }),
            },
            toolbarRight: Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(
              `${data.arms.length} arms`,
            ),
            sort: {
              sortKey: tableUrl.sortKey,
              sortDir: tableUrl.sortDir,
              onSort: (key, dir) => BanditsMsg.ArmSortChanged({ key, dir }),
            },
            pagination: {
              mode: "offset",
              page: tableUrl.page,
              pageSize: tableUrl.pageSize,
              totalCount: filteredArms.length,
              onPageChange: (page) => BanditsMsg.ArmPageChanged({ page }),
              onPageSizeChange: (pageSize) => BanditsMsg.ArmPageSizeChanged({ pageSize }),
            },
            emptyTitle: "No bandit arms match",
            maxHeightClass: "lg:max-h-[420px]",
          }),

          h.div.class("grid grid-cols-1 lg:grid-cols-2 gap-4").children(
            Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
              CardHeader(h).children(
                h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                  CardTitle(h, { class: "text-sm" }).children("Multi-Provider Weekly Quota Pacing"),
                  Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(
                    data.providerPacing.config.enabled ? "config.toml: ENABLED" : "config.toml: OPTIONAL (OFF)",
                  ),
                ),
              ),
              CardContent(h, { class: "space-y-3" }).children(
                h.div.class("flex flex-wrap items-end gap-2").children(
                  h.div.class("space-y-1").children(
                    h.label.class("text-[11px] text-muted-foreground").children("Provider"),
                    Input(h, {
                      class: "h-8 w-32 text-xs font-mono",
                      props: { value: model.providerDraft },
                      onUpdate: ({ value }) => BanditsMsg.ProviderIdChanged({ value }),
                    }),
                  ),
                  h.div.class("space-y-1").children(
                    h.label.class("text-[11px] text-muted-foreground").children("Weekly Remaining %"),
                    Input(h, {
                      class: "h-8 w-24 text-xs font-mono",
                      props: { value: model.weeklyPctDraft },
                      onUpdate: ({ value }) => BanditsMsg.WeeklyPctChanged({ value }),
                    }).attrs({ type: "number", min: "0", max: "100" }),
                  ),
                  Button(h, { size: "sm" })
                    .disabled(model.busy)
                    .on("click", () => BanditsMsg.SaveQuota())
                    .children("Update Quota"),
                ),
                data.providerPacing.weights.length === 0
                  ? h.div.class("text-xs text-muted-foreground").children(
                      "No provider quotas tracked yet. Record Claude, Codex, or Gemini remaining % above to pace multi-model arms across the week.",
                    )
                  : Table(h, { containerClass: "lg:max-h-[240px]" }).children(
                      TableHeader(h).children(
                        TableRow(h).children(
                          TableHead(h).children("Provider"),
                          TableHead(h).children("Remaining"),
                          TableHead(h).children("Pace"),
                          TableHead(h).children("Mult"),
                        ),
                      ),
                      TableBody(h).children(
                        data.providerPacing.weights.map((w) =>
                          TableRow(h).key(w.providerId).children(
                            TableCell(h, { class: "font-mono text-xs font-medium" }).children(w.providerId),
                            TableCell(h, { class: "font-mono text-xs" }).children(`${w.weeklyRemainingPct}%`),
                            TableCell(h, { class: "font-mono text-xs text-muted-foreground" }).children(`${w.expectedRemainingPct}%`),
                            TableCell(h, { class: "font-mono text-xs text-sky-300" }).children(`${w.pacingMultiplier}x`),
                          ),
                        ),
                      ),
                    ),
              ),
            ),

            Card(h, { size: "sm", class: "bg-zinc-950/90 border-border/70" }).children(
              CardHeader(h).children(
                CardTitle(h, { class: "text-sm" }).children("Manual GEPA Candidate Trigger (Auto-Trigger OFF)"),
              ),
              CardContent(h, { class: "space-y-3" }).children(
                h.p.class("text-xs text-muted-foreground").children(
                  "Proposes a versioned candidate arm using recent annotation feedback without mutating live arms ($2.00 cap).",
                ),
                h.div.class("flex flex-wrap items-end gap-2").children(
                  Input(h, {
                    class: "h-8 w-44 text-xs font-mono",
                    props: { value: model.gepaSlug },
                    onUpdate: ({ value }) => BanditsMsg.GepaSlugChanged({ value }),
                  }),
                  Input(h, {
                    class: "h-8 flex-1 min-w-[180px] text-xs",
                    props: { value: model.gepaSummary },
                    onUpdate: ({ value }) => BanditsMsg.GepaSummaryChanged({ value }),
                  }),
                  Button(h, { size: "sm" })
                    .disabled(model.busy || targetFactoryId === null)
                    .on("click", () => BanditsMsg.SubmitGepa({ factoryId: targetFactoryId ?? "" }))
                    .children("Create Candidate"),
                ),
              ),
            ),
          ),
        );
      },
    }),
});
