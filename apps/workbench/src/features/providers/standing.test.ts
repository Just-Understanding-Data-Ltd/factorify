import { describe, expect, it } from "vitest";
import type { ProviderCredentialView } from "../../lib/types";
import { providerView, signInFlow, worker } from "../../testing/fixtures";
import { type Machine, machinesOf, machinesWith, standingOf } from "./standing";

const studio: Machine = { workerId: "w1", name: "studio", agents: ["claude", "team"], lastSeenAt: "2026-12-21T08:00:00Z" };
const laptop: Machine = { ...studio, workerId: "w2", name: "laptop", agents: [] };

describe("how a provider stands", () => {
  const claude = { protocol: "claude-agent-rpc", authMode: "oauth" } as const;
  const said = (over: Partial<ProviderCredentialView>, machines: ReadonlyArray<Machine> = [studio], others: ReadonlyArray<ProviderCredentialView> = []) => {
    const team = providerView("team", { ...claude, ...over });
    return standingOf(team, [team, ...others], machines);
  };
  const failedOAuthFlow = signInFlow({ status: "failed" });

  it("says who is signed in, or that somebody is", () => {
    expect(said({ oauthStatus: "authenticated", oauthAccount: "kim@example.com" })).toEqual({ text: "Signed in as kim@example.com", state: "ready" });
    expect(said({ oauthStatus: "authenticated", oauthAccount: "anthropic, openai" })).toEqual({ text: "Signed in (anthropic, openai)", state: "ready" });
    expect(said({ oauthStatus: "authenticated" })).toEqual({ text: "Signed in", state: "ready" });
    // The last try to change the account failed: whoever was signed in still is.
    expect(said({ oauthStatus: "authenticated", failedOAuthFlow })).toEqual({ text: "Signed in", state: "ready" });
  });

  it("says what a person has to do before it can be used", () => {
    expect(said({ oauthStatus: "unauthenticated" })).toEqual({ text: "Not signed in", state: "needs-you" });
    expect(said({ oauthStatus: "unauthenticated", failedOAuthFlow })).toEqual({ text: "Sign-in failed", state: "failed" });
    expect(said({ oauthStatus: "pending", activeOAuthFlow: signInFlow() })).toEqual({ text: "Signing in…", state: "busy" });
    expect(said({ authMode: "api_key" })).toEqual({ text: "No API key yet", state: "needs-you" });
  });

  // Only the default folder of an agent is looked in, so nobody knows whether an account is in this one.
  it("does not claim to know what nobody checked", () => {
    expect(said({})).toEqual({ text: "Sign-in not checked", state: "unsure" });
    expect(said({ homePath: "~/.claude-team" })).toEqual({ text: "Sign-in not checked", state: "needs-you" });
    expect(said({ protocol: "t3-mcp", oauthAccount: "signs in by itself on its first turn" })).toEqual({ text: "Signs in by itself on its first turn", state: "unsure" });
  });

  it("says that a key pays, or which address is asked without one", () => {
    expect(said({ authMode: "api_key", hasApiKey: true, oauthStatus: "authenticated" })).toEqual({ text: "Uses an API key", state: "ready" });
    const service = { protocol: "openai-compat", authMode: "oauth" } as const;
    expect(said(service)).toEqual({ text: "No API key yet", state: "needs-you" });
    expect(said({ ...service, baseUrl: "http://127.0.0.1:11434/v1" })).toEqual({ text: "Uses 127.0.0.1:11434", state: "ready" });
  });

  it("says which setting keeps it from running", () => {
    expect(said({ protocol: "opencode-acp", authMode: "api_key", hasApiKey: true })).toEqual({ text: "Remove its API key", state: "needs-you" });
    expect(said({ protocol: "pi-rpc", authMode: "api_key", hasApiKey: true, baseUrl: "https://gateway.test" })).toEqual({ text: "Remove its base URL", state: "needs-you" });
    expect(said({ protocol: "t3-mcp", baseUrl: "https://gateway.test" })).toEqual({ text: "Remove its base URL", state: "needs-you" });
  });

  it("says that it is turned off, or that no machine has it", () => {
    expect(said({ enabled: false, oauthStatus: "authenticated" })).toEqual({ text: "Turned off", state: "off" });
    expect(said({}, [laptop])).toEqual({ text: "Not installed on laptop", state: "off" });
    expect(said({ protocol: "t3-mcp" }, [laptop])).toEqual({ text: "Not running on laptop", state: "off" });
    expect(said({}, [laptop, { ...laptop, name: "studio" }])).toEqual({ text: "Not installed on any worker", state: "off" });
    expect(said({ oauthStatus: "authenticated" }, [laptop, studio])).toEqual({ text: "Signed in", state: "ready" });
  });

  // A worker looks every 15 seconds: until then a provider that was just added is not missing.
  it("gives a worker the time to look for one that was just changed", () => {
    const changed = { updatedAt: "2026-12-21T08:00:00Z" };
    expect(said(changed, [{ ...laptop, lastSeenAt: "2026-12-21T08:00:20Z" }])).toEqual({ text: "Looking for it on laptop…", state: "busy" });
    expect(said(changed, [{ ...laptop, lastSeenAt: "2026-12-21T08:00:31Z" }])).toEqual({ text: "Not installed on laptop", state: "off" });
  });

  // The two are one program, so a person can sign in at once.
  it("does not wait for a worker that has the same agent under another provider", () => {
    const first = providerView("claude", claude);
    const machine = { ...laptop, agents: ["claude"] };
    const isThere = (over: Partial<ProviderCredentialView>) => machinesWith(providerView("team", { ...claude, ...over }), [first], [machine, laptop]);
    expect(isThere({})).toEqual([machine]);
    expect(isThere({ protocol: "codex-app-server" })).toEqual([]);
    expect(isThere({ binaryPath: "/opt/claude" })).toEqual([]);
    expect(said({ updatedAt: "2026-12-21T08:00:00Z" }, [machine], [first])).toEqual({ text: "Sign-in not checked", state: "unsure" });
  });

  it("shows what was last known while no worker is connected", () => {
    expect(said({ oauthStatus: "authenticated", oauthAccount: "kim@example.com" }, [])).toEqual({ text: "Signed in as kim@example.com", state: "ready" });
  });
});

describe("the machines that agents run on", () => {
  const agents = '["gpu:heavy","agent","agent:claude","agent:codex"]';

  it("are those of the connected workers that take work for agents", () => {
    const workers = [
      worker("w1", { name: "studio", capabilities_json: agents, last_heartbeat_at: "2026-12-21T08:00:00Z" }),
      worker("w2", { name: "nothing installed", capabilities_json: '["agent-bridge"]' }),
      worker("w3", { capabilities_json: '["render"]' }),
      worker("w4", { capabilities_json: agents, status: "offline" }),
      worker("w5", { capabilities_json: agents, status: "draining" }),
      worker("w6", { capabilities_json: "not a list" }),
    ];
    expect(machinesOf(workers)).toEqual([
      { workerId: "w1", name: "studio", agents: ["claude", "codex"], lastSeenAt: "2026-12-21T08:00:00Z" },
      { workerId: "w2", name: "nothing installed", agents: [], lastSeenAt: "2026-12-21T07:00:00Z" },
    ]);
  });

  it("are called by their host when their worker has no name of its own, or one that another has too", () => {
    const named = (id: string, name: string, host: string) => worker(id, { name, host_slug: host, capabilities_json: agents });
    const workers = [named("w1", "Worker", "studio.local"), named("w2", "render box", "rack-2"), named("w3", "agents", "a"), named("w4", "agents", "b")];
    expect(machinesOf(workers).map(({ name }) => name)).toEqual(["studio", "render box", "a", "b"]);
  });
});
