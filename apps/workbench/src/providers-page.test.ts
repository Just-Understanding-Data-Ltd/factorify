import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { describe, expect, it } from "vitest";
import { WorkbenchApiError } from "./domain/errors";
import { ProvidersPage } from "./pages/providers-page";
import { DeleteProviderCommand } from "./queries";
import { button } from "./testing";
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
});
