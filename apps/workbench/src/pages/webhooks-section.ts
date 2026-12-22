import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { TextField, SelectField, FormActions } from "@wb/components/ui/form-field";
import { factoryChoices, EXAMPLE_FACTORY } from "@wb/domain/factory-choice";
import { QueryView } from "@wb/components/shell/query-view";
import { CopyableId } from "@wb/components/shared/copyable-id";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent } from "@wb/components/ui/card";
import { FormModal } from "@wb/components/ui/form-modal";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { webhookTestToast } from "@wb/domain/action-outcome";
import { fmtDateTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { ArrowRightIcon, PlusIcon, Trash2Icon, WavesIcon } from "@wb/lib/icons";
import {
  CreateWebhookCommand,
  DeleteWebhookCommand,
  FactoriesQuery,
  TestWebhookCommand,
  ToggleWebhookCommand,
  WebhooksListQuery,
  answeredBy,
  refresh,
  loadedOr,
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

const ends = answeredBy((error) => WebhookMsg.Failed({ error }));
const did = (message: string) => WebhookMsg.Done({ message });

const EMPTY_FORM = { name: "", queueId: "default", armId: "auto", filterPath: "", filterValue: "" };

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
    ...EMPTY_FORM,
    factoryId: "",
    busy: false,
    newSecretBanner: null,
  }),
  update: ($, message) =>
    WebhookMsg.match(message, {
      OpenCreate: () => {
        const factoryId = $.model.factoryId || loadedOr($.queries.factories, [])[0]?.id || EXAMPLE_FACTORY;
        return $.evolve({ ...EMPTY_FORM, createOpen: true, factoryId });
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
          }).pipe(ends((res) => WebhookMsg.CreatedSecret({ secret: res.signingSecretOnce, name: res.trigger.name }))),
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
          ToggleWebhookCommand.make({ id, enabled }).pipe(ends(() => did(enabled ? "Webhook enabled" : "Webhook paused"))),
        ),
      SendTest: ({ id }) =>
        $.evolve({ busy: true }).run(
          TestWebhookCommand.make({ id }).pipe(
            ends((r) => {
              const { tone, message: said } = webhookTestToast(r);
              return tone === "success" ? did(said) : WebhookMsg.Warn({ message: said });
            }),
          ),
        ),
      DeleteOne: ({ id }) =>
        $.evolve({ busy: true }).run(
          DeleteWebhookCommand.make({ id }).pipe(ends(() => did("Deleted webhook trigger"))),
        ),
      Refresh: () => $.run(refresh("all")),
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
        const factories = loadedOr(h.queries.factories, []);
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
                TextField(h, { label: "Trigger Name", value: model.name, onChange: WebhookMsg.NameChanged, placeholder: "e.g. CMS Publish or Sentry Fatal" }),
                SelectField(h, { label: "Target Factory", value: model.factoryId, onChange: WebhookMsg.FactoryChanged, options: factoryChoices(factories) }),
              ),
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                TextField(h, { label: "Intake Queue", value: model.queueId, onChange: WebhookMsg.QueueChanged, placeholder: "default", mono: true }),
                TextField(h, { label: "Arm Selection", value: model.armId, onChange: WebhookMsg.ArmChanged, placeholder: "auto (Thompson Sampling)", mono: true }),
              ),
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                TextField(h, { label: "Optional Filter Path (dot path)", value: model.filterPath, onChange: WebhookMsg.FilterPathChanged, placeholder: "e.g. event or data.severity", mono: true }),
                TextField(h, { label: "Must Equal Value", value: model.filterValue, onChange: WebhookMsg.FilterValueChanged, placeholder: "e.g. post.published", mono: true }),
              ),
            ),
            footer: FormActions(h, { onCancel: WebhookMsg.CloseCreate(), onSubmit: WebhookMsg.SubmitCreate(), submit: "Create Webhook", disabled: model.busy || !model.name.trim() }),
          }),
        );
      },
    }),
});
