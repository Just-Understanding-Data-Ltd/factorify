import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { CopyableId } from "@wb/components/shared/copyable-id";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent } from "@wb/components/ui/card";
import { FormModal } from "@wb/components/ui/form-modal";
import { Input } from "@wb/components/ui/input";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { formatWorkbenchError } from "@wb/domain/errors";
import { webhookTestToast } from "@wb/domain/action-outcome";
import { fmtDateTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { ArrowRightIcon, PlusIcon, Trash2Icon, WavesIcon } from "@wb/lib/icons";
import {
  CreateWebhookCommand,
  DeleteWebhookCommand,
  FactoriesQuery,
  RefreshTagsCommand,
  TestWebhookCommand,
  ToggleWebhookCommand,
  WebhooksListQuery,
} from "@wb/queries";

const WebhookMsg = UiSchema.TaggedEnum({
  OpenCreate: {},
  CloseCreate: {},
  NameChanged: { value: Schema.String },
  FactoryChanged: { value: Schema.String },
  QueueChanged: { value: Schema.String },
  ArmChanged: { value: Schema.String },
  FilterPathChanged: { value: Schema.String },
  FilterValueChanged: { value: Schema.String },
  SubmitCreate: {},
  CreatedSecret: { secret: Schema.String, name: Schema.String },
  DismissSecret: {},
  ToggleEnabled: { id: Schema.String, enabled: Schema.Boolean },
  SendTest: { id: Schema.String },
  DeleteOne: { id: Schema.String },
  Refresh: {},
  Done: { message: Schema.String },
  Warn: { message: Schema.String },
  Failed: { error: Schema.String },
});

const SELECT_CLS =
  "h-8 w-full rounded-md border border-input bg-zinc-900 px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring";

export const WebhooksSection = Html.component({
  name: "SignedWebhooksSection",
  props: Schema.Struct({}),
  model: Schema.Struct({
    createOpen: Schema.Boolean,
    name: Schema.String,
    factoryId: Schema.String,
    queueId: Schema.String,
    armId: Schema.String,
    filterPath: Schema.String,
    filterValue: Schema.String,
    busy: Schema.Boolean,
    newSecretBanner: Schema.NullOr(Schema.String),
  }),
  message: WebhookMsg,
  queries: {
    webhooks: { query: WebhooksListQuery, args: () => ({}) },
    factories: { query: FactoriesQuery, args: () => ({}) },
  },
}).make({
  init: () => ({
    createOpen: false,
    name: "",
    factoryId: "",
    queueId: "default",
    armId: "auto",
    filterPath: "",
    filterValue: "",
    busy: false,
    newSecretBanner: null,
  }),
  update: ($, message) =>
    WebhookMsg.match(message, {
      OpenCreate: () => {
        const facs = $.queries.factories._tag === "Success" ? $.queries.factories.value : [];
        return $.evolve({
          createOpen: true,
          name: "",
          factoryId: $.model.factoryId || facs[0]?.id || "example-editorial",
          queueId: "default",
          armId: "auto",
          filterPath: "",
          filterValue: "",
        });
      },
      CloseCreate: () => $.evolve({ createOpen: false }),
      NameChanged: ({ value }) => $.evolve({ name: value }),
      FactoryChanged: ({ value }) => $.evolve({ factoryId: value }),
      QueueChanged: ({ value }) => $.evolve({ queueId: value }),
      ArmChanged: ({ value }) => $.evolve({ armId: value }),
      FilterPathChanged: ({ value }) => $.evolve({ filterPath: value }),
      FilterValueChanged: ({ value }) => $.evolve({ filterValue: value }),
      SubmitCreate: () => {
        if (!$.model.name.trim() || !$.model.factoryId.trim()) {
          return $.send(ToastProvider, toast.error({ id: "wh-err", title: "Name and factory are required" }));
        }
        return $.evolve({ busy: true, createOpen: false }).run(
          CreateWebhookCommand.make({
            name: $.model.name.trim(),
            factoryId: $.model.factoryId.trim(),
            queueId: $.model.queueId.trim() || "default",
            armId: $.model.armId.trim() || "auto",
            ...($.model.filterPath.trim() ? { filterPath: $.model.filterPath.trim() } : {}),
            ...($.model.filterValue.trim() ? { filterValue: $.model.filterValue.trim() } : {}),
          }).pipe(
            Command.match({
              onSuccess: (res) =>
                WebhookMsg.CreatedSecret({ secret: res.signingSecretOnce, name: res.trigger.name }),
              onFailure: (e) => WebhookMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      CreatedSecret: ({ secret, name }) =>
        $.send(ToastProvider, toast.success({ id: `wh-ok-${name}`, title: `Created signed webhook "${name}"` })).evolve({
          busy: false,
          newSecretBanner: secret,
        }),
      DismissSecret: () => $.evolve({ newSecretBanner: null }),
      ToggleEnabled: ({ id, enabled }) =>
        $.evolve({ busy: true }).run(
          ToggleWebhookCommand.make({ id, enabled }).pipe(
            Command.match({
              onSuccess: () => WebhookMsg.Done({ message: enabled ? "Webhook enabled" : "Webhook paused" }),
              onFailure: (e) => WebhookMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      SendTest: ({ id }) =>
        $.evolve({ busy: true }).run(
          TestWebhookCommand.make({ id }).pipe(
            Command.match({
              onSuccess: (r) => {
                const shown = webhookTestToast(r);
                return shown.tone === "success"
                  ? WebhookMsg.Done({ message: shown.message })
                  : WebhookMsg.Warn({ message: shown.message });
              },
              onFailure: (e) => WebhookMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      DeleteOne: ({ id }) =>
        $.evolve({ busy: true }).run(
          DeleteWebhookCommand.make({ id }).pipe(
            Command.match({
              onSuccess: () => WebhookMsg.Done({ message: "Deleted webhook trigger" }),
              onFailure: (e) => WebhookMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "all" }).pipe(Command.asNoop)),
      Done: ({ message: text }) =>
        $.send(ToastProvider, toast.success({ id: `wh-${text}`, title: text })).evolve({ busy: false }),
      Warn: ({ message: text }) =>
        $.send(ToastProvider, toast.warning({ id: `wh-${text}`, title: text })).evolve({ busy: false }),
      Failed: ({ error }) =>
        $.send(ToastProvider, toast.error({ id: "wh-fail", title: "Webhook action failed", description: error })).evolve({
          busy: false,
        }),
    }),
  view: (h, model) =>
    QueryView(h, h.queries.webhooks, {
      errorTitle: "Unable to load signed webhooks",
      onRetry: WebhookMsg.Refresh(),
      render: (triggers) => {
        const factories = h.queries.factories._tag === "Success" ? h.queries.factories.value : [];
        return h.div.class("space-y-4").children(
          h.div.class("flex flex-wrap items-center justify-between gap-2").children(
            h.div.children(
              h.h2.class("text-sm font-semibold text-foreground flex items-center gap-2").children(
                Icon(h, WavesIcon, { class: "size-4 text-emerald-400" }),
                "Signed Inbound Webhooks",
              ),
              h.p.class("text-xs text-muted-foreground").children(
                "HMAC-SHA256 verified endpoints with delivery deduplication and JSON filter rules feeding typed factory workflows.",
              ),
            ),
            Button(h, { size: "xs" })
              .on("click", () => WebhookMsg.OpenCreate())
              .children(Icon(h, PlusIcon, { class: "size-3.5" }), "New Webhook"),
          ),

          model.newSecretBanner
            ? h.div.class("rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 flex flex-wrap items-center justify-between gap-2").children(
                h.div.class("space-y-1").children(
                  h.div.class("text-xs font-semibold text-emerald-200").children(
                    "Copy your signing secret now (shown once, encrypted at rest with AES-256-GCM):",
                  ),
                  h.code.class("block text-xs font-mono text-emerald-100 select-all").children(model.newSecretBanner),
                ),
                Button(h, { variant: "ghost", size: "xs" })
                  .on("click", () => WebhookMsg.DismissSecret())
                  .children("Dismiss"),
              )
            : null,

          triggers.length === 0
            ? Card(h, { size: "sm", class: "bg-zinc-950/80 border-border/70" }).children(
                CardContent(h, { class: "py-8 text-center text-xs text-muted-foreground" }).children(
                  "No signed webhook triggers yet. Click New Webhook to expose an HMAC-SHA256 endpoint for any factory.",
                ),
              )
            : h.div.class("space-y-2").children(
                triggers.map((wh) =>
                  Card(h, { size: "sm", class: "bg-zinc-950/85 border-border/70" }).key(wh.id).children(
                    CardContent(h, { class: "flex flex-wrap items-center justify-between gap-3" }).children(
                      h.div.class("space-y-1 min-w-0").children(
                        h.div.class("flex flex-wrap items-center gap-2").children(
                          h.span.class("text-sm font-medium text-foreground").children(wh.name),
                          Badge(h, {
                            variant: "outline",
                            class: wh.enabled
                              ? "text-[10px] bg-emerald-500/15 text-emerald-300 border-emerald-500/35"
                              : "text-[10px] text-zinc-400",
                          }).children(wh.enabled ? "Active" : "Paused"),
                          Badge(h, { variant: "secondary", class: "font-mono text-[10px]" }).children(
                            `${wh.factoryId} -> ${wh.queueId} (${wh.armId})`,
                          ),
                        ),
                        h.div.class("flex flex-wrap items-center gap-2 text-[11px] font-mono text-muted-foreground").children(
                          CopyableId(h, wh.ingestPath, { label: "POST" }),
                          h.span.children(`sig: ${wh.signatureHeader} (${wh.secretHint})`),
                          h.span.children(`deliveries: ${wh.matchedDeliveries}/${wh.totalDeliveries}`),
                          wh.lastDeliveryAt ? h.span.children(`last: ${fmtDateTime(wh.lastDeliveryAt)}`) : null,
                        ),
                      ),
                      h.div.class("flex items-center gap-1.5").children(
                        Button(h, { variant: "outline", size: "xs" })
                          .prop("disabled", model.busy)
                          .on("click", () => WebhookMsg.SendTest({ id: wh.id }))
                          .children(Icon(h, ArrowRightIcon, { class: "size-3" }), "Test"),
                        Button(h, { variant: "outline", size: "xs" })
                          .prop("disabled", model.busy)
                          .on("click", () => WebhookMsg.ToggleEnabled({ id: wh.id, enabled: !wh.enabled }))
                          .children(wh.enabled ? "Pause" : "Enable"),
                        Button(h, { variant: "ghost", size: "icon-xs" })
                          .prop("disabled", model.busy)
                          .attr("aria-label", "Delete webhook")
                          .on("click", () => WebhookMsg.DeleteOne({ id: wh.id }))
                          .children(Icon(h, Trash2Icon, { class: "size-3.5 text-rose-400" })),
                      ),
                    ),
                  ),
                ),
              ),

          FormModal(h, {
            open: model.createOpen,
            title: "Create Signed Webhook Trigger",
            subtitle: "HMAC-SHA256 verified intake with automatic delivery deduplication.",
            icon: WavesIcon,
            onClose: WebhookMsg.CloseCreate(),
            body: h.div.class("space-y-3").children(
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] text-muted-foreground font-medium").children("Trigger Name"),
                  Input(h, {
                    class: "h-8 text-xs bg-zinc-900",
                    props: { value: model.name },
                    onUpdate: ({ value }) => WebhookMsg.NameChanged({ value }),
                  }).attr("placeholder", "e.g. CMS Publish or Sentry Fatal"),
                ),
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] text-muted-foreground font-medium").children("Target Factory"),
                  h.select
                    .class(SELECT_CLS)
                    .prop("value", model.factoryId)
                    .on("change", ({ value }) => WebhookMsg.FactoryChanged({ value }))
                    .children(
                      factories.map((f) => h.option.key(f.id).attr("value", f.id).children(`${f.name} (${f.id})`)),
                    ),
                ),
              ),
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] text-muted-foreground font-medium").children("Intake Queue"),
                  Input(h, {
                    class: "h-8 text-xs font-mono bg-zinc-900",
                    props: { value: model.queueId },
                    onUpdate: ({ value }) => WebhookMsg.QueueChanged({ value }),
                  }).attr("placeholder", "default"),
                ),
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] text-muted-foreground font-medium").children("Arm Selection"),
                  Input(h, {
                    class: "h-8 text-xs font-mono bg-zinc-900",
                    props: { value: model.armId },
                    onUpdate: ({ value }) => WebhookMsg.ArmChanged({ value }),
                  }).attr("placeholder", "auto (Thompson Sampling)"),
                ),
              ),
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] text-muted-foreground font-medium").children("Optional Filter Path (dot path)"),
                  Input(h, {
                    class: "h-8 text-xs font-mono bg-zinc-900",
                    props: { value: model.filterPath },
                    onUpdate: ({ value }) => WebhookMsg.FilterPathChanged({ value }),
                  }).attr("placeholder", "e.g. event or data.severity"),
                ),
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] text-muted-foreground font-medium").children("Must Equal Value"),
                  Input(h, {
                    class: "h-8 text-xs font-mono bg-zinc-900",
                    props: { value: model.filterValue },
                    onUpdate: ({ value }) => WebhookMsg.FilterValueChanged({ value }),
                  }).attr("placeholder", "e.g. post.published"),
                ),
              ),
            ),
            footer: h.div.class("flex justify-end gap-2").children(
              Button(h, { variant: "ghost", size: "xs" })
                .on("click", () => WebhookMsg.CloseCreate())
                .children("Cancel"),
              Button(h, { size: "xs" })
                .prop("disabled", model.busy || !model.name.trim())
                .on("click", () => WebhookMsg.SubmitCreate())
                .children("Create Webhook"),
            ),
          }),
        );
      },
    }),
});
