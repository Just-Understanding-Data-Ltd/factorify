/**
 * Everything about one provider: how it stands, how it is signed in or paid for, its settings and its models. The page
 * makes it anew for each provider, so nothing that is typed for one can be saved as another's.
 */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { CopyableId } from "@wb/components/shared/copyable-id";
import { ProviderLimits } from "@wb/components/shared/provider-limits";
import { ProviderTile } from "@wb/components/shared/provider-logo";
import { SettingsRow, SettingsSection } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { AlertDialog } from "@wb/components/ui/dialog";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { Models, SettingsOfProvider } from "@wb/features/providers/components/settings";
import { machineFor, SignInSection } from "@wb/features/providers/components/sign-in";
import { StandingLine } from "@wb/features/providers/components/standing-line";
import { type Panel, PanelMessage, PanelModelSchema, type RefusedAt, whatIsMissing } from "@wb/features/providers/panel";
import { changesOf, formOf, typedSince } from "@wb/features/providers/provider-form";
import {
  CancelProviderOAuthCommand,
  ClearProviderKeyCommand,
  DeleteProviderCommand,
  StartProviderOAuthCommand,
  SubmitProviderOAuthCodeCommand,
  UpdateProviderCommand,
} from "@wb/features/providers/queries";
import { MachineSchema, StandingSchema } from "@wb/features/providers/standing";
import { Icon } from "@wb/lib/icon";
import { RefreshCcwIcon } from "@wb/lib/icons";
import { answeredBy } from "@wb/lib/results";

/** Until the providers were read again the old values would show, as if nothing had been saved. */
const onceRead = Command.afterRefetch("5 seconds");

const failing = (what: string) => answeredBy((why) => PanelMessage.Failed({ what, why }));
const refusing = (where: RefusedAt) => answeredBy((why) => PanelMessage.Refused({ where, why }));

const Head = (h: Html.H<PanelMessage>, { provider, standing, machines, model }: Panel) =>
  h.header.class("flex flex-wrap items-center gap-x-4 gap-y-3").children(
    ProviderTile(h, { protocol: provider.protocol, name: provider.displayName }, { large: true }),
    h.div.class("min-w-0 flex-1 basis-56 space-y-1").children(
      h.div.class("flex flex-wrap items-center gap-x-2.5 gap-y-1").children(
        h.h2.class("text-lg leading-tight font-semibold tracking-tight [overflow-wrap:anywhere]").children(provider.displayName),
        CopyableId(h, provider.providerId),
      ),
      StandingLine(h, standing, { class: "text-sm" }),
    ),
    Button(h, { variant: "outline", size: "sm", props: { disabled: model.isBusy || machines.length === 0 } })
      .on("click", PanelMessage.CheckAsked())
      .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" }), "Check again"),
  );

const Limits = (h: Html.H<PanelMessage>, { provider, now }: Panel) => {
  const bars = ProviderLimits(h, provider, now);
  return bars === null
    ? null
    : SettingsSection(
        h,
        { title: "Limits", text: "What is left of its subscription, as a worker last heard. The line on a bar shows how much would be left now if it were used evenly." },
        h.div.class("px-3 py-3 sm:px-4").children(bars),
      );
};

/** The way to save, for as long as something is changed. */
const SaveBar = (h: Html.H<PanelMessage>, panel: Panel) => {
  const { draft, typesModel, isBusy, refusal } = panel.model;
  if (Object.keys(changesOf(draft, panel.provider)).length === 0) return null;
  const missing = whatIsMissing(draft, panel.provider, typesModel);
  const refused = refusal?.where === "save" ? refusal.why : undefined;
  return h.div.class("sticky bottom-4 z-10 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-border bg-popover px-3 py-2.5 shadow-xl sm:px-4").children(
    refused === undefined
      ? h.p.class("min-w-0 flex-1 basis-40 text-xs text-muted-foreground").children(missing ?? "Your changes are not saved yet.")
      : h.p.attr("role", "alert").class("min-w-0 flex-1 basis-40 text-xs text-red-300").children(refused),
    h.div.class("ml-auto flex items-center gap-2").children(
      Button(h, { variant: "ghost", size: "sm", props: { disabled: isBusy } }).on("click", PanelMessage.Discarded()).children("Discard"),
      Button(h, { size: "sm", props: { disabled: isBusy || missing !== undefined } }).on("click", PanelMessage.SaveAsked()).children("Save"),
    ),
  );
};

const Removal = (h: Html.H<PanelMessage>, { provider, model }: Panel) =>
  SettingsSection(
    h,
    { title: "Remove" },
    SettingsRow(h, {
      title: `Remove ${provider.displayName}`,
      text: "Its settings and its saved key are deleted. An account stays signed in on its machine.",
      control: Button(h, { variant: "destructive", size: "sm", props: { disabled: model.isBusy } }).on("click", PanelMessage.RemovalAsked()).children("Remove provider"),
    }),
    model.asksRemoval
      ? AlertDialog(h, {
          title: `Remove ${provider.displayName}?`,
          text: `Its settings and its saved key are deleted. A factory that names ${provider.providerId} cannot run until it names another provider.`,
          action: "Remove",
          busy: model.isBusy,
          refusal: model.refusal?.where === "removal" ? `It was not removed. ${model.refusal.why}` : null,
          onConfirm: PanelMessage.RemovalConfirmed(),
          onCancel: PanelMessage.RemovalDeclined(),
        })
      : null,
  );

export const ProviderPanelEvents = UiSchema.TaggedEnum({ Removed: {} });

const NOTHING_TYPED = { draft: {}, typesModel: false, refusal: null };

export const ProviderPanel = Html.component({
  name: "ProviderPanel",
  props: Schema.Struct({
    provider: cp.providers.listProviders.output.fields.providers.value,
    standing: StandingSchema,
    /** The machines that run agents, and those of them that have this one. */
    machines: Schema.Array(MachineSchema),
    withAgent: Schema.Array(MachineSchema),
    /** Null until the page knows what time it is. */
    now: Schema.NullOr(Schema.Number),
  }),
  model: PanelModelSchema,
  message: PanelMessage,
  events: ProviderPanelEvents,
  // The browser's history keeps what a page held. A key and a code are not for that.
  restore: false,
}).make({
  init: () => ({ ...NOTHING_TYPED, workerId: null, openedFlowId: null, code: "", isBusy: false, showsAllModels: false, asksRemoval: false }),
  onPropsChange: ({ provider }, before) => {
    const wasSigningIn = before.provider.activeOAuthFlow !== null && provider.activeOAuthFlow === null && !provider.failedOAuthFlow;
    // One that was cancelled changes no settings.
    return wasSigningIn && provider.oauthStatus === "authenticated" && provider.updatedAt !== before.provider.updatedAt ? PanelMessage.SignedIn() : undefined;
  },
  update: ($, message) => {
    const { provider, machines, withAgent } = $.props;
    const { providerId, displayName } = provider;
    const { draft } = $.model;
    const said = { id: `provider-${providerId}` };
    return PanelMessage.match(message, {
      Changed: ({ change }) => $.evolve({ draft: { ...draft, ...change }, refusal: null }),
      ModelPicked: ({ model }) => $.evolve({ draft: { ...draft, defaultModel: model ?? "" }, typesModel: model === null, refusal: null }),
      Discarded: () => $.evolve(NOTHING_TYPED),
      SaveAsked: () => {
        const changes = changesOf(draft, provider);
        if ($.model.isBusy || Object.keys(changes).length === 0 || whatIsMissing(draft, provider, $.model.typesModel) !== undefined) return $.model;
        return $.evolve({ isBusy: true, refusal: null }).run(UpdateProviderCommand.make({ providerId, ...changes }).pipe(onceRead, refusing("save")(() => PanelMessage.Saved({ sent: draft }))));
      },
      Saved: ({ sent }) => {
        const since = typedSince(sent, draft);
        const typesModel = $.model.typesModel && since.defaultModel !== undefined;
        return $.evolve({ draft: since, typesModel, refusal: null, isBusy: false }).send(ToastProvider, toast.success({ ...said, title: `${displayName} was saved` }));
      },
      KeyRemovalAsked: () =>
        $.evolve({ isBusy: true }).run(ClearProviderKeyCommand.make({ providerId }).pipe(onceRead, failing(`The key of ${displayName} was not removed`)(() => PanelMessage.Done({ title: "The key was removed" })))),
      MachinePicked: ({ workerId }) => $.evolve({ workerId }),
      SignInAsked: () => {
        const workerId = machineFor({ withAgent, model: $.model })?.workerId;
        if (workerId === undefined) return $.model;
        return $.evolve({ isBusy: true, refusal: null, code: "" }).run(StartProviderOAuthCommand.make({ providerId, workerId }).pipe(onceRead, refusing("sign-in")(() => PanelMessage.Done({}))));
      },
      PageOpened: ({ flowId }) => $.evolve({ openedFlowId: flowId }),
      CodeTyped: ({ code }) => $.evolve({ code }),
      CodeGiven: ({ flowId }) => {
        const code = $.model.code.trim();
        if (code === "" || $.model.isBusy) return $.model;
        return $.evolve({ isBusy: true, refusal: null }).run(SubmitProviderOAuthCodeCommand.make({ providerId, flowId, code }).pipe(onceRead, refusing("sign-in")(() => PanelMessage.CodeTaken())));
      },
      CodeTaken: () => $.evolve({ isBusy: false, code: "" }),
      SignInCancelled: ({ flowId }) =>
        $.evolve({ isBusy: true, refusal: null, code: "" }).run(CancelProviderOAuthCommand.make({ providerId, flowId }).pipe(onceRead, refusing("sign-in")(() => PanelMessage.Done({})))),
      SignedIn: () => $.send(ToastProvider, toast.success({ ...said, title: `${displayName} is signed in` })).evolve({ code: "" }),
      Toggled: ({ enabled }) =>
        $.evolve({ isBusy: true }).run(UpdateProviderCommand.make({ providerId, enabled }).pipe(onceRead, failing(`${displayName} was not turned ${enabled ? "on" : "off"}`)(() => PanelMessage.Done({})))),
      CheckAsked: () => {
        const [only, ...others] = machines;
        const [who, they] = only && others.length === 0 ? [`${only.name} looks`, "it finds"] : ["Your workers look", "they find"];
        const done = PanelMessage.Done({ title: `${who} again`, text: `What ${they} shows here in a few seconds.` });
        // Any change of its settings has the workers look, also one that changes nothing.
        return $.evolve({ isBusy: true }).run(
          UpdateProviderCommand.make({ providerId }).pipe(failing(`${displayName} was not checked`)(() => done)),
        );
      },
      AllModelsAsked: () => $.evolve({ showsAllModels: true }),
      RemovalAsked: () => $.evolve({ asksRemoval: true, refusal: null }),
      RemovalDeclined: () => $.evolve({ asksRemoval: false }),
      RemovalConfirmed: () => $.evolve({ isBusy: true, refusal: null }).run(DeleteProviderCommand.make({ providerId }).pipe(refusing("removal")(() => PanelMessage.Removed()))),
      Removed: () => $.send(ToastProvider, toast.success({ ...said, title: `${displayName} was removed` })).evolve({ isBusy: false }).emit(ProviderPanelEvents.Removed()),
      Done: ({ title, text }) => (title === undefined ? $ : $.send(ToastProvider, toast.success({ ...said, title, ...(text === undefined ? {} : { description: text }) }))).evolve({ isBusy: false }),
      Failed: ({ what, why }) => $.send(ToastProvider, toast.error({ ...said, title: what, description: why })).evolve({ isBusy: false }),
      Refused: ({ where, why }) =>
        where === "removal" && !$.model.asksRemoval
          ? $.send(ToastProvider, toast.error({ ...said, title: `${displayName} was not removed`, description: why })).evolve({ isBusy: false })
          : $.evolve({ isBusy: false, refusal: { where, why } }),
    });
  },
  view: (h, model) => {
    const { provider } = h.props;
    const panel: Panel = { ...h.props, model, form: formOf(model.draft, provider) };
    const onEnter = PanelMessage.SaveAsked();
    return h.div.class("space-y-7").children(
      Head(h, panel),
      // They come when a worker tells of them. By their key the sections below stay as they are, with the field that somebody types in.
      Limits(h, panel)?.key("limits"),
      SignInSection(h, panel, onEnter),
      SettingsOfProvider(h, panel, onEnter),
      Models(h, panel),
      provider.isBuiltin ? null : Removal(h, panel),
      SaveBar(h, panel),
    );
  },
});
