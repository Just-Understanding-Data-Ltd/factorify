import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLanes } from "@tx-agent-kit/application/control-plane/worker";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { makeOffer } from "./agent-instances";
import { type ProviderCredential, type ProviderInstance, WorkerClientError } from "./client";
import { fakeProgram } from "./test-support";

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const instance = (providerId: string, protocol: string, more: Partial<ProviderInstance> = {}): ProviderInstance => ({
  providerId,
  protocol,
  enabled: true,
  binaryPath: null,
  updatedAt: "1",
  ...more,
});

/** A machine that has only `claude`, and a control plane whose list of instances a test may change. */
const worker = (lanes: string) => {
  const dir = mkdtempSync(join(tmpdir(), "factorify-agents-"));
  folders.push(dir);
  fakeProgram(dir, "claude", ["exit 0"]);
  const parsed = parseLanes(lanes);
  if (!parsed.ok) throw new Error(parsed.message);
  const plane: { instances: ReadonlyArray<ProviderInstance> | undefined; keys: Readonly<Record<string, string>> } = { instances: [], keys: {} };
  const read: Array<string> = [];
  const registered: Array<ReadonlyArray<string>> = [];
  const offer = makeOffer({
    client: {
      listProviders: () => (plane.instances ? Effect.succeed(plane.instances) : Effect.fail(new WorkerClientError({ endpoint: "/v1/providers", message: "down" }))),
      resolveProviderCredential: (providerId): Effect.Effect<ProviderCredential> => {
        read.push(providerId);
        const apiKey = plane.keys[providerId];
        return Effect.succeed({ providerId, ...(apiKey ? { authMode: "api_key", apiKey, baseUrl: "http://localhost:9" } : { authMode: "oauth" }) });
      },
    },
    host: { env: { PATH: dir }, home: dir, isolatedHome: join(dir, "isolated") },
    lanes: parsed.lanes,
    others: ["editor"],
    registerAgain: (capabilities) => Effect.sync(() => void registered.push([...capabilities])),
  });
  return { plane, read, registered, offer };
};
const run = <A>(effect: Effect.Effect<A>) => Effect.runPromise(effect);

describe("the agents a worker offers", () => {
  // @spec INV-WF-036
  it("are the instances that are on, set up, and have their program on this machine", async () => {
    const { plane, offer } = worker("agent=2");
    plane.instances = [
      instance("claude", "claude-agent-rpc"),
      instance("claude-b", "claude-agent-rpc"),
      instance("claude-off", "claude-agent-rpc", { enabled: false }),
      instance("claude-moved", "claude-agent-rpc", { binaryPath: "/nowhere/claude" }),
      instance("codex", "codex-app-server"),
      instance("router", "openai-compat"),
      instance("router-b", "openai-compat"),
      instance("later", "of-a-newer-version"),
    ];
    plane.keys = { "router-b": "sk-b" };
    await run(offer.look);
    expect(offer.capabilities).toEqual(["editor", "agent:claude", "agent:claude-b", "agent:router-b"]);
  });

  // @spec INV-WF-036
  it("are none without a lane for agents", async () => {
    const { plane, offer, read } = worker("gpu=1");
    plane.instances = [instance("claude", "claude-agent-rpc")];
    await run(offer.look);
    expect(offer.capabilities).toEqual(["editor"]);
    expect(read).toEqual([]);
  });

  it("are registered again when they change, and only then", async () => {
    const { plane, offer, read, registered } = worker("agent=2");
    plane.instances = [instance("claude", "claude-agent-rpc")];
    await run(offer.look);
    await run(offer.keepUp);
    expect(registered).toEqual([]);
    expect(read).toEqual(["claude"]);

    plane.instances = [instance("claude", "claude-agent-rpc"), instance("claude-b", "claude-agent-rpc")];
    await run(offer.keepUp);
    await run(offer.keepUp);
    expect(registered).toEqual([["editor", "agent:claude", "agent:claude-b"]]);

    // A control plane that is away for a moment takes nothing from the worker.
    plane.instances = undefined;
    await run(offer.keepUp);
    expect(offer.capabilities).toEqual(["editor", "agent:claude", "agent:claude-b"]);
    expect(registered).toHaveLength(1);
  });
});
