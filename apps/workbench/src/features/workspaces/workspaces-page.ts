/** The workspaces: whose work each run is, what each may spend and run at once, and how far it has come this month. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { actionsId } from "@wb/components/shared/list-row";
import { PageHeader } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shared/query-view";
import { SettingsGroup } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { AlertDialog } from "@wb/components/ui/dialog";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { BudgetForm } from "@wb/features/workspaces/components/budget-form";
import { setBudgetId, WorkspaceRow, workspaceNameId } from "@wb/features/workspaces/components/workspace-row";
import { RemoveWorkspaceBudgetCommand, WorkspaceBudgetsQuery } from "@wb/features/workspaces/queries";
import { limitsInWords } from "@wb/features/workspaces/usage-words";
import { untilAnswered } from "@wb/lib/field-schemas";
import { Icon } from "@wb/lib/icon";
import { LayersIcon, PlusIcon } from "@wb/lib/icons";
import { refresh, WorkspacesQuery } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import type { WorkspaceBudget, WorkspaceRow as WorkspaceSummary } from "@wb/lib/types";

const BudgetSchema = cp.workspaceBudgets.listWorkspaceBudgets.output.fields.budgets.value;

/** What is open over the list. */
const Opened = UiSchema.TaggedEnum({
  /** To give a workspace a budget, or to change the one that it has. Without a workspace, the form asks which. */
  Form: { workspaceId: Schema.NullOr(Schema.String), saved: Schema.NullOr(BudgetSchema) },
  /** Whether to take its budget off, and why it was not when somebody said so. */
  Remove: { budget: BudgetSchema, refusal: Schema.NullOr(Schema.String) },
});

export const WorkspacesMessage = UiSchema.TaggedEnum({
  Opens: { opened: Opened },
  Closed: {},
  Removed: { budget: BudgetSchema },
  Refreshed: {},
  AskedForAll: {},
  Done: { workspaceId: Schema.String },
  Failed: { workspaceId: Schema.String, why: Schema.String },
});
const Message = WorkspacesMessage;
const endsFor = (workspaceId: string) => answeredBy((why) => Message.Failed({ workspaceId, why }));

/** As many as are shown before somebody asks for the rest: each row asks for what its workspace has spent, and again whenever a run goes on. */
const FEW = 30;

/** The id of the button that gives a workspace of any name a budget, to which the focus goes when there is no row to return to. */
const NEW_BUDGET = "new-budget";

/**
 * What gets the focus when the form of a budget closes: what opened it, when nothing was saved. Once a first budget is
 * saved, the button that opened it has made way for the menu of the row, so the name of the row gets the focus instead.
 */
export const focusAfter = (workspaceId: string | null, saved: WorkspaceBudget | null): { readonly returnTo: string; readonly savedTo: string } => {
  if (workspaceId === null) return { returnTo: NEW_BUDGET, savedTo: NEW_BUDGET };
  if (saved === null) return { returnTo: setBudgetId(workspaceId), savedTo: workspaceNameId(workspaceId) };
  return { returnTo: actionsId(workspaceId), savedTo: actionsId(workspaceId) };
};

/** What gets the focus once a budget is removed, whose menu went with it: the name of its row, or the button above when the row went too. */
export const focusOnceRemoved = (workspaceId: string, withRuns: ReadonlyArray<WorkspaceSummary>): string =>
  withRuns.some((summary) => summary.workspaceId === workspaceId) ? workspaceNameId(workspaceId) : NEW_BUDGET;

interface Listed {
  readonly workspaceId: string;
  readonly summary: WorkspaceSummary | null;
  readonly budget: WorkspaceBudget | null;
}

/** The workspaces that have runs, the one with the newest run first, then those that have only a budget so far. */
export const listed = (workspaces: ReadonlyArray<WorkspaceSummary>, budgets: ReadonlyArray<WorkspaceBudget>): ReadonlyArray<Listed> => [
  ...workspaces.map((summary) => ({ workspaceId: summary.workspaceId, summary, budget: budgets.find(({ workspaceId }) => workspaceId === summary.workspaceId) ?? null })),
  ...budgets.filter(({ workspaceId }) => !workspaces.some((summary) => summary.workspaceId === workspaceId)).map((budget) => ({ workspaceId: budget.workspaceId, summary: null, budget })),
];

const NoWorkspaces = <Msg>(h: Html.H<Msg>) =>
  h.div.class("space-y-1 px-4 py-10 text-center").children(
    Icon(h, LayersIcon, { class: "mx-auto mb-3 size-6 text-muted-foreground" }),
    h.h2.class("text-sm font-medium text-foreground").children("No workspaces yet"),
    h.p.class("mx-auto max-w-md text-sm text-muted-foreground").children(
      "A run belongs to a workspace when whoever starts it names one, with workspaceId: a tenant, a team or a project. One is listed here from its first run on, or as soon as you set a budget for it.",
    ),
  );

export const WorkspacesPage = Html.component({
  name: "WorkspacesPage",
  props: Schema.Struct({}),
  model: Schema.Struct({
    opened: Schema.NullOr(Opened),
    /** The workspaces that something is being done with. */
    busy: untilAnswered(Schema.Array(Schema.String), []),
    /** All of them are shown, not only the first. */
    all: Schema.Boolean,
  }),
  message: Message,
  queries: {
    workspaces: { query: WorkspacesQuery, args: () => ({}) },
    budgets: { query: WorkspaceBudgetsQuery, args: () => ({}) },
  },
}).make({
  init: () => ({ opened: null, busy: [], all: false }),
  head: () => [Head.title("Workspaces · Factorify")],
  update: ($, message) => {
    const done = (workspaceId: string) => ({ busy: $.model.busy.filter((id) => id !== workspaceId) });
    /** The question whether to take the budget of this one off, while that is open. */
    const questionOf = (workspaceId: string) => {
      const { opened } = $.model;
      return opened?._tag === "Remove" && opened.budget.workspaceId === workspaceId ? opened : undefined;
    };
    return Message.match(message, {
      Opens: ({ opened }) => $.evolve({ opened }),
      Closed: () => $.evolve({ opened: null }),
      Removed: ({ budget }) => {
        const { workspaceId } = budget;
        // A second press while the first is on its way would ask twice.
        if ($.model.busy.includes(workspaceId)) return $;
        return $.evolve({ busy: [...$.model.busy, workspaceId], opened: Opened.Remove({ budget, refusal: null }) }).run(
          RemoveWorkspaceBudgetCommand.make({ workspaceId }).pipe(endsFor(workspaceId)(() => Message.Done({ workspaceId }))),
        );
      },
      Refreshed: () => $.run(refresh("workspaces")),
      AskedForAll: () => $.evolve({ all: true }),
      Done: ({ workspaceId }) =>
        $.send(ToastProvider, toast.success({ id: "budget-removed", title: `"${workspaceId}" has no budget any more` })).evolve({ ...done(workspaceId), ...(questionOf(workspaceId) && { opened: null }) }),
      Failed: ({ workspaceId, why }) => {
        const question = questionOf(workspaceId);
        return question
          ? $.evolve({ ...done(workspaceId), opened: Opened.Remove({ budget: question.budget, refusal: `It was not removed. ${why}` }) })
          : $.send(ToastProvider, toast.error({ id: "budget-error", title: "That did not work", description: why })).evolve(done(workspaceId));
      },
    });
  },
  view: (h, { opened, busy, all }) =>
    h.div.class("space-y-4").children(
      PageHeader(h, {
        title: "Workspaces",
        text: "Whose work each run is: a tenant, a team or a project. A budget says what one may spend in a calendar month of UTC, what one run may cost, and how many may run at once.",
        onRefresh: Message.Refreshed(),
        actions: [
          Button(h, { size: "xs" })
            .attr("id", NEW_BUDGET)
            .on("click", () => Message.Opens({ opened: Opened.Form({ workspaceId: null, saved: null }) }))
            .children(Icon(h, PlusIcon, { class: "size-3.5" }), "Set a budget"),
        ],
      }),
      QueryView(h, h.queries.workspaces, {
        errorTitle: "The workspaces could not be loaded",
        onRetry: Message.Refreshed(),
        render: (workspaces) =>
          QueryView(h, h.queries.budgets, {
            errorTitle: "The budgets could not be loaded",
            onRetry: Message.Refreshed(),
            render: ({ budgets, totalCount }) => {
              const rows = listed(workspaces, budgets);
              return h.div.class("space-y-2").children(
                SettingsGroup(h).children(
                  rows.length === 0
                    ? NoWorkspaces(h)
                    : h.ul.class("divide-y divide-border/50").children(
                        rows.slice(0, all ? undefined : FEW).map(({ workspaceId, summary, budget }) =>
                          WorkspaceRow(h, {
                            key: workspaceId,
                            props: { workspaceId, summary, budget, busy: busy.includes(workspaceId) },
                            onEmit: {
                              AskedToSet: ({ saved }) => Message.Opens({ opened: Opened.Form({ workspaceId, saved }) }),
                              AskedToRemove: ({ budget: shown }) => Message.Opens({ opened: Opened.Remove({ budget: shown, refusal: null }) }),
                            },
                          }),
                        ),
                      ),
                ),
                !all && rows.length > FEW
                  ? Button(h, { variant: "outline", size: "xs" }).on("click", () => Message.AskedForAll()).children(`Show ${rows.length - FEW} more`)
                  : null,
                totalCount > budgets.length
                  ? h.p.class("text-xs text-muted-foreground").children(`There are ${totalCount} budgets, and the first ${budgets.length} are read. The others hold all the same.`)
                  : null,
              );
            },
          }),
      }),
      opened === null
        ? null
        : Opened.match(opened, {
            Form: ({ workspaceId, saved }) =>
              BudgetForm(h, {
                key: "budget form",
                props: {
                  saved,
                  workspaceId,
                  taken: (lastLoaded(h.queries.budgets)?.budgets ?? []).map((budget) => budget.workspaceId),
                  ...focusAfter(workspaceId, saved),
                },
                onEmit: () => Message.Closed(),
              }),
            Remove: ({ budget, refusal }) => {
              const removing = busy.includes(budget.workspaceId);
              return AlertDialog(h, {
                title: `Remove the budget of "${budget.workspaceId}"?`,
                text: `It is ${limitsInWords(budget)} now. Without a budget it has no limit: its queued runs are started, and nothing is refused for what it has spent. Its runs and what they cost stay.`,
                action: "Remove budget",
                busy: removing,
                refusal,
                returnTo: removing ? focusOnceRemoved(budget.workspaceId, lastLoaded(h.queries.workspaces) ?? []) : actionsId(budget.workspaceId),
                onConfirm: Message.Removed({ budget }),
                onCancel: Message.Closed(),
              });
            },
          }),
    ),
});
