import { describe, expect, it } from "vitest";
import { AGENT_PROTOCOLS, currentProtocol, PROVIDER_CATALOG } from "./catalog";
import { AGENT_PROVIDERS, providerById, providerForProtocol } from "./index";

describe("the built-in providers", () => {
  it("are each found by an id and a protocol of their own", () => {
    expect(new Set(PROVIDER_CATALOG.map(({ id }) => id)).size).toBe(PROVIDER_CATALOG.length);
    expect(new Set(AGENT_PROTOCOLS).size).toBe(PROVIDER_CATALOG.length);
    for (const info of PROVIDER_CATALOG) {
      expect(providerById(info.id)?.info).toEqual(info);
      expect(providerForProtocol(info.protocol)?.info).toEqual(info);
    }
    expect(AGENT_PROVIDERS.map(({ info }) => info)).toEqual(PROVIDER_CATALOG);
    expect(providerForProtocol("carrier-pigeon")).toBeUndefined();
  });

  // Databases hold these. Changing one would leave its sessions and keys without a provider.
  it("keep the names that databases, factories and older workers know them by", () => {
    const named = [
      ["claude", "claude-agent-rpc"],
      ["codex", "codex-app-server"],
      ["agy", "acp"],
      ["pi", "pi-rpc"],
      ["openai-compat", "openai-compat"],
    ] as const;
    for (const [id, protocol] of named) expect(providerForProtocol(protocol)?.info.id).toBe(id);
    expect(currentProtocol("acp")).toBe("agy-stream-json");
    expect(currentProtocol("cursor-acp")).toBe("cursor-acp");
  });
});
