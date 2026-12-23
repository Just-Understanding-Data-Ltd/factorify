import { Head } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { toast, ToastProvider } from "../../components/ui/sonner";
import type { ProviderCredentialView } from "../../lib/types";
import { ProvidersPage } from "./providers-page";
import { CreateProviderCommand, DeleteProviderCommand, StartProviderOAuthCommand, SubmitProviderOAuthCodeCommand, UpdateProviderCommand } from "./queries";
import { refresh } from "../../lib/queries";
import { anyAnswer, button, choice } from "../../testing";
import { busy, providerView } from "../../testing/fixtures";

const apiKey = HtmlLocator.placeholder("Paste provider API key (never returned in plaintext after save)");
const model = HtmlLocator.placeholder("e.g. sonnet, auto, gpt-5.4-codex");
/** The button of the form, not the one that opens it. */
const submit = Locator.make("the form's own button", (root) => Locator.all(root, button("Add Provider")).slice(1));

describe("the provider settings", () => {
  // Left in its field, the key of one provider was saved as the key of the next one shown.
  it("forgets a key that was typed for a provider that is removed", () => {
    const scene = HtmlScene.start(ProvidersPage, {})
      .loaded("providers", [providerView("claude"), providerView("openrouter", { isBuiltin: false })])
      .click(button(/^openrouter/))
      .type(apiKey, "a-key-for-openrouter")
      .click(button("Remove Provider"))
      .expect(button("Save Provider Settings")).toBeDisabled()
      .fail(DeleteProviderCommand, busy);
    scene.expect(apiKey).toHaveValue("");
    expect(scene.pending).toEqual([]);
  });

  // Saved right after the page loaded, a new key once cleared the model, base URL and home, and switched to a sign-in.
  it("keep what a provider already has when only a key is typed", () => {
    HtmlScene.start(ProvidersPage, {})
      .loaded("providers", [providerView("claude", { baseUrl: "https://api.example.com", defaultModel: "sonnet", homePath: "/h" })])
      .type(apiKey, "a-new-key")
      .click(button("Save Provider Settings"))
      .expectHas(
        UpdateProviderCommand.make({ providerId: "claude", authMode: "api_key", apiKey: "a-new-key", baseUrl: "https://api.example.com", defaultModel: "sonnet", homePath: "/h" }).pipe(anyAnswer),
      );
  });

  const refused = toast.error({ id: "prov-fail", title: "Provider update failed", description: "Busy" });

  it("keep the form of a new provider open, with its words, when the control plane refuses", () => {
    const id = HtmlLocator.placeholder("e.g. openrouter-fast or claude-team");
    const key = HtmlLocator.placeholder("sk-...");
    HtmlScene.start(ProvidersPage, {})
      .loaded("providers", [providerView("claude")])
      .click(button("Add Provider"))
      .type(id, "team")
      .type(key, "a-key")
      .click(submit)
      .fail(CreateProviderCommand, busy)
      .sent(ToastProvider, refused)
      .expect(id).toHaveValue("team")
      .expect(key).toHaveValue("a-key");
  });

  // The control plane makes an id of what is typed, so a provider of the typed name may not exist.
  it("show a new provider under the id that it was given", () => {
    const team = providerView("my-team", { displayName: "My Team", isBuiltin: false });
    HtmlScene.start(ProvidersPage, {})
      .loaded("providers", [providerView("claude")])
      .click(button("Add Provider"))
      .type(HtmlLocator.placeholder("e.g. openrouter-fast or claude-team"), "My Team")
      .click(submit)
      .resolve(CreateProviderCommand, { provider: team })
      .sent(ToastProvider, toast.success({ id: "prov-added-my-team", title: "Added provider My Team" }))
      .expect(submit).toBeAbsent()
      .loaded("providers", [providerView("claude"), team])
      .expect(Locator.text("id: my-team")).toExist();
  });

  const flow: NonNullable<ProviderCredentialView["activeOAuthFlow"]> = {
    flowId: "flow-1", providerId: "claude", status: "awaiting_code", authMethod: "claudeai", signInUrl: null, userCode: null, hasSubmittedCode: false,
    workerId: null, detailMessage: null, createdAt: "2026-12-21T07:00:00Z", updatedAt: "2026-12-21T07:00:00Z",
  };
  const signingIn = (activeOAuthFlow: ProviderCredentialView["activeOAuthFlow"]) =>
    HtmlScene.start(ProvidersPage, {}).loaded("providers", [providerView("claude", { protocol: "claude-agent-rpc", authMode: "oauth", homePath: "/h", activeOAuthFlow })]);

  it("keep what is typed while a sign-in starts", () => {
    const started = "Started OAuth sign-in for claude";
    signingIn(null)
      .type(model, "opus")
      .click(button("Sign In with OAuth"))
      .expectHas(StartProviderOAuthCommand.make({ providerId: "claude" }).pipe(anyAnswer))
      .resolve(StartProviderOAuthCommand, { flow })
      .sent(ToastProvider, toast.success({ id: `prov-${started}`, title: started }))
      .expect(model).toHaveValue("opus")
      .click(button("Save Provider Settings"))
      .expectHas(UpdateProviderCommand.make({ providerId: "claude", authMode: "oauth", baseUrl: "", defaultModel: "opus", homePath: "/h" }).pipe(anyAnswer));
  });

  it("keep the code of a sign-in until it was taken", () => {
    const code = HtmlLocator.placeholder("Paste one-time code from browser (if prompted)...");
    const taken = "Submitted one-time OAuth code to worker";
    signingIn(flow)
      .type(code, "1234")
      .click(button("Submit Code"))
      .fail(SubmitProviderOAuthCodeCommand, busy)
      .sent(ToastProvider, refused)
      .expect(code).toHaveValue("1234")
      .click(button("Submit Code"))
      .resolve(SubmitProviderOAuthCodeCommand, { flow })
      .sent(ToastProvider, toast.success({ id: `prov-${taken}`, title: taken }))
      .expect(code).toHaveValue("");
  });

  // "Code submitted, verifying with CLI..." stood there for ever, and nothing said that the code had been wrong.
  it("tell why a sign-in failed, and ask for a code only when it waits for one", () => {
    const code = HtmlLocator.placeholder("Paste one-time code from browser (if prompted)...");
    signingIn(flow).expect(code).toExist();
    for (const other of [{ hasSubmittedCode: true }, { userCode: "ABCD-12345" }, { status: "awaiting_url" as const }]) signingIn({ ...flow, ...other }).expect(code).toBeAbsent();
    const failedOAuthFlow = { ...flow, status: "failed" as const, detailMessage: "Signing in failed: no such account." };
    HtmlScene.start(ProvidersPage, {})
      .loaded("providers", [providerView("claude", { protocol: "claude-agent-rpc", authMode: "oauth", failedOAuthFlow })])
      .expect(HtmlLocator.role("alert")).toHaveText("Signing in failed: no such account.");
  });

  // They once read the whole workbench again: the page itself did, every four seconds of a sign-in.
  it("are read again without the rest of the workbench, by hand and while a sign-in runs", () => {
    const again = refresh("providers");
    signingIn(null).click(button("Refresh")).expectHas(again);
    signingIn(flow).subscription("workbench/ProvidersPoll", { _tag: "PollTick" }).expectHas(again);
    expect(signingIn(null).subscription("workbench/ProvidersPoll", { _tag: "PollTick" }).pending).toEqual([]);
  });

  it("keep the other saved values when one is changed before the provider is clicked", () => {
    const saved = { baseUrl: "https://api.example.com", defaultModel: "sonnet", homePath: "/h" };
    const open = (authMode: "oauth" | "api_key") => HtmlScene.start(ProvidersPage, {}).loaded("providers", [providerView("claude", { ...saved, authMode })]);
    const saves = (changed: { readonly authMode: "oauth" | "api_key"; readonly baseUrl?: string; readonly homePath?: string }) =>
      UpdateProviderCommand.make({ providerId: "claude", ...saved, ...changed }).pipe(anyAnswer);
    const save = button("Save Provider Settings");
    open("oauth").click(button(/^BYOK API Key/)).click(save).expectHas(saves({ authMode: "api_key" }));
    open("api_key").type(HtmlLocator.placeholder("https://openrouter.ai/api/v1"), "https://b.example.com").click(save).expectHas(saves({ authMode: "api_key", baseUrl: "https://b.example.com" }));
    open("oauth").type(HtmlLocator.placeholder("Leave blank for default CLI home"), "/other").click(save).expectHas(saves({ authMode: "oauth", homePath: "/other" }));
  });

  // With a key and a base URL, an agent that only speaks to its own vendor refuses to run.
  it("ask for a base URL only where one is used, or to take out one that was saved", () => {
    const baseUrl = HtmlLocator.placeholder("https://openrouter.ai/api/v1");
    const open = (protocol: string, saved: string | null) =>
      HtmlScene.start(ProvidersPage, {}).loaded("providers", [providerView("team", { protocol, authMode: "api_key", baseUrl: saved })]);
    for (const protocol of ["claude-agent-rpc", "codex-app-server", "openai-compat"]) open(protocol, null).expect(baseUrl).toExist();
    open("pi-rpc", null).expect(baseUrl).toBeAbsent();
    open("pi-rpc", "https://gateway.test").expect(baseUrl).toHaveValue("https://gateway.test");

    open("claude-agent-rpc", null).click(button("Add Provider"))
      .type(HtmlLocator.placeholder("e.g. openrouter-fast or claude-team"), "mine")
      .type(Locator.make("the new provider's base URL", (root) => Locator.all(root, baseUrl).slice(1)), "https://gateway.test")
      .change(choice("pi-rpc"), "pi-rpc")
      .click(submit)
      .expectHas(CreateProviderCommand.make({ providerId: "mine", displayName: "mine", protocol: "pi-rpc", authMode: "api_key" }).pipe(anyAnswer));
  });

  it("name the page in the browser's tab", () => {
    expect(Story.head(HtmlScene.start(ProvidersPage, {}).current)).toEqual([Head.title("Providers · Factorify")]);
  });

  it("offer a sign-in only where one can be started from here, and else say how it signs in", () => {
    const open = (protocol: string) =>
      HtmlScene.start(ProvidersPage, {}).loaded("providers", [providerView("team", { protocol, authMode: "oauth", isBuiltin: false })]);
    for (const protocol of ["claude-agent-rpc", "acp", "cursor-acp"]) open(protocol).expect(button("Sign In with OAuth")).toExist();
    for (const [protocol, sentence] of [
      ["t3-mcp", "by itself on its first turn"],
      ["opencode-acp", "opencode auth login"],
      ["pi-rpc", "pi auth login"],
      ["openai-compat", "has no sign-in"],
    ] as const) {
      open(protocol).expect(button("Sign In with OAuth")).toBeAbsent().expect(Locator.text(sentence)).toExist();
    }
  });
});
