import { Schedule, Schema, Stream } from "effect";
import { Command, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@wb/components/ui/card";
import { FormModal } from "@wb/components/ui/form-modal";
import { Input } from "@wb/components/ui/input";
import { toast, ToastProvider } from "@wb/components/ui/sonner";
import { formatWorkbenchError } from "@wb/domain/errors";
import { type ProviderFormDraft, providerFormDraft } from "@wb/domain/provider-form";
import type { ProviderCredentialView } from "@wb/domain/types";
import { Icon } from "@wb/lib/icon";
import {
  BadgeCheckIcon,
  BotIcon,
  ExternalLinkIcon,
  LockKeyholeIcon,
  PlusIcon,
  RefreshCcwIcon,
  Trash2Icon,
} from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";
import {
  CancelProviderOAuthCommand,
  ClearProviderKeyCommand,
  CreateProviderCommand,
  DeleteProviderCommand,
  ProvidersListQuery,
  RefreshTagsCommand,
  StartProviderOAuthCommand,
  SubmitProviderOAuthCodeCommand,
  UpdateProviderCommand,
} from "@wb/queries";

const PROTOCOL_OPTIONS = [
  { value: "claude-agent-rpc", label: "Claude Code (claude-agent-rpc)" },
  { value: "codex-app-server", label: "Codex (codex-app-server)" },
  { value: "acp", label: "Antigravity (acp / agy)" },
  { value: "pi-rpc", label: "Pi Agent (pi-rpc)" },
  { value: "openai-compat", label: "OpenAI-Compatible HTTP" },
] as const;

const oauthMethodForProtocol = (protocol: string): string => {
  if (protocol === "claude-agent-rpc") return "claudeai";
  if (protocol === "codex-app-server") return "chatgpt";
  if (protocol === "acp") return "google";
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
  Done: { message: Schema.String },
  Failed: { error: Schema.String },
});

const statusPill = <Msg>(h: Html.H<Msg>, p: ProviderCredentialView) => {
  if (p.authMode === "api_key" && p.hasApiKey) {
    return Badge(h, {
      variant: "outline",
      class: "h-5 text-[10px] bg-violet-500/15 text-violet-300 border-violet-500/35",
    }).children("BYOK Key");
  }
  if (
    p.activeOAuthFlow &&
    (p.activeOAuthFlow.status === "pending" ||
      p.activeOAuthFlow.status === "awaiting_url" ||
      p.activeOAuthFlow.status === "awaiting_code")
  ) {
    return Badge(h, {
      variant: "outline",
      class: "h-5 text-[10px] bg-amber-500/15 text-amber-300 border-amber-500/35",
    }).children("Signing In...");
  }
  if (p.oauthStatus === "authenticated") {
    return Badge(h, {
      variant: "outline",
      class: "h-5 text-[10px] bg-emerald-500/15 text-emerald-300 border-emerald-500/35",
    }).children("OAuth Ready");
  }
  if (p.oauthStatus === "unauthenticated") {
    return Badge(h, {
      variant: "outline",
      class: "h-5 text-[10px] bg-zinc-800 text-zinc-400 border-zinc-700",
    }).children("Not Signed In");
  }
  return Badge(h, { variant: "secondary", class: "h-5 text-[10px]" }).children("OAuth");
};

const SELECT_CLASS =
  "h-8 w-full rounded-md border border-input bg-zinc-900 px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring";


/** The form values that are live for a provider: the draft if it belongs to it, else its saved values. */
const formDraft = (
  model: ProviderFormDraft,
  providers: ReadonlyArray<ProviderCredentialView>,
  providerId: string,
): ProviderFormDraft => providerFormDraft(model, providers.find((p) => p.providerId === providerId) ?? providers[0]);

const providersOf = (q: { readonly _tag: string; readonly value?: ReadonlyArray<ProviderCredentialView> }): ReadonlyArray<ProviderCredentialView> =>
  q._tag === "Success" && q.value ? q.value : [];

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
    addId: "",
    addName: "",
    addProtocol: "openai-compat",
    addAuthMode: "api_key" as const,
    addApiKey: "",
    addBaseUrl: "",
    addModel: "",
    addHomePath: "",
  }),
  subscriptions: () => [
    Subscription.make(
      "workbench/ProvidersPoll",
      Stream.fromSchedule(Schedule.spaced("4 seconds")).pipe(Stream.map(() => ProvidersMsg.PollTick())),
    ),
  ],
  update: ($, message) =>
    ProvidersMsg.match(message, {
      SelectProvider: ({ providerId }) => {
        const list = $.queries.providers._tag === "Success" ? $.queries.providers.value : [];
        const target = list.find((p) => p.providerId === providerId);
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
      SetAuthMode: ({ mode }) => $.evolve({ ...formDraft($.model, providersOf($.queries.providers), $.model.selectedId), authMode: mode }),
      ApiKeyChanged: ({ value }) => $.evolve({ apiKeyInput: value }),
      BaseUrlChanged: ({ value }) =>
        $.evolve({ ...formDraft($.model, providersOf($.queries.providers), $.model.selectedId), baseUrlInput: value }),
      DefaultModelChanged: ({ value }) =>
        $.evolve({ ...formDraft($.model, providersOf($.queries.providers), $.model.selectedId), defaultModelInput: value }),
      HomePathChanged: ({ value }) =>
        $.evolve({ ...formDraft($.model, providersOf($.queries.providers), $.model.selectedId), homePathInput: value }),
      OAuthCodeChanged: ({ value }) => $.evolve({ oauthCodeInput: value }),
      SaveProvider: ({ providerId }) => {
        const form = formDraft($.model, providersOf($.queries.providers), providerId);
        return $.evolve({ busy: true }).run(
          UpdateProviderCommand.make({
            providerId,
            authMode: form.authMode,
            ...($.model.apiKeyInput.trim() ? { apiKey: $.model.apiKeyInput.trim() } : {}),
            baseUrl: form.baseUrlInput,
            defaultModel: form.defaultModelInput,
            homePath: form.homePathInput,
          }).pipe(
            Command.match({
              onSuccess: () => ProvidersMsg.Done({ message: `Saved ${providerId} credentials` }),
              onFailure: (e) => ProvidersMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      ClearApiKey: ({ providerId }) =>
        $.evolve({ busy: true }).run(
          ClearProviderKeyCommand.make({ providerId }).pipe(
            Command.match({
              onSuccess: () =>
                ProvidersMsg.Done({ message: `Removed BYOK API key for ${providerId} (reverted to OAuth)` }),
              onFailure: (e) => ProvidersMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      DeleteProvider: ({ providerId }) =>
        $.evolve({ busy: true, selectedId: "claude", draftProviderId: "" }).run(
          DeleteProviderCommand.make({ providerId }).pipe(
            Command.match({
              onSuccess: () => ProvidersMsg.Done({ message: `Deleted custom provider ${providerId}` }),
              onFailure: (e) => ProvidersMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      StartOAuth: ({ providerId, protocol }) =>
        $.evolve({ busy: true, oauthCodeInput: "" }).run(
          StartProviderOAuthCommand.make({
            providerId,
            authMethod: oauthMethodForProtocol(protocol),
          }).pipe(
            Command.match({
              onSuccess: () => ProvidersMsg.Done({ message: `Started OAuth sign-in for ${providerId}` }),
              onFailure: (e) => ProvidersMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      SubmitOAuthCode: ({ providerId, flowId }) => {
        if (!$.model.oauthCodeInput.trim()) return $.model;
        return $.evolve({ busy: true }).run(
          SubmitProviderOAuthCodeCommand.make({
            providerId,
            flowId,
            code: $.model.oauthCodeInput.trim(),
          }).pipe(
            Command.match({
              onSuccess: () => ProvidersMsg.Done({ message: "Submitted one-time OAuth code to worker" }),
              onFailure: (e) => ProvidersMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      CancelOAuth: ({ providerId, flowId }) =>
        $.evolve({ busy: true }).run(
          CancelProviderOAuthCommand.make({ providerId, flowId }).pipe(
            Command.match({
              onSuccess: () => ProvidersMsg.Done({ message: "Cancelled OAuth sign-in flow" }),
              onFailure: (e) => ProvidersMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        ),
      OpenAddModal: () =>
        $.evolve({
          addOpen: true,
          addId: "",
          addName: "",
          addProtocol: "openai-compat",
          addAuthMode: "api_key" as const,
          addApiKey: "",
          addBaseUrl: "",
          addModel: "",
          addHomePath: "",
        }),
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
        if (!providerId) {
          return $.send(ToastProvider, toast.error({ id: "prov-err", title: "Provider ID is required" }));
        }
        return $.evolve({ busy: true, addOpen: false, selectedId: providerId, draftProviderId: "" }).run(
          CreateProviderCommand.make({
            providerId,
            displayName,
            protocol: $.model.addProtocol,
            authMode: $.model.addAuthMode,
            ...($.model.addApiKey.trim() ? { apiKey: $.model.addApiKey.trim() } : {}),
            ...($.model.addBaseUrl.trim() ? { baseUrl: $.model.addBaseUrl.trim() } : {}),
            ...($.model.addModel.trim() ? { defaultModel: $.model.addModel.trim() } : {}),
            ...($.model.addHomePath.trim() ? { homePath: $.model.addHomePath.trim() } : {}),
          }).pipe(
            Command.match({
              onSuccess: () => ProvidersMsg.Done({ message: `Added provider ${displayName}` }),
              onFailure: (e) => ProvidersMsg.Failed({ error: formatWorkbenchError(e) }),
            }),
          ),
        );
      },
      RefreshNow: () => $.run(RefreshTagsCommand.make({ scope: "all" }).pipe(Command.asNoop)),
      PollTick: () => {
        const list = $.queries.providers._tag === "Success" ? $.queries.providers.value : [];
        const hasActiveFlow = list.some((p) => p.activeOAuthFlow !== null);
        return hasActiveFlow ? $.run(RefreshTagsCommand.make({ scope: "all" }).pipe(Command.asNoop)) : $.model;
      },
      Done: ({ message: text }) =>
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
    }),
  view: (h, model) =>
    QueryView(h, h.queries.providers, {
      errorTitle: "Unable to load provider settings",
      onRetry: ProvidersMsg.RefreshNow(),
      render: (providers) => {
        const selected = providers.find((p) => p.providerId === model.selectedId) ?? providers[0];
        const form = providerFormDraft(model, selected);
        const activeMode = form.authMode;
        const baseUrlVal = form.baseUrlInput;
        const modelVal = form.defaultModelInput;
        const homeVal = form.homePathInput;
        const activeFlow = selected?.activeOAuthFlow ?? null;

        return h.div.class("space-y-5").children(
          h.div.class("flex flex-wrap items-center justify-between gap-3").children(
            h.div.children(
              h.h1.class("text-xl font-semibold tracking-tight flex items-center gap-2").children(
                Icon(h, LockKeyholeIcon, { class: "size-5 text-emerald-400" }),
                "Providers & Authentication",
              ),
              h.p.class("text-xs text-muted-foreground mt-0.5").children(
                "Sign in with 1-click OAuth (like T3 Code) or optionally store separate encrypted BYOK API keys per provider.",
              ),
            ),
            h.div.class("flex items-center gap-2").children(
              Button(h, { variant: "outline", size: "xs" })
                .on("click", () => ProvidersMsg.RefreshNow())
                .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" }), "Refresh"),
              Button(h, { variant: "default", size: "xs" })
                .on("click", () => ProvidersMsg.OpenAddModal())
                .children(Icon(h, PlusIcon, { class: "size-3.5" }), "Add Provider"),
            ),
          ),

          h.div.class("grid grid-cols-1 lg:grid-cols-12 gap-4 items-start").children(
            // Left: Provider List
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

            // Right: Selected Provider Settings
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
                      // Auth mode segmented switcher
                      h.div.class("space-y-2").children(
                        h.div.class("text-[11px] font-semibold uppercase tracking-wider text-muted-foreground").children(
                          "Authentication Mode",
                        ),
                        h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-2").children(
                          h.button
                            .attr("type", "button")
                            .class(
                              cn(
                                "rounded-lg border p-3 text-left transition-colors",
                                activeMode === "oauth"
                                  ? "border-emerald-500/60 bg-emerald-500/10"
                                  : "border-border/70 bg-zinc-900/50 hover:bg-zinc-900",
                              ),
                            )
                            .on("click", () => ProvidersMsg.SetAuthMode({ mode: "oauth" }))
                            .children(
                              h.div.class("text-xs font-semibold text-foreground flex items-center justify-between").children(
                                "OAuth Subscription (Recommended)",
                                activeMode === "oauth" ? Icon(h, BadgeCheckIcon, { class: "size-4 text-emerald-400" }) : null,
                              ),
                              h.div.class("text-[11px] text-muted-foreground mt-1").children(
                                "Uses your existing CLI subscription via OAuth. Credentials stay in the CLI native store.",
                              ),
                            ),
                          h.button
                            .attr("type", "button")
                            .class(
                              cn(
                                "rounded-lg border p-3 text-left transition-colors",
                                activeMode === "api_key"
                                  ? "border-violet-500/60 bg-violet-500/10"
                                  : "border-border/70 bg-zinc-900/50 hover:bg-zinc-900",
                              ),
                            )
                            .on("click", () => ProvidersMsg.SetAuthMode({ mode: "api_key" }))
                            .children(
                              h.div.class("text-xs font-semibold text-foreground flex items-center justify-between").children(
                                "BYOK API Key (Stored Separately)",
                                activeMode === "api_key" ? Icon(h, LockKeyholeIcon, { class: "size-4 text-violet-400" }) : null,
                              ),
                              h.div.class("text-[11px] text-muted-foreground mt-1").children(
                                "Optional per-provider API key encrypted at rest with AES-256-GCM in a dedicated keyfile.",
                              ),
                            ),
                        ),
                      ),

                      // OAuth Setup Panel (T3 Code flow)
                      activeMode === "oauth" && selected.protocol !== "openai-compat"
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

                      // Separate Encrypted BYOK API Key Panel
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

                      // Common model / endpoint / multi-account homePath overrides
                      h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                        h.div.class("space-y-1").children(
                          h.label.class("text-[11px] font-medium text-muted-foreground").children("Default Model"),
                          Input(h, {
                            class: "h-8 text-xs font-mono bg-zinc-900",
                            props: { value: modelVal },
                            onUpdate: ({ value }) => ProvidersMsg.DefaultModelChanged({ value }),
                            }).attr("placeholder", "e.g. sonnet, auto, gpt-5.4-codex"),
                        ),
                        h.div.class("space-y-1").children(
                          h.label.class("text-[11px] font-medium text-muted-foreground").children(
                            activeMode === "api_key"
                              ? "Custom Base URL (optional)"
                              : "Custom CLI Home Dir (multi-account OAuth)",
                          ),
                          activeMode === "api_key"
                            ? Input(h, {
                                class: "h-8 text-xs font-mono bg-zinc-900",
                                props: { value: baseUrlVal },
                                onUpdate: ({ value }) => ProvidersMsg.BaseUrlChanged({ value }),
                                }).attr("placeholder", "https://openrouter.ai/api/v1")
                            : Input(h, {
                                class: "h-8 text-xs font-mono bg-zinc-900",
                                props: { value: homeVal },
                                onUpdate: ({ value }) => ProvidersMsg.HomePathChanged({ value }),
                                }).attr("placeholder", "Leave blank for default CLI home"),
                        ),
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

          // Standardized FormModal for "+ Add Provider"
          FormModal(h, {
            open: model.addOpen,
            title: "Add Provider Instance",
            subtitle: "Register an extra OAuth account or BYOK OpenAI-compatible gateway.",
            icon: PlusIcon,
            onClose: ProvidersMsg.CloseAddModal(),
            body: h.div.class("space-y-3").children(
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] font-medium text-muted-foreground").children("Provider ID"),
                  Input(h, {
                    class: "h-8 text-xs font-mono bg-zinc-900",
                    props: { value: model.addId },
                    onUpdate: ({ value }) => ProvidersMsg.AddIdChanged({ value }),
                    }).attr("placeholder", "e.g. openrouter-fast or claude-team"),
                ),
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] font-medium text-muted-foreground").children("Display Name"),
                  Input(h, {
                    class: "h-8 text-xs bg-zinc-900",
                    props: { value: model.addName },
                    onUpdate: ({ value }) => ProvidersMsg.AddNameChanged({ value }),
                    }).attr("placeholder", "e.g. OpenRouter Fast"),
                ),
              ),
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] font-medium text-muted-foreground").children("Protocol"),
                  h.select
                    .class(SELECT_CLASS)
                    .prop("value", model.addProtocol)
                    .on("change", ({ value }) => ProvidersMsg.AddProtocolChanged({ value }))
                    .children(
                      PROTOCOL_OPTIONS.map((opt) =>
                        h.option.key(opt.value).attr("value", opt.value).children(opt.label),
                      ),
                    ),
                ),
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] font-medium text-muted-foreground").children("Auth Mode"),
                  h.select
                    .class(SELECT_CLASS)
                    .prop("value", model.addAuthMode)
                    .on("change", ({ value }) => ProvidersMsg.AddAuthModeChanged({ value: value === "oauth" ? "oauth" : "api_key" }))
                    .children(
                      h.option.attr("value", "api_key").children("BYOK API Key (Encrypted)"),
                      h.option.attr("value", "oauth").children("OAuth Subscription (CLI)"),
                    ),
                ),
              ),
              model.addAuthMode === "api_key"
                ? h.div.class("space-y-1").children(
                    h.label.class("text-[11px] font-medium text-muted-foreground").children(
                      "API Key (stored encrypted separately)",
                    ),
                    Input(h, {
                      class: "h-8 text-xs font-mono bg-zinc-900",
                      props: { value: model.addApiKey },
                      onUpdate: ({ value }) => ProvidersMsg.AddApiKeyChanged({ value }),
                      }).attrs({ type: "password", placeholder: "sk-..." }),
                  )
                : h.div.class("space-y-1").children(
                    h.label.class("text-[11px] font-medium text-muted-foreground").children(
                      "Dedicated OAuth Home Path (optional)",
                    ),
                    Input(h, {
                      class: "h-8 text-xs font-mono bg-zinc-900",
                      props: { value: model.addHomePath },
                      onUpdate: ({ value }) => ProvidersMsg.AddHomePathChanged({ value }),
                      }).attr("placeholder", "~/.claude-team"),
                  ),
              h.div.class("grid grid-cols-1 sm:grid-cols-2 gap-3").children(
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] font-medium text-muted-foreground").children("Default Model"),
                  Input(h, {
                    class: "h-8 text-xs font-mono bg-zinc-900",
                    props: { value: model.addModel },
                    onUpdate: ({ value }) => ProvidersMsg.AddModelChanged({ value }),
                    }).attr("placeholder", "e.g. gpt-4o-mini"),
                ),
                h.div.class("space-y-1").children(
                  h.label.class("text-[11px] font-medium text-muted-foreground").children("Base URL (optional)"),
                  Input(h, {
                    class: "h-8 text-xs font-mono bg-zinc-900",
                    props: { value: model.addBaseUrl },
                    onUpdate: ({ value }) => ProvidersMsg.AddBaseUrlChanged({ value }),
                    }).attr("placeholder", "https://openrouter.ai/api/v1"),
                ),
              ),
            ),
            footer: h.div.class("flex items-center justify-end gap-2").children(
              Button(h, { variant: "ghost", size: "xs" })
                .on("click", () => ProvidersMsg.CloseAddModal())
                .children("Cancel"),
              Button(h, { variant: "default", size: "xs" })
                .prop("disabled", model.busy || !model.addId.trim())
                .on("click", () => ProvidersMsg.SubmitAddProvider())
                .children("Add Provider"),
            ),
          }),
        );
      },
    }),
});
