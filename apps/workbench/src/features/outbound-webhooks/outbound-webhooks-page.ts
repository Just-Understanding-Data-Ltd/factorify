/** The outbound webhooks: addresses of yours that are told what runs did, each with a signed delivery. */
import { EVERY_WORKSPACE } from "@factorify/application/control-plane/schemas";
import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ChoiceFilter } from "@wb/components/shared/factory-filter";
import { actionsId } from "@wb/components/shared/list-row";
import { PageHeader } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shared/query-view";
import { SettingsGroup } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { AlertDialog } from "@wb/components/ui/dialog";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { Deliveries } from "@wb/features/outbound-webhooks/components/deliveries";
import { OutboundForm } from "@wb/features/outbound-webhooks/components/outbound-form";
import { type OutboundAction, OutboundRow } from "@wb/features/outbound-webhooks/components/outbound-row";
import { RotateSecret } from "@wb/features/outbound-webhooks/components/rotate-secret";
import { isShownFor } from "@wb/features/outbound-webhooks/outbound-words";
import { DeleteOutboundWebhookCommand, OutboundWebhookSchema, OutboundWebhooksQuery, PingOutboundWebhookCommand, UpdateOutboundWebhookCommand } from "@wb/features/outbound-webhooks/queries";
import { clock } from "@wb/lib/clock";
import { optStr, untilAnswered } from "@wb/lib/field-schemas";
import { Icon } from "@wb/lib/icon";
import { PlusIcon, SendIcon } from "@wb/lib/icons";
import { refresh, WorkspacesQuery } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import { navigatePush, WorkbenchRoute } from "@wb/lib/routes";
import type { OutboundWebhookView } from "@wb/lib/types";
import { filled } from "@wb/lib/table-url-state";
import { toggled } from "@wb/lib/utils";

/** What is open over the list. */
const Opened = UiSchema.TaggedEnum({
  /** To make one, or to change this one. */
  Form: { saved: Schema.NullOr(OutboundWebhookSchema) },
  /** To give it a new secret, which is then shown once. */
  Rotate: { webhook: OutboundWebhookSchema },
  /** Whether to delete it, and why it was not when somebody said so. */
  Delete: { webhook: OutboundWebhookSchema, refusal: Schema.NullOr(Schema.String) },
});

export const OutboundWebhooksMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
  Refreshed: {},
  PickedWorkspace: { workspace: Schema.String },
  Opens: { opened: Opened },
  Closed: {},
  OpenedMenu: { webhookId: Schema.String },
  ClosedMenu: {},
  ToggledDeliveries: { webhookId: Schema.String },
  Switched: { webhookId: Schema.String, on: Schema.Boolean },
  Pinged: { webhook: OutboundWebhookSchema },
  Deleted: { webhook: OutboundWebhookSchema },
  /** It was done, and what there is to say of it, if anything. */
  Done: { webhookId: Schema.String, said: Schema.NullOr(Schema.String), deleted: Schema.Boolean },
  Failed: { webhookId: Schema.String, why: Schema.String },
});
const Message = OutboundWebhooksMessage;
const endsFor = (webhookId: string) => answeredBy((why) => Message.Failed({ webhookId, why }));

/** The id of the button that makes a new one, to which the focus goes when there is no row to return to. */
const NEW_WEBHOOK = "new-outbound-webhook";

const whatGoes = ({ pendingDeliveries: waiting }: OutboundWebhookView): string =>
  `It is told nothing from then on, and what it was sent is forgotten${waiting === 0 ? "" : `, with the ${waiting === 1 ? "delivery that waits" : `${waiting} deliveries that wait`}`}. Its secret cannot be had back. The runs stay as they are.`;

const NoWebhooks = <Msg>(h: Html.H<Msg>, { workspace, any }: { readonly workspace: string | undefined; readonly any: boolean }) =>
  h.div.class("space-y-1 px-4 py-10 text-center").children(
    Icon(h, SendIcon, { class: "mx-auto mb-3 size-6 text-muted-foreground" }),
    h.h2.class("text-sm font-medium text-foreground").children(
      !any ? "No outbound webhooks yet" : workspace === EVERY_WORKSPACE ? "None is told of every run" : `None is told of the runs of "${workspace}"`,
    ),
    h.p.class("mx-auto max-w-md text-sm text-muted-foreground").children(
      any
        ? "The others are for another workspace. Choose all of them above, or make one for this."
        : "Make one when another system should hear what runs did: that one waits for a review, passed or ended without passing.",
    ),
  );

export const OutboundWebhooksPage = Html.component({
  name: "OutboundWebhooksPage",
  props: Schema.Struct({
    /** Whose webhooks are listed: a workspace, "*" for those that are told of every run, or nothing for all of them. */
    workspace: optStr,
  }),
  model: Schema.Struct({
    /** Null until the clock was read. */
    now: Schema.NullOr(Schema.Number),
    opened: Schema.NullOr(Opened),
    /** The webhook whose menu is open. */
    menu: Schema.NullOr(Schema.String),
    /** Those whose deliveries are shown. */
    deliveries: Schema.Array(Schema.String),
    /** Those that something is being done with. */
    busy: untilAnswered(Schema.Array(Schema.String), []),
  }),
  message: Message,
  queries: {
    webhooks: { query: OutboundWebhooksQuery, args: () => ({}) },
    workspaces: { query: WorkspacesQuery, args: () => ({}) },
  },
  // The form and the new secret hold what is told once, which no history keeps: whoever comes back finds the list, not an empty form.
  restore: (model) => (model.opened === null || model.opened._tag === "Delete" ? model : { ...model, opened: null }),
}).make({
  init: () => ({ now: null, opened: null, menu: null, deliveries: [], busy: [] }),
  head: () => [Head.title("Outbound webhooks · Factorify")],
  subscriptions: () => [clock("outbound-webhooks/clock", "30 seconds", (now) => Message.Ticked({ now }))],
  update: ($, message) => {
    const doing = (webhookId: string) => $.evolve({ menu: null, busy: [...$.model.busy, webhookId] });
    const done = (webhookId: string) => ({ busy: $.model.busy.filter((id) => id !== webhookId) });
    /** The question whether to delete this one, while that is open. Nothing else can be done with it then. */
    const questionOf = (webhookId: string) => {
      const { opened } = $.model;
      return opened?._tag === "Delete" && opened.webhook.id === webhookId ? opened : undefined;
    };
    return Message.match(message, {
      Ticked: ({ now }) => $.evolve({ now }),
      Refreshed: () => $.run(refresh("outbound-webhooks")),
      PickedWorkspace: ({ workspace }) => $.run(navigatePush(WorkbenchRoute.OutboundWebhooks({ search: filled({ workspace }) }))),
      Opens: ({ opened }) => $.evolve({ menu: null, opened }),
      Closed: () => $.evolve({ opened: null }),
      OpenedMenu: ({ webhookId }) => $.evolve({ menu: webhookId }),
      ClosedMenu: () => $.evolve({ menu: null }),
      ToggledDeliveries: ({ webhookId }) => $.evolve({ deliveries: toggled($.model.deliveries, webhookId) }),
      Switched: ({ webhookId, on }) =>
        // A second press while the first is on its way would ask twice.
        $.model.busy.includes(webhookId)
          ? $
          : doing(webhookId).run(UpdateOutboundWebhookCommand.make({ webhookId, enabled: on }).pipe(endsFor(webhookId)(() => Message.Done({ webhookId, said: null, deleted: false })))),
      Pinged: ({ webhook: { id, name } }) =>
        $.model.busy.includes(id)
          ? $
          : doing(id)
              .evolve({ deliveries: $.model.deliveries.includes(id) ? $.model.deliveries : [...$.model.deliveries, id] })
              .run(PingOutboundWebhookCommand.make({ webhookId: id }).pipe(endsFor(id)(() => Message.Done({ webhookId: id, said: `A ping is on its way to "${name}"`, deleted: false })))),
      Deleted: ({ webhook }) => {
        const { id, name } = webhook;
        if ($.model.busy.includes(id)) return $;
        return doing(id)
          .evolve({ opened: Opened.Delete({ webhook, refusal: null }) })
          .run(DeleteOutboundWebhookCommand.make({ webhookId: id }).pipe(endsFor(id)(() => Message.Done({ webhookId: id, said: `Deleted "${name}"`, deleted: true }))));
      },
      Done: ({ webhookId, said, deleted }) => {
        const next = $.evolve({
          ...done(webhookId),
          ...(deleted && { deliveries: $.model.deliveries.filter((id) => id !== webhookId) }),
          ...(questionOf(webhookId) && { opened: null }),
        });
        return said === null ? next : next.send(ToastProvider, toast.success({ id: "outbound-done", title: said }));
      },
      Failed: ({ webhookId, why }) => {
        const question = questionOf(webhookId);
        return question
          ? $.evolve({ ...done(webhookId), opened: Opened.Delete({ webhook: question.webhook, refusal: `It was not deleted. ${why}` }) })
          : $.send(ToastProvider, toast.error({ id: "outbound-error", title: "That did not work", description: why })).evolve(done(webhookId));
      },
    });
  },
  view: (h, { now, opened, menu, deliveries, busy }) => {
    const { workspace } = h.props;
    const at = now ?? 0;
    const workspaces = lastLoaded(h.queries.workspaces) ?? [];
    const all = lastLoaded(h.queries.webhooks) ?? [];
    // Every workspace that has runs or a webhook of its own can be chosen.
    const named = [...new Set([...workspaces.map(({ workspaceId }) => workspaceId), ...all.filter(({ workspaceId }) => workspaceId !== EVERY_WORKSPACE).map(({ workspaceId }) => workspaceId)])];
    const picked = (action: OutboundAction, webhook: OutboundWebhookView) =>
      action === "ping"
        ? Message.Pinged({ webhook })
        : Message.Opens({ opened: action === "edit" ? Opened.Form({ saved: webhook }) : action === "rotate" ? Opened.Rotate({ webhook }) : Opened.Delete({ webhook, refusal: null }) });

    return h.div.class("space-y-4").children(
      PageHeader(h, {
        title: "Outbound webhooks",
        text: "Addresses of yours that are told when a run waits for a review, passes or ends without passing. Each delivery is a signed POST of JSON, tried again when it does not get through.",
        onRefresh: Message.Refreshed(),
        actions: [
          Button(h, { size: "xs" })
            .attr("id", NEW_WEBHOOK)
            .on("click", () => Message.Opens({ opened: Opened.Form({ saved: null }) }))
            .children(Icon(h, PlusIcon, { class: "size-3.5" }), "New webhook"),
        ],
      }),
      all.length === 0 && !workspace
        ? null
        : h.div.class("flex flex-wrap items-center gap-2").children(
            ChoiceFilter(h, {
              label: "Told of",
              all: "All webhooks",
              choices: [{ value: EVERY_WORKSPACE, label: "Only those for every run" }, ...named.map((workspaceId) => ({ value: workspaceId, label: workspaceId, group: "Told of the runs of" }))],
              value: workspace,
              onChange: ({ value }) => Message.PickedWorkspace({ workspace: value }),
              class: "w-56",
            }),
            workspace && workspace !== EVERY_WORKSPACE
              ? h.p.class("text-xs text-muted-foreground").children("With those that are told of every run, which its runs are among.")
              : null,
          ),
      QueryView(h, h.queries.webhooks, {
        errorTitle: "The outbound webhooks could not be loaded",
        onRetry: Message.Refreshed(),
        render: (webhooks) => {
          const shown = webhooks.filter((webhook) => isShownFor(webhook, workspace));
          return SettingsGroup(h).children(
            shown.length === 0
              ? NoWebhooks(h, { workspace, any: webhooks.length > 0 })
              : h.ul.class("divide-y divide-border/50").children(
                  shown.map((webhook) => {
                    const { id } = webhook;
                    const deliveriesOpen = deliveries.includes(id);
                    return OutboundRow(h, {
                      webhook,
                      now: at,
                      deliveries: deliveriesOpen ? Deliveries(h, { key: `deliveries of ${id}`, props: { webhookId: id, now: at } }) : null,
                      deliveriesOpen,
                      onDeliveries: Message.ToggledDeliveries({ webhookId: id }),
                      busy: busy.includes(id),
                      menuOpen: menu === id,
                      onMenu: (open) => (open ? Message.OpenedMenu({ webhookId: id }) : Message.ClosedMenu()),
                      onAction: (action) => picked(action, webhook),
                      onSwitch: (on) => Message.Switched({ webhookId: id, on }),
                    });
                  }),
                ),
          );
        },
      }),
      opened === null
        ? null
        : Opened.match(opened, {
            Form: ({ saved }) =>
              OutboundForm(h, {
                key: "outbound form",
                props: { saved, workspace: workspace ?? null, returnTo: saved === null ? NEW_WEBHOOK : actionsId(saved.id) },
                onEmit: () => Message.Closed(),
              }),
            Rotate: ({ webhook }) => RotateSecret(h, { key: "rotate secret", props: { webhook, returnTo: actionsId(webhook.id) }, onEmit: () => Message.Closed() }),
            Delete: ({ webhook, refusal }) => {
              const deleting = busy.includes(webhook.id);
              return AlertDialog(h, {
                title: `Delete "${webhook.name}"?`,
                text: whatGoes(webhook),
                action: "Delete",
                busy: deleting,
                refusal,
                returnTo: deleting ? NEW_WEBHOOK : actionsId(webhook.id),
                onConfirm: Message.Deleted({ webhook }),
                onCancel: Message.Closed(),
              });
            },
          }),
    );
  },
});
