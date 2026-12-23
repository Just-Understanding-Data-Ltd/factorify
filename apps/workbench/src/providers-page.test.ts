import { Head } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator, Story } from "effect/ui/testing";
import { describe, expect, it } from "vitest";
import { WorkbenchApiError } from "./domain/errors";
import { ProvidersPage } from "./pages/providers-page";
import { DeleteProviderCommand, UpdateProviderCommand } from "./queries";
import { anyAnswer, button } from "./testing";
import { providerView } from "./testing/fixtures";

const apiKey = HtmlLocator.placeholder("Paste provider API key (never returned in plaintext after save)");

describe("the provider settings", () => {
  // Left in its field, the key of one provider was saved as the key of the next one shown.
  it("forgets a key that was typed for a provider that is removed", () => {
    const scene = HtmlScene.start(ProvidersPage, {})
      .loaded("providers", [providerView("claude"), providerView("openrouter", { isBuiltin: false })])
      .click(button(/^openrouter/))
      .type(apiKey, "a-key-for-openrouter")
      .click(button("Remove Provider"))
      .expect(button("Save Provider Settings")).toBeDisabled()
      .fail(DeleteProviderCommand, new WorkbenchApiError({ status: 500, message: "Busy", path: "/" }));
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

  it("name the page in the browser's tab", () => {
    expect(Story.head(HtmlScene.start(ProvidersPage, {}).current)).toEqual([Head.title("Providers | Factorify")]);
  });

  it("offer a sign-in only where one can be started from here, and else say how it signs in", () => {
    const open = (protocol: string) =>
      HtmlScene.start(ProvidersPage, {}).loaded("providers", [providerView("team", { protocol, authMode: "oauth", isBuiltin: false })]);
    for (const protocol of ["claude-agent-rpc", "acp", "pi-rpc"]) open(protocol).expect(button("Sign In with OAuth")).toExist();
    for (const [protocol, sentence] of [
      ["t3-mcp", "by itself on its first turn"],
      ["opencode-acp", "opencode auth login"],
      ["openai-compat", "has no sign-in"],
    ] as const) {
      open(protocol).expect(button("Sign In with OAuth")).toBeAbsent().expect(Locator.text(sentence)).toExist();
    }
  });
});
