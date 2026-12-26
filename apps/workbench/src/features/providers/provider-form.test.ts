import { describe, expect, it } from "vitest";
import { providerView } from "../../testing/fixtures";
import { changesOf, formOf, whyNotYet } from "./provider-form";

// Save once sent the whole form, which was empty until the provider was clicked in the list: a new key cleared its
// model, base URL and folder, and switched it to a sign-in.
describe("the settings of a provider that are being changed", () => {
  const saved = { baseUrl: "https://api.example.com", defaultModel: "sonnet", homePath: "/h" };
  const claude = providerView("claude", { protocol: "claude-agent-rpc", authMode: "api_key", hasApiKey: true, ...saved });
  const signedIn = providerView("claude", { protocol: "claude-agent-rpc", authMode: "oauth" });
  const service = providerView("gateway", { protocol: "openai-compat", authMode: "oauth" });

  it("are shown as they are saved until a person changes them", () => {
    expect(formOf({}, claude)).toEqual({ authMode: "api_key", apiKey: "", ...saved, reserve: "", stopsAtReserve: false });
    expect(formOf({ defaultModel: "opus" }, claude)).toEqual({ authMode: "api_key", apiKey: "", ...saved, defaultModel: "opus", reserve: "", stopsAtReserve: false });
    expect(formOf({}, signedIn)).toEqual({ authMode: "oauth", apiKey: "", baseUrl: "", defaultModel: "", homePath: "", reserve: "", stopsAtReserve: false });
  });

  it("are sent without those that nobody changed", () => {
    expect(changesOf({}, claude)).toEqual({});
    expect(changesOf({ apiKey: " a-new-key " }, claude)).toEqual({ apiKey: "a-new-key" });
    expect(changesOf({ baseUrl: "", defaultModel: "opus " }, claude)).toEqual({ baseUrl: "", defaultModel: "opus" });
    expect(changesOf({ authMode: "oauth", homePath: "/other" }, claude)).toEqual({ authMode: "oauth", homePath: "/other" });
  });

  it("are not changed by typing back what was there", () => {
    expect(changesOf({ authMode: "api_key", apiKey: "", defaultModel: " sonnet", homePath: "/h" }, claude)).toEqual({});
  });

  it("leave out a key that was typed before the sign-in was chosen again", () => {
    expect(changesOf({ authMode: "oauth", apiKey: "a-key" }, signedIn)).toEqual({});
    expect(changesOf({ authMode: "api_key", apiKey: "a-key" }, signedIn)).toEqual({ authMode: "api_key", apiKey: "a-key" });
  });

  // It is stored as one that signs in, and its key would not be used.
  it("turn a service that has no accounts to its key when it gets one", () => {
    expect(formOf({}, service).authMode).toBe("api_key");
    expect(changesOf({}, service)).toEqual({});
    expect(changesOf({ baseUrl: "http://127.0.0.1:11434/v1" }, service)).toEqual({ baseUrl: "http://127.0.0.1:11434/v1" });
    expect(changesOf({ apiKey: "a-key" }, service)).toEqual({ authMode: "api_key", apiKey: "a-key" });
  });

  it("set a reserve of its own, or take it back with an empty field", () => {
    const own = { ...claude, reserve: { floorPct: 20, isOwn: true, isKept: true } };
    const shared = { ...claude, reserve: { floorPct: 5, isOwn: false, isKept: true } };
    expect([formOf({}, own).reserve, formOf({}, shared).reserve]).toEqual(["20", ""]);
    expect(changesOf({ reserve: " 20 " }, own)).toEqual({});
    expect(changesOf({ reserve: "0" }, own)).toEqual({ reserveFloorPct: 0 });
    expect(changesOf({ reserve: " " }, own)).toEqual({ reserveFloorPct: null });
    expect(changesOf({ reserve: "30" }, shared)).toEqual({ reserveFloorPct: 30 });
    expect(["much", "-1", "96", "95", ""].map((reserve) => whyNotYet({ reserve }, own))).toEqual([...Array<string>(3).fill("Give the reserve as a number from 0 to 95."), undefined, undefined]);
  });

  it("say whether it stops at its reserve", () => {
    const stopping = { ...claude, reserve: { floorPct: 20, isOwn: true, isKept: true, stops: true as const } };
    expect(formOf({}, stopping).stopsAtReserve).toBe(true);
    expect([changesOf({ stopsAtReserve: true }, stopping), changesOf({ stopsAtReserve: false }, stopping), changesOf({ stopsAtReserve: true }, claude)]).toEqual([{}, { stopAtReserve: false }, { stopAtReserve: true }]);
  });

  it("cannot be saved while something is missing, and say what", () => {
    expect(whyNotYet({ authMode: "api_key" }, signedIn)).toBe("Give the API key first.");
    expect(whyNotYet({ authMode: "api_key", apiKey: "a-key" }, signedIn)).toBeUndefined();
    expect(whyNotYet({ authMode: "api_key" }, { ...signedIn, hasApiKey: true })).toBeUndefined();
    expect(whyNotYet({ defaultModel: "opus" }, claude)).toBeUndefined();
    const again = "Give the API key again: a saved key is never sent to a new address.";
    expect(whyNotYet({ baseUrl: "https://b.example.com" }, claude)).toBe(again);
    expect(whyNotYet({ baseUrl: "https://b.example.com", apiKey: "a-key" }, claude)).toBeUndefined();
    expect(whyNotYet({ baseUrl: "" }, claude)).toBeUndefined();
    expect(whyNotYet({ baseUrl: "openrouter.ai/api/v1" }, service)).toBe("Start the base URL with https:// or http://.");
    expect(whyNotYet({ baseUrl: "http://127.0.0.1:11434/v1" }, service)).toBeUndefined();
  });
});
