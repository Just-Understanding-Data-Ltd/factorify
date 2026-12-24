/** The webhooks: addresses that other apps call to start runs. */
import { counted } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { QueryView } from "@wb/components/shared/query-view";
import { SettingsSection } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { AlertDialog } from "@wb/components/ui/dialog";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { actionsId } from "@wb/features/schedules/components/list-row";
import { WebhookAccess } from "@wb/features/schedules/components/webhook-access";
import { WebhookCalls } from "@wb/features/schedules/components/webhook-calls";
import { WebhookForm } from "@wb/features/schedules/components/webhook-form";
import { WebhookRow } from "@wb/features/schedules/components/webhook-row";
import { WebhookTest } from "@wb/features/schedules/components/webhook-test";
import { DeleteWebhookCommand, UpdateWebhookCommand, WebhooksListQuery } from "@wb/features/schedules/queries";
import { untilAnswered } from "@wb/lib/field-schemas";
import { Icon } from "@wb/lib/icon";
import { PlusIcon, WebhookIcon } from "@wb/lib/icons";
import { FactoriesQuery, refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import type { WebhookTriggerView } from "@wb/lib/types";
import { toggled } from "@wb/lib/utils";

const WebhookSchema = cp.webhooks.listWebhooks.output.fields.triggers.value;

/** What is open over the list. */
const Opened = UiSchema.TaggedEnum({
  /** To make one, or to change this one. */
  Form: { saved: Schema.NullOr(WebhookSchema) },
  Test: { webhook: WebhookSchema },
  /** How to call it, with the secret of one that was just made. */
  Access: { webhook: WebhookSchema, secret: Schema.NullOr(Schema.String) },
  /** Whether to delete it, and why it was not when somebody said so. */
  Delete: { webhook: WebhookSchema, refusal: Schema.NullOr(Schema.String) },
});

const Message = UiSchema.TaggedEnum({
  Opens: { opened: Opened },
  Closed: {},
  OpenedMenu: { triggerId: Schema.String },
  ClosedMenu: {},
  ToggledCalls: { triggerId: Schema.String },
  Switched: { triggerId: Schema.String, on: Schema.Boolean },
  Deleted: { webhook: WebhookSchema },
  Refreshed: {},
  Done: { triggerId: Schema.String, deleted: Schema.NullOr(Schema.String) },
  Failed: { triggerId: Schema.String, why: Schema.String },
});
const endsFor = (triggerId: string) => answeredBy((why) => Message.Failed({ triggerId, why }));

/** The id of the button that makes a new one, to which the focus goes when there is no row to return to. */
const NEW_WEBHOOK = "new-webhook";

const whatStays = ({ matchedDeliveries: started }: WebhookTriggerView): string =>
  `Calls to its address are refused from then on. ${started === 0 ? "It has not started a run yet." : started === 1 ? "The run that it has started stays." : `The ${counted(started, "run")} that it has started stay.`}`;

const NoWebhooks = <Msg>(h: Html.H<Msg>) =>
  h.div.class("space-y-1 px-4 py-10 text-center").children(
    Icon(h, WebhookIcon, { class: "mx-auto mb-3 size-6 text-muted-foreground" }),
    h.h3.class("text-sm font-medium text-foreground").children("No webhooks yet"),
    h.p.class("mx-auto max-w-md text-sm text-muted-foreground").children("Make one when another app should start runs: when a post is published, a form is sent or an issue is opened."),
  );

export const WebhooksSection = Html.component({
  name: "WebhooksSection",
  props: Schema.Struct({
    now: Schema.Number,
    /** Where Factorify is reached, from this page. */
    origin: Schema.String,
  }),
  model: Schema.Struct({
    opened: Schema.NullOr(Opened),
    /** The webhook whose menu is open. */
    menu: Schema.NullOr(Schema.String),
    /** Those whose last calls are shown. */
    calls: Schema.Array(Schema.String),
    /** Those that something is being done with. */
    busy: untilAnswered(Schema.Array(Schema.String), []),
  }),
  message: Message,
  queries: {
    webhooks: { query: WebhooksListQuery, args: () => ({}) },
    factories: { query: FactoriesQuery, args: () => ({}) },
  },
}).make({
  init: () => ({ opened: null, menu: null, calls: [], busy: [] }),
  update: ($, message) => {
    const doing = (triggerId: string) => $.evolve({ menu: null, busy: [...$.model.busy, triggerId] });
    const done = (triggerId: string) => ({ busy: $.model.busy.filter((id) => id !== triggerId) });
    /** The question whether to delete this one, while that is open. Nothing else can be done with it then. */
    const questionOf = (triggerId: string) => {
      const { opened } = $.model;
      return opened?._tag === "Delete" && opened.webhook.id === triggerId ? opened : undefined;
    };
    return Message.match(message, {
      Opens: ({ opened }) => $.evolve({ menu: null, opened }),
      Closed: () => $.evolve({ opened: null }),
      OpenedMenu: ({ triggerId }) => $.evolve({ menu: triggerId }),
      ClosedMenu: () => $.evolve({ menu: null }),
      ToggledCalls: ({ triggerId }) => $.evolve({ calls: toggled($.model.calls, triggerId) }),
      Switched: ({ triggerId, on }) =>
        doing(triggerId).run(UpdateWebhookCommand.make({ triggerId, enabled: on }).pipe(endsFor(triggerId)(() => Message.Done({ triggerId, deleted: null })))),
      Deleted: ({ webhook }) => {
        const { id, name } = webhook;
        return doing(id).evolve({ opened: Opened.Delete({ webhook, refusal: null }) }).run(DeleteWebhookCommand.make({ triggerId: id }).pipe(endsFor(id)(() => Message.Done({ triggerId: id, deleted: name }))));
      },
      Refreshed: () => $.run(refresh("all")),
      Done: ({ triggerId, deleted }) =>
        deleted === null
          ? $.evolve(done(triggerId))
          : $.send(ToastProvider, toast.success({ id: "webhook-done", title: `Deleted "${deleted}"` })).evolve({ ...done(triggerId), ...(questionOf(triggerId) && { opened: null }) }),
      Failed: ({ triggerId, why }) => {
        const question = questionOf(triggerId);
        return question
          ? $.evolve({ ...done(triggerId), opened: Opened.Delete({ webhook: question.webhook, refusal: `It was not deleted. ${why}` }) })
          : $.send(ToastProvider, toast.error({ id: "webhook-error", title: "That did not work", description: why })).evolve(done(triggerId));
      },
    });
  },
  view: (h, { opened, menu, calls, busy }) => {
    const { now, origin } = h.props;
    const factories = lastLoaded(h.queries.factories) ?? [];
    const factoryOf = ({ factoryId }: WebhookTriggerView) => factories.find(({ id }) => id === factoryId);
    const readBy = (webhook: WebhookTriggerView) => factoryOf(webhook)?.inputFields ?? [];
    return h.div.class("contents").children(
      SettingsSection(
        h,
        {
          title: "Webhooks",
          text: "Addresses that other apps call to start runs, such as your site when it publishes a post.",
          action: Button(h, { variant: "outline", size: "xs" })
            .attr("id", NEW_WEBHOOK)
            .on("click", () => Message.Opens({ opened: Opened.Form({ saved: null }) }))
            .children(Icon(h, PlusIcon, { class: "size-3.5" }), "New webhook"),
        },
        QueryView(h, h.queries.webhooks, {
          errorTitle: "The webhooks could not be loaded",
          onRetry: Message.Refreshed(),
          render: (webhooks) =>
            webhooks.length === 0
              ? NoWebhooks(h)
              : h.ul.class("divide-y divide-border/50").children(
                  webhooks.map((webhook) => {
                    const { id } = webhook;
                    const callsOpen = calls.includes(id);
                    return WebhookRow(h, {
                      webhook,
                      now,
                      origin,
                      factory: factoryOf(webhook),
                      calls: callsOpen ? WebhookCalls(h, { key: `calls of ${id}`, props: { triggerId: id, now } }) : null,
                      callsOpen,
                      onCalls: Message.ToggledCalls({ triggerId: id }),
                      busy: busy.includes(id),
                      menuOpen: menu === id,
                      onMenu: (open) => (open ? Message.OpenedMenu({ triggerId: id }) : Message.ClosedMenu()),
                      onAction: (action) =>
                        Message.Opens({
                          opened:
                            action === "test"
                              ? Opened.Test({ webhook })
                              : action === "how"
                                ? Opened.Access({ webhook, secret: null })
                                : action === "edit"
                                  ? Opened.Form({ saved: webhook })
                                  : Opened.Delete({ webhook, refusal: null }),
                        }),
                      onSwitch: (on) => Message.Switched({ triggerId: id, on }),
                    });
                  }),
                ),
        }),
      ),
      opened === null
        ? null
        : Opened.match(opened, {
            Form: ({ saved }) =>
              WebhookForm(h, {
                key: "webhook form",
                props: { saved },
                onEmit: { Closed: () => Message.Closed(), Created: (created) => Message.Opens({ opened: Opened.Access(created) }) },
              }),
            Test: ({ webhook }) => WebhookTest(h, { key: "webhook test", props: { webhook, fields: readBy(webhook) }, onEmit: () => Message.Closed() }),
            Access: ({ webhook, secret }) =>
              WebhookAccess(h, {
                webhook,
                fields: readBy(webhook),
                origin,
                secret,
                // The list does not show a new one yet when this opens.
                returnTo: secret === null ? actionsId(webhook.id) : NEW_WEBHOOK,
                onClose: Message.Closed(),
              }),
            Delete: ({ webhook, refusal }) =>
              AlertDialog(h, {
                title: `Delete "${webhook.name}"?`,
                text: whatStays(webhook),
                action: "Delete",
                busy: busy.includes(webhook.id),
                refusal,
                returnTo: busy.includes(webhook.id) ? NEW_WEBHOOK : actionsId(webhook.id),
                onConfirm: Message.Deleted({ webhook }),
                onCancel: Message.Closed(),
              }),
          }),
    );
  },
});
