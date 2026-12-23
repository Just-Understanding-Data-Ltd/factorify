import { infoForProtocol, PROVIDER_CATALOG } from "@factorify/provider-registry/catalog";
import { Schedule, Schema, Stream } from "effect";
import { Head, Subscription, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { TextField, SelectField, FormActions } from "@wb/components/ui/form-field";
import { PageTitle, RefreshButton } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shell/query-view";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@wb/components/ui/card";
import { FormModal } from "@wb/components/ui/form-modal";
import { Input } from "@wb/components/ui/input";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { type ProviderFormDraft, providerFormDraft } from "@wb/domain/provider-form";
import type { ProviderCredentialView } from "@wb/domain/types";
import { Icon } from "@wb/lib/icon";
import {
  BadgeCheckIcon,
  BotIcon,
  ExternalLinkIcon,
  LockKeyholeIcon,
  PlusIcon,
  Trash2Icon,
} from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";
import {
  CancelProviderOAuthCommand,
  ClearProviderKeyCommand,
  CreateProviderCommand,
  DeleteProviderCommand,
  ProvidersListQuery,
  StartProviderOAuthCommand,
  SubmitProviderOAuthCodeCommand,
  UpdateProviderCommand,
  answeredBy,
  refresh,
  loadedOr,
} from "@wb/queries";

const PROTOCOL_OPTIONS = PROVIDER_CATALOG.map(({ protocol, displayName }) => ({
  value: protocol,
  label: `${displayName} (${protocol})`,
}));

const AUTH_MODE_OPTIONS = [
  { value: "api_key", label: "BYOK API Key (Encrypted)" },
  { value: "oauth", label: "OAuth Subscription (CLI)" },
];

const oauthMethodForProtocol = (protocol: string): string => {
  if (protocol === "claude-agent-rpc") return "claudeai";
  if (protocol === "codex-app-server") return "chatgpt";
  if (protocol === "agy-stream-json") return "google";
  return "oauth";
};

const ProvidersMsg = UiSchema.TaggedEnum({
  SelectProvider: { providerId: Schema.String },
  SetAuthMode: { mode: Schema.Literals(["oauth", "api_key"]) },
  ApiKeyChanged: { value: Schema.String },
  BaseUrlChanged: { value: Schema.String },
  DefaultModelChanged: { value: Schema.String },
  HomePathChanged: { value: Schema.String },
  OAuthCodeChanged: { value: Schema.String },
  SaveProvider: { providerId: Schema.String },
  ClearApiKey: { providerId: Schema.String },
  DeleteProvider: { providerId: Schema.String },
  StartOAuth: { providerId: Schema.String, protocol: Schema.String },
  SubmitOAuthCode: { providerId: Schema.String, flowId: Schema.String },
  CancelOAuth: { providerId: Schema.String, flowId: Schema.String },
  OpenAddModal: {},
  CloseAddModal: {},
  AddIdChanged: { value: Schema.String },
  AddNameChanged: { value: Schema.String },
  AddProtocolChanged: { value: Schema.String },
  AddAuthModeChanged: { value: Schema.Literals(["oauth", "api_key"]) },
  AddApiKeyChanged: { value: Schema.String },
  AddBaseUrlChanged: { value: Schema.String },
  AddModelChanged: { value: Schema.String },
  AddHomePathChanged: { value: Schema.String },
  SubmitAddProvider: {},
  RefreshNow: {},
  PollTick: {},
  ProviderAdded: { providerId: Schema.String, displayName: Schema.String },
  Saved: { message: Schema.String },
  Done: { message: Schema.String },
  Failed: { error: Schema.String },
});

const ends = answeredBy((error) => ProvidersMsg.Failed({ error }));
const did = (message: string) => ProvidersMsg.Done({ message });

const SIGNING_IN: ReadonlySet<string> = new Set(["pending", "awaiting_url", "awaiting_code"]);
const pill = (tone: string, text: string) => ({ class: cn("h-5 text-[10px]", tone), text });
const statusOf = ({ authMode, hasApiKey, activeOAuthFlow, oauthStatus }: ProviderCredentialView) => {
  if (authMode === "api_key" && hasApiKey) return pill("bg-violet-500/15 text-violet-300 border-violet-500/35", "BYOK Key");
  if (activeOAuthFlow && SIGNING_IN.has(activeOAuthFlow.status)) return pill("bg-amber-500/15 text-amber-300 border-amber-500/35", "Signing In...");
  if (oauthStatus === "authenticated") return pill("bg-emerald-500/15 text-emerald-300 border-emerald-500/35", "OAuth Ready");
  if (oauthStatus === "unauthenticated") return pill("bg-zinc-800 text-zinc-400 border-zinc-700", "Not Signed In");
  return null;
};
const statusPill = <Msg>(h: Html.H<Msg>, provider: ProviderCredentialView) => {
  const status = statusOf(provider);
  return status
    ? Badge(h, { variant: "outline", class: status.class }).children(status.text)
    : Badge(h, { variant: "secondary", class: "h-5 text-[10px]" }).children("OAuth");
};

const NOTHING_TO_ADD = {
  addId: "",
  addName: "",
  addProtocol: "openai-compat",
  addAuthMode: "api_key" as const,
  addApiKey: "",
  addBaseUrl: "",
  addModel: "",
  addHomePath: "",
};

export const ProvidersPage = Html.component({
  name: "ProvidersSettingsPage",
  props: Schema.Struct({}),
  model: Schema.Struct({
    selectedId: Schema.String,
    draftProviderId: Schema.String,
    authMode: Schema.Literals(["oauth", "api_key"]),
    apiKeyInput: Schema.String,
    baseUrlInput: Schema.String,
    defaultModelInput: Schema.String,
    homePathInput: Schema.String,
    oauthCodeInput: Schema.String,
    busy: Schema.Boolean,
    addOpen: Schema.Boolean,
    addId: Schema.String,
    addName: Schema.String,
    addProtocol: Schema.String,
    addAuthMode: Schema.Literals(["oauth", "api_key"]),
    addApiKey: Schema.String,
    addBaseUrl: Schema.String,
    addModel: Schema.String,
    addHomePath: Schema.String,
  }),
  message: ProvidersMsg,
  queries: {
    providers: { query: ProvidersListQuery, args: () => ({}) },
  },
}).make({
  init: () => ({
    selectedId: "claude",
    draftProviderId: "",
    authMode: "oauth" as const,
    apiKeyInput: "",
    baseUrlInput: "",
    defaultModelInput: "",
    homePathInput: "",
    oauthCodeInput: "",
    busy: false,
    addOpen: false,
    ...NOTHING_TO_ADD,
  }),
  head: () => [Head.title("Providers | Factorify")],
  subscriptions: () => [
    Subscription.make(
      "workbench/ProvidersPoll",
      Stream.fromSchedule(Schedule.spaced("4 seconds")).pipe(Stream.map(() => ProvidersMsg.PollTick())),
    ),
  ],
  update: ($, message) => {
    const providers = loadedOr($.queries.providers, []);
    /** The form values that are live for a provider: the draft if it belongs to it, else its saved values. */
    const formDraft = (providerId: string) =>
      providerFormDraft($.model, providers.find((p) => p.providerId === providerId) ?? providers[0]);

    return ProvidersMsg.match(message, {
      SelectProvider: ({ providerId }) => {
        const target = providers.find((p) => p.providerId === providerId);
        return $.evolve({
          selectedId: providerId,
          draftProviderId: providerId,
          authMode: target?.authMode ?? "oauth",
          apiKeyInput: "",
          baseUrlInput: target?.baseUrl ?? "",
          defaultModelInput: target?.defaultModel ?? "",
          homePathInput: target?.homePath ?? "",
          oauthCodeInput: "",
        });
      },
      SetAuthMode: ({ mode }) => $.evolve({ ...formDraft($.model.selectedId), authMode: mode }),
      ApiKeyChanged: ({ value }) => $.evolve({ apiKeyInput: value }),
      BaseUrlChanged: ({ value }) => $.evolve({ ...formDraft($.model.selectedId), baseUrlInput: value }),
      DefaultModelChanged: ({ value }) => $.evolve({ ...formDraft($.model.selectedId), defaultModelInput: value }),
      HomePathChanged: ({ value }) => $.evolve({ ...formDraft($.model.selectedId), homePathInput: value }),
      OAuthCodeChanged: ({ value }) => $.evolve({ oauthCodeInput: value }),
      SaveProvider: ({ providerId }) => {
        const form = formDraft(providerId);
        return $.evolve({ busy: true }).run(
          UpdateProviderCommand.make({
            providerId,
            authMode: form.authMode,
            ...($.model.apiKeyInput.trim() ? { apiKey: $.model.apiKeyInput.trim() } : {}),
            baseUrl: form.baseUrlInput,
            defaultModel: form.defaultModelInput,
            homePath: form.homePathInput,
          }).pipe(ends(() => ProvidersMsg.Saved({ message: `Saved ${providerId} credentials` }))),
        );
      },
      ClearApiKey: ({ providerId }) =>
        $.evolve({ busy: true }).run(
          ClearProviderKeyCommand.make({ providerId }).pipe(ends(() => ProvidersMsg.Saved({ message: `Removed BYOK API key for ${providerId} (reverted to OAuth)` }))),
        ),
      DeleteProvider: ({ providerId }) =>
        $.evolve({ busy: true, selectedId: "claude", draftProviderId: "", apiKeyInput: "" }).run(
          DeleteProviderCommand.make({ providerId }).pipe(ends(() => did(`Deleted custom provider ${providerId}`))),
        ),
      StartOAuth: ({ providerId, protocol }) =>
        $.evolve({ busy: true, oauthCodeInput: "" }).run(
          StartProviderOAuthCommand.make({
            providerId,
            authMethod: oauthMethodForProtocol(protocol),
          }).pipe(ends(() => did(`Started OAuth sign-in for ${providerId}`))),
        ),
      SubmitOAuthCode: ({ providerId, flowId }) => {
        if (!$.model.oauthCodeInput.trim()) return $.model;
        return $.evolve({ busy: true }).run(
          SubmitProviderOAuthCodeCommand.make({
            providerId,
            flowId,
            code: $.model.oauthCodeInput.trim(),
          }).pipe(ends(() => did("Submitted one-time OAuth code to worker"))),
        );
      },
      CancelOAuth: ({ providerId, flowId }) =>
        $.evolve({ busy: true }).run(
          CancelProviderOAuthCommand.make({ providerId, flowId }).pipe(ends(() => did("Cancelled OAuth sign-in flow"))),
        ),
      OpenAddModal: () => $.evolve({ ...NOTHING_TO_ADD, addOpen: true }),
      CloseAddModal: () => $.evolve({ addOpen: false }),
      AddIdChanged: ({ value }) => $.evolve({ addId: value }),
      AddNameChanged: ({ value }) => $.evolve({ addName: value }),
      AddProtocolChanged: ({ value }) => $.evolve({ addProtocol: value }),
      AddAuthModeChanged: ({ value }) => $.evolve({ addAuthMode: value }),
      AddApiKeyChanged: ({ value }) => $.evolve({ addApiKey: value }),
      AddBaseUrlChanged: ({ value }) => $.evolve({ addBaseUrl: value }),
      AddModelChanged: ({ value }) => $.evolve({ addModel: value }),
      AddHomePathChanged: ({ value }) => $.evolve({ addHomePath: value }),
      SubmitAddProvider: () => {
        const providerId = $.model.addId.trim();
        const displayName = $.model.addName.trim() || providerId;
        if (!providerId) return $;
        return $.evolve({ busy: true }).run(
          CreateProviderCommand.make({
            providerId,
            displayName,
            protocol: $.model.addProtocol,
            authMode: $.model.addAuthMode,
            ...($.model.addApiKey.trim() ? { apiKey: $.model.addApiKey.trim() } : {}),
            ...($.model.addBaseUrl.trim() ? { baseUrl: $.model.addBaseUrl.trim() } : {}),
            ...($.model.addModel.trim() ? { defaultModel: $.model.addModel.trim() } : {}),
            ...($.model.addHomePath.trim() ? { homePath: $.model.addHomePath.trim() } : {}),
          }).pipe(ends(({ provider }) => ProvidersMsg.ProviderAdded({ providerId: provider.providerId, displayName: provider.displayName }))),
        );
      },
      RefreshNow: () => $.run(refresh("providers")),
      PollTick: () => (providers.some((p) => p.activeOAuthFlow !== null) ? $.run(refresh("providers")) : $.model),
      ProviderAdded: ({ providerId, displayName }) =>
        $.send(ToastProvider, toast.success({ id: `prov-added-${providerId}`, title: `Added provider ${displayName}` })).evolve({
          busy: false,
          addOpen: false,
          selectedId: providerId,
          draftProviderId: "",
          apiKeyInput: "",
          ...NOTHING_TO_ADD,
        }),
      Done: ({ message: text }) =>
        $.send(ToastProvider, toast.success({ id: `prov-${text}`, title: text })).evolve({ busy: false, oauthCodeInput: "" }),
      Saved: ({ message: text }) =>
        $.send(ToastProvider, toast.success({ id: `prov-${text}`, title: text })).evolve({
          busy: false,
          apiKeyInput: "",
          oauthCodeInput: "",
          draftProviderId: "",
        }),
      Failed: ({ error }) =>
        $.send(ToastProvider, toast.error({ id: "prov-fail", title: "Provider update failed", description: error })).evolve({
          busy: false,
        }),
    });
  },
  view: (h, model) =>
    QueryView(h, h.queries.providers, {
      errorTitle: "Unable to load provider settings",
      onRetry: ProvidersMsg.RefreshNow(),
      render: (providers) => {
        const selected = providers.find((p) => p.providerId === model.selectedId) ?? providers[0];
        const form = providerFormDraft(model, selected);
        const activeMode = form.authMode;
        const activeFlow = selected?.activeOAuthFlow ?? null;
        const signInElsewhere = selected && infoForProtocol(selected.protocol)?.signInElsewhere;
        const authModeTile = (
          mode: ProviderFormDraft["authMode"],
          tile: { readonly title: string; readonly text: string; readonly picked: string; readonly mark: View.Content<typeof ProvidersMsg.Type> },
        ) =>
          h.button
            .attr("type", "button")
            .class(cn("rounded-lg border p-3 text-left transition-colors", activeMode === mode ? tile.picked : "border-border/70 bg-zinc-900/50 hover:bg-zinc-900"))
            .on("click", () => ProvidersMsg.SetAuthMode({ mode }))
            .children(
              h.div.class("text-xs font-semibold text-foreground flex items-center justify-between").children(tile.title, activeMode === mode ? tile.mark : null),
              h.div.class("text-[11px] text-muted-foreground mt-1").children(tile.text),
            );

        return h.div.class("space-y-5").children(
          h.div.class("flex flex-wrap items-center justify-between gap-3").children(
            PageTitle(h, {
              title: "Providers & Authentication",
              text: "Sign in with 1-click OAuth (like T3 Code) or optionally store separate encrypted BYOK API keys per provider.",
              icon: LockKeyholeIcon,
              iconClass: "text-emerald-400",
            }),
            h.div.class("flex items-center gap-2").children(
              RefreshButton(h, ProvidersMsg.RefreshNow()),
              Button(h, { variant: "default", size: "xs" })
                .on("click", () => ProvidersMsg.OpenAddModal())
                .children(Icon(h, PlusIcon, { class: "size-3.5" }), "Add Provider"),
            ),
          ),

          h.div.class("grid grid-cols-1 lg:grid-cols-12 gap-4 items-start").children(
            Card(h, { size: "sm", class: "lg:col-span-4 bg-zinc-950/85 border-border/70" }).children(
              CardHeader(h, { class: "pb-2" }).children(
                CardTitle(h, { class: "text-xs font-semibold uppercase tracking-wider text-muted-foreground" }).children(
                  `Configured Providers (${providers.length})`,
                ),
              ),
              CardContent(h, { class: "p-2 space-y-1" }).children(
                providers.map((p) => {
                  const isSel = selected?.providerId === p.providerId;
                  return h.button
                    .key(p.providerId)
                    .attr("type", "button")
                    .class(
                      cn(
                        "w-full text-left rounded-lg px-3 py-2.5 transition-colors flex items-center justify-between gap-2",
                        isSel
                          ? "bg-accent text-accent-foreground ring-1 ring-border"
                          : "hover:bg-muted/50 text-foreground/90",
                      ),
                    )
                    .on("click", () => ProvidersMsg.SelectProvider({ providerId: p.providerId }))
                    .children(
                      h.div.class("min-w-0").children(
                        h.div.class("text-sm font-medium truncate flex items-center gap-1.5").children(
                          Icon(h, BotIcon, { class: "size-3.5 shrink-0 opacity-75" }),
                          p.displayName,
                        ),
                        h.div.class("text-[11px] font-mono text-muted-foreground truncate mt-0.5").children(
                          `${p.protocol}${p.oauthAccount ? ` · ${p.oauthAccount}` : ""}`,
                        ),
                      ),
                      statusPill(h, p),
                    );
                }),
              ),
            ),

            selected
              ? h.div.class("lg:col-span-8 space-y-4").children(
                  Card(h, { size: "sm", class: "bg-zinc-950/85 border-border/70" }).children(
                    CardHeader(h, { class: "pb-3" }).children(
                      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                        h.div.children(
                          CardTitle(h, { class: "text-base flex items-center gap-2" }).children(
                            selected.displayName,
                            statusPill(h, selected),
                          ),
                          CardDescription(h, { class: "text-xs font-mono mt-0.5" }).children(
                            `id: ${selected.providerId} · protocol: ${selected.protocol}`,
                          ),
                        ),
                        !selected.isBuiltin
                          ? Button(h, { variant: "destructive", size: "xs" })
                              .prop("disabled", model.busy)
                              .on("click", () => ProvidersMsg.DeleteProvider({ providerId: selected.providerId }))
                              .children(Icon(h, Trash2Icon, { class: "size-3.5" }), "Remove Provider")
                          : null,
                      ),
                    ),
                    CardContent(h, { class: "space-y-5" }).children(
                      h.div.class("space-y-2").children(
                        h.div.class("text-[11px] font-semibold uppercase tracking-wider text-muted-foreground").children(
                          "Authentication Mode",
                        ),
                        h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-2").children(
                          authModeTile("oauth", {
                            title: "OAuth Subscription (Recommended)",
                            text: "Uses your existing CLI subscription via OAuth. Credentials stay in the CLI native store.",
                            picked: "border-emerald-500/60 bg-emerald-500/10",
                            mark: Icon(h, BadgeCheckIcon, { class: "size-4 text-emerald-400" }),
                          }),
                          authModeTile("api_key", {
                            title: "BYOK API Key (Stored Separately)",
                            text: "Optional per-provider API key encrypted at rest with AES-256-GCM in a dedicated keyfile.",
                            picked: "border-violet-500/60 bg-violet-500/10",
                            mark: Icon(h, LockKeyholeIcon, { class: "size-4 text-violet-400" }),
                          }),
                        ),
                      ),

                      activeMode === "oauth" && signInElsewhere
                        ? h.div.class("rounded-lg border border-border/70 bg-zinc-900/40 p-4 text-[11px] text-muted-foreground").children(signInElsewhere)
                        : null,

                      activeMode === "oauth" && !signInElsewhere
                        ? h.div.class("rounded-lg border border-border/70 bg-zinc-900/40 p-4 space-y-3").children(
                            h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                              h.div.children(
                                h.div.class("text-xs font-semibold text-foreground").children("1-Click Browser OAuth Setup"),
                                h.div.class("text-[11px] text-muted-foreground").children(
                                  selected.oauthStatus === "authenticated"
                                    ? `Connected on worker${selected.oauthAccount ? ` (${selected.oauthAccount})` : ""}. Re-authenticate anytime without opening a terminal.`
                                    : "Starts the native CLI sign-in flow on your worker and surfaces the sign-in link right here.",
                                ),
                              ),
                              Button(h, {
                                variant: selected.oauthStatus === "authenticated" ? "outline" : "default",
                                size: "xs",
                              })
                                .prop("disabled", model.busy)
                                .on("click", () =>
                                  ProvidersMsg.StartOAuth({
                                    providerId: selected.providerId,
                                    protocol: selected.protocol,
                                  }),
                                )
                                .children(
                                  selected.oauthStatus === "authenticated" ? "Re-Authenticate OAuth" : "Sign In with OAuth",
                                ),
                            ),

                            activeFlow
                              ? h.div.class("rounded-md border border-amber-500/35 bg-amber-500/5 p-3 space-y-2.5").children(
                                  h.div.class("flex items-center justify-between gap-2").children(
                                    h.span.class("text-xs font-medium text-amber-200").children(
                                      activeFlow.detailMessage ?? "OAuth sign-in in progress...",
                                    ),
                                    Button(h, { variant: "ghost", size: "xs" })
                                      .on("click", () =>
                                        ProvidersMsg.CancelOAuth({
                                          providerId: selected.providerId,
                                          flowId: activeFlow.flowId,
                                        }),
                                      )
                                      .children("Cancel"),
                                  ),
                                  activeFlow.signInUrl
                                    ? h.div.class("flex flex-wrap items-center gap-2").children(
                                        h.a
                                          .attrs({
                                            href: activeFlow.signInUrl,
                                            target: "_blank",
                                            rel: "noopener noreferrer",
                                          })
                                          .class(
                                            "inline-flex items-center gap-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white",
                                          )
                                          .children(
                                            "Open Sign-In Page",
                                            Icon(h, ExternalLinkIcon, { class: "size-3.5" }),
                                          ),
                                        activeFlow.userCode
                                          ? Badge(h, {
                                              variant: "outline",
                                              class: "font-mono text-xs px-2.5 py-1 bg-zinc-900 border-amber-500/40 text-amber-200",
                                            }).children(`Code: ${activeFlow.userCode}`)
                                          : null,
                                      )
                                    : null,
                                  h.div.class("flex items-center gap-2").children(
                                    Input(h, {
                                      class: "h-8 text-xs font-mono bg-zinc-900",
                                      props: { value: model.oauthCodeInput },
                                      onUpdate: ({ value }) => ProvidersMsg.OAuthCodeChanged({ value }),
                                      }).attr("placeholder", "Paste one-time code from browser (if prompted)..."),
                                    Button(h, { variant: "secondary", size: "xs" })
                                      .prop("disabled", model.busy || !model.oauthCodeInput.trim())
                                      .on("click", () =>
                                        ProvidersMsg.SubmitOAuthCode({
                                          providerId: selected.providerId,
                                          flowId: activeFlow.flowId,
                                        }),
                                      )
                                      .children("Submit Code"),
                                  ),
                                )
                              : null,
                          )
                        : null,

                      activeMode === "api_key"
                        ? h.div.class("rounded-lg border border-violet-500/30 bg-violet-500/5 p-4 space-y-3").children(
                            h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                              h.div.children(
                                h.div.class("text-xs font-semibold text-foreground").children("Separate Encrypted API Key Vault"),
                                h.div.class("text-[11px] text-muted-foreground").children(
                                  "Encrypted with AES-256-GCM using ~/.config/factorify/secrets.key (0600). Strictly separate from OAuth & run manifests.",
                                ),
                              ),
                              selected.hasApiKey
                                ? h.div.class("flex items-center gap-2").children(
                                    Badge(h, {
                                      variant: "outline",
                                      class: "font-mono text-[11px] border-violet-500/40 text-violet-200",
                                    }).children(selected.keyHint ?? "Stored"),
                                    Button(h, { variant: "ghost", size: "xs" })
                                      .prop("disabled", model.busy)
                                      .on("click", () => ProvidersMsg.ClearApiKey({ providerId: selected.providerId }))
                                      .children(Icon(h, Trash2Icon, { class: "size-3" }), "Clear Key"),
                                  )
                                : null,
                            ),
                            h.div.class("space-y-1.5").children(
                              h.label.class("text-[11px] font-medium text-muted-foreground").children(
                                selected.hasApiKey ? "Rotate API Key (leave blank to keep stored key)" : "API Key",
                              ),
                              Input(h, {
                                class: "h-8 text-xs font-mono bg-zinc-900",
                                props: { value: model.apiKeyInput },
                                onUpdate: ({ value }) => ProvidersMsg.ApiKeyChanged({ value }),
                                }).attrs({ type: "password", placeholder: "Paste provider API key (never returned in plaintext after save)" }),
                            ),
                          )
                        : null,

                      h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                        TextField(h, { label: "Default Model", value: form.defaultModelInput, onChange: ProvidersMsg.DefaultModelChanged, placeholder: "e.g. sonnet, auto, gpt-5.4-codex", mono: true }),
                        activeMode === "api_key"
                          ? TextField(h, { label: "Custom Base URL (optional)", value: form.baseUrlInput, onChange: ProvidersMsg.BaseUrlChanged, placeholder: "https://openrouter.ai/api/v1", mono: true })
                          : TextField(h, { label: "Custom CLI Home Dir (multi-account OAuth)", value: form.homePathInput, onChange: ProvidersMsg.HomePathChanged, placeholder: "Leave blank for default CLI home", mono: true }),
                      ),

                      h.div.class("flex justify-end pt-1").children(
                        Button(h, { variant: "default", size: "sm" })
                          .prop("disabled", model.busy)
                          .on("click", () => ProvidersMsg.SaveProvider({ providerId: selected.providerId }))
                          .children("Save Provider Settings"),
                      ),
                    ),
                  ),
                )
              : null,
          ),

          FormModal(h, {
            open: model.addOpen,
            title: "Add Provider Instance",
            subtitle: "Register an extra OAuth account or BYOK OpenAI-compatible gateway.",
            icon: PlusIcon,
            onClose: ProvidersMsg.CloseAddModal(),
            body: h.div.class("space-y-3").children(
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                TextField(h, { label: "Provider ID", value: model.addId, onChange: ProvidersMsg.AddIdChanged, placeholder: "e.g. openrouter-fast or claude-team", mono: true }),
                TextField(h, { label: "Display Name", value: model.addName, onChange: ProvidersMsg.AddNameChanged, placeholder: "e.g. OpenRouter Fast" }),
              ),
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                SelectField(h, { label: "Protocol", value: model.addProtocol, onChange: ProvidersMsg.AddProtocolChanged, options: PROTOCOL_OPTIONS }),
                SelectField(h, {
                  label: "Auth Mode",
                  value: model.addAuthMode,
                  onChange: ({ value }) => ProvidersMsg.AddAuthModeChanged({ value: value === "oauth" ? "oauth" : "api_key" }),
                  options: AUTH_MODE_OPTIONS,
                }),
              ),
              model.addAuthMode === "api_key"
                ? TextField(h, { label: "API Key (stored encrypted separately)", value: model.addApiKey, onChange: ProvidersMsg.AddApiKeyChanged, placeholder: "sk-...", mono: true, secret: true })
                : TextField(h, { label: "Dedicated OAuth Home Path (optional)", value: model.addHomePath, onChange: ProvidersMsg.AddHomePathChanged, placeholder: "~/.claude-team", mono: true }),
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                TextField(h, { label: "Default Model", value: model.addModel, onChange: ProvidersMsg.AddModelChanged, placeholder: "e.g. gpt-4o-mini", mono: true }),
                TextField(h, { label: "Base URL (optional)", value: model.addBaseUrl, onChange: ProvidersMsg.AddBaseUrlChanged, placeholder: "https://openrouter.ai/api/v1", mono: true }),
              ),
            ),
            footer: FormActions(h, { onCancel: ProvidersMsg.CloseAddModal(), onSubmit: ProvidersMsg.SubmitAddProvider(), submit: "Add Provider", disabled: model.busy || !model.addId.trim() }),
          }),
        );
      },
    }),
});
