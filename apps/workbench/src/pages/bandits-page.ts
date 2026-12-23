import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { PageTitle } from "@wb/components/shared/page-title";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TableChange } from "@wb/domain/table-url-state";
import { ArmAgentsModal } from "@wb/components/workflows/arm-agents-modal";
import { GepaPanel } from "@wb/components/workflows/gepa-panel";
import { armAgentsLine, armBelief, armLike } from "@wb/domain/arm-agents";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import type { BanditArmRow } from "@wb/domain/types";
import { parseJsonSafe } from "@wb/lib/format";
import {
  AnnotationsQuery,
  answeredBy,
  BanditsQuery,
  CreateBanditArmCommand,
  DecayBanditsCommand,
  FactoriesQuery,
  lastLoaded,
  loadedOr,
  ProvidersListQuery,
  refresh,
  SampleBanditCommand,
  SetBanditArmStatusCommand,
  TriggerGepaCommand,
} from "@wb/queries";
import { navigateTable, openRun, WorkbenchRoute } from "@wb/routes";

const BanditsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  SampleArm: { factoryId: Schema.String },
  ApplyDecay: {},
  TableChanged: { change: TableChange },
  ProposeInstructions: { factoryId: Schema.String },
  DecideCandidate: { armId: Schema.String, slug: Schema.String, status: Schema.Literals(["active", "retired"]) },
  OpenRun: { runId: Schema.String },
  EditAgents: { armId: Schema.String, slug: Schema.String, configJson: Schema.String },
  ArmSlugChanged: { slug: Schema.String },
  ArmConfigChanged: { config: Schema.JsonObject },
  SaveArm: {},
  ArmSaved: { slug: Schema.String },
  CloseAgents: {},
  ActionSucceeded: { message: Schema.String },
  ActionFailed: { message: Schema.String },
});

const ends = answeredBy((message) => BanditsMsg.ActionFailed({ message }));
const did = (message: string) => BanditsMsg.ActionSucceeded({ message });

export const BanditsPage = Html.component({
  name: "BanditsPage",
  props: WorkbenchRoute.cases.Bandits.fields.search,
  model: Schema.Struct({
    /** The arm whose agents are being set differently, and what they are set to so far. */
    editing: Schema.NullOr(Schema.Struct({ armId: Schema.String, slug: Schema.String, config: Schema.JsonObject })),
    busy: Schema.Boolean,
  }),
  message: BanditsMsg,
  queries: {
    data: { query: BanditsQuery, args: ({ props }) => ({ factoryId: props.factory }) },
    factories: { query: FactoriesQuery, args: () => ({}) },
    /** Only for how often the judge agrees with people, which comes with any page of them. */
    annotations: { query: AnnotationsQuery, args: ({ props }) => ({ factoryId: props.factory, limit: "1" }) },
    providers: { query: ProvidersListQuery, args: () => ({}) },
  },
}).make({
  init: () => ({
    editing: null,
    busy: false,
  }),
  head: () => [Head.title("Bandits & GEPA · Factorify")],
  update: ($, message) =>
    BanditsMsg.match(message, {
      // The page also shows the factories and what people said, which are read by themselves.
      Refresh: () => $.run(refresh("all")),
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Bandits({ search: mergeUrlSearch($.props, change.search) }))),
      SampleArm: ({ factoryId }) =>
        $.evolve({ busy: true }).run(
          SampleBanditCommand.make({ factoryId }).pipe(ends(() => did("Sampled Thompson arm"))),
        ),
      ApplyDecay: () =>
        $.evolve({ busy: true }).run(
          DecayBanditsCommand.make($.props.factory ? { factoryId: $.props.factory } : {}).pipe(ends(() => did("Applied 0.95x weekly drift decay"))),
        ),
      ProposeInstructions: ({ factoryId }) =>
        $.evolve({ busy: true }).run(
          TriggerGepaCommand.make({ factoryId }).pipe(ends(({ runId, agent, notice }) => did(notice ? `Run ${runId} is queued. ${notice}` : `Run ${runId} works on the instructions of ${agent}`))),
        ),
      DecideCandidate: ({ armId, slug, status }) =>
        $.evolve({ busy: true }).run(
          SetBanditArmStatusCommand.make({ armId, status }).pipe(ends(() => did(status === "active" ? `New runs may now use "${slug}"` : `Retired "${slug}"`))),
        ),
      OpenRun: ({ runId }) => $.run(openRun(runId)),
      EditAgents: ({ armId, slug, configJson }) =>
        $.evolve({ editing: { armId, slug: `${slug}-2`, config: parseJsonSafe(Schema.JsonObject, configJson, {}) } }),
      ArmSlugChanged: ({ slug }) => ($.model.editing ? $.evolve({ editing: { ...$.model.editing, slug } }) : $),
      ArmConfigChanged: ({ config }) => ($.model.editing ? $.evolve({ editing: { ...$.model.editing, config } }) : $),
      CloseAgents: () => $.evolve({ editing: null }),
      SaveArm: () => {
        const { editing } = $.model;
        const arm = loadedOr($.queries.data, null)?.arms.find(({ id }) => id === editing?.armId);
        if (!editing || !arm) return $;
        return $.evolve({ busy: true }).run(
          CreateBanditArmCommand.make(armLike(arm, editing.slug, editing.config)).pipe(ends((saved) => BanditsMsg.ArmSaved({ slug: saved.arm.slug }))),
        );
      },
      ArmSaved: ({ slug }) =>
        $.send(ToastProvider, toast.success({ id: `arm-${slug}`, title: `Created arm "${slug}"` })).evolve({ busy: false, editing: null }),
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
        const factories = lastLoaded(h.queries.factories) ?? [];
        const targetFactoryId = h.props.factory ?? factories[0]?.id ?? null;
        const alignment = lastLoaded(h.queries.annotations)?.alignment;
        const agreement = alignment
          ? `${(alignment.cohensKappa ?? 0).toFixed(2)} (${alignment.totalPairs ?? 0} paired annotations, ${Math.round((alignment.agreementRate ?? 0) * 100)}% agreement)`
          : "-";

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
                a.onFrontier
                  ? Badge(h, { variant: "outline", class: "text-[10px] font-mono" })
                      .attr("title", "No other active arm beats it on quality, agreement with people, cost and time at once")
                      .children("frontier")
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
            id: "agents",
            header: "Agents",
            render: (a) => {
              const factory = factories.find(({ id }) => id === a.factory_id);
              // Only a typed workflow has agents that an arm sets by these names.
              if (!factory?.workflow_name) return "-";
              const line = armAgentsLine(parseJsonSafe(Schema.JsonObject, a.config_json, {}), factory.agents ?? []) ?? "as declared";
              return h.div.class("flex items-center gap-1.5").children(
                h.span.class("font-mono text-xs text-muted-foreground truncate max-w-[240px]").attr("title", line).children(line),
                Button(h, { variant: "ghost", size: "xs" })
                  .attr("aria-label", `Set the agents of ${a.slug}`)
                  .on("click", () => BanditsMsg.EditAgents({ armId: a.id, slug: a.slug, configJson: a.config_json }))
                  .children("Edit"),
              );
            },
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
            sortValue: (a) => armBelief(a).alpha,
            cellClass: "font-mono text-xs text-muted-foreground",
            render: (a) => {
              const { alpha, beta } = armBelief(a);
              return `(${alpha.toFixed(1)}, ${beta.toFixed(1)})`;
            },
          },
          {
            id: "mean",
            header: "Mean / 95% CI",
            align: "right",
            sortValue: (a) => armBelief(a).mean,
            cellClass: "font-mono text-xs",
            render: (a) => {
              const { mean } = armBelief(a);
              const lo = a.ci95?.ciLow ?? 0;
              const hi = a.ci95?.ciHigh ?? 1;
              return `${(mean * 100).toFixed(1)}% [${(lo * 100).toFixed(0)}-${(hi * 100).toFixed(0)}%]`;
            },
          },
        ];

        const { editing } = model;
        const editedArm = editing ? data.arms.find(({ id }) => id === editing.armId) : undefined;

        return h.div.class("space-y-5").children(
          editing && editedArm
            ? ArmAgentsModal(h, {
                arm: editedArm,
                agents: factories.find(({ id }) => id === editedArm.factory_id)?.agents ?? [],
                providers: loadedOr(h.queries.providers, []),
                slug: editing.slug,
                config: editing.config,
                saving: model.busy,
                onSlug: (slug) => BanditsMsg.ArmSlugChanged({ slug }),
                onConfig: (config) => BanditsMsg.ArmConfigChanged({ config }),
                onSave: BanditsMsg.SaveArm(),
                onClose: BanditsMsg.CloseAgents(),
              })
            : null,
          h.div.class("flex flex-wrap items-center justify-between gap-2").children(
            PageTitle(h, {
              title: "Bandits & GEPA",
              text: `Two-level Thompson Sampling. Human-vs-AI kappa: ${agreement}.`,
            }),
            h.div.class("flex flex-wrap items-center gap-2").children(
              Button(h, { variant: "outline", size: "xs", props: { disabled: model.busy || targetFactoryId === null } })
                .on("click", () => BanditsMsg.SampleArm({ factoryId: targetFactoryId ?? "" }))
                .children("Sample Thompson"),
              Button(h, { variant: "outline", size: "xs", props: { disabled: model.busy } })
                .on("click", () => BanditsMsg.ApplyDecay())
                .children("Apply 0.95x Decay"),
            ),
          ),

          DataTable(h, {
            rows: data.arms,
            rowKey: (a) => a.id,
            columns: armColumns,
            search: {
              placeholder: "Filter workflow & model arms by slug, factory, role...",
              words: (a) => [a.slug, a.factory_id, a.status, a.role],
            },
            toolbarRight: () => Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(`${data.arms.length} arms`),
            url: readTableUrlState(h.props, "mean"),
            onChange: (change) => BanditsMsg.TableChanged({ change }),
            emptyTitle: "No bandit arms match",
            maxHeightClass: "lg:max-h-[420px]",
          }),

          GepaPanel(h, {
            gepa: data.gepa,
            onlyFactory: h.props.factory,
            arms: data.arms,
            busy: model.busy,
            onPropose: (factoryId) => BanditsMsg.ProposeInstructions({ factoryId }),
            onDecide: (armId, slug, status) => BanditsMsg.DecideCandidate({ armId, slug, status }),
            onOpenRun: (runId) => BanditsMsg.OpenRun({ runId }),
          }),
        );
      },
    }),
});
