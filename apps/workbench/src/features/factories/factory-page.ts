/** One factory: whether its runs start, who looks after it and what was told of it. */
import { workflowKey } from "@factorify/sdk/protocol";
import { Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { besideIt, focusBeside, NotificationRows } from "@wb/components/shared/notification-rows";
import { PageLink } from "@wb/components/shared/page-link";
import { PageHeading } from "@wb/components/shared/page-title";
import { LoadProblem, QueryView } from "@wb/components/shared/query-view";
import { Section } from "@wb/components/shared/section";
import { Button } from "@wb/components/ui/button";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { StopNotice } from "@wb/features/factories/components/stop-notice";
import { SupervisorHistory, SupervisorPanel } from "@wb/features/factories/components/supervisor-panel";
import { EndSupervisorCommand, LookNowCommand, StartFactoryCommand, StopFactoryCommand, SupervisorQuery, TurnSupervisorCommand } from "@wb/features/factories/queries";
import { DismissCommand, NotificationsQuery } from "@wb/features/notifications/queries";
import { clock } from "@wb/lib/clock";
import { Busy } from "@wb/lib/field-schemas";
import { FactoriesQuery, refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded, lastRead, whyNotLoaded } from "@wb/lib/results";
import { navigatePush, WorkbenchRoute } from "@wb/lib/routes";
import type { FactoryRow } from "@wb/lib/types";

const Message = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
  AskedAgain: {},
  WentTo: { route: WorkbenchRoute },
  Typed: { text: Schema.String },
  AsksToLook: {},
  Asked: {},
  EndsSupervisor: {},
  TurnsSupervisor: { on: Schema.Boolean },
  StopsFactory: {},
  StartsFactory: {},
  Dismisses: { alertId: Schema.String },
  Dismissed: { beside: Schema.NullOr(Schema.String) },
  Did: { what: Schema.String },
  Failed: { why: Schema.String },
});

const ends = answeredBy((why) => Message.Failed({ why }));
const did = (what: string) => ends(() => Message.Did({ what }));

/** How many notifications are in view. */
const IN_VIEW = 5;

const workflowOf = ({ workflow_name: name, workflow_version: version }: FactoryRow): string | null => (name && version ? workflowKey({ name, version }) : null);

export const FactoryPage = Html.component({
  name: "FactoryPage",
  props: Schema.Struct({ factoryId: Schema.String }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number), text: Schema.String, busy: Busy }),
  message: Message,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    supervision: { query: SupervisorQuery, args: ({ props }) => ({ factoryId: props.factoryId }) },
    notifications: { query: NotificationsQuery, args: ({ props }) => ({ factoryId: props.factoryId }) },
  },
}).make({
  init: () => ({ now: null, text: "", busy: false }),
  head: ({ props, queries }) => [Head.title(`${lastLoaded(queries.factories)?.find(({ id }) => id === props.factoryId)?.name ?? props.factoryId} · Factorify`)],
  subscriptions: () => [clock("workbench/FactoryClock", "30 seconds", (now) => Message.Ticked({ now }))],
  update: ($, message) => {
    const { factoryId } = $.props;
    return Message.match(message, {
      Ticked: ({ now }) => $.evolve({ now }),
      AskedAgain: () => $.run(refresh("all")),
      WentTo: ({ route }) => $.run(navigatePush(route)),
      Typed: ({ text }) => $.evolve({ text }),
      AsksToLook: () => {
        const text = $.model.text.trim();
        return $.evolve({ busy: true }).run(LookNowCommand.make({ factoryId, ...(text === "" ? {} : { message: text }) }).pipe(ends(() => Message.Asked())));
      },
      Asked: () => $.send(ToastProvider, toast.success({ id: "factory", title: "It was asked to look" })).evolve({ busy: false, text: "" }),
      EndsSupervisor: () => $.evolve({ busy: true }).run(EndSupervisorCommand.make({ factoryId }).pipe(did("The supervisor ends"))),
      TurnsSupervisor: ({ on }) => $.evolve({ busy: true }).run(TurnSupervisorCommand.make({ factoryId, on }).pipe(did(on ? "The supervisor is on" : "The supervisor stays away"))),
      StopsFactory: () => $.evolve({ busy: true }).run(StopFactoryCommand.make({ factoryId }).pipe(did("The factory is stopped"))),
      StartsFactory: () => $.evolve({ busy: true }).run(StartFactoryCommand.make({ factoryId }).pipe(did("The factory runs again"))),
      Dismisses: ({ alertId }) => {
        const beside = besideIt(lastLoaded($.queries.notifications) ?? [], alertId);
        return $.evolve({ busy: true }).run(DismissCommand.make({ alertId }).pipe(Command.afterRefetch("5 seconds"), ends(() => Message.Dismissed({ beside }))));
      },
      Dismissed: ({ beside }) =>
        $.send(ToastProvider, toast.success({ id: "factory", title: "Dismissed" })).evolve({ busy: false }).run(focusBeside(lastLoaded($.queries.notifications) ?? [], beside)),
      Did: ({ what }) => $.send(ToastProvider, toast.success({ id: "factory", title: what })).evolve({ busy: false }),
      Failed: ({ why }) => $.send(ToastProvider, toast.error({ id: "factory", title: "That did not work", description: why })).evolve({ busy: false }),
    });
  },
  view: (h, { busy, now, text }) => {
    const { factoryId } = h.props;
    const onGo = (route: typeof WorkbenchRoute.Type) => Message.WentTo({ route });
    const supervision = lastLoaded(h.queries.supervision);
    const notifications = lastLoaded(h.queries.notifications) ?? [];
    const why = whyNotLoaded(h.queries.factories) ?? whyNotLoaded(h.queries.supervision) ?? whyNotLoaded(h.queries.notifications);

    return QueryView(h, lastRead(h.queries.factories), {
      errorTitle: "The factory can't be read",
      onRetry: Message.AskedAgain(),
      isEmpty: (factories) => !factories.some(({ id }) => id === factoryId),
      emptyTitle: `There is no factory "${factoryId}"`,
      emptyDescription: "Factories come from the verticals that the control plane loads.",
      render: (factories) => {
        const [factory] = factories.filter(({ id }) => id === factoryId);
        const stop = factory?.stopped ?? null;
        return h.div.class("mx-auto max-w-4xl space-y-6").children(
          h.header.class("flex flex-wrap items-start justify-between gap-x-4 gap-y-3").children(
            h.div.class("min-w-0 space-y-1").children(
              h.h1.ref(PageHeading).attr("tabindex", "-1").class("text-xl font-semibold tracking-tight break-words outline-none").children(factory?.name),
              h.p.class("font-mono text-xs break-all text-muted-foreground").children((factory && workflowOf(factory)) ?? "No workflow, so it can take no runs"),
              h.div.class("flex flex-wrap gap-x-4 gap-y-1 text-xs").children(
                PageLink(h, WorkbenchRoute.Workflows({ search: { factory: factoryId } }), onGo).children("Its runs"),
                PageLink(h, WorkbenchRoute.Annotate({ search: { factory: factoryId } }), onGo).children("Its reviews"),
                PageLink(h, WorkbenchRoute.Bandits({ search: { factory: factoryId } }), onGo).children("Its arms"),
              ),
            ),
            stop === null
              ? Button(h, { variant: "outline", size: "sm", props: { disabled: busy } }).on("click", Message.StopsFactory()).children("Stop the factory")
              : Button(h, { size: "sm", props: { disabled: busy } }).on("click", Message.StartsFactory()).children("Start the factory"),
          ),
          stop === null ? null : StopNotice(h, { stop, now, onGo }),
          why === null ? null : LoadProblem(h, { title: "Not all of this could be read", why, onRetry: Message.AskedAgain() }),
          supervision === null
            ? null
            : [
                SupervisorPanel(h, {
                  supervision,
                  now,
                  busy,
                  message: text,
                  onType: (typed) => Message.Typed({ text: typed }),
                  onLook: Message.AsksToLook(),
                  onEnd: Message.EndsSupervisor(),
                  onTurn: (on) => Message.TurnsSupervisor({ on }),
                  onGo,
                }).key("supervisor"),
                SupervisorHistory(h, { supervision, now, onGo })?.key("history"),
              ],
          notifications.length === 0
            ? null
            : Section(h, { title: "Notifications" }, NotificationRows(h, { notifications, on: factoryId, inView: IN_VIEW, now, busy, onGo, onDismiss: (alertId) => Message.Dismisses({ alertId }) })),
        );
      },
    });
  },
});
