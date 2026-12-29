/** A workspace in the list: what it has spent of its month, how many of its runs run, what waits for a person, and its budget. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { counted } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { actionsId } from "@wb/components/shared/list-row";
import { PageLink } from "@wb/components/shared/page-link";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { ActionsMenu, type MenuAction } from "@wb/components/ui/menu";
import { Meter } from "@wb/components/ui/meter";
import { Skeleton } from "@wb/components/ui/skeleton";
import { WorkspaceUsageQuery } from "@wb/features/workspaces/queries";
import { dollars, type Gauge, nextMonth, runningGauge, spendGauge, standingOf, type Tone } from "@wb/features/workspaces/usage-words";
import { FOCUS } from "@wb/lib/focus";
import { Icon } from "@wb/lib/icon";
import { ChevronRightIcon, PencilIcon, Trash2Icon, TriangleAlertIcon } from "@wb/lib/icons";
import { refresh } from "@wb/lib/queries";
import { lastLoaded, whyNotLoaded } from "@wb/lib/results";
import { navigatePush, WorkbenchRoute, type WorkbenchRouteValue } from "@wb/lib/routes";
import type { WorkspaceUsage } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

const ACTIONS = [
  { value: "edit", label: "Change the budget", icon: PencilIcon },
  { value: "remove", label: "Remove the budget", icon: Trash2Icon, destructive: true },
] as const satisfies ReadonlyArray<MenuAction>;

const Message = UiSchema.TaggedEnum({
  OpenedMenu: {},
  ClosedMenu: {},
  Picked: { action: Schema.Literals(["edit", "remove"]) },
  ToggledFactories: {},
  Went: { route: WorkbenchRoute },
  Retried: {},
});

const BudgetSchema = cp.workspaceBudgets.listWorkspaceBudgets.output.fields.budgets.value;

/**
 * What somebody asks of a row, with the budget that the row shows: the one that what it has spent tells, which is
 * newer than the list of budgets and there also when that list is cut short.
 */
export const WorkspaceRowEvents = UiSchema.TaggedEnum({
  /** To give it a budget, or to change the one that it has. */
  AskedToSet: { saved: Schema.NullOr(BudgetSchema) },
  AskedToRemove: { budget: BudgetSchema },
});

/** The id of the button that gives a workspace its first budget, to which the focus returns from the form. */
export const setBudgetId = (workspaceId: string): string => `set-budget-${workspaceId}`;

/** The id of the name of a workspace, which stays where that button does not: it gets the focus once a first budget is saved. */
export const workspaceNameId = (workspaceId: string): string => `workspace-${workspaceId}`;

/** The colours of a bar, of a label and of words, by how a figure stands against its limit. Each is said in words too. */
const BAR: Readonly<Record<Tone, string>> = { ok: "bg-emerald-400", near: "bg-amber-400", over: "bg-red-400" };
const LABEL: Readonly<Record<Exclude<Tone, "ok">, string>> = {
  near: "border-amber-500/30 bg-amber-500/15 text-amber-300",
  over: "border-rose-500/30 bg-rose-500/15 text-rose-300",
};
const WORDS: Readonly<Record<Exclude<Tone, "ok">, string>> = { near: "text-amber-300", over: "text-red-300" };

const detailClass = "text-xs text-muted-foreground";

/** One figure of a workspace: what it is, how much of it there is, a bar where it has a limit, and what else there is to say. */
const Figure = <Msg>(
  h: Html.H<Msg>,
  opts: { readonly name: string; readonly label: string; readonly gauge: Gauge | undefined; readonly text: string; readonly detail: View.Input<Msg> },
) =>
  h.div.class("min-w-0 space-y-1").children(
    h.div.class("flex items-baseline justify-between gap-3").children(
      h.span.class(detailClass).children(opts.name),
      opts.gauge === undefined ? null : h.span.class(cn("text-xs tabular-nums", opts.gauge.tone === "ok" ? "text-muted-foreground" : WORDS[opts.gauge.tone])).children(`${opts.gauge.percent}%`),
    ),
    h.p.class("text-sm tabular-nums wrap-anywhere text-foreground").children(opts.text),
    opts.gauge === undefined ? null : Meter(h, { label: opts.label, percent: opts.gauge.percent, text: opts.gauge.said, tone: BAR[opts.gauge.tone] }),
    h.p.class(detailClass).children(opts.detail),
  );

/** What each factory had of it, the one that cost the most first. */
const ByFactory = <Msg>(h: Html.H<Msg>, { byFactory }: WorkspaceUsage) =>
  h.ul.class("mt-3 space-y-1.5 border-t border-border/50 pt-3").children(
    byFactory.map(({ factoryId, spentUsd, runs, activeRuns }) =>
      h.li.key(factoryId).class("flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-xs").children(
        h.span.class("min-w-0 wrap-anywhere text-foreground").children(factoryId),
        h.span.class("text-muted-foreground tabular-nums").children(
          `${dollars(spentUsd)} for ${counted(runs, "run")}${activeRuns === 0 ? "" : `, ${activeRuns} under way`}`,
        ),
      ),
    ),
  );

export const WorkspaceRow = Html.component({
  name: "WorkspaceRow",
  props: Schema.Struct({
    workspaceId: Schema.String,
    /** Its runs, as the list of workspaces counts them. Null for one that has a budget and no run yet. */
    summary: Schema.NullOr(cp.runTelemetry.listWorkspaces.output.fields.workspaces.value),
    /** Its budget as the list of budgets has it, until what it has spent is read, which tells it too. */
    budget: Schema.NullOr(BudgetSchema),
    /** Something is being done with it. */
    busy: Schema.Boolean,
  }),
  model: Schema.Struct({ menuOpen: Schema.Boolean, factoriesOpen: Schema.Boolean }),
  message: Message,
  events: WorkspaceRowEvents,
  queries: { usage: { query: WorkspaceUsageQuery, args: ({ props: { workspaceId } }) => ({ workspaceId }) } },
}).make({
  init: () => ({ menuOpen: false, factoriesOpen: false }),
  update: {
    OpenedMenu: ($) => $.evolve({ menuOpen: true }),
    ClosedMenu: ($) => $.evolve({ menuOpen: false }),
    Picked: ($, { action }) => {
      const usage = lastLoaded($.queries.usage);
      const budget = usage === null ? $.props.budget : usage.budget;
      const closed = $.evolve({ menuOpen: false });
      if (action === "edit") return closed.emit(WorkspaceRowEvents.AskedToSet({ saved: budget }));
      return budget === null ? closed : closed.emit(WorkspaceRowEvents.AskedToRemove({ budget }));
    },
    ToggledFactories: ($) => $.evolve({ factoriesOpen: !$.model.factoriesOpen }),
    Went: ($, { route }) => $.run(navigatePush(route)),
    Retried: ($) => $.run(refresh("workspaces")),
  },
  view: (h, { menuOpen, factoriesOpen }) => {
    const { workspaceId, summary, budget: listed, busy } = h.props;
    const usage = lastLoaded(h.queries.usage);
    const why = whyNotLoaded(h.queries.usage);
    const budget = usage === null ? listed : usage.budget;
    const standing = usage === null ? undefined : standingOf(usage);
    const leads = (route: WorkbenchRouteValue) => PageLink(h, route, (to) => Message.Went({ route: to })).class("text-foreground/90");
    const waiting = summary?.waitingForPerson ?? 0;
    const running = usage === null ? undefined : runningGauge(usage);

    return h.li.class("@container/row px-3 py-3.5 sm:px-4").children(
      h.div
        .class("grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-3 @min-[54rem]/row:grid-cols-[minmax(0,1fr)_15rem_11rem_6.5rem] @min-[54rem]/row:items-start @min-[54rem]/row:gap-x-6")
        .children(
          h.div.class("min-w-0 space-y-1.5").children(
            h.div.class("flex flex-wrap items-center gap-x-2 gap-y-1").children(
              h.h3.attrs({ id: workspaceNameId(workspaceId), tabindex: "-1" }).class(cn("rounded-sm text-sm font-medium wrap-anywhere text-foreground", FOCUS)).children(workspaceId),
              standing === undefined ? null : Badge(h, { variant: "outline", class: cn("text-[11px]", LABEL[standing.tone]) }).children(standing.badge),
              budget === null
                ? Badge(h, { variant: "outline", class: "text-[11px] text-muted-foreground" }).children("No budget")
                : budget.perRunUsdCap === null
                  ? null
                  : Badge(h, { variant: "outline", class: "text-[11px] text-foreground/80" }).attr("title", "The most that one run may cost").children(`Up to ${dollars(budget.perRunUsdCap)} a run`),
            ),
            h.p.class(cn(detailClass, "flex flex-wrap items-center gap-x-3 gap-y-0.5")).children(
              summary === null
                ? h.span.children("No runs yet")
                : [
                    waiting === 0
                      ? h.span.key("waiting").children("None waits for a review")
                      : h.span.key("waiting").class("flex items-baseline gap-1.5").children(
                          h.span.class("size-1.5 shrink-0 -translate-y-px rounded-full bg-amber-400"),
                          leads(WorkbenchRoute.Annotate({ search: { workspace: workspaceId } })).children(`${waiting} ${waiting === 1 ? "waits" : "wait"} for a review`),
                        ),
                    leads(WorkbenchRoute.Workflows({ search: { workspace: workspaceId } })).key("runs").children(counted(summary.runs, "run")),
                  ],
              leads(WorkbenchRoute.OutboundWebhooks({ search: { workspace: workspaceId } })).key("webhooks").children("Webhooks"),
            ),
          ),
          // As wide for a menu as for a button, so that the figures of every row stand under each other.
          h.div.class("col-start-2 row-start-1 justify-self-end @min-[54rem]/row:col-start-4").children(
            budget === null
              ? Button(h, { variant: "outline", size: "xs", props: { disabled: busy } })
                  // The page has a button of the same words for a workspace of any name, so this one says whose it is.
                  .attrs({ id: setBudgetId(workspaceId), "aria-label": `Set a budget for ${workspaceId}` })
                  .on("click", () => Message.Picked({ action: "edit" }))
                  .children("Set a budget")
              : ActionsMenu(h, {
                  id: actionsId(workspaceId),
                  label: `Actions for ${workspaceId}`,
                  open: menuOpen,
                  actions: ACTIONS.map((action) => ({ ...action, disabled: busy })),
                  onOpen: Message.OpenedMenu(),
                  onClose: Message.ClosedMenu(),
                  onPick: (action) => Message.Picked({ action }),
                }),
          ),
          usage === null
            ? h.div.class("col-span-2 @min-[54rem]/row:row-start-1 @min-[54rem]/row:col-start-2").children(
                why === null
                  ? h.div.attr("aria-busy", "true").class("space-y-1.5").children(Skeleton(h, { class: "h-3.5 w-24" }), Skeleton(h, { class: "h-5 w-40 max-w-full" }), Skeleton(h, { class: "h-1.5 w-full" }))
                  : h.p.attr("role", "alert").class("flex flex-wrap items-center gap-x-2 text-xs text-red-300").children(
                      h.span.class("min-w-0 wrap-anywhere").children(`What it has spent could not be read. ${why}`),
                      Button(h, { variant: "link", class: "h-auto p-0 text-xs text-foreground underline" }).on("click", () => Message.Retried()).children("Try again"),
                    ),
              )
            : [
                h.div.key("spent").class("col-span-2 @min-[40rem]/row:col-span-1 @min-[54rem]/row:row-start-1 @min-[54rem]/row:col-start-2").children(
                  Figure(h, {
                    name: "Spent this month",
                    label: `Monthly budget of ${workspaceId}`,
                    gauge: spendGauge(usage),
                    text: spendGauge(usage)?.text ?? dollars(usage.spentUsd),
                    detail: budget?.monthlyUsdCap === null || budget === null ? "No monthly cap" : `A new month begins on ${nextMonth(usage)} (UTC)`,
                  }),
                ),
                h.div.key("running").class("col-span-2 @min-[40rem]/row:col-span-1 @min-[40rem]/row:col-start-2 @min-[54rem]/row:row-start-1 @min-[54rem]/row:col-start-3").children(
                  Figure(h, {
                    name: "Runs at once",
                    label: `Runs at once of ${workspaceId}`,
                    gauge: running,
                    text: running?.text ?? `${usage.runningRuns} running`,
                    detail: [
                      usage.activeRuns === 0 ? "None under way" : `${usage.activeRuns} under way`,
                      usage.byFactory.length === 0
                        ? null
                        : h.span.class("ml-2").children(
                            Button(h, { variant: "link", class: "h-auto gap-0.5 border-0 p-0 text-xs font-normal text-muted-foreground hover:text-foreground" })
                              .attr("aria-expanded", factoriesOpen ? "true" : "false")
                              .on("click", () => Message.ToggledFactories())
                              .children("By factory", Icon(h, ChevronRightIcon, { class: cn("size-3.5 transition-transform motion-reduce:transition-none", factoriesOpen && "rotate-90") })),
                          ),
                    ],
                  }),
                ),
              ],
        ),
      standing === undefined
        ? null
        : h.div.class(cn("mt-2.5 flex items-start gap-2 text-xs leading-relaxed", WORDS[standing.tone])).children(
            Icon(h, TriangleAlertIcon, { class: "mt-0.5 size-3.5 shrink-0" }),
            h.p.class("min-w-0 wrap-anywhere").children(standing.text),
          ),
      usage !== null && factoriesOpen && usage.byFactory.length > 0 ? ByFactory(h, usage) : null,
    );
  },
});
