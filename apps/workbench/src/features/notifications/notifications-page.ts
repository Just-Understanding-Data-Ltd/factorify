/** All that people were told of: what waits for them, and what was done without them. */
import { waitsForYou } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { besideIt, focusBeside, NotificationRows } from "@wb/components/shared/notification-rows";
import { PageTitle } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shared/query-view";
import { Section } from "@wb/components/shared/section";
import { Button } from "@wb/components/ui/button";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { DismissAllCommand, DismissCommand, NotificationsQuery } from "@wb/features/notifications/queries";
import { clock } from "@wb/lib/clock";
import { Busy } from "@wb/lib/field-schemas";
import { refresh } from "@wb/lib/queries";
import { answeredBy, loadedOr } from "@wb/lib/results";
import { navigatePush, WorkbenchRoute } from "@wb/lib/routes";

const Message = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
  AskedAgain: {},
  WentTo: { route: WorkbenchRoute },
  Dismisses: { alertId: Schema.String },
  DismissesAll: {},
  /** `beside` stood next to what was dismissed. */
  Dismissed: { beside: Schema.NullOr(Schema.String) },
  Failed: { why: Schema.String },
});

const ends = (beside: string | null) => answeredBy((why) => Message.Failed({ why }))(() => Message.Dismissed({ beside }));

/** How many of those that nobody has to act on are in view. */
const IN_VIEW = 20;

export const NotificationsPage = Html.component({
  name: "NotificationsPage",
  props: Schema.Struct({}),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number), busy: Busy }),
  message: Message,
  queries: { notifications: { query: NotificationsQuery, args: () => ({}) } },
}).make({
  init: () => ({ now: null, busy: false }),
  head: () => [Head.title("Notifications · Factorify")],
  subscriptions: () => [clock("workbench/NotificationsClock", "30 seconds", (now) => Message.Ticked({ now }))],
  update: ($, message) =>
    Message.match(message, {
      Ticked: ({ now }) => $.evolve({ now }),
      AskedAgain: () => $.run(refresh("notifications")),
      WentTo: ({ route }) => $.run(navigatePush(route)),
      Dismisses: ({ alertId }) => $.evolve({ busy: true }).run(DismissCommand.make({ alertId }).pipe(Command.afterRefetch("5 seconds"), ends(besideIt(loadedOr($.queries.notifications, []), alertId)))),
      DismissesAll: () => $.evolve({ busy: true }).run(DismissAllCommand.make({}).pipe(Command.afterRefetch("5 seconds"), ends(null))),
      Dismissed: ({ beside }) => $.evolve({ busy: false }).run(focusBeside(loadedOr($.queries.notifications, []), beside)),
      Failed: ({ why }) => $.send(ToastProvider, toast.error({ id: "notifications", title: "That did not work", description: why })).evolve({ busy: false }),
    }),
  view: (h, { busy, now }) =>
    h.div.class("mx-auto max-w-4xl space-y-6").children(
      PageTitle(h, { title: "Notifications", text: "What waits for you, and what your factories and their supervisors did without you." }),
      QueryView(h, h.queries.notifications, {
        errorTitle: "The notifications can't be read",
        onRetry: Message.AskedAgain(),
        isEmpty: (notifications) => notifications.length === 0,
        emptyTitle: "Nothing has happened yet",
        emptyDescription: "You are told here when a queue keeps failing, when money runs out, and what the supervisor of a factory finds and does.",
        render: (notifications) => {
          const open = notifications.filter(waitsForYou);
          const others = notifications.filter((notification) => !waitsForYou(notification));
          const rows = { busy, now, onGo: (route: typeof WorkbenchRoute.Type) => Message.WentTo({ route }), onDismiss: (alertId: string) => Message.Dismisses({ alertId }) };
          return h.div.class("space-y-6").children(
            Section(
              h,
              {
                title: "Needs you",
                action: open.length > 1 && Button(h, { variant: "outline", size: "xs", props: { disabled: busy, focusableWhenDisabled: true }, onPress: Message.DismissesAll() }).children("Dismiss all"),
              },
              open.length === 0 ? h.p.class("px-4 py-6 text-center text-xs text-muted-foreground").children("Nothing waits for you.") : NotificationRows(h, { ...rows, notifications: open, inView: open.length }),
            ),
            others.length === 0 ? null : Section(h, { title: "For you to know" }, NotificationRows(h, { ...rows, notifications: others, inView: IN_VIEW })),
          );
        },
      }),
    ),
});
