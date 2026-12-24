/** Which factories wait for a person before their work counts as done, and which go on and leave their results to be judged. */
import { counted } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { FactoryApproval, notLetGoToast, wentOnToast } from "@wb/features/review/components/factory-approval";
import { ApprovalsQuery, LetGoOnCommand, NeverWaitCommand, RubricsQuery } from "@wb/features/review/queries";
import { PageHeading, PageTitle } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shared/query-view";
import { SettingsGroup, SettingsRow, SettingsSection } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { Busy } from "@wb/lib/field-schemas";
import { FOCUS, focusOn } from "@wb/lib/focus";
import { FactoriesQuery, refresh } from "@wb/lib/queries";
import { answeredBy, loadedOr } from "@wb/lib/results";
import type { ApprovalRow } from "@wb/lib/types";

const Message = UiSchema.TaggedEnum({
  NeverWait: { factoryIds: Schema.Array(Schema.String) },
  WaitsNoMore: {},
  NotChanged: { why: Schema.String },
  LetGo: { factoryIds: Schema.Array(Schema.String) },
  WentOn: { wentOn: Schema.Finite, waiting: Schema.Finite },
  NotLetGo: { why: Schema.String },
  NoneWaits: { factoryId: Schema.String },
  Retried: {},
});

/** How many runs of each factory wait for a person. One can wait at several reviews at once. */
const waitingRuns = (approvals: ReadonlyArray<ApprovalRow>) => {
  const runs = new Map(approvals.map(({ factory_id, run_id }) => [run_id, factory_id]));
  return (factoryId: string) => [...runs.values()].filter((id) => id === factoryId).length;
};

/** What each choice means, in the order of the buttons. */
const CHOICES = [
  ["Never", "Every run goes on to its end, whatever it scores. You approve or reject the results afterwards, on the Review page."],
  ["Below a score", "Work that scores enough, with nothing that must be fixed, goes on by itself. The rest waits for you."],
  ["Always", "Each run stops at its review until you have approved or rejected its work."],
] as const;

/** Where the focus goes once the button that was pressed is gone. */
const AllFactories = Html.ref("AllFactories", "div");
const Card = Html.ref("ApprovalCard", "div");

export const ApprovalsPage = Html.component({
  name: "ApprovalsPage",
  props: Schema.Struct({}),
  model: Schema.Struct({ busy: Busy }),
  message: Message,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    rubrics: { query: RubricsQuery, args: () => ({}) },
    approvals: { query: ApprovalsQuery, args: () => ({}) },
  },
}).make({
  init: () => ({ busy: false }),
  head: () => [Head.title("Approvals · Factorify")],
  update: {
    NeverWait: ($, { factoryIds }) =>
      $.evolve({ busy: true }).run(
        NeverWaitCommand.make({ factoryIds }).pipe(Command.afterRefetch("5 seconds"), answeredBy((why) => Message.NotChanged({ why }))(() => Message.WaitsNoMore())),
      ),
    WaitsNoMore: ($) => $.send(ToastProvider, toast.success({ id: "approvals", title: "No factory stops for you from now on" })).evolve({ busy: false }).run(focusOn(PageHeading), focusOn(AllFactories)),
    NotChanged: ($, { why }) => $.send(ToastProvider, toast.error({ id: "approvals", title: "Not every factory was changed", description: why })).evolve({ busy: false }),
    LetGo: ($, { factoryIds }) =>
      $.evolve({ busy: true }).run(
        LetGoOnCommand.make({ factoryIds }).pipe(Command.afterRefetch("5 seconds"), answeredBy((why) => Message.NotLetGo({ why }))((answer) => Message.WentOn(answer))),
      ),
    WentOn: ($, answer) => $.send(ToastProvider, wentOnToast(answer)).evolve({ busy: false }).run(focusOn(PageHeading), focusOn(AllFactories)),
    NotLetGo: ($, { why }) => $.send(ToastProvider, notLetGoToast(why)).evolve({ busy: false }),
    NoneWaits: ($, { factoryId }) => {
      const factories = loadedOr($.queries.factories, []);
      const waitingOf = waitingRuns(loadedOr($.queries.approvals, []));
      const at = factories.findIndex(({ id }) => id === factoryId);
      const next = [...factories.slice(at + 1), ...factories.slice(0, at)].find(({ id }) => waitingOf(id) > 0);
      return $.run(focusOn(next === undefined ? PageHeading : Card.at(next.id)));
    },
    Retried: ($) => $.run(refresh("factories")),
  },
  view: (h, model) => {
    const waitingOf = waitingRuns(loadedOr(h.queries.approvals, []));
    const rubrics = loadedOr(h.queries.rubrics, []);

    return h.div.class("mx-auto max-w-4xl space-y-6").children(
      PageTitle(h, { title: "Approvals", text: "Choose which factories stop for you, and which go on and leave their results for you to approve or reject." }),
      QueryView(h, h.queries.factories, {
        errorTitle: "The factories can't be read",
        onRetry: Message.Retried(),
        isEmpty: (factories) => factories.length === 0,
        emptyTitle: "There is no factory yet",
        emptyDescription: "Factories come from the verticals that the control plane loads.",
        render: (factories) => {
          const asking = factories.filter(({ approval }) => approval.mode !== "review_after").map(({ id }) => id);
          const held = factories.filter(({ approval, id }) => approval.mode === "review_after" && waitingOf(id) > 0).map(({ id }) => id);
          const heldRuns = held.reduce((sum, id) => sum + waitingOf(id), 0);

          return h.div.class("space-y-6").children(
            (asking.length > 0 || held.length > 0) &&
              SettingsGroup(h, { class: FOCUS }).ref(AllFactories).attrs({ role: "group", "aria-label": "All factories", tabindex: "-1" }).children(
                held.length > 0 &&
                  SettingsRow(h, {
                    title: `${counted(heldRuns, "run still waits", "runs still wait")} for you`,
                    text: "They came to their review before their factory stopped asking. Once they go on, their results join the finished ones on the Review page.",
                    control: Button(h, { size: "sm", props: { disabled: model.busy, focusableWhenDisabled: true }, onPress: Message.LetGo({ factoryIds: held }) }).children("Let them all go on"),
                  }),
                asking.length > 0 &&
                  SettingsRow(h, {
                    title: "Let every run go through",
                    text: "Every factory goes on without you, and you approve or reject the results when it suits you. What a workflow does after its review, such as publishing, then happens before you have looked.",
                    control: Button(h, { size: "sm", props: { disabled: model.busy, focusableWhenDisabled: true }, onPress: Message.NeverWait({ factoryIds: asking }) }).children("Never wait for me"),
                  }),
              ),
            SettingsSection(
              h,
              {
                title: "When runs wait for you",
                text: CHOICES.map(([name, meaning]) => h.span.key(name).class("block leading-relaxed").children(h.strong.class("font-medium text-foreground").children(name), `: ${meaning}`)),
              },
              factories.map((factory) =>
                h.div.key(factory.id).ref(Card.at(factory.id)).attrs({ tabindex: "-1", "data-factory": factory.id }).class(FOCUS).children(
                  FactoryApproval(h, {
                    key: factory.id,
                    props: {
                      factoryId: factory.id,
                      name: factory.name,
                      approval: factory.approval,
                      passMark: rubrics.find(({ id }) => id === factory.default_rubric_id)?.pass_threshold ?? null,
                      waiting: waitingOf(factory.id),
                    },
                    onEmit: { NoneWaits: () => Message.NoneWaits({ factoryId: factory.id }) },
                  }),
                ),
              ),
            ),
          );
        },
      }),
    );
  },
});
