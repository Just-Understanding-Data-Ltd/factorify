/** How a provider is paid for: with an account that somebody signs in to, step by step, or with an API key. */
import { infoForProtocol, settingsForProtocol } from "@factorify/provider-registry/catalog";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { makeRadioGroup } from "effect/ui/kit";
import { CopyButton } from "@wb/components/shared/copy-button";
import { SettingsRow, SettingsSection } from "@wb/components/shared/settings-section";
import { Button } from "@wb/components/ui/button";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { BaseUrl, CONTROL } from "@wb/features/providers/components/settings";
import { type Panel, PanelMessage } from "@wb/features/providers/panel";
import { AuthModeSchema } from "@wb/features/providers/provider-form";
import { hostOf } from "@wb/features/providers/standing";
import { Icon } from "@wb/lib/icon";
import { CheckIcon, CircleCheckIcon, ExternalLinkIcon, Loader2Icon } from "@wb/lib/icons";
import type { ProviderCredentialView } from "@wb/lib/types";
import { cn } from "@wb/lib/utils";

type SignIn = NonNullable<ProviderCredentialView["activeOAuthFlow"]>;
type Content = View.Input<PanelMessage>;

export const Ways = makeRadioGroup({ value: AuthModeSchema });

const WAYS = [
  { value: "oauth", title: "Subscription", text: "Sign in with an account that you already pay for." },
  { value: "api_key", title: "API key", text: "Give it a key, and pay for what it uses." },
] as const;

const WayChoice = (h: Html.H<PanelMessage>, chosen: typeof AuthModeSchema.Type) =>
  Ways(h, {
    props: { value: chosen, items: WAYS.map(({ value }) => ({ value })) },
    onEmit: { Picked: ({ value }) => PanelMessage.Changed({ change: { authMode: value } }) },
    view: (group) =>
      group.root(h.div.attr("aria-label", "How it is paid for").class("grid gap-2 p-3 sm:grid-cols-2")).children(
        WAYS.map(({ value, title, text }) =>
          group
            .radio({
              element: h.button.class(
                "group flex items-start gap-3 rounded-lg px-3 py-2.5 text-left ring-1 ring-border/70 transition-colors outline-none ring-inset hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring data-checked:bg-foreground/[0.06] data-checked:ring-foreground/40",
              ),
              value,
            })
            .children(
              h.span
                .class("mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-muted-foreground/60 group-data-checked:border-foreground group-data-checked:bg-foreground")
                .children(h.span.class("size-1.5 rounded-full bg-background opacity-0 group-data-checked:opacity-100")),
              h.span.class("min-w-0 space-y-0.5").children(
                h.span.class("block text-sm font-medium text-foreground").children(title),
                h.span.class("block text-xs leading-relaxed text-muted-foreground").children(text),
              ),
            ),
        ),
      ),
  });

/** Text in which the commands stand between backticks. */
const withCommands = (h: Html.H<PanelMessage>, text: string) =>
  text.split("`").map((part, index) =>
    index % 2 === 0 ? part : h.code.key(String(index)).class("rounded bg-foreground/[0.08] px-1 py-0.5 font-mono text-[0.92em] text-foreground [overflow-wrap:anywhere]").children(part),
  );

const Problem = (h: Html.H<PanelMessage>, text: string) => h.p.attr("role", "alert").class("text-xs leading-relaxed text-red-300 [overflow-wrap:anywhere]").children(withCommands(h, text));

/** The machine that a sign-in is for: the one a person picked, while it is there, or the first that has the agent. */
export const machineFor = ({ withAgent, model }: Pick<Panel, "withAgent" | "model">) => withAgent.find(({ workerId }) => workerId === model.workerId) ?? withAgent[0];

const Where = (h: Html.H<PanelMessage>, panel: Panel) => {
  const underWay = panel.provider.activeOAuthFlow;
  const machine = underWay ? panel.machines.find(({ workerId }) => workerId === underWay.workerId) : machineFor(panel);
  if (machine === undefined) return null;
  if (underWay || panel.withAgent.length === 1) return h.span.class("text-xs text-muted-foreground").children(`On ${machine.name}`);
  return NativeSelect(h, { size: "sm", class: "max-w-48 text-xs", value: machine.workerId, onChange: ({ value }) => PanelMessage.MachinePicked({ workerId: value }) })
    .attr("aria-label", "Machine to sign in on")
    .children(nativeSelectOptions(h, panel.withAgent.map(({ workerId, name }) => ({ value: workerId, label: `On ${name}` }))));
};

/** What has to be done before anybody can sign in. */
const whatFirst = ({ provider, machines, withAgent }: Panel): string | undefined => {
  if (machines.length === 0) return "Start a worker first: an agent signs in on the machine that it runs on.";
  if (!provider.enabled && withAgent.length === 0) return "Turn it on first.";
  const [only, ...others] = machines;
  return withAgent.length === 0 ? `Install ${infoForProtocol(provider.protocol)?.displayName ?? "its agent"} on ${only && others.length === 0 ? only.name : "the machine of a worker"} first.` : undefined;
};

/** Who is signed in, and the way to sign in. */
const Account = (h: Html.H<PanelMessage>, panel: Panel) => {
  const { provider, model } = panel;
  const isSignedIn = provider.oauthStatus === "authenticated";
  const failure = model.refusal?.where === "sign-in" ? model.refusal.why : provider.failedOAuthFlow ? (provider.failedOAuthFlow.detailMessage ?? "The last sign-in failed.") : undefined;
  const first = whatFirst(panel);
  const machine = machineFor(panel);
  const name = infoForProtocol(provider.protocol)?.displayName ?? provider.displayName;
  const title = isSignedIn
    ? [Icon(h, CircleCheckIcon, { class: "size-4 shrink-0 text-emerald-400" }), h.span.class("[overflow-wrap:anywhere]").children(provider.oauthAccount?.includes("@") ? provider.oauthAccount : "Signed in")]
    : first !== undefined
      ? "Nobody can sign in yet"
      : provider.oauthStatus === "unauthenticated"
        ? "Nobody is signed in"
        : "It is not known who is signed in";
  const text = isSignedIn
    ? "Change the account by signing in with another one."
    : (first ?? `The sign-in page of ${name} opens in this browser. The account is kept on ${machine?.name ?? "the machine"}, not here.`);
  return SettingsRow(h, {
    title,
    text: [
      failure === undefined ? null : h.span.attr("role", "alert").class("mb-1 block text-red-300 [overflow-wrap:anywhere]").children(withCommands(h, failure)),
      isSignedIn && first ? first : text,
    ],
    control: Button(h, { variant: isSignedIn ? "outline" : "default", size: "sm", props: { disabled: model.isBusy || first !== undefined } })
      .on("click", PanelMessage.SignInAsked())
      .children(provider.failedOAuthFlow ? "Try again" : isSignedIn ? "Change account" : "Sign in"),
  });
};

type StepState = "done" | "now" | "busy" | "later";

/** One step of the sign-in. Those that are done and the one that is next are lit. */
const Step = (h: Html.H<PanelMessage>, number: number, step: { readonly title: string; readonly state: StepState; readonly text?: string | undefined; readonly body?: Content }) => {
  const isNow = step.state === "now" || step.state === "busy";
  const mark = {
    done: Icon(h, CheckIcon, { class: "size-3.5" }),
    busy: Icon(h, Loader2Icon, { class: "size-3.5 animate-spin" }),
    now: String(number),
    later: String(number),
  }[step.state];
  return h.li
    .key(String(number))
    .attrs(isNow ? { "aria-current": "step" } : {})
    .class("group/step relative flex gap-3 pb-5 last:pb-0")
    .children(
      h.span.class("absolute top-7 bottom-1 left-3 w-px -translate-x-1/2 bg-border group-last/step:hidden"),
      h.span
        .attr("aria-hidden", "true")
        .class(
          cn("flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums", {
            "bg-emerald-500/15 text-emerald-400": step.state === "done",
            "bg-foreground text-background": isNow,
            "bg-foreground/[0.07] text-muted-foreground": step.state === "later",
          }),
        )
        .children(mark),
      h.div.class("min-w-0 flex-1 space-y-2 pt-0.5").children(
        h.div.children(
          h.p.class(cn("text-sm font-medium", isNow ? "text-foreground" : "text-muted-foreground")).children(step.title),
          step.text ? h.p.class("mt-0.5 text-xs leading-relaxed text-muted-foreground").children(withCommands(h, step.text)) : null,
        ),
        step.body ?? null,
      ),
    );
};

/** What is under way, as steps that light up one after the other. */
const Steps = (h: Html.H<PanelMessage>, panel: Panel, signIn: SignIn) => {
  const { provider, machines, model } = panel;
  const { flowId, signInUrl, userCode, hasSubmittedCode } = signIn;
  const machine = machines.find(({ workerId }) => workerId === signIn.workerId)?.name;
  const wasOpened = hasSubmittedCode || model.openedFlowId === flowId;
  const takesCode = signIn.status === "awaiting_code" && userCode === null && !hasSubmittedCode;
  const after = (done: boolean): StepState => (done ? "done" : wasOpened ? "now" : "later");

  const toOpen = signInUrl === null
    ? { title: signIn.status === "pending" ? `Waiting for ${machine ?? "a worker"}` : "Waiting for the sign-in page", state: "busy" as const, text: "This takes a few seconds." }
    : {
        title: "Open the sign-in page",
        state: wasOpened ? ("done" as const) : ("now" as const),
        body: h.div.class("flex flex-wrap items-center gap-1").children(
          h.a
            .attrs({ href: signInUrl, target: "_blank", rel: "noopener noreferrer" })
            .class(
              cn(
                "inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[0.8rem] font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                wasOpened ? "border-input bg-input/30 hover:bg-input/50" : "border-transparent bg-primary text-primary-foreground hover:bg-primary/80",
              ),
            )
            .on("click", PanelMessage.PageOpened({ flowId }))
            .children(`Open ${hostOf(signInUrl)}`, Icon(h, ExternalLinkIcon, { class: "size-3.5" })),
          CopyButton(h, { key: "link", props: { label: "Copy the link", text: signInUrl } }),
        ),
      };
  const toSignIn = userCode === null
    ? { title: "Sign in there", state: after(hasSubmittedCode), text: `Choose the account that ${provider.displayName} is to use.` }
    : {
        title: "Enter this code there",
        state: after(false),
        body: h.div.class("flex items-center gap-1").children(
          h.span.class("rounded-lg bg-foreground/[0.06] px-3 py-1.5 font-mono text-base font-semibold tracking-wider select-all").children(userCode),
          CopyButton(h, { key: "code", props: { label: "Copy the code", text: userCode } }),
        ),
      };
  const toPaste = {
    title: "Paste the code, if you are given one",
    state: hasSubmittedCode ? ("done" as const) : ("later" as const),
    body: takesCode
      ? h.form
          .on("submit", PanelMessage.CodeGiven({ flowId }))
          .class("flex max-w-md items-center gap-2")
          .children(
            Input(h, { class: "font-mono", props: { value: model.code }, onUpdate: ({ value }) => PanelMessage.CodeTyped({ code: value }) }).attrs({ "aria-label": "Code from the sign-in page", autocomplete: "off", spellcheck: "false" }),
            Button(h, { variant: "outline", props: { type: "submit", disabled: model.isBusy || !model.code.trim() } }).children("Continue"),
          )
      : null,
  };
  const toFinish = hasSubmittedCode ? { title: "Checking the code…", state: "busy" as const } : { title: "Done", state: "later" as const, text: "This page sees by itself when you are signed in." };

  return h.div.class("space-y-4 px-3 py-4 sm:px-4").children(
    h.ol.attr("aria-label", "Signing in").children([toOpen, toSignIn, ...(userCode === null ? [toPaste] : []), toFinish].map((step, index) => Step(h, index + 1, step))),
    model.refusal?.where === "sign-in" ? Problem(h, model.refusal.why) : null,
    Button(h, { variant: "outline", size: "sm", class: "ml-9", props: { disabled: model.isBusy } }).on("click", PanelMessage.SignInCancelled({ flowId })).children("Cancel"),
  );
};

const ApiKey = (h: Html.H<PanelMessage>, { provider, model, form }: Panel, onEnter: PanelMessage) =>
  SettingsRow(h, {
    title: "API key",
    text: provider.hasApiKey
      ? ["The saved key ends in ", h.span.class("font-mono text-foreground").children(provider.keyHint ?? "…"), ". Type another one to replace it."]
      : "It is stored encrypted, and nobody can read it here again.",
    control: [
      Input(h, { class: CONTROL, props: { value: form.apiKey }, onUpdate: ({ value }) => PanelMessage.Changed({ change: { apiKey: value } }) })
        .attrs({ "aria-label": "API key", type: "password", autocomplete: "off", placeholder: provider.hasApiKey ? "New key" : "Paste the key" })
        .on("keydown", ({ key }) => (key === "Enter" ? onEnter : undefined)),
      provider.hasApiKey ? Button(h, { variant: "ghost", size: "sm", props: { disabled: model.isBusy } }).on("click", PanelMessage.KeyRemovalAsked()).children("Remove key") : null,
    ],
  });

export const SignInSection = (h: Html.H<PanelMessage>, panel: Panel, onEnter: PanelMessage) => {
  const { provider, form } = panel;
  const { takesApiKey, takesSignIn } = settingsForProtocol(provider.protocol);
  const elsewhere = infoForProtocol(provider.protocol)?.signInElsewhere;
  const isByAccount = form.authMode === "oauth";
  return SettingsSection(
    h,
    { title: takesSignIn ? "Sign-in" : "Connection", action: isByAccount && elsewhere === undefined ? Where(h, panel) : null },
    takesSignIn ? null : BaseUrl(h, panel, onEnter),
    takesApiKey && takesSignIn ? WayChoice(h, form.authMode) : null,
    !isByAccount
      ? ApiKey(h, panel, onEnter)
      : elsewhere !== undefined
        ? h.p.class("px-3 py-3 text-sm leading-relaxed text-muted-foreground sm:px-4").children(withCommands(h, elsewhere))
        : provider.activeOAuthFlow
          ? Steps(h, panel, provider.activeOAuthFlow)
          : Account(h, panel),
  );
};
