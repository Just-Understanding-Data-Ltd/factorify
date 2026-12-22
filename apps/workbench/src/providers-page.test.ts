import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { describe, expect, it } from "vitest";
import { WorkbenchApiError } from "./domain/errors";
import type { ProviderCredentialView } from "./domain/types";
import { ProvidersPage } from "./pages/providers-page";
import { DeleteProviderCommand } from "./queries";

const button = (name: string | RegExp) => HtmlLocator.role("button", { name });

const apiKey = HtmlLocator.placeholder("Paste provider API key (never returned in plaintext after save)");

const provider = (providerId: string, isBuiltin: boolean): ProviderCredentialView => ({
  providerId,
  displayName: providerId,
  protocol: "openai-compat",
  enabled: true,
  authMode: "api_key",
  hasApiKey: false,
  keyHint: null,
  binaryPath: null,
  homePath: null,
  baseUrl: null,
  defaultModel: null,
  isBuiltin,
  oauthStatus: "unknown",
  oauthAccount: null,
  updatedAt: "2026-12-21T07:00:00Z",
  activeOAuthFlow: null,
});

describe("the provider settings", () => {
  // Left in its field, the key of one provider was saved as the key of the next one shown.
  it("forgets a key that was typed for a provider that is removed", () => {
    const scene = HtmlScene.start(ProvidersPage, {})
      .loaded("providers", [provider("claude", true), provider("openrouter", false)])
      .click(button(/^openrouter/))
      .type(apiKey, "a-key-for-openrouter")
      .click(button("Remove Provider"))
      .expect(button("Save Provider Settings")).toBeDisabled()
      .fail(DeleteProviderCommand, new WorkbenchApiError({ status: 500, message: "Busy", path: "/" }));
    scene.expect(apiKey).toHaveValue("");
    expect(scene.pending).toEqual([]);
  });
});
