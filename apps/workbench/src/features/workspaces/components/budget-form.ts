/** Giving a workspace a budget, and changing the one that it has: three limits, each of which may be left empty. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Schema, Struct } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { FormDialog } from "@wb/components/ui/dialog";
import { Input } from "@wb/components/ui/input";
import { controlClass, LabelledField } from "@wb/components/ui/labelled-field";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { type BudgetDraft, BudgetDraftSchema, budgetDraftOf, isCapOfNothing, newBudgetDraft, readBudgetDraft } from "@wb/features/workspaces/budget-draft";
import { ChangeWorkspaceBudgetCommand } from "@wb/features/workspaces/queries";
import { Busy } from "@wb/lib/field-schemas";
import { answeredBy } from "@wb/lib/results";
import { cn } from "@wb/lib/utils";

const Message = UiSchema.TaggedEnum({
  Typed: { change: Schema.Struct(Struct.map(BudgetDraftSchema.fields, Schema.optionalKey)) },
  Submitted: {},
  Saved: { workspaceId: Schema.String },
  NotSaved: { why: Schema.String },
  Closed: {},
});
const typed = (change: Partial<BudgetDraft>) => Message.Typed({ change });
const ends = answeredBy((why) => Message.NotSaved({ why }));

export const BudgetFormEvents = UiSchema.TaggedEnum({ Closed: {} });

/** For an amount or a count: a keyboard with digits on a phone, and nothing that puts it right. */
const Limit = <Msg>(h: Html.H<Msg>, value: string, mode: "decimal" | "numeric", onType: (value: string) => Msg) =>
  Input(h, { class: cn(controlClass, "tabular-nums"), props: { value }, onUpdate: (event) => onType(event.value) }).attrs({ inputmode: mode, placeholder: "No limit", autocomplete: "off", spellcheck: "false" });

export const BudgetForm = Html.component({
  name: "BudgetForm",
  props: Schema.Struct({
    /** The budget to change, as it was when the form was opened. Null for a workspace that has none. */
    saved: Schema.NullOr(cp.workspaceBudgets.listWorkspaceBudgets.output.fields.budgets.value),
    /** The workspace that gets its first budget. Null when the form asks which. */
    workspaceId: Schema.NullOr(Schema.String),
    /** The workspaces that have a budget, which a new one cannot be for. */
    taken: Schema.Array(Schema.String),
    /** The id of what gets the focus when it is closed. */
    returnTo: Schema.String,
    /** The id of what gets it once the budget is saved: what opened the form may be gone by then. */
    savedTo: Schema.String,
  }),
  model: Schema.Struct({
    draft: BudgetDraftSchema,
    busy: Busy,
    /** Why it was not saved, until something is changed. */
    refusal: Schema.NullOr(Schema.String),
  }),
  message: Message,
  events: BudgetFormEvents,
}).make({
  init: ({ props: { saved, workspaceId } }) => ({ draft: saved === null ? newBudgetDraft(workspaceId ?? "") : budgetDraftOf(saved), busy: false, refusal: null }),
  update: {
    Typed: ($, { change }) => $.evolve({ draft: { ...$.model.draft, ...change }, refusal: null }),
    Submitted: ($) => {
      const { saved, taken } = $.props;
      const { change, workspaceId = saved?.workspaceId } = readBudgetDraft($.model.draft, saved, taken);
      // A second press while the first is on its way would send it twice.
      if ($.model.busy || change === undefined || workspaceId === undefined) return $;
      if (Object.keys(change).length === 0) return $.emit(BudgetFormEvents.Closed());
      return $.evolve({ busy: true, refusal: null }).run(ChangeWorkspaceBudgetCommand.make({ workspaceId, ...change }).pipe(ends(() => Message.Saved({ workspaceId }))));
    },
    Saved: ($, { workspaceId }) => $.send(ToastProvider, toast.success({ id: "budget-saved", title: `Saved the budget of "${workspaceId}"` })).emit(BudgetFormEvents.Closed()),
    NotSaved: ($, { why }) => $.evolve({ busy: false, refusal: why }),
    // It stays until there is an answer: nobody would hear that it was not saved.
    Closed: ($) => $.emit(BudgetFormEvents.Closed()),
  },
  view: (h, { draft, busy, refusal }) => {
    const { saved, workspaceId, taken, returnTo, savedTo } = h.props;
    const { wrong, lacks, change } = readBudgetDraft(draft, saved, taken);
    const name = saved?.workspaceId ?? workspaceId;
    const lets = (limit: string, nothing: string) => (isCapOfNothing(limit) ? ` ${nothing}` : "");

    return h.div.class("contents").children(
      FormDialog(
        h,
        {
          title: saved !== null ? `Budget of "${saved.workspaceId}"` : name === null ? "Set a budget" : `Set a budget for "${name}"`,
          text: "Each limit is its own: leave one empty for none of that kind. What you set holds from the next step of every run.",
          onClose: Message.Closed(),
          // It is busy from the moment it is sent until it is closed or refused, and only a refusal leaves it open.
          returnTo: busy ? savedTo : returnTo,
          onSubmit: Message.Submitted(),
          lacks: lacks ?? (Object.keys(wrong).length > 0 ? "Put right what is marked above" : undefined),
          refusal: refusal && `It was not saved. ${refusal}`,
          send: busy ? "Saving..." : saved === null ? "Set budget" : "Save",
          canSend: change !== undefined,
          busy,
        },
        h.div.class("space-y-5").children(
          name === null
            ? LabelledField(
                h,
                { label: "Workspace", hint: "As whoever starts its runs names it, with workspaceId. It needs no run yet.", wrong: wrong.workspaceId },
                Input(h, { class: cn(controlClass, "font-mono"), props: { value: draft.workspaceId }, onUpdate: ({ value }) => typed({ workspaceId: value }) }).attrs({ placeholder: "acme", autocapitalize: "off", autocomplete: "off", spellcheck: "false" }),
              )
            : null,
          LabelledField(
            h,
            {
              label: "Monthly cap, in dollars",
              hint: `The most that all its runs may cost in one calendar month of UTC. Once it is spent, nothing more is started for it.${lets(draft.monthly, "A cap of 0 lets nothing start, in any month, until it is raised.")}`,
              wrong: wrong.monthly,
            },
            Limit(h, draft.monthly, "decimal", (monthly) => typed({ monthly })),
          ),
          h.div.class("grid gap-5 sm:grid-cols-2").children(
            LabelledField(
              h,
              {
                label: "Cap for one run, in dollars",
                hint: `The most that one run may cost, together with the runs that it started.${lets(draft.perRun, "With 0, no step of a run begins.")}`,
                wrong: wrong.perRun,
              },
              Limit(h, draft.perRun, "decimal", (perRun) => typed({ perRun })),
            ),
            LabelledField(
              h,
              { label: "Runs at once", hint: "How many of its runs may be running at once. The others wait in their queues.", wrong: wrong.atOnce },
              Limit(h, draft.atOnce, "numeric", (atOnce) => typed({ atOnce })),
            ),
          ),
        ),
      ),
    );
  },
});
