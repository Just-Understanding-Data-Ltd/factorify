import { describe, expect, it } from "vitest";
import { providerFormDraft } from "./provider-form";

// Save sent the hidden draft (empty until the provider was clicked in the list), so saving a new
// key right after the page loaded cleared the provider's model, base URL and home and switched it
// to OAuth; typing in a field before clicking the provider was not shown either.
describe("provider settings form", () => {
  const claude = { providerId: "claude", authMode: "api_key" as const, baseUrl: "https://api.example.com", defaultModel: "sonnet", homePath: "/h" };
  const empty = { draftProviderId: "", authMode: "oauth" as const, baseUrlInput: "", defaultModelInput: "", homePathInput: "" };

  it("starts from the provider's saved values when no draft is live for it", () => {
    expect(providerFormDraft(empty, claude)).toEqual({
      draftProviderId: "claude",
      authMode: "api_key",
      baseUrlInput: "https://api.example.com",
      defaultModelInput: "sonnet",
      homePathInput: "/h",
    });
  });

  it("keeps a live draft for the same provider", () => {
    const live = { ...empty, draftProviderId: "claude", defaultModelInput: "opus" };
    expect(providerFormDraft(live, claude)).toBe(live);
  });
});
