/** Picking another run of the factory by hand, to compare this one with. */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { isTerminalRunStatus } from "@factorify/application/control-plane/schemas";
import { QueryView } from "@wb/components/shared/query-view";
import { FormActions, SelectField } from "@wb/components/ui/form-field";
import { FormModal } from "@wb/components/ui/form-modal";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { RUN_WAITING_FOR_HUMAN } from "@wb/lib/run-status";
import type { RunRow } from "@wb/lib/types";
import { fmtDateTime } from "@wb/lib/format";
import { OpenComparisonCommand } from "@wb/features/review/queries";
import { RunsListQuery } from "@wb/features/runs/queries";
import { refresh } from "@wb/lib/queries";
import { answeredBy, loadedOr } from "@wb/lib/results";
import { openComparisonPage } from "@wb/lib/routes";

const Message = UiSchema.TaggedEnum({
  Picked: { value: Schema.String },
  Confirmed: {},
  Closed: {},
  Opened: { comparisonId: Schema.String },
  NotOpened: { why: Schema.String },
  Retried: {},
});
const ends = answeredBy((why) => Message.NotOpened({ why }));

export const CompareWithEvents = UiSchema.TaggedEnum({ Closed: {} });

/** The runs whose work is there to see, those of the same title first. */
const comparable = (runs: ReadonlyArray<RunRow>, runId: string, title: string) => {
  const others = runs.filter(({ id, status }) => id !== runId && (status === RUN_WAITING_FOR_HUMAN || isTerminalRunStatus(status)));
  return [...others.filter((run) => run.title === title), ...others.filter((run) => run.title !== title)];
};

export const CompareWith = Html.component({
  name: "CompareWith",
  props: Schema.Struct({ runId: Schema.String, factoryId: Schema.String, title: Schema.String }),
  model: Schema.Struct({ picked: Schema.String, opening: Schema.Boolean }),
  message: Message,
  events: CompareWithEvents,
  queries: { runs: { query: RunsListQuery, args: ({ props }) => ({ factoryId: props.factoryId, limit: 100 }) } },
}).make({
  init: () => ({ picked: "", opening: false }),
  update: {
    Picked: ($, { value }) => $.evolve({ picked: value }),
    Confirmed: ($) => $.evolve({ opening: true }).run(OpenComparisonCommand.make({ runId: $.props.runId, withRunId: $.model.picked }).pipe(ends(({ comparisonId }) => Message.Opened({ comparisonId })))),
    Opened: ($, { comparisonId }) => $.run(openComparisonPage(comparisonId)),
    NotOpened: ($, { why }) => $.send(ToastProvider, toast.error({ id: "review-err", title: "These can't be compared", description: why })).evolve({ opening: false }),
    Closed: ($) => $.emit(CompareWithEvents.Closed()),
    Retried: ($) => $.run(refresh("annotate")),
  },
  view: (h, model) => {
    const { runId, title } = h.props;
    const { runs, hasMore } = loadedOr(h.queries.runs, { runs: [], hasMore: false });
    const others = comparable(runs, runId, title);
    return h.div.children(
      FormModal(h, {
        open: true,
        title: "Compare with another run",
        subtitle: title,
        maxWidthClass: "max-w-lg",
        onClose: Message.Closed(),
        body: h.div.class("space-y-2").children(
          QueryView(h, h.queries.runs, {
            onRetry: Message.Retried(),
            isEmpty: () => others.length === 0,
            emptyTitle: "There is no other run to compare it with",
            emptyDescription: "A run can be compared once it waits for its review or has ended.",
            render: () =>
              h.div.class("space-y-2").children(
                SelectField(h, {
                  label: "The other run",
                  value: model.picked,
                  options: [{ value: "", label: "Pick one" }, ...others.map((run) => ({ value: run.id, label: `${run.title}, ${fmtDateTime(run.created_at)}` }))],
                  onChange: ({ value }) => Message.Picked({ value }),
                }),
                h.p.class("text-xs text-muted-foreground").children("The two are shown as A and B, drawn by lot. You are told which is which once you have answered."),
              ),
          }),
          hasMore && h.p.class("text-xs text-muted-foreground").children(`Only the newest ${runs.length} runs of this factory are looked through.`),
        ),
        footer: FormActions(h, { onCancel: Message.Closed(), onSubmit: Message.Confirmed(), submit: "Compare", disabled: model.picked === "" || model.opening }),
      }),
    );
  },
});
