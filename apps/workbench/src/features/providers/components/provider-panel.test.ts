import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { describe, it } from "vitest";
import { toast, ToastProvider } from "../../../components/ui/sonner";
import type { ProviderCredentialView } from "../../../lib/types";
import { anyAnswer, button, escaped } from "../../../testing";
import { busy, limitsLeft, providerView, signInFlow, WEEKLY } from "../../../testing/fixtures";
import {
  CancelProviderOAuthCommand,
  ClearProviderKeyCommand,
  DeleteProviderCommand,
  StartProviderOAuthCommand,
  SubmitProviderOAuthCodeCommand,
  UpdateProviderCommand,
} from "../queries";
import type { Machine } from "../standing";
import { ProviderPanel } from "./provider-panel";
import { Ways } from "./sign-in";

const studio: Machine = { workerId: "w1", name: "studio", agents: ["claude"], lastSeenAt: "2026-12-21T08:00:00Z" };
const laptop: Machine = { ...studio, workerId: "w2", name: "laptop" };

const label = (name: string) => HtmlLocator.label(name);
const claude = (over: Partial<ProviderCredentialView> = {}) => providerView("claude", { displayName: "Claude Code", protocol: "claude-agent-rpc", authMode: "oauth", oauthStatus: "unauthenticated", ...over });
const open = (provider: ProviderCredentialView, on: { readonly machines?: ReadonlyArray<Machine>; readonly withAgent?: ReadonlyArray<Machine> } = {}) => {
  const machines = on.machines ?? on.withAgent ?? [studio];
  return HtmlScene.start(ProviderPanel, { provider, standing: { text: "Not signed in", state: "needs-you" }, machines, withAgent: on.withAgent ?? machines, now: null });
};
const updates = (changes: Omit<Parameters<typeof UpdateProviderCommand.make>[0], "providerId">) => UpdateProviderCommand.make({ providerId: "claude", ...changes }).pipe(anyAnswer);

describe("the settings of one provider", () => {
  const saved = { baseUrl: "https://api.example.com", defaultModel: "sonnet", homePath: "/h" };

  // Saved right after the page loaded, a new key once cleared the model, base URL and folder, and switched to a sign-in.
  it("keep what they were when only a key is typed", () => {
    open(claude({ ...saved, authMode: "api_key", hasApiKey: true }))
      .type(label("API key"), "a-new-key")
      .click(button("Save"))
      .expectHas(updates({ apiKey: "a-new-key" }));
  });

  it("can be saved only once something was changed, and forget what was typed when it is discarded", () => {
    open(claude(saved))
      .expect(button("Save")).toBeAbsent()
      .type(label("Settings folder"), "/other")
      .click(button("Discard"))
      .expect(label("Settings folder")).toHaveValue("/h")
      .expect(button("Save")).toBeAbsent();
  });

  it("are saved with Enter too", () => {
    open(claude(saved)).type(label("Settings folder"), "/other").keydown(label("Settings folder"), "Enter").expectHas(updates({ homePath: "/other" }));
  });

  it("stay as they were typed when the control plane refuses them, with its reason", () => {
    open(claude({ authMode: "api_key", hasApiKey: true }))
      .type(label("API key"), "a-key")
      .click(button("Save"))
      .expect(button("Save")).toBeDisabled()
      .fail(UpdateProviderCommand, busy)
      .expect(HtmlLocator.role("alert")).toHaveText("Busy")
      .expect(label("API key")).toHaveValue("a-key")
      .click(button("Save"))
      .resolve(UpdateProviderCommand, { provider: claude() })
      .expect(label("API key")).toHaveValue("")
      .expect(button("Save")).toBeAbsent();
  });

  it("keep what was typed while others of them were being saved", () => {
    open(claude({ ...saved, authMode: "api_key", hasApiKey: true }))
      .type(label("API key"), "a-key")
      .type(label("Default model"), "opus")
      .click(button("Save")).keepPending(UpdateProviderCommand)
      .type(label("Default model"), "opus-next")
      .type(label("Settings folder"), "/other")
      .resolve(UpdateProviderCommand, { provider: claude() })
      .sent(ToastProvider, toast.success({ id: "provider-claude", title: "Claude Code was saved" }))
      .expect(label("API key")).toHaveValue("")
      .expect(label("Default model")).toHaveValue("opus-next")
      .expect(label("Settings folder")).toHaveValue("/other")
      .click(button("Save"))
      .expectHas(updates({ defaultModel: "opus-next", homePath: "/other" }));
  });

  it("cannot be saved while something is missing, and say what", () => {
    open(claude())
      .childEmit(Ways, { _tag: "Picked", value: "api_key" })
      .expect(Locator.text("Give the API key first.")).toExist()
      .expect(button("Save")).toBeDisabled()
      .type(label("API key"), "a-key")
      .click(button("Save"))
      .expectHas(updates({ authMode: "api_key", apiKey: "a-key" }));
  });

  // With a key and a base URL, an agent that only speaks to its own vendor refuses to run.
  it("ask for a base URL only where one is used, or to take out one that was saved", () => {
    const team = (protocol: string, baseUrl: string | null) => open(claude({ protocol, authMode: "api_key", hasApiKey: true, baseUrl })).expect(label("Base URL"));
    for (const protocol of ["claude-agent-rpc", "codex-app-server", "openai-compat"]) team(protocol, null).toExist();
    team("pi-rpc", null).toBeAbsent();
    team("pi-rpc", "https://gateway.test").toHaveValue("https://gateway.test");
    open(claude()).expect(label("Base URL")).toBeAbsent();
  });

  // A service is nothing without either of them.
  it("ask for the address and the key of a service together", () => {
    const connection = (protocol: string) => open(claude({ protocol, authMode: "api_key" })).expect(HtmlLocator.role("heading", { name: "Connection" }));
    connection("openai-compat").toExist();
    connection("claude-agent-rpc").toBeAbsent();
    open(claude({ protocol: "openai-compat" }))
      .type(label("Base URL"), "https://service.test/v1")
      .type(label("API key"), "a-key")
      .click(button("Save"))
      .expectHas(updates({ authMode: "api_key", apiKey: "a-key", baseUrl: "https://service.test/v1" }));
  });

  it("ask for a settings folder only where one is used", () => {
    const folder = (protocol: string, homePath: string | null = null) => open(claude({ protocol, homePath })).expect(label("Settings folder"));
    folder("claude-agent-rpc").toExist();
    folder("agy-stream-json").toBeAbsent();
    folder("agy-stream-json", "/h").toHaveValue("/h");
    folder("openai-compat").toBeAbsent();
  });

  it("offer the models that the agent said it has, and any other by its name", () => {
    const models = [{ id: "sonnet", label: "Sonnet" }, { id: "opus", label: "Opus" }];
    const offered = { models, fallbackOptions: [], reportedAt: "2026-12-21T07:00:00Z", workerId: "w1" };
    open(claude({ defaultModel: "sonnet", offered }))
      .expect(label("Default model")).toHaveValue("sonnet")
      .change(label("Default model"), "opus")
      .click(button("Save"))
      .expectHas(updates({ defaultModel: "opus" }));
    open(claude({ defaultModel: "sonnet", offered }))
      .change(label("Default model"), "another model")
      .expect(button("Save")).toBeDisabled()
      .type(label("Name of the model"), "claude-next")
      .click(button("Save"))
      .expectHas(updates({ defaultModel: "claude-next" }));
    // Nothing to choose from: its name is typed. "auto" is no name of a model.
    open(claude({ defaultModel: "auto" })).expect(label("Default model")).toHaveValue("").type(label("Default model"), "opus").click(button("Save")).expectHas(updates({ defaultModel: "opus" }));
  });

  it("show that a key is saved and how it ends, and can take it out", () => {
    open(claude({ authMode: "api_key", hasApiKey: true, keyHint: "••••1234" }))
      .expect(Locator.text("••••1234")).toExist()
      .click(button("Remove key"))
      .expectHas(ClearProviderKeyCommand.make({ providerId: "claude" }).pipe(anyAnswer));
    open(claude({ authMode: "api_key" })).expect(button("Remove key")).toBeAbsent();
  });

  it("keep back a part of its limits, where it has any or that was set", () => {
    const field = label("Reserve in percent");
    const reserve = { floorPct: 5, isOwn: false, isKept: false };
    open(claude({ reserve })).expect(field).toBeAbsent();
    open(claude({ reserve: { ...reserve, isOwn: true } })).expect(field).toHaveValue("5");
    open(claude({ reserve, remaining: limitsLeft([WEEKLY]) }))
      .expect(Locator.text("It counts once pacing is turned on")).toExist()
      .type(field, "20")
      .click(button("Save"))
      .expectHas(updates({ reserveFloorPct: 20 }));
    open(claude({ reserve: { ...reserve, isOwn: true } }))
      .click(HtmlLocator.role("switch", { name: "Stop at the reserve" }))
      .click(button("Save"))
      .expectHas(updates({ stopAtReserve: true }));
  });

  it("say what is left of its limits, where it has any", () => {
    const limits = label("Limits of Claude Code");
    open(claude()).expect(limits).toBeAbsent();
    open(claude({ remaining: limitsLeft([WEEKLY]) })).expect(limits).toHaveText(/50% left/);
  });

  it("turn it off at once, and say what that does", () => {
    const use = HtmlLocator.role("switch", { name: "Use Claude Code" });
    open(claude(saved)).click(use).expectHas(updates({ enabled: false }));
    open(claude({ enabled: false })).expect(Locator.text("No factory can run it until you turn it on.")).toExist().click(use).expectHas(updates({ enabled: true }));
  });

  it("have the workers look again, unless there are none", () => {
    const asked = (machines: ReadonlyArray<Machine>) => open(claude(), { machines }).click(button("Check again")).expectHas(updates({})).resolve(UpdateProviderCommand, { provider: claude() });
    asked([studio]).sent(ToastProvider, toast.success({ id: "provider-claude", title: "studio looks again", description: "What it finds shows here in a few seconds." }));
    asked([studio, laptop]).sent(ToastProvider, toast.success({ id: "provider-claude", title: "Your workers look again", description: "What they find shows here in a few seconds." }));
    open(claude(), { machines: [] }).expect(button("Check again")).toBeDisabled();
  });

  it("list the first models, and all of them when asked", () => {
    const models = Array.from({ length: 9 }, (_, index) => ({ id: `model-${index}`, label: `Model ${index}` }));
    open(claude({ offered: { models, fallbackOptions: [], reportedAt: "2026-12-21T07:00:00Z", workerId: "w1" } }))
      .expect(HtmlLocator.role("listitem", { name: /model-8/ })).toBeAbsent()
      .click(button("Show all 9"))
      .expect(HtmlLocator.role("listitem", { name: /model-8/ })).toExist();
  });
});

describe("the sign-in of a provider", () => {
  const start = (workerId: string) => StartProviderOAuthCommand.make({ providerId: "claude", workerId }).pipe(anyAnswer);
  const code = label("Code from the sign-in page");
  const under = (over: Partial<ReturnType<typeof signInFlow>> = {}) => claude({ oauthStatus: "pending", activeOAuthFlow: signInFlow(over) });
  const now = Locator.attr("aria-current", "step");

  it("keeps what is typed while it starts", () => {
    open(claude())
      .type(label("Settings folder"), "/other")
      .click(button("Sign in"))
      .expectHas(start("w1"))
      .resolve(StartProviderOAuthCommand, { flow: signInFlow() })
      .expect(label("Settings folder")).toHaveValue("/other");
  });

  it("takes place on the machine that a person picks, out of those that have the agent", () => {
    const where = label("Machine to sign in on");
    open(claude(), { machines: [studio, laptop] }).change(where, "w2").click(button("Sign in")).expectHas(start("w2"));
    open(claude(), { machines: [studio, laptop], withAgent: [laptop] }).expect(where).toBeAbsent().click(button("Sign in")).expectHas(start("w2"));
    // Another machine cannot take over one that is under way.
    open(under({ workerId: "w2" }), { machines: [studio, laptop] }).expect(where).toBeAbsent().expect(Locator.text("On laptop")).toExist();
  });

  it("waits for a machine that has the agent, and says what to do", () => {
    open(claude(), { machines: [] }).expect(button("Sign in")).toBeDisabled().expect(Locator.text("Nobody can sign in yet")).toExist().expect(Locator.text("Start a worker first")).toExist();
    open(claude(), { machines: [studio], withAgent: [] }).expect(button("Sign in")).toBeDisabled().expect(Locator.text("Install Claude Code on studio first")).toExist();
  });

  it("says beside the button why it did not start", () => {
    open(claude()).click(button("Sign in")).fail(StartProviderOAuthCommand, busy).expect(HtmlLocator.role("alert")).toHaveText("Busy").expect(button("Sign in")).toBeDisabled(false);
  });

  it("leads from the page to the code, one step after the other", () => {
    open(under({ status: "pending", signInUrl: null, workerId: "w1" })).expect(now).toHaveText(/^Waiting for studio/).expect(code).toBeAbsent();
    // Where it leads is said before it is opened.
    const link = HtmlLocator.role("link", { name: "Open sign-in.test" });
    const ready = open(under()).expect(link).toHaveAttribute("href", "https://sign-in.test/start").expect(now).toHaveText(/Open the sign-in page/);
    // Whoever opened it elsewhere can paste the code without this link.
    ready.expect(code).toExist();
    ready.click(link).expect(now).toHaveText(/Sign in there/);
  });

  it("shows the code that has to be entered on the page, and asks for none", () => {
    open(under({ userCode: "KQ7F-X2MPL" })).expect(Locator.text("KQ7F-X2MPL")).toExist().expect(code).toBeAbsent();
  });

  it("keeps the code until it was taken", () => {
    open(under())
      .expect(button("Continue")).toBeDisabled()
      .type(code, " 1234 ")
      .click(button("Continue"))
      .expectHas(SubmitProviderOAuthCodeCommand.make({ providerId: "claude", flowId: "flow-1", code: "1234" }).pipe(anyAnswer))
      .fail(SubmitProviderOAuthCodeCommand, busy)
      .expect(HtmlLocator.role("alert")).toHaveText("Busy")
      .expect(code).toHaveValue(" 1234 ")
      .click(button("Continue"))
      .resolve(SubmitProviderOAuthCodeCommand, { flow: signInFlow({ hasSubmittedCode: true }) })
      .expect(code).toHaveValue("");
  });

  // "Code submitted, verifying with CLI..." stood there for ever, and nothing said that the code had been wrong.
  it("says that it checks the code, and then why it was refused, with a way to try again", () => {
    open(under({ hasSubmittedCode: true })).expect(code).toBeAbsent().expect(now).toHaveText(/^Checking the code/);
    const failedOAuthFlow = signInFlow({ status: "failed", detailMessage: "Signing in failed: no such account." });
    open(claude({ failedOAuthFlow }))
      .expect(HtmlLocator.role("alert")).toHaveText("Signing in failed: no such account.")
      .click(button("Try again"))
      .expectHas(start("w1"));
  });

  it("can be cancelled", () => {
    open(under()).click(button("Cancel")).expectHas(CancelProviderOAuthCommand.make({ providerId: "claude", flowId: "flow-1" }).pipe(anyAnswer));
  });

  it("says when somebody was signed in, and nothing when it was cancelled", () => {
    const done = claude({ oauthStatus: "authenticated", updatedAt: "2026-12-21T07:05:00Z" });
    const props = { standing: { text: "Signed in", state: "ready" as const }, machines: [studio], withAgent: [studio], now: null };
    open(under()).props({ ...props, provider: done }).sent(ToastProvider, toast.success({ id: "provider-claude", title: "Claude Code is signed in" }));
    // Whoever was signed in before still is, and its settings did not change.
    open(under()).props({ ...props, provider: claude({ oauthStatus: "authenticated" }) }).expectNone();
  });

  it("is offered only where it can be started from here, and else says how it is done", () => {
    for (const protocol of ["claude-agent-rpc", "acp", "cursor-acp"]) open(claude({ protocol })).expect(button("Sign in")).toExist();
    for (const [protocol, sentence] of [
      ["t3-mcp", "by itself on its first turn"],
      ["opencode-acp", "opencode auth login"],
      ["pi-rpc", "pi auth login"],
    ] as const) {
      open(claude({ protocol })).expect(button("Sign in")).toBeAbsent().expect(Locator.text(sentence)).toExist();
    }
    open(claude({ protocol: "openai-compat" })).expect(button("Sign in")).toBeAbsent().expect(label("API key")).toExist();
  });

  it("can be left for a key only where the agent takes one", () => {
    const choice = (protocol: string) => open(claude({ protocol })).expect(HtmlLocator.role("radiogroup"));
    choice("claude-agent-rpc").toExist();
    for (const protocol of ["t3-mcp", "opencode-acp", "openai-compat"]) choice(protocol).toBeAbsent();
  });
});

describe("removing a provider", () => {
  const team = claude({ isBuiltin: false });

  it("is only for those that were added", () => {
    open(claude()).expect(button("Remove provider")).toBeAbsent();
    open(team).expect(button("Remove provider")).toExist();
  });

  it("asks first", () => {
    open(team).click(button("Remove provider")).childEmit(...escaped).expect(HtmlLocator.role("alertdialog")).toBeAbsent().expectNone();
    open(team)
      .click(button("Remove provider"))
      .click(button("Remove"))
      .expect(button("Remove")).toHaveAttribute("aria-disabled", "true")
      .expectHas(DeleteProviderCommand.make({ providerId: "claude" }).pipe(anyAnswer))
      .resolve(DeleteProviderCommand, { ok: true })
      .sent(ToastProvider, toast.success({ id: "provider-claude", title: "Claude Code was removed" }))
      .emitted({ _tag: "Removed" });
  });

  it("says in the question why it was not removed, or in a notice to somebody who has closed that", () => {
    const question = HtmlLocator.role("alertdialog");
    const why = HtmlLocator.role("alert");
    const confirmed = () => open(team).click(button("Remove provider")).click(button("Remove"));
    confirmed().fail(DeleteProviderCommand, busy).expect(why).toHaveText("It was not removed. Busy").expect(question).toExist()
      .childEmit(...escaped).expect(question).toBeAbsent().click(button("Remove provider")).expect(why).toBeAbsent();
    confirmed().keepPending(DeleteProviderCommand).childEmit(...escaped).fail(DeleteProviderCommand, busy)
      .sent(ToastProvider, toast.error({ id: "provider-claude", title: "Claude Code was not removed", description: "Busy" })).expect(why).toBeAbsent();
  });
});
