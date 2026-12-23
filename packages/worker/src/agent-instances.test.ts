import { join } from "node:path";
import { workerQueue } from "@factorify/application/control-plane/worker";
import { run, tempDir } from "@factorify/testing/testing";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeOffer } from "./agent-instances";
import { type ProviderCredential, type ProviderInstance, WorkerClientError } from "./client";
import { fakeProgram } from "./testing";

const instance = (providerId: string, protocol: string, more: Partial<ProviderInstance> = {}): ProviderInstance => ({
  providerId,
  protocol,
  enabled: true,
  binaryPath: null,
  updatedAt: "1",
  ...more,
});

/** A machine that has only `claude`, and a control plane whose list of instances a test may change. */
const worker = (...queues: ReadonlyArray<string>) => {
  const dir = tempDir();
  fakeProgram(dir, "claude", ["exit 0"]);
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
    queues: queues.map((queue) => workerQueue(queue, 2)),
    others: ["editor"],
    registerAgain: (capabilities) => Effect.sync(() => void registered.push([...capabilities])),
  });
  return { plane, read, registered, offer };
};

describe("the agents a worker offers", () => {
  // @spec INV-WF-036
  it("are the instances that are on, set up, and have their program on this machine", async () => {
    const { plane, offer } = worker("agent");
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
  it("are none without a queue for agents", async () => {
    const { plane, offer, read } = worker("gpu");
    plane.instances = [instance("claude", "claude-agent-rpc")];
    await run(offer.look);
    expect(offer.capabilities).toEqual(["editor"]);
    expect(read).toEqual([]);
  });

  // @spec INV-WF-036
  it("are left out while they are off or not here, also when they have a queue of their own", async () => {
    const claude = (enabled: boolean) => instance("claude", "claude-agent-rpc", { enabled });
    const spare = (enabled: boolean) => instance("spare", "claude-agent-rpc", { enabled });
    const { plane, offer, registered } = worker("agent", "agent:claude", "agent:spare", "agent:codex");
    plane.instances = [claude(true), spare(false), instance("codex", "codex-app-server")];
    await run(offer.look);
    expect(offer.registered()).toEqual(["agent", "agent:claude", "editor"]);
    expect(offer.missing).toEqual(["agent:spare", "agent:codex"]);

    plane.instances = [claude(true), spare(true)];
    await run(offer.keepUp);
    plane.instances = [claude(false), spare(true)];
    await run(offer.keepUp);
    expect(registered).toEqual([
      ["agent", "agent:claude", "agent:spare", "editor"],
      ["agent", "agent:spare", "editor"],
    ]);
  });

  // @spec INV-WF-036
  it("are only those with a queue of their own, when there is none for all agents", async () => {
    const { plane, offer } = worker("agent:claude");
    expect(offer.registered()).toEqual(["editor"]);
    plane.instances = [instance("claude", "claude-agent-rpc"), instance("claude-b", "claude-agent-rpc")];
    await run(offer.look);
    expect(offer.registered()).toEqual(["agent:claude", "editor"]);
  });

  // @spec INV-WF-036
  it("are looked at again when their settings change, such as when an operator gives one a key", async () => {
    const { plane, offer, registered } = worker("agent");
    plane.instances = [instance("router", "openai-compat")];
    await run(offer.look);
    expect(offer.capabilities).toEqual(["editor"]);
    plane.keys = { router: "sk" };
    plane.instances = [instance("router", "openai-compat", { updatedAt: "2" })];
    await run(offer.keepUp);
    expect(registered).toEqual([["agent", "editor", "agent:router"]]);
  });

  it("are registered again when they change, and only then", async () => {
    const { plane, offer, read, registered } = worker("agent");
    plane.instances = [instance("claude", "claude-agent-rpc")];
    await run(offer.look);
    await run(offer.keepUp);
    expect(registered).toEqual([]);
    expect(read).toEqual(["claude"]);

    plane.instances = [instance("claude", "claude-agent-rpc"), instance("claude-b", "claude-agent-rpc")];
    await run(offer.keepUp);
    await run(offer.keepUp);
    expect(registered).toEqual([["agent", "editor", "agent:claude", "agent:claude-b"]]);

    // A control plane that is away for a moment takes nothing from the worker.
    plane.instances = undefined;
    await run(offer.keepUp);
    expect(offer.capabilities).toEqual(["editor", "agent:claude", "agent:claude-b"]);
    expect(registered).toHaveLength(1);
  });
});
